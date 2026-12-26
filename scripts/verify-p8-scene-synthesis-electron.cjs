'use strict';
/**
 * P8「跨场景多视角汇总」真机端到端（Electron + 隔离 profile，零仓库写入）。
 *
 * 开工卡 m28668 第③条：一条桌面链验收——
 *   整理并确认能力证据（此处为多场景汇总）→ 选择性采纳 → 冷重启后读回 →
 *   擦除一条证据来源后该条失效、另一条仍可用，且已采纳的失效条目保留并标失效。
 *
 * 六段：
 *   S1 三个长期场景：A、B 各真跑一次并完成，C 一次都没跑（部分完成必须如实呈现）。
 *   S2 建汇总并刷新：两个视角带证据与判断，第三个视角 unavailable_reason=no_run。
 *   S3 选择性采纳：从 A 采一条证据、从 B 采一条判断；只采活体、整批覆盖。
 *   S4 冷重启读回：视角卡快照仍在（不是从摘要计数里编出来的）。
 *   S5 擦除一条证据来源：该条转 invalid 且清文本，另一条仍 live；
 *      已采纳的那条保留并标失效（不静默消失）。
 *   S6 收尾：删除汇总、无关场景不受影响。
 *
 * 运行：node scripts/verify-p8-scene-synthesis-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const CH_ERASURE_STATUS = 'gp:data:erasure-status';
const CH_EXECUTE_ERASURE = 'gp:data:execute-erasure';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    const prev = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => (opts.canceled
      ? { canceled: true, filePaths: [] }
      : { canceled: false, filePaths: [opts.filePath] });
    try {
      const handler = ipcMain._invokeHandlers.get(opts.channel);
      if (!handler) return { __missing: opts.channel };
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
    } finally {
      dialog.showOpenDialog = prev;
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled });
}

async function cmd(app, command, input, idempotencyKey) {
  const r = await invoke(app, CH_CMD, {
    command, scope: 'local', input,
    idempotencyKey: idempotencyKey || undefined,
  });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 400));
  return r;
}

async function cmdFails(app, command, input, expectCode, idempotencyKey) {
  const r = await invoke(app, CH_CMD, {
    command, scope: 'local', input,
    idempotencyKey: idempotencyKey || undefined,
  });
  const code = r && r.code;
  if (!(r && r.ok === false && code === expectCode)) {
    throw new Error(command + ' 应失败 ' + expectCode + '，实际: ' + JSON.stringify(r).slice(0, 400));
  }
  return r;
}

const TERMINAL_STATUS = new Set(['completed', 'stopped', 'cancelled', 'failed', 'termination_pending']);

async function awaitRunTerminal(app, runId, instanceId, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await cmd(app, 'AgentRunStatus', { run_id: runId, scene_instance_id: instanceId });
    if (res && res.ok === true && res.run) {
      last = res.run;
      if (TERMINAL_STATUS.has(res.run.status)) return last;
    }
    await sleep(300);
  }
  throw new Error('awaitRunTerminal 超时: ' + JSON.stringify(last && last.status));
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时: ' + label);
    await sleep(300);
  }
}

async function launch(tmp, name) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return { app, win, ud };
}

async function session(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}
const objects = (s) => ((s && s.projection && s.projection.objects) || []);

async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-' + path.basename(ud));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-' + path.basename(ud) + '.json');
  if (fs.existsSync(resultFile)) fs.rmSync(resultFile);
  const entry = path.join(ROOT, 'scripts', 'e2e-activation-entry.cjs');
  const app2 = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [entry, `--gp-user-data=${ud}`,
      `--growth-dir=${growthDir}`, `--staging-dir=${stagingDir}`,
      `--activation-id=${activationId}`, `--result-file=${resultFile}`],
  });
  for (let i = 0; i < 120 && !fs.existsSync(resultFile); i += 1) await sleep(500);
  try { await app2.close(); } catch { /* 入口自行 quit */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error) throw new Error('主进程激活失败: ' + out.error);
  if (out.status !== 'committed_restart_required') throw new Error('激活状态异常: ' + JSON.stringify(out));
}

const NOTES = [
  '# 数学建模复盘笔记', '',
  '## 灵敏度分析', '',
  '要求：数学建模的灵敏度分析要先固定其他变量，每次只调整一个因子。',
  '方法：对每个关键因子做扰动，记录结果变化并按影响排序。',
  '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总灵敏度排序。',
  '注意：灵敏度分析前必须确认基线模型已经通过检验。', '',
].join('\n');

async function seedKnowledge(app, win, tmp) {
  const notesFile = path.join(tmp, 'p8-notes.md');
  fs.writeFileSync(notesFile, NOTES, 'utf8');
  const kPrev = await invoke(app, 'gp:data:syllabus-preview', null, notesFile, false);
  if (!kPrev || kPrev.ok !== true || !kPrev.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(kPrev).slice(0, 200));
  const kPersist = await invoke(app, 'gp:data:syllabus-persist', { previewId: kPrev.previewId, sourceDigest: kPrev.sourceDigest });
  if (!kPersist || kPersist.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(kPersist).slice(0, 200));
  const docs = objects(await session(win)).filter((o) => o.type === 'document');
  const doc = docs.filter((d) => (d.title || '').includes('数学建模复盘笔记')).pop() || docs.pop() || null;
  if (!doc) throw new Error('资料库未找到播种文档');
  const kPreview = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  if (!kPreview || kPreview.ok !== true || !(kPreview.points || []).length) {
    throw new Error('knowledge-preview 失败: ' + JSON.stringify(kPreview).slice(0, 200));
  }
  const points = kPreview.points.slice(0, 3);
  const kuIds = [];
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id, source_digest: kPreview.source_digest, content: p.content,
      knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
    }, `p8-ku-propose-${i}`);
    const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, `p8-ku-confirm-${i}`);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) kuIds.push(ku.id);
  }
  if (!kuIds.length) throw new Error('知识单元播种失败');
  return { docId: doc.id, digest: kPreview.source_digest, kuIds };
}

function runInputFor(anchorKuId, selectedIds, tuples, instanceId, text, capabilityIds) {
  return {
    purpose: 'knowledge_review',
    anchor: { type: 'knowledge_unit', id: anchorKuId },
    selected_ids: selectedIds,
    expected_commitment: tuples.expected_commitment,
    expected_projection_commitment: tuples.expected_projection_commitment,
    expected_generation: tuples.expected_generation,
    expected_delivered_ids: tuples.expected_delivered_ids,
    task_directive: {
      request_text: text,
      capability_ids: capabilityIds || [],
      expected_output: 'deliberation_note',
    },
    scene_instance_id: instanceId,
    scene_preview_id: tuples.preview_id || null,
  };
}

async function previewTuples(app, anchorKuId, selectedIds, key, instanceId, capabilityIds) {
  const input = {
    purpose: 'knowledge_review',
    anchor: { type: 'knowledge_unit', id: anchorKuId },
    selected_ids: selectedIds,
  };
  if (instanceId) input.scene_instance_id = instanceId;
  if (capabilityIds && capabilityIds.length > 0) input.capability_ids = capabilityIds;
  const pv = await cmd(app, 'GetKnowledgeContextPackagePreview', input, key);
  const cp = pv.context_package;
  const requested = Array.from(new Set([cp.anchor.id, ...cp.selected_items.map((it) => it.object_id)]));
  return {
    expected_commitment: cp.selection_commitment,
    expected_projection_commitment: pv.agent_projection.projection_commitment,
    expected_generation: pv.generation,
    expected_delivered_ids: requested,
    scene_scope: pv.scene_scope || null,
    effective_selected_ids: pv.scene_scope && Array.isArray(pv.scene_scope.effective_selected_ids)
      ? pv.scene_scope.effective_selected_ids
      : null,
    preview_id: pv.scene_preview && pv.scene_preview.preview_id ? pv.scene_preview.preview_id : null,
    instance_revision: pv.scene_preview ? pv.scene_preview.instance_revision : null,
  };
}

/** 建一个已进入的长期场景实例，返回 instance。 */
async function makeActiveInstance(app, title, goalText, docId, digest, filterCap, key) {
  const now = new Date().toISOString();
  const created = (await cmd(app, 'SceneInstanceCreate', {
    title,
    purpose: 'knowledge_review',
    goal_text: goalText,
    material_authorizations: [{ document_id: docId, authorized_at: now, source_digest: digest }],
    capability_bindings: [{ capability_id: filterCap.capability_id, capability_version: filterCap.version, bound_at: now }],
    cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
  }, key + '-create')).instance;
  const entered = await cmd(app, 'SceneInstanceEnter', {
    instance_id: created.instance_id, base_revision: created.revision,
  }, key + '-enter');
  return entered.instance;
}

async function main() {
  console.log('\n── P8 跨场景多视角汇总真机端到端（六段）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p8-synthesis-e2e-'));
  let app = null;
  let win = null;
  try {
    const a = await launch(tmp, 'ud-p8-main');
    app = a.app;
    win = a.win;
    const seeded = await seedKnowledge(app, win, tmp);
    ok('S0 知识单元播种 ≥2（运行锚点与证据来源可用）', seeded.kuIds.length >= 2, 'ku=' + seeded.kuIds.length);

    const catalog = await cmd(app, 'SceneCapabilityCatalog', {});
    const filterCap = (catalog.capabilities || []).find((c) => c.capability_id === 'builtin.deterministic-filter');
    ok('S0 能力目录含内置确定性过滤（场景绑定需要）', !!filterCap && filterCap.status === 'active');

    /* ── S1 三个长期场景：A、B 真跑完成，C 一次都没跑 ── */
    const instA = await makeActiveInstance(app, '每周数学建模复盘', '每周回看一次建模练习，挑一个最值得改进的环节。',
      seeded.docId, seeded.digest, filterCap, 'p8-inst-a');
    const instB = await makeActiveInstance(app, '季度方法选择复盘', '季度级别回看方法选择：哪些假设一直没被检验。',
      seeded.docId, seeded.digest, filterCap, 'p8-inst-b');
    const instC = await makeActiveInstance(app, '从未运行过的场景', '这个场景还没跑过，用来验证部分完成如实呈现。',
      seeded.docId, seeded.digest, filterCap, 'p8-inst-c');
    ok('S1 三个实例都进入 active 且 ID 互不相同',
      instA.phase === 'active' && instB.phase === 'active' && instC.phase === 'active'
      && new Set([instA.instance_id, instB.instance_id, instC.instance_id]).size === 3);

    const tuplesA = await previewTuples(app, seeded.kuIds[0], seeded.kuIds, 'p8-preview-a', instA.instance_id);
    const runA = await cmd(app, 'AgentRunStart',
      runInputFor(seeded.kuIds[0], tuplesA.effective_selected_ids || seeded.kuIds, tuplesA, instA.instance_id, 'P8 场景 A 真运行'),
      'p8-s1-run-a');
    const finalA = await awaitRunTerminal(app, runA.run.run_id, instA.instance_id);
    ok('S1 场景 A 真运行完成，并留下候选（判断与证据的来源）',
      finalA.status === 'completed' && Array.isArray(finalA.candidates) && finalA.candidates.length >= 1,
      finalA.status + ' candidates=' + (finalA.candidates || []).length);

    const tuplesB = await previewTuples(app, seeded.kuIds[0], seeded.kuIds, 'p8-preview-b', instB.instance_id);
    const runB = await cmd(app, 'AgentRunStart',
      runInputFor(seeded.kuIds[0], tuplesB.effective_selected_ids || seeded.kuIds, tuplesB, instB.instance_id, 'P8 场景 B 真运行'),
      'p8-s1-run-b');
    const finalB = await awaitRunTerminal(app, runB.run.run_id, instB.instance_id);
    ok('S1 场景 B 真运行完成', finalB.status === 'completed', finalB.status);

    // 第二次运行：换绑验收需要「同场景的另一份真实结果」，不能拿别人的 run_id 冒充。
    const tuplesB2 = await previewTuples(app, seeded.kuIds[0], seeded.kuIds, 'p8-preview-b2', instB.instance_id);
    const runB2 = await cmd(app, 'AgentRunStart',
      runInputFor(seeded.kuIds[0], tuplesB2.effective_selected_ids || seeded.kuIds, tuplesB2, instB.instance_id, 'P8 场景 B 第二次运行'),
      'p8-s1-run-b2');
    const finalB2 = await awaitRunTerminal(app, runB2.run.run_id, instB.instance_id);
    ok('S1 场景 B 第二次运行完成（换绑对照）', finalB2.status === 'completed', finalB2.status);

    const summariesC = (await cmd(app, 'SceneInstanceGet', { instance_id: instC.instance_id })).run_summaries;
    ok('S1 场景 C 没有任何运行摘要（部分完成的对照）', summariesC.length === 0, 'C runs=' + summariesC.length);

    /* ── S2 建汇总并刷新：两个视角有内容，第三个如实 no_run ── */
    const QUESTION = '这两个场景对「先固定变量再扰动」的说法一致吗？';
    const created = await cmd(app, 'SceneSynthesisCreate', {
      question_text: QUESTION,
      instance_ids: [instA.instance_id, instB.instance_id, instC.instance_id],
    }, 'p8-s2-create');
    const synthesisId = created.synthesis.synthesis_id;
    ok('S2 汇总已建（revision=1，视角待刷新）',
      created.synthesis.revision === 1 && created.synthesis.views.length === 0
      && created.synthesis.instance_ids.length === 3, synthesisId);

    // 视角只认用户指定的运行：先为 A、B 各绑一次已完成的运行。
    const bindS2 = await cmd(app, 'SceneSynthesisBindRuns', {
      synthesis_id: synthesisId,
      base_revision: created.synthesis.revision,
      bindings: [
        { instance_id: instA.instance_id, run_id: runA.run.run_id },
        { instance_id: instB.instance_id, run_id: runB.run.run_id },
      ],
    }, 'p8-s2-bind');
    ok('S2 绑定两个场景的运行后落 run_bindings（C 未跑过，不绑）',
      bindS2.synthesis.run_bindings.length === 2
      && bindS2.synthesis.run_bindings.every((b) => !!b.run_id),
      JSON.stringify(bindS2.synthesis.run_bindings.map((b) => b.instance_id.slice(0, 4))));

    const refreshed = await cmd(app, 'SceneSynthesisRefresh', {
      synthesis_id: synthesisId,
      base_revision: bindS2.synthesis.revision,
    }, 'p8-s2-refresh');
    const views = refreshed.synthesis.views;
    // 版本推进：创建 1 → 绑定 2 → 刷新 3（每一步都算一次改动，界面据此判断草稿是否过期）。
    ok('S2 刷新后 revision 递增到 3，视角顺序与选定的场景一致',
      refreshed.synthesis.revision === bindS2.synthesis.revision + 1 && views.length === 3
      && views[0].instance_id === instA.instance_id && views[1].instance_id === instB.instance_id
      && views[2].instance_id === instC.instance_id);
    const viewA = views[0];
    const viewB = views[1];
    const viewC = views[2];
    ok('S2 跑过的两个视角带证据与判断（不是空壳）',
      viewA.evidence.length >= 1 && viewA.judgment.length >= 1
      && viewB.evidence.length >= 1 && viewB.judgment.length >= 1,
      JSON.stringify({ A: [viewA.evidence.length, viewA.judgment.length], B: [viewB.evidence.length, viewB.judgment.length] }));
    ok('S2 没跑过的第三个视角标 no_run 且证据为空（部分完成如实呈现）',
      viewC.unavailable_reason === 'no_run' && viewC.evidence.length === 0 && viewC.judgment.length === 0,
      String(viewC.unavailable_reason));
    ok('S2 视角限制里有送达条数与真实运行 ID（可回溯到那次运行）',
      typeof viewA.limitation.delivered_count === 'number' && !!viewA.run_id && viewA.run_status === 'completed',
      JSON.stringify({ delivered: viewA.limitation.delivered_count, run: viewA.run_id }));
    ok('S2 视角卡只存引用与截断摘要，不存知识正文（摘要长度受限）',
      viewA.judgment.every((j) => typeof j.summary_excerpt === 'string' && j.summary_excerpt.length <= 400)
      && viewA.evidence.every((e) => typeof e.object_id === 'string' && e.object_id.length === 36),
      'excerpt<=400, ref=uuid');

    /* ── S2b 同一组场景的第二个问题：旧运行不自动继承 ── */
    const otherCreated = await cmd(app, 'SceneSynthesisCreate', {
      question_text: '换一个完全无关的问题：这些练习里哪一步最该被删掉？',
      instance_ids: [instA.instance_id, instB.instance_id],
    }, 'p8-s2b-create');
    const otherId = otherCreated.synthesis.synthesis_id;
    const otherRefresh = await cmd(app, 'SceneSynthesisRefresh', {
      synthesis_id: otherId,
      base_revision: otherCreated.synthesis.revision,
    }, 'p8-s2b-refresh');
    ok('S2b 第二个问题刷新后两个视角都是 run_unbound（不自动带上一份的运行）',
      otherRefresh.synthesis.views.length === 2
      && otherRefresh.synthesis.views.every((v) => v.unavailable_reason === 'run_unbound')
      && otherRefresh.synthesis.views.every((v) => v.evidence.length === 0),
      JSON.stringify(otherRefresh.synthesis.views.map((v) => v.unavailable_reason)));
    ok('S2b 第二个问题的 run_bindings 为空（绑定是按问题存的，不共享）',
      otherRefresh.synthesis.run_bindings.length === 0);
    await cmd(app, 'SceneSynthesisDelete', { synthesis_id: otherId }, 'p8-s2b-delete');

    /* ── S3 选择性采纳：A 的一条证据 + B 的一条判断 ── */
    const refEvidence = { view_id: viewA.view_id, kind: 'evidence', ref_id: viewA.evidence[0].object_id };
    const refJudgment = { view_id: viewB.view_id, kind: 'judgment', ref_id: viewB.judgment[0].candidate_id };
    const adopted1 = await cmd(app, 'SceneSynthesisAdopt', {
      synthesis_id: synthesisId,
      adopted_refs: [refEvidence, refJudgment],
      adoption_note: '先采 A 的材料与 B 的说法，C 还没跑所以先不采。',
      base_revision: refreshed.synthesis.revision,
    }, 'p8-s3-adopt');
    ok('S3 采纳两条后回执给出各自活体状态（都应是 live）',
      adopted1.adopted.length === 2 && adopted1.adopted.every((r) => r.state === 'live'),
      JSON.stringify(adopted1.adopted.map((r) => r.state)));
    // 版本号是相对的：S2 建 1 → 绑定 2 → 刷新 3 → 采纳 4。
    ok('S3 采纳备注落盘，revision 前进',
      adopted1.synthesis.adoption_note.includes('C 还没跑')
      && adopted1.synthesis.revision === refreshed.synthesis.revision + 1,
      'rev=' + adopted1.synthesis.revision);

    const emptyAdopt = await cmd(app, 'SceneSynthesisAdopt', {
      synthesis_id: synthesisId, adopted_refs: [], adoption_note: '',
      base_revision: adopted1.synthesis.revision,
    }, 'p8-s3-adopt-clear');
    ok('S3 采纳整批覆盖：传空即清空（不是追加）', emptyAdopt.adopted.length === 0);
    const readopt = await cmd(app, 'SceneSynthesisAdopt', {
      synthesis_id: synthesisId,
      adopted_refs: [refEvidence, refJudgment],
      adoption_note: '先采 A 的材料与 B 的说法，C 还没跑所以先不采。',
      base_revision: emptyAdopt.synthesis.revision,
    }, 'p8-s3-readopt');
    ok('S3 重新采纳两条（供后续擦除反例使用）', readopt.adopted.length === 2);

    const badRef = await cmdFails(app, 'SceneSynthesisAdopt', {
      synthesis_id: synthesisId,
      adopted_refs: [{ view_id: viewA.view_id, kind: 'evidence', ref_id: '11111111-2222-4333-8444-555555555555' }],
      base_revision: readopt.synthesis.revision,
    }, 'ERR_SYNTHESIS_REF_NOT_IN_VIEW', 'p8-s3-bad-ref');
    ok('S3 反例：采纳一个不在该视角里的引用 → ERR_SYNTHESIS_REF_NOT_IN_VIEW',
      /不在/.test(String(badRef.message || '')), String(badRef.message || '').slice(0, 60));

    // 旧版本提交：界面停在旧 revision 时不能把新结果覆盖掉（复验退回第二条）。
    const stale = await cmdFails(app, 'SceneSynthesisAdopt', {
      synthesis_id: synthesisId,
      adopted_refs: [refEvidence],
      base_revision: refreshed.synthesis.revision,
    }, 'ERR_SYNTHESIS_REVISION_CONFLICT', 'p8-s3-stale-adopt');
    ok('S3b 用过期版本采纳 → ERR_SYNTHESIS_REVISION_CONFLICT（不静默覆盖）',
      /过期|版本/.test(String(stale.message || '')), String(stale.message || '').slice(0, 60));
    const afterStale = await cmd(app, 'SceneSynthesisGet', { synthesis_id: synthesisId });
    ok('S3b 被拒的过期提交没有改动最新采纳与备注（仍是 2 条 + 原文）',
      afterStale.synthesis.adopted_refs.length === 2
      && afterStale.synthesis.adoption_note.includes('C 还没跑'),
      JSON.stringify({ adopted: afterStale.synthesis.adopted_refs.length }));

    /* ── S4c 解绑与换绑：旧视角立即停止参与（复验退回第二项） ── */
    const beforeUnbind = await cmd(app, 'SceneSynthesisGet', { synthesis_id: synthesisId });
    const viewBId = beforeUnbind.synthesis.views[1].view_id;
    const oldBEvidence = beforeUnbind.synthesis.views[1].evidence[0];
    const oldBJudgment = beforeUnbind.synthesis.views[1].judgment[0];
    ok('S4c 前置：B 视角此刻确实带内容（解绑前有东西可停用）',
      !!oldBEvidence && !!oldBJudgment && beforeUnbind.synthesis.views[1].unavailable_reason === null,
      JSON.stringify({ ev: !!oldBEvidence, jd: !!oldBJudgment }));

    const unboundB = await cmd(app, 'SceneSynthesisBindRuns', {
      synthesis_id: synthesisId,
      base_revision: beforeUnbind.synthesis.revision,
      bindings: [{ instance_id: instA.instance_id, run_id: runA.run.run_id }],
    }, 'p8-s4c-unbind');
    ok('S4c 解绑后 run_bindings 只剩 A',
      unboundB.synthesis.run_bindings.length === 1
      && unboundB.synthesis.run_bindings[0].instance_id === instA.instance_id,
      JSON.stringify(unboundB.synthesis.run_bindings.map((b) => b.instance_id)));

    const readUnbound = await cmd(app, 'SceneSynthesisGet', { synthesis_id: synthesisId });
    const unboundViewB = readUnbound.synthesis.views[1];
    ok('S4c 解绑后直接读：B 立即 run_unbound（不等刷新）',
      unboundViewB.unavailable_reason === 'run_unbound', String(unboundViewB.unavailable_reason));
    ok('S4c 解绑后 B 不再带 run_id、证据与判断（旧视角停止参与）',
      unboundViewB.run_id === null && unboundViewB.evidence.length === 0 && unboundViewB.judgment.length === 0,
      JSON.stringify({ run: unboundViewB.run_id, ev: unboundViewB.evidence.length, jd: unboundViewB.judgment.length }));
    ok('S4c 解绑不影响 A（仍在用的绑定照常带内容）',
      readUnbound.synthesis.views[0].unavailable_reason === null
      && readUnbound.synthesis.views[0].evidence.length > 0);

    const adoptUnbound = await cmdFails(app, 'SceneSynthesisAdopt', {
      synthesis_id: synthesisId,
      adopted_refs: [{ view_id: viewBId, kind: 'evidence', ref_id: oldBEvidence.object_id }],
      base_revision: readUnbound.synthesis.revision,
    }, 'ERR_SYNTHESIS_REF_UNAVAILABLE', 'p8-s4c-adopt-unbound');
    ok('S4c 反例：解绑后再采纳旧视角的条目 → ERR_SYNTHESIS_REF_UNAVAILABLE',
      /绑定|不可用|不属于/.test(String(adoptUnbound.message || '')), String(adoptUnbound.message || '').slice(0, 60));

    const refreshUnbound = await cmd(app, 'SceneSynthesisRefresh', {
      synthesis_id: synthesisId,
      base_revision: readUnbound.synthesis.revision,
    }, 'p8-s4c-refresh');
    ok('S4c 解绑后刷新：B 仍是 run_unbound 且不带内容（刷新不把旧快照写回来）',
      refreshUnbound.synthesis.views[1].unavailable_reason === 'run_unbound'
      && refreshUnbound.synthesis.views[1].evidence.length === 0,
      JSON.stringify({ r: refreshUnbound.synthesis.views[1].unavailable_reason, ev: refreshUnbound.synthesis.views[1].evidence.length }));
    ok('S4c 解绑后刷新：A 仍正常带内容',
      refreshUnbound.synthesis.views[0].evidence.length > 0);

    const rebound = await cmd(app, 'SceneSynthesisBindRuns', {
      synthesis_id: synthesisId,
      base_revision: refreshUnbound.synthesis.revision,
      bindings: [
        { instance_id: instA.instance_id, run_id: runA.run.run_id },
        { instance_id: instB.instance_id, run_id: runB.run.run_id },
      ],
    }, 'p8-s4c-rebind');
    const readRebound = await cmd(app, 'SceneSynthesisGet', { synthesis_id: synthesisId });
    ok('S4c 重绑回同一次运行 → 旧快照正常读回（解绑没有抹掉盘上数据）',
      readRebound.synthesis.views[1].unavailable_reason === null
      && readRebound.synthesis.views[1].run_id === runB.run.run_id
      && readRebound.synthesis.views[1].evidence.length > 0,
      JSON.stringify({
        r: readRebound.synthesis.views[1].unavailable_reason,
        run: readRebound.synthesis.views[1].run_id,
        ev: readRebound.synthesis.views[1].evidence.length,
      }));

    // 换绑往返（换到 runB2 → 刷新 → 绑回 runB1 → 刷新）按用户 m30618 要求放到
    // 冷重启之后的 S4d 验收。此处冷重启前不再给 runB2 建快照——否则 Broker 内存
    // 还在时 runB2 会有内容并进归档，冷重启后的「run2 无可重建内容」前提就不成立。

    const refreshStale = await cmdFails(app, 'SceneSynthesisRefresh', {
      synthesis_id: synthesisId,
      base_revision: 1,
    }, 'ERR_SYNTHESIS_REVISION_CONFLICT', 'p8-s4c-refresh-stale');
    ok('S4c 反例：刷新用过期版本 → ERR_SYNTHESIS_REVISION_CONFLICT',
      /过期|版本/.test(String(refreshStale.message || '')), String(refreshStale.message || '').slice(0, 60));


    /* ── S4 冷重启读回 ── */
    await app.close();
    app = null;
    win = null;
    const a2 = await launch(tmp, 'ud-p8-main');
    app = a2.app;
    win = a2.win;
    const afterRestart = await cmd(app, 'SceneSynthesisGet', { synthesis_id: synthesisId });
    ok('S4 冷重启后汇总仍按原 ID 读回（问题、三个场景、采纳两条都在）',
      afterRestart.synthesis.synthesis_id === synthesisId
      && afterRestart.synthesis.question_text === QUESTION
      && afterRestart.synthesis.instance_ids.length === 3
      && afterRestart.synthesis.adopted_refs.length === 2,
      JSON.stringify({ q: afterRestart.synthesis.question_text.slice(0, 12), adopted: afterRestart.synthesis.adopted_refs.length }));
    ok('S4 冷重启后视角卡快照仍在（证据与判断不是从摘要计数里编出来的）',
      afterRestart.synthesis.views[0].evidence.length >= 1
      && afterRestart.synthesis.views[0].judgment.length >= 1
      && afterRestart.synthesis.views[2].unavailable_reason === 'no_run');
    const listAfter = await cmd(app, 'SceneSynthesisList', {});
    const row = (listAfter.syntheses || []).find((s) => s.synthesis_id === synthesisId);
    // view_count 是「可用视角数」（排除 no_run 的），instance_count 才是选了几个场景。
    // C 没跑过，所以 3 个场景里只有 2 个可用视角——这正是部分完成的如实计数。
    ok('S4 列表投影分别给场景数与可用视角数（部分完成如实计数），且不含视角正文',
      !!row && row.instance_count === 3 && row.view_count === 2 && row.adopted_count === 2
      && !('views' in row),
      JSON.stringify(row && { instances: row.instance_count, views: row.view_count, adopted: row.adopted_count }));

    // 重启后刷新：已落盘的视角快照要保住，不能因为内存里的候选没了就清空。
    const afterRestartRefresh = await cmd(app, 'SceneSynthesisRefresh', {
      synthesis_id: synthesisId,
      base_revision: afterRestart.synthesis.revision,
    }, 'p8-s4b-refresh');
    const rrViews = afterRestartRefresh.synthesis.views;
    ok('S4b 重启后刷新仍保住已落盘视角（证据与判断不是空的）',
      rrViews[0].evidence.length >= 1 && rrViews[0].judgment.length >= 1
      && rrViews[1].evidence.length >= 1 && rrViews[1].judgment.length >= 1,
      JSON.stringify({ A: [rrViews[0].evidence.length, rrViews[0].judgment.length], B: [rrViews[1].evidence.length, rrViews[1].judgment.length] }));
    ok('S4b 重启后刷新仍认得原运行（run_id 未被清空）',
      !!rrViews[0].run_id && !!rrViews[1].run_id && rrViews[0].run_status === 'completed',
      String(rrViews[0].run_id || '').slice(0, 12));
    ok('S4b 重启后刷新不改采纳（采纳是用户判断）',
      afterRestartRefresh.synthesis.adopted_refs.length === 2);
    ok('S4b 重启后刷新 C 仍 no_run（没跑过的场景不会被编出内容）',
      rrViews[2].unavailable_reason === 'no_run' && rrViews[2].evidence.length === 0);

    /* ── S4d 冷重启后换绑往返：旧运行快照按 {实例,运行} 归档，绑回恢复
          （第四轮收口：必须在冷重启之后验，Broker 内存已空，不能再靠候选重建） ── */
    const beforeTrip = await cmd(app, 'SceneSynthesisGet', { synthesis_id: synthesisId });
    const tripViewB = beforeTrip.synthesis.views[1];
    const tripJudgment = tripViewB.judgment[0];
    ok('S4d 前置：B 绑第一次运行，带证据与判断，采纳判断 live',
      tripViewB.run_id === runB.run.run_id
      && tripViewB.evidence.length >= 1 && tripViewB.judgment.length >= 1
      && beforeTrip.adopted.some((r) => r.kind === 'judgment' && r.state === 'live'),
      JSON.stringify({ ev: tripViewB.evidence.length, jd: tripViewB.judgment.length }));

    // 换绑到第二次运行；冷重启后 Broker 内存已空，buildView 给 runB2 空内容。
    const tripSwap = await cmd(app, 'SceneSynthesisBindRuns', {
      synthesis_id: synthesisId,
      base_revision: beforeTrip.synthesis.revision,
      bindings: [
        { instance_id: instA.instance_id, run_id: runA.run.run_id },
        { instance_id: instB.instance_id, run_id: runB2.run.run_id },
      ],
    }, 'p8-s4d-swap');
    const tripRefresh2 = await cmd(app, 'SceneSynthesisRefresh', {
      synthesis_id: synthesisId, base_revision: tripSwap.synthesis.revision,
    }, 'p8-s4d-refresh-run2');
    ok('S4d 冷重启后换到 run2 刷新：B 如实空（没有可重建内容，不偷用旧运行快照）',
      tripRefresh2.synthesis.views[1].run_id === runB2.run.run_id
      && tripRefresh2.synthesis.views[1].evidence.length === 0
      && tripRefresh2.synthesis.views[1].judgment.length === 0,
      JSON.stringify({ run: tripRefresh2.synthesis.views[1].run_id, ev: tripRefresh2.synthesis.views[1].evidence.length }));
    ok('S4d 换绑期间采纳判断按当前绑定失效（记录还在，不是被抹掉）',
      tripRefresh2.adopted.some((r) => r.kind === 'judgment'
        && r.ref_id === tripJudgment.candidate_id && r.state === 'invalid'),
      JSON.stringify(tripRefresh2.adopted.map((r) => r.kind + ':' + r.state)));

    // 绑回第一次运行，再次以空入参刷新（冷重启后往返的核心路径）。
    const tripRebind = await cmd(app, 'SceneSynthesisBindRuns', {
      synthesis_id: synthesisId,
      base_revision: tripRefresh2.synthesis.revision,
      bindings: [
        { instance_id: instA.instance_id, run_id: runA.run.run_id },
        { instance_id: instB.instance_id, run_id: runB.run.run_id },
      ],
    }, 'p8-s4d-rebind');
    const tripRestored = await cmd(app, 'SceneSynthesisRefresh', {
      synthesis_id: synthesisId, base_revision: tripRebind.synthesis.revision,
    }, 'p8-s4d-refresh-run1');
    const restoredB = tripRestored.synthesis.views[1];
    ok('S4d 冷重启后绑回 run1 刷新：B 从归档恢复原证据与判断（不是从 Broker 重建）',
      restoredB.run_id === runB.run.run_id
      && restoredB.evidence.length === tripViewB.evidence.length
      && restoredB.judgment.length === tripViewB.judgment.length,
      JSON.stringify({ ev: restoredB.evidence.length, jd: restoredB.judgment.length }));
    ok('S4d 恢复后 view_id 不变（采纳引用仍对得上）',
      restoredB.view_id === tripViewB.view_id);
    ok('S4d 恢复后采纳判断重新 live（状态按当前来源恢复）',
      tripRestored.adopted.some((r) => r.kind === 'judgment'
        && r.ref_id === tripJudgment.candidate_id && r.state === 'live'),
      JSON.stringify(tripRestored.adopted.map((r) => r.kind + ':' + r.state)));

    /* ── S5 擦除一条证据来源：该条失效、另一条仍可用、已采纳的保留并标失效 ── */
    const targetObjectId = refEvidence.ref_id;
    ok('S5 前置：待擦对象是一条知识单元（证据来源）',
      afterRestart.synthesis.views[0].evidence.some((e) => e.object_id === targetObjectId && e.object_type === 'knowledge_unit'),
      targetObjectId);

    // 擦除门要求 triple 权威库：先关进程 → 主进程激活入口 → 再冷启动。
    await app.close();
    app = null;
    win = null;
    await promoteToTripleInMain(a2.ud, tmp);
    const a3 = await launch(tmp, 'ud-p8-main');
    app = a3.app;
    win = a3.win;

    const reg = await cmd(app, 'RequestErasure', {
      subject_ref: 'knowledge_unit:' + targetObjectId,
      scope_kind: 'single_object',
      target_kinds: ['growth_object', 'content_body'],
      hard_delete: false,
      reason: 'P8 S5：擦除一条证据来源，验证汇总如实失效',
    }, 'p8-s5-erase');
    const reqObj = (reg.objects || []).find((o) => o.type === 'erasure_request');
    if (!reqObj) throw new Error('S5 擦除请求登记失败: ' + JSON.stringify(reg).slice(0, 300));
    const exec = await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    if (!exec || exec.ok !== true) throw new Error('S5 擦除受理失败: ' + JSON.stringify(exec).slice(0, 300));
    await waitFor(async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, reqObj.id);
      const rq = st && st.request;
      return rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle';
    }, 90000, 'S5 擦除收敛');

    const afterErase = await cmd(app, 'SceneSynthesisGet', { synthesis_id: synthesisId });
    const erasedView = afterErase.synthesis.views[0];
    const hit = erasedView.evidence.find((e) => e.object_id === targetObjectId);
    ok('S5 被擦来源的那条证据留在原位、转 invalid 并给原因',
      !!hit && hit.state === 'invalid' && hit.invalid_reason === 'object_removed',
      JSON.stringify(hit && { state: hit.state, reason: hit.invalid_reason }));
    ok('S5 被擦条目的标题已清空（文本不残留在汇总文件里）', !!hit && hit.title === '');
    const stillLive = afterErase.synthesis.views[0].evidence.filter((e) => e.state === 'live');
    ok('S5 同一视角里其它证据仍 live（擦一条不等于整份失效）',
      stillLive.length >= 1, 'live=' + stillLive.length);
    const adoptedAfter = afterErase.adopted;
    const adoptedHit = adoptedAfter.find((r) => r.kind === 'evidence' && r.ref_id === targetObjectId);
    ok('S5 已采纳的失效条目保留并标失效（不静默消失）',
      !!adoptedHit && adoptedHit.state === 'invalid' && adoptedHit.invalid_reason === 'object_removed',
      JSON.stringify(adoptedHit && { state: adoptedHit.state, reason: adoptedHit.invalid_reason }));
    ok('S5 另一条已采纳的判断仍 live（未被连带标记）',
      adoptedAfter.some((r) => r.kind === 'judgment' && r.state === 'live'),
      JSON.stringify(adoptedAfter.map((r) => r.kind + ':' + r.state)));
    ok('S5 视角卡里那条判断的摘要没被无差别清空（只清命中来源的文本）',
      erasedView.judgment.every((j) => typeof j.summary_excerpt === 'string'));

    const reAdopt = await cmdFails(app, 'SceneSynthesisAdopt', {
      synthesis_id: synthesisId,
      adopted_refs: [{ view_id: viewA.view_id, kind: 'evidence', ref_id: targetObjectId }],
      base_revision: afterErase.synthesis.revision,
    }, 'ERR_SYNTHESIS_REF_UNAVAILABLE', 'p8-s5-readopt-invalid');
    ok('S5 反例：再想采纳这条已失效的证据 → ERR_SYNTHESIS_REF_UNAVAILABLE',
      /不可用|失效/.test(String(reAdopt.message || '')), String(reAdopt.message || '').slice(0, 60));

    const refreshed2 = await cmd(app, 'SceneSynthesisRefresh', {
      synthesis_id: synthesisId,
      base_revision: afterErase.synthesis.revision,
    }, 'p8-s5-refresh');
    const keptAdopted = refreshed2.synthesis.adopted_refs.length;
    ok('S5 刷新不替用户清掉采纳集合（刷新不清采纳）',
      keptAdopted === 2, 'adopted=' + keptAdopted);
    ok('S5 刷新后视角顺序仍按实例，C 仍 no_run（场景本身没变）',
      refreshed2.synthesis.views[2].unavailable_reason === 'no_run');
    const refreshedHit = refreshed2.synthesis.views[0].evidence.find((e) => e.object_id === targetObjectId);
    ok('S5 刷新后已擦条目仍 invalid 且标题仍为空（刷新不把失效痕迹抹掉）',
      !!refreshedHit && refreshedHit.state === 'invalid' && refreshedHit.title === '',
      JSON.stringify(refreshedHit && { state: refreshedHit.state }));
    ok('S5 刷新后同视角另一条证据仍 live（有效内容没被连带清掉）',
      refreshed2.synthesis.views[0].evidence.some((e) => e.state === 'live'));

    /* ── S6 收尾：删除汇总、无关场景不受影响 ── */
    const del = await cmd(app, 'SceneSynthesisDelete', { synthesis_id: synthesisId }, 'p8-s6-delete');
    ok('S6 删除汇总成功', del.ok === true);
    await cmdFails(app, 'SceneSynthesisGet', { synthesis_id: synthesisId }, 'ERR_SYNTHESIS_NOT_FOUND', 'p8-s6-get-gone');
    ok('S6 删除后 Get → ERR_SYNTHESIS_NOT_FOUND', true);
    const scenesAfter = await cmd(app, 'SceneInstanceList', {});
    ok('S6 删除汇总不影响场景实例（汇总只是并列视图，不改场景）',
      (scenesAfter.instances || []).length >= 3, 'instances=' + (scenesAfter.instances || []).length);

    await app.close();
    app = null;
    win = null;
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\nVERIFY_P8_SCENE_SYNTHESIS_PASS (' + pass + ' assertions)');
  } catch (e) {
    console.error('VERIFY_P8_SCENE_SYNTHESIS_FAIL:', e && e.stack ? e.stack : e);
    if (app) { try { await app.close(); } catch { /* 已退出 */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清理失败不掩盖主错误 */ }
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('VERIFY_P8_SCENE_SYNTHESIS_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
