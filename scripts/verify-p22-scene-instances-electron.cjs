'use strict';
/**
 * P2-2「长期场景实例 + 运行观察面」真机端到端（Electron + 隔离 profile，零仓库写入）。
 *
 * 开工卡 m10595（P3、P6，接缝 P11/P12）六场景：
 *   S1 自建实例与重启：两个实例分别保存不同目标/资料/能力配置；冷重启按原 ID 读回；
 *      改一个另一个不变（同档同写者，但每实例独立 revision 与内容）。
 *   S2 暂停·重开·关闭：暂停阻止新运行；重开后可运行；关闭清空资料授权与目标正文，
 *      保留能力绑定与成果引用；正式行动/复盘计数不受场景操作影响。
 *   S3 权限负例：实例 A 的资料授权不进入实例 B（两份授权集互不串用）；资料已不可读
 *      或能力版本漂移 → 进入被拒且给实际原因；运行前复核同样拦住已漂移的实例。
 *   S4 真运行与取消：真跑一次确定性运行，进度与归属只落所属实例；另一实例的运行历史
 *      不含它；原入口取消 → 真实终态 cancelled，迟到结果不改写。
 *   S5 运行历史与重启：已完成/已取消可查（含回执可查标记）；进程异常退出留下的
 *      running 摘要冷重启后按 interrupted 展示（不恢复旧票据）。
 *   S6 收敛与回归：擦除实例授权的一份资料 → 该实例连同其运行摘要一并收敛，
 *      无关对照实例不受影响；冷重启后仍不可读。
 *
 * 运行：node scripts/verify-w5-scene-instances-electron.cjs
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
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 300));
  return r;
}

async function cmdFails(app, command, input, expectCode, idempotencyKey) {
  const r = await invoke(app, CH_CMD, {
    command, scope: 'local', input,
    idempotencyKey: idempotencyKey || undefined,
  });
  const code = r && r.code;
  if (!(r && r.ok === false && code === expectCode)) {
    throw new Error(command + ' 应失败 ' + expectCode + '，实际: ' + JSON.stringify(r).slice(0, 300));
  }
  return r;
}

const TERMINAL_STATUS = new Set(['completed', 'stopped', 'cancelled', 'failed', 'termination_pending']);

/**
 * 二次收口（第 1 项）：场景运行的读取必须声明实例身份，主进程按登记归属核验。
 * 因此轮询也必须带 scene_instance_id——省略即被拒（这正是反例要证明的行为）。
 */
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

async function runsTotal(app) {
  const st = (await cmd(app, 'AgentRunStatus', {})).broker || {};
  return Number(st.runs_total || 0);
}

async function launch(tmp, name, extraEnv) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod', ...(extraEnv || {}) },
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

function readSceneStore(ud) {
  const f = path.join(ud, 'growth-data', 'scene-instances.json');
  if (!fs.existsSync(f)) return { present: false, instances: [], run_summaries: [] };
  const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
  return {
    present: true,
    instances: parsed.instances || [],
    run_summaries: parsed.run_summaries || [],
    envelope: parsed,
  };
}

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

/** 播种文档 + 知识单元，返回 { docId, digest, kuIds }。 */
async function seedKnowledge(app, win, tmp) {
  const notesFile = path.join(tmp, 'p22-notes.md');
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
    }, `p22-ku-propose-${i}`);
    const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, `p22-ku-confirm-${i}`);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) kuIds.push(ku.id);
  }
  if (!kuIds.length) throw new Error('知识单元播种失败');
  return { docId: doc.id, digest: kPreview.source_digest, kuIds };
}

/** 由预览四元组 + 实例 ID 组装启动输入（deliberation_note：不需要确认单，只走场景归属）。 */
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
    // 四次收口：场景运行必须带主进程签发的预览依据（一次只能用一次）。
    scene_preview_id: tuples.preview_id || null,
  };
}

/**
 * 二次收口（第 2 项）：预览与启动共用同一套授权校验/过滤/投影口径。
 * 带实例身份与请求能力时，主进程按实例授权校验出处、真执行绑定过滤器，
 * 并把过滤后的实际送达集合作为承诺口径；启动必须原样使用这份集合。
 */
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
    filtered_out: pv.scene_scope && Array.isArray(pv.scene_scope.filtered_out)
      ? pv.scene_scope.filtered_out
      : [],
    // 四次收口：预览依据 id（启动必须带，且只能带本实例/本窗口/本次范围那一张）。
    preview_id: pv.scene_preview && pv.scene_preview.preview_id ? pv.scene_preview.preview_id : null,
    preview_expires_at: pv.scene_preview ? pv.scene_preview.expires_at : null,
    instance_revision: pv.scene_preview ? pv.scene_preview.instance_revision : null,
  };
}

async function main() {
  console.log('\n── P2-2 长期场景实例 + 运行观察面真机端到端（六场景）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p22-scene-e2e-'));
  let app = null;
  let win = null;
  try {
    /* ══════════ Profile A：S1–S5 ══════════ */
    const a = await launch(tmp, 'ud-p22-main');
    app = a.app;
    win = a.win;
    const seeded = await seedKnowledge(app, win, tmp);
    const kuIds = seeded.kuIds;
    ok('S0 知识单元播种 ≥1（运行锚点可用）', kuIds.length >= 1, 'ku=' + kuIds.length);

    const catalog = await cmd(app, 'SceneCapabilityCatalog', {});
    const filterCap = (catalog.capabilities || []).find((c) => c.capability_id === 'builtin.deterministic-filter');
    ok('S0 能力目录可读，含内置确定性过滤（P11 接缝：从场景看可用能力与版本）',
      !!filterCap && typeof filterCap.version === 'string' && filterCap.status === 'active',
      filterCap && filterCap.capability_id + '@' + filterCap.version);

    /* ── S1 自建实例与重启：两个实例，不同目标/资料/能力配置 ── */
    const now = new Date().toISOString();
    const instA = (await cmd(app, 'SceneInstanceCreate', {
      title: '每周数学建模复盘',
      purpose: 'knowledge_review',
      goal_text: '每周回看一次建模练习，找出最值得改进的一个环节。',
      material_authorizations: [{ document_id: seeded.docId, authorized_at: now, source_digest: seeded.digest }],
      capability_bindings: [{ capability_id: filterCap.capability_id, capability_version: filterCap.version, bound_at: now }],
      cadence: { enabled: true, kind: 'weekly', weekday: 3, note: '' },
    }, 'p22-inst-a')).instance;
    const instB = (await cmd(app, 'SceneInstanceCreate', {
      title: '季度建模方法复盘',
      purpose: 'knowledge_review',
      goal_text: '季度级别回看方法选择：哪些假设一直没被检验。',
      material_authorizations: [],
      capability_bindings: [],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p22-inst-b')).instance;
    ok('S1 两个实例各有稳定 ID 且互不相同',
      /^[0-9a-f-]{36}$/.test(instA.instance_id) && /^[0-9a-f-]{36}$/.test(instB.instance_id)
      && instA.instance_id !== instB.instance_id);
    ok('S1 实例 A 保存了资料授权/能力版本/周期，实例 B 各自独立',
      instA.material_authorizations.length === 1 && instA.capability_bindings.length === 1
      && instA.cadence.kind === 'weekly' && instA.cadence.weekday === 3
      && instB.material_authorizations.length === 0 && instB.capability_bindings.length === 0
      && instB.cadence.enabled === false,
      JSON.stringify({ A: instA.cadence, B: instB.cadence }));
    ok('S1 实例不含 expires_at（长期对象，无 TTL）',
      !('expires_at' in instA) && !('expires_at' in instB));

    const updA = await cmd(app, 'SceneInstanceUpdate', {
      instance_id: instA.instance_id, base_revision: instA.revision,
      goal_text: '每周回看一次建模练习，只挑一个最值得改进的环节，写清下一步。',
      detail: 'S1 编辑目标',
    }, 'p22-inst-a-edit');
    ok('S1 改 A 的目标：A revision 前进，B 原封不动',
      updA.instance.revision === instA.revision + 1
      && updA.instance.goal_text.includes('只挑一个最值得改进的环节')
      && ((await cmd(app, 'SceneInstanceGet', { instance_id: instB.instance_id })).instance).revision === instB.revision);

    /* ── S2 暂停·重开·关闭 ── */
    const enteredA = await cmd(app, 'SceneInstanceEnter', {
      instance_id: instA.instance_id, base_revision: updA.instance.revision,
    }, 'p22-inst-a-enter');
    ok('S2 进入 A：相位 active、entry_count=1、返回运行前复核结论',
      enteredA.instance.phase === 'active' && enteredA.instance.entry_count === 1
      && enteredA.scope_check.capabilities.length === 1 && enteredA.scope_check.materials.length === 1,
      JSON.stringify(enteredA.scope_check));

    const tuplesA = await previewTuples(app, kuIds[0], kuIds, 'p22-preview-a');
    const runsBeforePause = await runsTotal(app);
    const pausedA = await cmd(app, 'SceneInstancePause', {
      instance_id: instA.instance_id, base_revision: enteredA.instance.revision, reason: 'S2 暂停',
    }, 'p22-inst-a-pause');
    ok('S2 暂停：相位 paused', pausedA.instance.phase === 'paused');
    await cmdFails(app, 'AgentRunStart', runInputFor(kuIds[0], kuIds, tuplesA, instA.instance_id, 'S2 暂停期启动'),
      'ERR_SCENE_INSTANCE_PHASE', 'p22-s2-run-paused');
    ok('S2 暂停期间启动被拒（ERR_SCENE_INSTANCE_PHASE），且没有创建运行',
      (await runsTotal(app)) === runsBeforePause,
      JSON.stringify({ before: runsBeforePause, after: await runsTotal(app) }));

    const resumedA = await cmd(app, 'SceneInstanceResume', {
      instance_id: instA.instance_id, base_revision: pausedA.instance.revision,
    }, 'p22-inst-a-resume');
    ok('S2 重开：相位 active，entry_count 不变（重开不等于重新进入）',
      resumedA.instance.phase === 'active' && resumedA.instance.entry_count === 1);

    // 重开之后「重新核验」：把绑定版本改成漂移值，运行前复核必须拦住。
    const storeA = readSceneStore(a.ud);
    const rowA = storeA.instances.find((x) => x.instance_id === instA.instance_id);
    if (!rowA) throw new Error('S2 前置失败：实例 A 未落盘');
    rowA.capability_bindings = rowA.capability_bindings.map((b) => ({ ...b, capability_version: '0.0.1-drifted' }));
    fs.writeFileSync(path.join(a.ud, 'growth-data', 'scene-instances.json'), JSON.stringify(storeA.envelope, null, 2), 'utf8');
    const runsBeforeDrift = await runsTotal(app);
    const driftErr = await cmdFails(app, 'AgentRunStart', runInputFor(kuIds[0], kuIds, tuplesA, instA.instance_id, 'S2 版本漂移启动'),
      'ERR_SCENE_CAPABILITY_VERSION_DRIFT', 'p22-s2-run-drift');
    ok('S2 版本漂移：运行前复核拦住启动（给实际原因，模型调用为零）',
      /0\.0\.1-drifted/.test(String(driftErr.message || '')) && (await runsTotal(app)) === runsBeforeDrift,
      String(driftErr.message || '').slice(0, 80));
    // 还原正确版本，供后续真运行使用
    rowA.capability_bindings = rowA.capability_bindings.map((b) => ({ ...b, capability_version: filterCap.version }));
    fs.writeFileSync(path.join(a.ud, 'growth-data', 'scene-instances.json'), JSON.stringify(storeA.envelope, null, 2), 'utf8');

    const objectsBefore = objects(await session(win)).length;
    const closedB = await cmd(app, 'SceneInstanceClose', {
      instance_id: instB.instance_id, base_revision: instB.revision, reason: 'S2 关闭空实例',
    }, 'p22-inst-b-close');
    ok('S2 关闭：相位 closed，closed_at/close_reason 落盘，能力绑定与标题保留',
      closedB.instance.phase === 'closed' && !!closedB.instance.closed_at
      && closedB.instance.close_reason === 'S2 关闭空实例'
      && closedB.instance.title === '季度建模方法复盘');
    ok('S2 关闭清空目标正文与资料授权（临时权限收敛），正式档案对象数不变',
      closedB.instance.goal_text === '' && closedB.instance.material_authorizations.length === 0
      && objects(await session(win)).length === objectsBefore);
    await cmdFails(app, 'SceneInstanceEnter', { instance_id: instB.instance_id, base_revision: closedB.instance.revision },
      'ERR_SCENE_INSTANCE_CLOSED', 'p22-s2-enter-closed');
    ok('S2 已关闭实例不能再进入（ERR_SCENE_INSTANCE_CLOSED）', true);

    /* ── S3 权限负例：资料授权不串用 + 资料不可读 + 能力未登记 ── */
    const nowS3 = new Date().toISOString();
    const instC = (await cmd(app, 'SceneInstanceCreate', {
      title: 'S3 负例实例',
      purpose: 'knowledge_review',
      goal_text: 'S3 负例',
      material_authorizations: [],
      capability_bindings: [],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p22-inst-c')).instance;
    const gotA = (await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id })).instance;
    const gotC = (await cmd(app, 'SceneInstanceGet', { instance_id: instC.instance_id })).instance;
    ok('S3 实例 A 的资料授权不进入实例 C（两份授权集互不串用）',
      gotA.material_authorizations.some((m) => m.document_id === seeded.docId)
      && gotC.material_authorizations.length === 0);

    const badDocInst = (await cmd(app, 'SceneInstanceCreate', {
      title: 'S3 资料已不可读实例',
      purpose: 'knowledge_review',
      goal_text: 'S3 负例：资料不可读',
      material_authorizations: [{
        document_id: '99999999-8888-4777-8666-555555555555',
        authorized_at: nowS3,
        source_digest: null,
      }],
      capability_bindings: [],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p22-inst-baddoc')).instance;
    const badDocErr = await cmdFails(app, 'SceneInstanceEnter', {
      instance_id: badDocInst.instance_id, base_revision: badDocInst.revision,
    }, 'ERR_KNOWLEDGE_SOURCE_UNAVAILABLE', 'p22-s3-enter-baddoc');
    ok('S3 资料已不可读：进入被拒（ERR_KNOWLEDGE_SOURCE_UNAVAILABLE，给实际原因）',
      /资料/.test(String(badDocErr.message || '')), String(badDocErr.message || '').slice(0, 60));

    const badCapInst = (await cmd(app, 'SceneInstanceCreate', {
      title: 'S3 能力未登记实例',
      purpose: 'knowledge_review',
      goal_text: 'S3 负例：能力未登记',
      material_authorizations: [],
      capability_bindings: [{
        capability_id: 'builtin.not-registered-anywhere',
        capability_version: '9.9.9',
        bound_at: nowS3,
      }],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p22-inst-badcap')).instance;
    await cmdFails(app, 'SceneInstanceEnter', {
      instance_id: badCapInst.instance_id, base_revision: badCapInst.revision,
    }, 'ERR_SCENE_CAPABILITY_UNAVAILABLE', 'p22-s3-enter-badcap');
    ok('S3 能力未登记：进入被拒（ERR_SCENE_CAPABILITY_UNAVAILABLE）', true);
    ok('S3 被拒的进入没有改动实例相位（仍是 draft）',
      ((await cmd(app, 'SceneInstanceGet', { instance_id: badCapInst.instance_id })).instance).phase === 'draft');

    /* ── S3b 授权约束真实执行：跨实例的资料/知识/能力一律拦在启动之前 ── */
    // C 已进入（无资料授权、无能力绑定）。用 A 的资料派生出的知识去跑 C：
    // 出处校验必须拦住——这正是「B 能用 A 的授权资料」的缺口。
    const enteredC = await cmd(app, 'SceneInstanceEnter', {
      instance_id: instC.instance_id, base_revision: instC.revision,
    }, 'p22-inst-c-enter');
    ok('S3b C 进入成功（空权限实例也可进入，复核无绑定项即通过）',
      enteredC.instance.phase === 'active'
      && enteredC.scope_check.capabilities.length === 0 && enteredC.scope_check.materials.length === 0);
    const runsBeforeScope = await runsTotal(app);
    const tuplesC = await previewTuples(app, kuIds[0], kuIds, 'p22-preview-c');
    const crossErr = await cmdFails(app, 'AgentRunStart',
      runInputFor(kuIds[0], kuIds, tuplesC, instC.instance_id, 'S3b 越权：C 用 A 的资料'),
      'ERR_SCENE_SCOPE_VIOLATION', 'p22-s3b-cross-material');
    ok('S3b 空权限实例用别的实例授权资料派生知识 → 出处校验拒绝（ERR_SCENE_SCOPE_VIOLATION），运行未创建',
      /出处/.test(String(crossErr.message || '')) && (await runsTotal(app)) === runsBeforeScope,
      String(crossErr.message || '').slice(0, 90));

    // A 已绑定 deterministic-filter；请求一个没绑定的能力必须被拒。
    const tuplesA1b = await previewTuples(app, kuIds[0], kuIds, 'p22-preview-a1b');
    const unboundErr = await cmdFails(app, 'AgentRunStart',
      runInputFor(kuIds[0], kuIds, tuplesA1b, instA.instance_id, 'S3b 越权：A 用未绑定能力', ['builtin.local-search']),
      'ERR_SCENE_SCOPE_VIOLATION', 'p22-s3b-unbound-capability');
    ok('S3b 请求未在场景绑定的能力 → 拒绝启动（ERR_SCENE_SCOPE_VIOLATION），运行未创建',
      /builtin\.local-search/.test(String(unboundErr.message || '')) && (await runsTotal(app)) === runsBeforeScope,
      String(unboundErr.message || '').slice(0, 90));

    /* ── S4 真运行与取消：归属只落所属实例 ── */
    const enteredA2 = await cmd(app, 'SceneInstanceEnter', {
      instance_id: instA.instance_id, base_revision: ((await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id })).instance).revision,
    }, 'p22-inst-a-reenter');
    ok('S4 再次进入 A：entry_count=2（进入是计数事实，不覆盖历史）',
      enteredA2.instance.entry_count === 2, String(enteredA2.instance.entry_count));
    const tuplesA2 = await previewTuples(app, kuIds[0], kuIds, 'p22-preview-a2', instA.instance_id);
    const runA = await cmd(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuplesA2.effective_selected_ids || kuIds, tuplesA2, instA.instance_id, 'S4 场景实例真运行'), 'p22-s4-run-a');
    ok('S4 真运行已启动（确定性模型双，归属场景实例 A）',
      !!runA.run && typeof runA.run.run_id === 'string', runA.run && runA.run.run_id);
    const runIdA = runA.run.run_id;
    const liveA = await cmd(app, 'AgentRunStatus', { run_id: runIdA, scene_instance_id: instA.instance_id });
    ok('S4 运行可在原入口观察进度（run_id + 实例身份可查，状态为 running/终态之一）',
      !!liveA.run && typeof liveA.run.status === 'string', liveA.run && liveA.run.status);

    const histA0 = (await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id })).run_summaries;
    ok('S4 运行归属落 A：A 的历史里出现该 run_id（summary 与 run 一一对应）',
      histA0.some((r) => r.run_id === runIdA), 'runs=' + histA0.length);
    const histC0 = (await cmd(app, 'SceneInstanceGet', { instance_id: instC.instance_id })).run_summaries;
    ok('S4 另一实例 C 的运行历史不含 A 的运行（不能冒认归属）',
      !histC0.some((r) => r.run_id === runIdA), 'C runs=' + histC0.length);

    /* ── S4b 归属核验：错实例既读不到也取消不了 A 的运行 ── */
    const wrongStatus = await cmdFails(app, 'AgentRunStatus',
      { run_id: runIdA, scene_instance_id: instC.instance_id }, 'ERR_SCENE_RUN_MISMATCH', 'p22-s4b-status-c');
    ok('S4b 以别的实例身份读 A 的运行状态 → ERR_SCENE_RUN_MISMATCH（归属不符）',
      /归属/.test(String(wrongStatus.message || '')), String(wrongStatus.message || '').slice(0, 60));
    const wrongCancel = await cmdFails(app, 'AgentRunCancel',
      { run_id: runIdA, scene_instance_id: instC.instance_id }, 'ERR_SCENE_RUN_MISMATCH', 'p22-s4b-cancel-c');
    ok('S4b 以别的实例身份取消 A 的运行 → ERR_SCENE_RUN_MISMATCH，A 仍在运行',
      /归属/.test(String(wrongCancel.message || ''))
      && (await cmd(app, 'AgentRunStatus', { run_id: runIdA, scene_instance_id: instA.instance_id })).run.status === 'running',
      String(wrongCancel.message || '').slice(0, 60));

    /* ── S4b2 缺省参数不能绕开归属（二次收口第 1 项）── */
    // 反例 1：省略实例 ID 读状态 → 拒绝（实例身份缺失即不证明归属）。
    const noInstanceStatus = await cmdFails(app, 'AgentRunStatus',
      { run_id: runIdA }, 'ERR_SCENE_RUN_MISMATCH', 'p22-s4b2-status-noinst');
    ok('S4b2 省略实例 ID 读场景运行状态 → ERR_SCENE_RUN_MISMATCH（缺省不能绕开归属）',
      /未声明归属|归属/.test(String(noInstanceStatus.message || '')),
      String(noInstanceStatus.message || '').slice(0, 60));
    // 反例 2：省略实例 ID 取消 → 拒绝，A 仍在运行。
    const noInstanceCancel = await cmdFails(app, 'AgentRunCancel',
      { run_id: runIdA }, 'ERR_SCENE_RUN_MISMATCH', 'p22-s4b2-cancel-noinst');
    ok('S4b2 省略实例 ID 取消场景运行 → ERR_SCENE_RUN_MISMATCH，A 仍在运行',
      (await cmd(app, 'AgentRunStatus', { run_id: runIdA, scene_instance_id: instA.instance_id })).run.status === 'running',
      String(noInstanceCancel.message || '').slice(0, 60));
    // 反例 3：带别的实例 ID 且省略运行 ID（默认运行选择）→ 拒绝，A 仍在运行。
    const defaultRunCancel = await cmdFails(app, 'AgentRunCancel',
      { scene_instance_id: instC.instance_id }, 'ERR_SCENE_RUN_MISMATCH', 'p22-s4b2-cancel-default-c');
    ok('S4b2 带别的实例 ID 且省略运行 ID（默认运行选择）→ ERR_SCENE_RUN_MISMATCH，A 仍在运行',
      (await cmd(app, 'AgentRunStatus', { run_id: runIdA, scene_instance_id: instA.instance_id })).run.status === 'running',
      String(defaultRunCancel.message || '').slice(0, 60));
    // 正例：A 自己的身份可以读到自己的运行。
    const ownStatus = await cmd(app, 'AgentRunStatus', { run_id: runIdA, scene_instance_id: instA.instance_id });
    ok('S4b2 正例：A 用自己的实例身份读自己的运行 → 正常返回状态', ownStatus.ok === true && !!ownStatus.run);

    /* ── S4c 关闭与启动不交错：有活动运行就拒绝关闭 ── */
    const revAForClose = (await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id })).instance.revision;
    const closeWhileRunning = await cmdFails(app, 'SceneInstanceClose',
      { instance_id: instA.instance_id, base_revision: revAForClose, reason: 'S4c 运行中尝试关闭' },
      'ERR_SCENE_INSTANCE_RUNNING', 'p22-s4c-close-running');
    ok('S4c 有活动运行时关闭被拒（ERR_SCENE_INSTANCE_RUNNING，列出未结束的 run_id）',
      /未结束/.test(String(closeWhileRunning.message || '')) && String(closeWhileRunning.message || '').includes(runIdA),
      String(closeWhileRunning.message || '').slice(0, 90));
    ok('S4c 被拒关闭没有改动相位（仍 active，运行继续）',
      ((await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id })).instance).phase === 'active'
      && (await cmd(app, 'AgentRunStatus', { run_id: runIdA, scene_instance_id: instA.instance_id })).run.status === 'running');

    await cmd(app, 'AgentRunCancel', { run_id: runIdA, scene_instance_id: instA.instance_id }, 'p22-s4-cancel-a');
    const finalA = await awaitRunTerminal(app, runIdA, instA.instance_id);
    ok('S4 原入口取消可见真实终态', finalA.status === 'cancelled', finalA.status);
    // 二次收口（第 1 项）：结算后仍保留可核验归属——B 不能读 A 的终态。
    const terminalWrongRead = await cmdFails(app, 'AgentRunStatus',
      { run_id: runIdA, scene_instance_id: instC.instance_id }, 'ERR_SCENE_RUN_MISMATCH', 'p22-s4b2-terminal-c');
    ok('S4b2 结算后以别的实例身份读终态 → 仍 ERR_SCENE_RUN_MISMATCH（终态保留归属）',
      /归属/.test(String(terminalWrongRead.message || '')),
      String(terminalWrongRead.message || '').slice(0, 60));
    const terminalOwnRead = await cmd(app, 'AgentRunStatus', { run_id: runIdA, scene_instance_id: instA.instance_id });
    ok('S4b2 正例：结算后 A 仍能按自己身份读到终态', terminalOwnRead.ok === true && terminalOwnRead.run.status === 'cancelled');
    const histA1 = await waitFor(async () => {
      const rows = (await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id })).run_summaries;
      const row = rows.find((r) => r.run_id === runIdA);
      return row && row.status !== 'running' ? row : null;
    }, 30000, 'S4 运行摘要结算为终态');
    ok('S4 摘要结算为 cancelled，并标记回执可查（迟到结果不改写）',
      histA1.status === 'cancelled' && histA1.receipt_available === true,
      JSON.stringify({ status: histA1.status, receipt: histA1.receipt_available }));
    ok('S4 摘要只存摘要值与计数（不含正文/提示）',
      histA1.scope_summary
      && typeof histA1.scope_summary.request_digest === 'string'
      && histA1.scope_summary.request_digest.startsWith('sha256:')
      && histA1.scope_summary.material_count === 1
      && !('request_text' in histA1) && !('content' in histA1),
      JSON.stringify(histA1.scope_summary));

    /* ── S5 已完成运行 + 冷重启读回；异常退出按 interrupted ── */
    const tuplesA3 = await previewTuples(app, kuIds[0], kuIds, 'p22-preview-a3', instA.instance_id);
    const runDone = await cmd(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuplesA3.effective_selected_ids || kuIds, tuplesA3, instA.instance_id, 'S5 场景实例跑完一次'), 'p22-s5-run-done');
    const finalDone = await awaitRunTerminal(app, runDone.run.run_id, instA.instance_id);
    ok('S5 第二次运行跑到终态（completed/stopped，确定性双）',
      finalDone.status === 'completed' || finalDone.status === 'stopped', finalDone.status);
    const histA2 = await waitFor(async () => {
      const rows = (await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id })).run_summaries;
      const row = rows.find((r) => r.run_id === runDone.run.run_id);
      return row && row.status !== 'running' ? row : null;
    }, 30000, 'S5 第二次运行摘要结算');
    ok('S5 已完成运行可查（状态与回执标记都在历史里）',
      histA2.status === finalDone.status && histA2.receipt_available === true, histA2.status);

    /* ── S5b 配置可编辑：移除/重绑后必须重新进入复核，旧授权不能跑新配置 ── */
    const revAEdit = (await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id })).instance.revision;
    const reboundA = await cmd(app, 'SceneInstanceUpdate', {
      instance_id: instA.instance_id, base_revision: revAEdit,
      rebind_capability_versions: [{ capability_id: filterCap.capability_id, capability_version: '0.0.1-drifted' }],
      detail: 'S5b 重绑到漂移版本',
    }, 'p22-s5b-rebind-drift');
    ok('S5b 重绑能力版本：范围变更把已进入实例退回草稿（必须重新进入复核）',
      reboundA.instance.phase === 'draft'
      && reboundA.instance.capability_bindings[0].capability_version === '0.0.1-drifted',
      JSON.stringify({ phase: reboundA.instance.phase, v: reboundA.instance.capability_bindings[0].capability_version }));
    await cmdFails(app, 'SceneInstanceEnter', {
      instance_id: instA.instance_id, base_revision: reboundA.instance.revision,
    }, 'ERR_SCENE_CAPABILITY_VERSION_DRIFT', 'p22-s5b-enter-drift');
    ok('S5b 重绑到漂移版本后进入被拒（旧配置不能带着旧授权继续跑）', true);

    const reboundBack = await cmd(app, 'SceneInstanceUpdate', {
      instance_id: instA.instance_id, base_revision: reboundA.instance.revision,
      rebind_capability_versions: [{ capability_id: filterCap.capability_id, capability_version: filterCap.version }],
      detail: 'S5b 重绑回当前版本',
    }, 'p22-s5b-rebind-back');
    const reenteredA = await cmd(app, 'SceneInstanceEnter', {
      instance_id: instA.instance_id, base_revision: reboundBack.instance.revision,
    }, 'p22-s5b-reenter');
    ok('S5b 重绑回当前版本后重新进入通过（复核按变更后的版本执行）',
      reenteredA.instance.phase === 'active' && reenteredA.scope_check.capabilities.length === 1);

    // 移除资料授权 → 范围变更回草稿；随后加回，供 S6 擦除归属使用。
    const removeDocA = await cmd(app, 'SceneInstanceUpdate', {
      instance_id: instA.instance_id, base_revision: reenteredA.instance.revision,
      remove_material_document_ids: [seeded.docId],
      detail: 'S5b 移除资料授权',
    }, 'p22-s5b-remove-doc');
    ok('S5b 移除资料授权：授权集清空、相位回草稿',
      removeDocA.instance.phase === 'draft' && removeDocA.instance.material_authorizations.length === 0);
    const restoreDocA = await cmd(app, 'SceneInstanceUpdate', {
      instance_id: instA.instance_id, base_revision: removeDocA.instance.revision,
      append_material_authorizations: [{ document_id: seeded.docId, authorized_at: new Date().toISOString(), source_digest: seeded.digest }],
      detail: 'S5b 重新授权资料',
    }, 'p22-s5b-restore-doc');
    const finalEnterA = await cmd(app, 'SceneInstanceEnter', {
      instance_id: instA.instance_id, base_revision: restoreDocA.instance.revision,
    }, 'p22-s5b-final-enter');
    ok('S5b 重新授权后进入通过；另一实例 C 未被这次编辑波及（revision 未动）',
      finalEnterA.instance.phase === 'active'
      && ((await cmd(app, 'SceneInstanceGet', { instance_id: instC.instance_id })).instance).revision === enteredC.instance.revision);

    /* ── S5c 绑定能力真实参与一次运行 + 摘要区分配置数与实际送达 ── */
    // 二次收口（第 2 项）：预览带实例身份 + 请求能力 → 主进程按实例授权过滤后签发承诺，
    // 启动原样使用 scene_scope.effective_selected_ids，不再出现「过滤后承诺对不上」。
    const tuplesA4 = await previewTuples(app, kuIds[0], kuIds, 'p22-preview-a4', instA.instance_id, [filterCap.capability_id]);
    const runFiltered = await cmd(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuplesA4.effective_selected_ids || kuIds, tuplesA4, instA.instance_id, 'S5c 绑定能力参与运行', [filterCap.capability_id]),
      'p22-s5c-run-filter');
    const finalFiltered = await awaitRunTerminal(app, runFiltered.run.run_id, instA.instance_id);
    const histFiltered = await waitFor(async () => {
      const rows = (await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id })).run_summaries;
      const row = rows.find((r) => r.run_id === runFiltered.run.run_id);
      return row && row.status !== 'running' ? row : null;
    }, 30000, 'S5c 摘要结算');
    ok('S5c 绑定能力真实参与运行：摘要记录实际调用能力（不是只记配置）',
      finalFiltered.status === 'completed'
      && (histFiltered.scope_summary.invoked_capability_ids || []).includes(filterCap.capability_id),
      JSON.stringify({ status: finalFiltered.status, invoked: histFiltered.scope_summary.invoked_capability_ids }));
    ok('S5c 摘要把配置数、实际送达、请求能力分开（不再用配置数冒充送达）',
      histFiltered.scope_summary.configured_material_count === 1
      && histFiltered.scope_summary.material_count === 1
      && typeof histFiltered.scope_summary.delivered_knowledge_count === 'number'
      && histFiltered.scope_summary.delivered_knowledge_count >= 1
      && Array.isArray(histFiltered.scope_summary.capability_ids),
      JSON.stringify(histFiltered.scope_summary));

    /* ── S5d 回执可实际打开：脱敏回执视图落盘 ── */
    const receiptRes = await cmd(app, 'SceneRunSummaryGet', { summary_id: histFiltered.summary_id });
    const rv = receiptRes.receipt_view;
    ok('S5d 完成运行的回执视图可从主进程读回（终态/时间/范围/终态依据都在）',
      !!rv && rv.status === histFiltered.status
      && typeof rv.started_at === 'string' && typeof rv.finished_at === 'string'
      && typeof rv.duration_ms === 'number'
      && !!rv.context && typeof rv.context.delivered_count === 'number'
      && typeof rv.model_mode === 'string',
      JSON.stringify(rv && { status: rv.status, delivered: rv.context.delivered_count }));
    ok('S5d 回执视图不含正文/提示/密钥/候选内容（脱敏后落盘）',
      !/request_text|prompt|api_key|content|entries/.test(JSON.stringify(rv)));

    /* ── S5f 过滤真正剔除条目时，预览与启动必须共用同一口径（二次收口第 2 项）── */
    // 用户真机反例：一条有效锚点 + 一条含 TODO 的非锚点，过滤后只剩锚点，
    // 启动却带着过滤前的承诺 → ERR_AGENT_PREVIEW_STALE，正常运行起不来。
    const notesTodo = [
      '# 建模过程草稿', '',
      '## 已完成部分', '',
      '要求：建模前先写清变量之间的关系图，再开始写方程。', '',
      '## 未完成部分', '',
      // 提取器只从「要求/步骤/方法」这类引导句里切点，TODO 必须落在这类句式里
      // 才能成为一条真实候选（否则整行被跳过，反例就造不出来）。
      '方法：灵敏度分析部分暂时用 TODO 占位，等参数定了再补完整流程。', '',
    ].join('\n');
    const todoFile = path.join(tmp, 'p22-notes-todo.md');
    fs.writeFileSync(todoFile, notesTodo, 'utf8');
    const tPrev = await invoke(app, 'gp:data:syllabus-preview', null, todoFile, false);
    if (!tPrev || tPrev.ok !== true || !tPrev.previewId) throw new Error('syllabus-preview(第二份) 失败');
    const tPersist = await invoke(app, 'gp:data:syllabus-persist', { previewId: tPrev.previewId, sourceDigest: tPrev.sourceDigest });
    if (!tPersist || tPersist.ok !== true) throw new Error('syllabus-persist(第二份) 失败');
    const docs2 = objects(await session(win)).filter((o) => o.type === 'document' && o.id !== seeded.docId);
    const todoDoc = docs2[docs2.length - 1] || null;
    if (!todoDoc) throw new Error('第二份资料未落盘（已有资料：' + objects(await session(win)).filter((o) => o.type === 'document').map((d) => d.title).join(' | ') + '）');
    const tKPreview = await invoke(app, 'gp:data:knowledge-preview', { document_id: todoDoc.id });
    if (!tKPreview || tKPreview.ok !== true || !(tKPreview.points || []).length) throw new Error('knowledge-preview(第二份) 失败');
    // 用提取器真实产出的候选播种：一条有效（作锚点），一条含 TODO（必须被绑定能力剔除）。
    const todoSeeds = tKPreview.points;
    const todoKuIds = [];
    for (let i = 0; i < todoSeeds.length; i += 1) {
      const s = todoSeeds[i];
      const propose = await cmd(app, 'ProposeKnowledgeUnit', {
        source_document_id: todoDoc.id, source_digest: tKPreview.source_digest, content: s.content,
        knowledge_kind: s.kind, line_number: s.lineNumber ?? 0, paragraph_index: s.paragraphIndex ?? null,
        char_position: s.charPosition ?? 0, excerpt: s.excerpt ?? '',
      }, `p22-s5f-propose-${i}`);
      const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
      const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, `p22-s5f-confirm-${i}`);
      const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
      if (ku) todoKuIds.push({ id: ku.id, content: String(s.content || '') });
    }
    if (todoKuIds.length !== 2) throw new Error('S5f 两条知识单元播种失败: ' + JSON.stringify(todoSeeds.map((p) => p.content)));
    const todoInst = (await cmd(app, 'SceneInstanceCreate', {
      title: 'S5f 过滤生效实例',
      purpose: 'knowledge_review',
      goal_text: 'S5f：两条知识里有一条含 TODO，过滤后只剩一条。',
      material_authorizations: [
        { document_id: todoDoc.id, authorized_at: new Date().toISOString(), source_digest: tKPreview.source_digest },
      ],
      capability_bindings: [{ capability_id: filterCap.capability_id, capability_version: filterCap.version, bound_at: new Date().toISOString() }],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p22-s5f-inst')).instance;
    const todoEntered = await cmd(app, 'SceneInstanceEnter', {
      instance_id: todoInst.instance_id, base_revision: todoInst.revision,
    }, 'p22-s5f-enter');
    ok('S5f 过滤实例进入成功（资料已授权、过滤能力已绑定）',
      todoEntered.instance.phase === 'active' && todoEntered.scope_check.capabilities.length === 1);
    const todoAllIds = todoKuIds.map((x) => x.id);
    const todoValidId = (todoKuIds.find((x) => !/TODO/.test(x.content)) || todoKuIds[0]).id;
    const todoPlaceholderId = (todoKuIds.find((x) => /TODO/.test(x.content)) || todoKuIds[1]).id;
    const tuplesF = await previewTuples(app, todoValidId, todoAllIds, 'p22-s5f-preview', todoInst.instance_id, [filterCap.capability_id]);
    ok('S5f 预览展示实际送达与剔除（保留一条、剔除一条，锚点仍在集合内）',
      Array.isArray(tuplesF.effective_selected_ids)
      && tuplesF.effective_selected_ids.length === 1
      && tuplesF.effective_selected_ids[0] === todoValidId
      && tuplesF.filtered_out.length === 1
      && (tuplesF.filtered_out[0].object_id || tuplesF.filtered_out[0]) === todoPlaceholderId
      && tuplesF.filtered_out[0].reason === 'unresolved_placeholder',
      JSON.stringify({ kept: tuplesF.effective_selected_ids, out: tuplesF.filtered_out }));
    const runsBeforeFilteredStart = await runsTotal(app);
    const runFilteredReal = await cmd(app, 'AgentRunStart',
      runInputFor(todoValidId, tuplesF.effective_selected_ids, tuplesF, todoInst.instance_id, 'S5f 过滤后正常启动', [filterCap.capability_id]),
      'p22-s5f-run');
    ok('S5f 过滤真实剔除条目后正常启动（不再 ERR_AGENT_PREVIEW_STALE）',
      !!runFilteredReal.run && typeof runFilteredReal.run.run_id === 'string'
      && (await runsTotal(app)) === runsBeforeFilteredStart + 1,
      runFilteredReal.run && runFilteredReal.run.run_id);
    const finalFilteredReal = await awaitRunTerminal(app, runFilteredReal.run.run_id, todoInst.instance_id);
    const histF = await waitFor(async () => {
      const rows = (await cmd(app, 'SceneInstanceGet', { instance_id: todoInst.instance_id })).run_summaries;
      const row = rows.find((r) => r.run_id === runFilteredReal.run.run_id);
      return row && row.status !== 'running' ? row : null;
    }, 30000, 'S5f 摘要结算');
    ok('S5f 摘要与回执确认只送达一条、过滤实际调用一次',
      finalFilteredReal.status === 'completed'
      && histF.scope_summary.delivered_knowledge_count === 1
      && (histF.scope_summary.invoked_capability_ids || []).filter((id) => id === filterCap.capability_id).length === 1
      && histF.scope_summary.configured_material_count === 1,
      JSON.stringify({ status: finalFilteredReal.status, scope: histF.scope_summary }));

    // 反例：锚点自己含 TODO、外发集合里还有一条有效条目 → 过滤后锚点不在集合内，拒绝启动。
    const runsBeforeAnchorFiltered = await runsTotal(app);
    const anchorFilteredErr = await cmdFails(app, 'AgentRunStart',
      runInputFor(todoPlaceholderId, [todoPlaceholderId, todoValidId], tuplesF, todoInst.instance_id, 'S5f 锚点被过滤', [filterCap.capability_id]),
      'ERR_SCENE_SCOPE_VIOLATION', 'p22-s5f-anchor-filtered');
    ok('S5f 锚点被绑定能力剔除 → 拒绝启动（ERR_SCENE_SCOPE_VIOLATION），运行未创建',
      /锚点/.test(String(anchorFilteredErr.message || '')) && (await runsTotal(app)) === runsBeforeAnchorFiltered,
      String(anchorFilteredErr.message || '').slice(0, 80));

    /* ── S5g 桌面连续路径：先看实际范围，再确认启动（三次收口第 2 项）── */
    // 用户真机反例：「剔除 1 / 保留 1」在点完「启动一次运行」之后才出现——用户是
    // 在不知道实际送达范围的情况下按下的启动。这里走真实界面：预览 → 退出 → 再预览
    // → 确认启动，并断言预览阶段运行数不变。
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar-children [data-page="scenes"]').click();
    await win.waitForSelector('[data-testid="gp-scene-instances-page"]', { timeout: 20000 });
    await win.click(`[data-testid="gp-scene-instance-card"][data-instance-id="${todoInst.instance_id}"]`);
    await win.waitForSelector('[data-testid="gp-scene-instance-detail"]', { timeout: 15000 });
    // 详情面板可能还停在上一个选中实例上（refreshDetail 尚未回来）：等到它确实是本次实例，
    // 否则按钮可用性会按错的相位算（例如别的实例已关闭 → 预览按钮被误判不可用）。
    await win.waitForFunction(
      (id) => document.querySelector('[data-testid="gp-scene-instance-detail"]')?.getAttribute('data-instance-id') === id,
      todoInst.instance_id,
      { timeout: 20000 },
    );
    const runsBeforeUi = await runsTotal(app);
    const previewBtn = win.locator('[data-testid="gp-scene-instance-preview"]');
    if (await previewBtn.isDisabled()) {
      const detailText = await win.locator('[data-testid="gp-scene-instance-detail"]').innerText();
      throw new Error('S5g 预览按钮不可用（应为 active 实例可点）: ' + detailText.replace(/\s+/g, ' ').slice(0, 400));
    }
    await previewBtn.click();
    await win.waitForSelector('[data-testid="gp-scene-instance-scope-preview"]', { timeout: 30000 });
    const uiPreviewText = await win.locator('[data-testid="gp-scene-instance-scope-preview"]').innerText();
    const uiFilteredRows = await win.locator('[data-testid="gp-scene-instance-scope-filtered"] li').count();
    ok('S5g 桌面「查看实际范围」在启动前就显示保留/剔除与原因',
      /保留 1 条/.test(uiPreviewText) && /剔除 1 条/.test(uiPreviewText) && uiFilteredRows === 1,
      uiPreviewText.replace(/\s+/g, ' ').slice(0, 120));
    ok('S5g 预览阶段运行数不变（只看范围不建运行）',
      (await runsTotal(app)) === runsBeforeUi, 'runs=' + (await runsTotal(app)));
    // 五次收口：把这张面板上的依据 id 记下来——退出之后要用「同一张」再提交一次。
    const discardedPreviewId = await win.locator('[data-testid="gp-scene-instance-scope-preview"]')
      .getAttribute('data-preview-id');
    ok('S5j 预览面板暴露本次依据 id（退出后要能证明它真的失效了）',
      typeof discardedPreviewId === 'string' && discardedPreviewId.startsWith('scp-'),
      String(discardedPreviewId));
    await win.click('[data-testid="gp-scene-instance-preview-discard"]');
    await win.waitForSelector('[data-testid="gp-scene-instance-scope-preview"]', { state: 'detached', timeout: 15000 });
    ok('S5g 退出预览不启动（运行数仍不变）',
      (await runsTotal(app)) === runsBeforeUi, 'runs=' + (await runsTotal(app)));

    // ── S5j 五次收口（唯一项）：退出即作废依据 ──
    // 用户真机反例：点「退出（不启动）」后，面板关闭、运行数没变，但**同一张依据**
    // 仍能启动（返回 running、运行数 +1）。所以退出必须由主进程作废这张依据，
    // 而不是只关面板。这里在签发任何新预览之前，原样提交刚才那张。
    const discardNotice = await win.locator('[data-testid="gp-scene-instance-notice"]').innerText()
      .catch(() => '');
    ok('S5j 退出时主进程作废了这张依据（提示里点明不能再用它启动）',
      /已作废/.test(discardNotice), discardNotice.replace(/\s+/g, ' ').slice(0, 140));
    const runsBeforeDiscardedReplay = await runsTotal(app);
    const discardedReplayErr = await cmdFails(app, 'AgentRunStart', {
      // 必须用「范围本身合法」的入参：主进程先跑 enforceRunScope 再核预览依据，
      // 若这里带的是越权集合，会先被 ERR_SCENE_SCOPE_VIOLATION 拦住，证明不了作废。
      ...runInputFor(todoValidId, tuplesF.effective_selected_ids, tuplesF, todoInst.instance_id,
        'S5j 退出后提交原依据', [filterCap.capability_id]),
      scene_preview_id: discardedPreviewId,
    }, 'ERR_SCENE_PREVIEW_DISCARDED', 'p22-s5j-discarded-replay');
    ok('S5j 退出之后提交原依据被拒（ERR_SCENE_PREVIEW_DISCARDED），运行数不变',
      /作废/.test(String(discardedReplayErr.message || ''))
      && (await runsTotal(app)) === runsBeforeDiscardedReplay,
      String(discardedReplayErr.message || '').slice(0, 100));

    await win.click('[data-testid="gp-scene-instance-preview"]');
    await win.waitForSelector('[data-testid="gp-scene-instance-scope-preview"]', { timeout: 30000 });
    await win.click('[data-testid="gp-scene-instance-start"]');
    await win.waitForSelector('[data-testid="gp-scene-instance-run-live"]', { timeout: 40000 });
    ok('S5g 确认启动后按预览过的范围真的启动（运行数 +1）',
      (await runsTotal(app)) === runsBeforeUi + 1, 'runs=' + (await runsTotal(app)));
    const uiRunStatus = await win.locator('[data-testid="gp-scene-instance-run-live"]').getAttribute('data-status');
    const uiRunIdText = await win.locator('[data-testid="gp-scene-instance-run-live"]').innerText();
    const uiRunId = (uiRunIdText.match(/本次运行 ([0-9a-f]{8})/) || [])[1] || null;
    ok('S5g 界面能看到本次运行的状态（运行标识与状态都可见）',
      !!uiRunId && typeof uiRunStatus === 'string', String(uiRunStatus) + '/' + String(uiRunId));
    if (uiRunId) {
      const uiRow = await waitFor(async () => {
        const rows = (await cmd(app, 'SceneInstanceGet', { instance_id: todoInst.instance_id })).run_summaries;
        const row = rows.find((r) => r.run_id.startsWith(uiRunId));
        return row && row.status !== 'running' ? row : null;
      }, 60000, 'S5g 界面启动的运行结算');
      ok('S5g 界面启动的这次运行只送达一条（摘要与预览口径一致）',
        uiRow.scope_summary.delivered_knowledge_count === 1
        && (uiRow.scope_summary.invoked_capability_ids || []).filter((id) => id === filterCap.capability_id).length === 1,
        JSON.stringify({ status: uiRow.status, scope: uiRow.scope_summary }));
    }
    await win.click('button.gp-nav-item:has-text("此刻")');
    await win.waitForSelector('body', { timeout: 10000 });

    /* ── S5i 预览绑定：只有「本实例 + 当前配置 + 本窗口 + 本次实际送达范围」那一张依据能授权启动 ── */
    // 用户用生产代码做的三次隔离验证：普通知识预览、A 的场景预览、B 改配置前的旧预览，
    // 都能启动 B，每次运行数 +1——因为主进程只比对通用 Context Package 承诺，而承诺
    // 不绑定实例、配置版本、窗口会话与实际送达范围。两份资料范围相同就能通过。
    const instD = (await cmd(app, 'SceneInstanceCreate', {
      title: 'S5i 预览绑定实例',
      purpose: 'knowledge_review',
      goal_text: 'S5i：验证预览依据必须绑定实例、配置版本与实际送达范围。',
      material_authorizations: [
        { document_id: seeded.docId, authorized_at: new Date().toISOString(), source_digest: seeded.digest },
      ],
      capability_bindings: [{ capability_id: filterCap.capability_id, capability_version: filterCap.version, bound_at: new Date().toISOString() }],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p22-s5i-inst')).instance;
    const enteredD = await cmd(app, 'SceneInstanceEnter', {
      instance_id: instD.instance_id, base_revision: instD.revision,
    }, 'p22-s5i-enter');
    ok('S5i 预览绑定实例进入成功（与 A 同一份资料、同一个绑定能力）',
      enteredD.instance.phase === 'active' && enteredD.scope_check.materials.length === 1);

    const runsBeforePreviewGate = await runsTotal(app);

    // 反例一：普通知识预览（不带实例身份）→ 主进程不签发场景预览依据 → 启动必须被拒。
    const tuplesPlain = await previewTuples(app, kuIds[0], kuIds, 'p22-s5i-plain');
    ok('S5i 普通知识预览不签发场景预览依据（scene_preview 为空）',
      tuplesPlain.preview_id === null, String(tuplesPlain.preview_id));
    const plainStartErr = await cmdFails(app, 'AgentRunStart',
      runInputFor(kuIds[0], kuIds, tuplesPlain, instD.instance_id, 'S5i 普通预览启动场景实例'),
      'ERR_SCENE_PREVIEW_REQUIRED', 'p22-s5i-plain-start');
    ok('S5i 反例一：用普通知识预览启动场景实例 → 拒绝（ERR_SCENE_PREVIEW_REQUIRED），运行未创建',
      /查看实际范围|预览依据/.test(String(plainStartErr.message || ''))
      && (await runsTotal(app)) === runsBeforePreviewGate,
      String(plainStartErr.message || '').slice(0, 90));

    // 反例二：用 A 的场景预览启动 D（同一份资料、同一个能力，范围完全相同）。
    const tuplesAForD = await previewTuples(app, kuIds[0], kuIds, 'p22-s5i-a-preview', instA.instance_id, [filterCap.capability_id]);
    const crossPreviewErr = await cmdFails(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuplesAForD.effective_selected_ids || kuIds, tuplesAForD, instD.instance_id, 'S5i 用 A 的预览启动 D', [filterCap.capability_id]),
      'ERR_SCENE_PREVIEW_MISMATCH', 'p22-s5i-cross-preview');
    ok('S5i 反例二：用别的实例的预览启动本实例 → 拒绝（ERR_SCENE_PREVIEW_MISMATCH），运行未创建',
      /另一个场景实例/.test(String(crossPreviewErr.message || ''))
      && (await runsTotal(app)) === runsBeforePreviewGate,
      String(crossPreviewErr.message || '').slice(0, 90));

    // 反例三：先预览 D，再把 D 的配置改掉（修订号前进），用旧预览启动必须被拒。
    const tuplesDStale = await previewTuples(app, kuIds[0], kuIds, 'p22-s5i-d-stale', instD.instance_id, [filterCap.capability_id]);
    const revDNow = (await cmd(app, 'SceneInstanceGet', { instance_id: instD.instance_id })).instance.revision;
    ok('S5i 场景预览签发依据（绑定实例/配置修订/窗口/送达范围）',
      typeof tuplesDStale.preview_id === 'string' && tuplesDStale.preview_id.startsWith('scp-')
      && tuplesDStale.instance_revision === revDNow,
      JSON.stringify({ id: tuplesDStale.preview_id, rev: tuplesDStale.instance_revision, now: revDNow }));
    const revDBefore = (await cmd(app, 'SceneInstanceGet', { instance_id: instD.instance_id })).instance.revision;
    const editedD = await cmd(app, 'SceneInstanceUpdate', {
      instance_id: instD.instance_id,
      base_revision: revDBefore,
      cadence: { enabled: true, kind: 'weekly', weekday: 2, note: 'S5i 改周期以推进修订号' },
      detail: 'S5i 推进修订号',
    }, 'p22-s5i-edit');
    ok('S5i 改配置后修订号前进（相位仍 active，范围未变但版本已变）',
      editedD.instance.revision === revDBefore + 1 && editedD.instance.phase === 'active',
      JSON.stringify({ rev: editedD.instance.revision, phase: editedD.instance.phase }));
    const stalePreviewErr = await cmdFails(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuplesDStale.effective_selected_ids || kuIds, tuplesDStale, instD.instance_id, 'S5i 改配置后用旧预览启动', [filterCap.capability_id]),
      'ERR_SCENE_PREVIEW_MISMATCH', 'p22-s5i-stale-preview');
    ok('S5i 反例三：改配置后用旧预览启动 → 拒绝（ERR_SCENE_PREVIEW_MISMATCH 且点明配置已更新），运行未创建',
      /配置已更新/.test(String(stalePreviewErr.message || ''))
      && (await runsTotal(app)) === runsBeforePreviewGate,
      String(stalePreviewErr.message || '').slice(0, 90));

    // 反例四：同一实例重新预览会作废上一张——旧的那张不能授权启动。
    const tuplesDOld = await previewTuples(app, kuIds[0], kuIds, 'p22-s5i-d-old', instD.instance_id, [filterCap.capability_id]);
    const tuplesDNew = await previewTuples(app, kuIds[0], kuIds, 'p22-s5i-d-new', instD.instance_id, [filterCap.capability_id]);
    ok('S5i 重新预览签发了不同的依据 id（同实例同范围也不同）',
      tuplesDOld.preview_id !== tuplesDNew.preview_id);
    const discardedErr = await cmdFails(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuplesDNew.effective_selected_ids || kuIds, tuplesDOld, instD.instance_id, 'S5i 用已被替换的预览启动', [filterCap.capability_id]),
      'ERR_SCENE_PREVIEW_DISCARDED', 'p22-s5i-discarded');
    ok('S5i 反例四：用已被新预览替换的旧依据启动 → 拒绝（ERR_SCENE_PREVIEW_DISCARDED），运行未创建',
      /作废/.test(String(discardedErr.message || ''))
      && (await runsTotal(app)) === runsBeforePreviewGate,
      String(discardedErr.message || '').slice(0, 90));

    // 正例 + 重复提交：同一张依据只能授权一次启动。
    const runI = await cmd(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuplesDNew.effective_selected_ids || kuIds, tuplesDNew, instD.instance_id, 'S5i 凭本实例预览正常启动', [filterCap.capability_id]),
      'p22-s5i-run');
    ok('S5i 正例：凭本实例、当前配置、本次范围的预览依据正常启动（运行数 +1）',
      !!runI.run && typeof runI.run.run_id === 'string'
      && (await runsTotal(app)) === runsBeforePreviewGate + 1,
      runI.run && runI.run.run_id);
    const replayErr = await cmdFails(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuplesDNew.effective_selected_ids || kuIds, tuplesDNew, instD.instance_id, 'S5i 重复提交同一张依据', [filterCap.capability_id]),
      'ERR_SCENE_PREVIEW_CONSUMED', 'p22-s5i-run-replay');
    ok('S5i 重复提交：同一张依据第二次启动被拒（ERR_SCENE_PREVIEW_CONSUMED），运行数不再增加',
      /用过了|只能授权一次/.test(String(replayErr.message || ''))
      && (await runsTotal(app)) === runsBeforePreviewGate + 1,
      String(replayErr.message || '').slice(0, 90));
    const finalI = await awaitRunTerminal(app, runI.run.run_id, instD.instance_id);
    ok('S5i 正例运行跑到终态（确定性双），归属仍落 D',
      finalI.status === 'completed' || finalI.status === 'stopped', finalI.status);

    // 注入一条「进程异常退出留下的 running 摘要」，冷重启后必须按 interrupted 展示。
    const storeInject = readSceneStore(a.ud);
    const ghostRunId = '11111111-2222-4333-8444-555555555555';
    storeInject.run_summaries.push({
      summary_id: '22222222-3333-4444-8555-666666666666',
      instance_id: instA.instance_id,
      run_id: ghostRunId,
      run_kind: 'scene_run',
      status: 'running',
      started_at: new Date(Date.now() - 60000).toISOString(),
      ended_at: null,
      steps: 0,
      scope_summary: {
        request_digest: null,
        capability_ids: [],
        material_count: 1,
        selection_commitment: null,
        projection_commitment: null,
      },
      receipt_available: false,
      receipt_id: null,
      error_code: null,
      note: null,
    });
    fs.writeFileSync(path.join(a.ud, 'growth-data', 'scene-instances.json'), JSON.stringify(storeInject.envelope, null, 2), 'utf8');

    const instAId = instA.instance_id;
    const instCId = instC.instance_id;
    await app.close();
    app = null;
    win = null;

    const a2 = await launch(tmp, 'ud-p22-main');
    app = a2.app;
    win = a2.win;
    const reloadedA = (await cmd(app, 'SceneInstanceGet', { instance_id: instAId })).instance;
    ok('S1/S5 冷重启按原 ID 读回同一实例（标题/目标/周期/资料/能力都在）',
      reloadedA.instance_id === instAId
      && reloadedA.goal_text.includes('只挑一个最值得改进的环节')
      && reloadedA.material_authorizations.length === 1
      && reloadedA.capability_bindings.length === 1
      && reloadedA.cadence.kind === 'weekly',
      reloadedA.title);
    ok('S1 冷重启后另一个实例仍是它自己（互不串用）',
      ((await cmd(app, 'SceneInstanceGet', { instance_id: instCId })).instance).title === 'S3 负例实例');
    const ghostRow = (await cmd(app, 'SceneInstanceGet', { instance_id: instAId })).run_summaries
      .find((r) => r.run_id === ghostRunId);
    ok('S5 异常退出留下的 running 摘要冷重启后按 interrupted 展示（不恢复旧票据）',
      !!ghostRow && ghostRow.status === 'interrupted' && !!ghostRow.ended_at
      && /异常退出/.test(String(ghostRow.note || '')),
      ghostRow && ghostRow.status);
    const histReload = (await cmd(app, 'SceneInstanceGet', { instance_id: instAId })).run_summaries;
    ok('S5 冷重启后已完成与已取消的运行仍在历史里（按开始时间倒序）',
      histReload.some((r) => r.run_id === runIdA && r.status === 'cancelled')
      && histReload.some((r) => r.run_id === runDone.run.run_id && r.status === finalDone.status),
      'rows=' + histReload.length);

    /* ── S5e 冷重启后回执详情仍可打开（不依赖内存 Broker） ── */
    const receiptAfterRestart = await cmd(app, 'SceneRunSummaryGet', { summary_id: histFiltered.summary_id });
    ok('S5e 冷重启后回执详情仍可打开，与摘要一一对应（旧运行已不在内存 Broker 里）',
      !!receiptAfterRestart.receipt_view
      && receiptAfterRestart.receipt_view.status === receiptAfterRestart.summary.status
      && receiptAfterRestart.summary.run_id === runFiltered.run.run_id,
      JSON.stringify({ status: receiptAfterRestart.summary.status }));
    const ghostDetail = await cmd(app, 'SceneRunSummaryGet', { summary_id: ghostRow.summary_id });
    ok('S5e 中断的摘要在详情里如实显示（interrupted + 说明，不假装有回执）',
      ghostDetail.summary.status === 'interrupted'
      && ghostDetail.receipt_view === null
      && /异常退出/.test(String(ghostDetail.summary.note || '')));

    /* ── S5h 台账淘汰边界：淘汰后归属仍可证实、别人仍读不到（三次收口第 1 项）── */
    // 用户用生产代码做的边界探针：第 501 条进入时最旧的归属被淘汰，而 Broker 仍
    // 保留旧运行记录——此时同窗 B 又能读到 A 的终态。这里用小上限进程真实触发淘汰，
    // 证明「归属寿命 ≥ 运行记录可读寿命」，而不是靠调大上限回避。
    await app.close();
    app = null;
    win = null;
    const aEvict = await launch(tmp, 'ud-p22-main', { GP_SCENE_RUN_BINDINGS_MAX: '2' });
    app = aEvict.app;
    win = aEvict.win;
    const evictCap = await cmd(app, 'AgentRunStatus', {});
    ok('S5h 小上限进程的台账容量可观测（用于证明淘汰真的发生过）',
      evictCap.broker.scene_run_bindings_max === 2
      && typeof evictCap.broker.scene_run_bindings === 'number',
      JSON.stringify({ max: evictCap.broker.scene_run_bindings_max, size: evictCap.broker.scene_run_bindings }));

    const evictedRunIds = [];
    for (let i = 0; i < 3; i += 1) {
      const tuplesH = await previewTuples(app, kuIds[0], kuIds, 'p22-preview-h' + i, instAId, [filterCap.capability_id]);
      const runH = await cmd(app, 'AgentRunStart',
        runInputFor(kuIds[0], tuplesH.effective_selected_ids || kuIds, tuplesH, instAId, 'S5h 台账淘汰边界运行 ' + i, [filterCap.capability_id]),
        'p22-s5h-run-' + i);
      const finalH = await awaitRunTerminal(app, runH.run.run_id, instAId);
      evictedRunIds.push({ run_id: runH.run.run_id, status: finalH.status });
    }
    const afterEvict = await cmd(app, 'AgentRunStatus', {});
    ok('S5h 跑满上限 +1 后最旧的终态归属被淘汰（台账条目数停在 2）',
      afterEvict.broker.scene_run_bindings === 2,
      JSON.stringify({ size: afterEvict.broker.scene_run_bindings, max: afterEvict.broker.scene_run_bindings_max }));
    const evictedRun = evictedRunIds[0];
    const evictedOwnRead = await cmd(app, 'AgentRunStatus', { run_id: evictedRun.run_id, scene_instance_id: instAId });
    ok('S5h 被淘汰归属的旧运行，所属实例 A 仍能读到终态（归属寿命与运行记录一致）',
      evictedOwnRead.ok === true && evictedOwnRead.run.status === evictedRun.status,
      JSON.stringify({ status: evictedOwnRead.run && evictedOwnRead.run.status }));
    const evictedWrongRead = await cmdFails(app, 'AgentRunStatus',
      { run_id: evictedRun.run_id, scene_instance_id: instCId }, 'ERR_SCENE_RUN_MISMATCH', 'p22-s5h-evicted-other');
    ok('S5h 台账淘汰后，同窗另一个实例仍读不到该运行（不能靠旧窗口路径绕过）',
      /归属/.test(String(evictedWrongRead.message || '')),
      String(evictedWrongRead.message || '').slice(0, 60));
    const evictedNoClaim = await cmdFails(app, 'AgentRunStatus',
      { run_id: evictedRun.run_id }, 'ERR_SCENE_RUN_MISMATCH', 'p22-s5h-evicted-noclaim');
    ok('S5h 台账淘汰后，省略实例身份的读取仍被拒（缺省不因淘汰而放行）',
      /未声明归属|归属/.test(String(evictedNoClaim.message || '')),
      String(evictedNoClaim.message || '').slice(0, 60));
    const evictedWrongCancel = await cmdFails(app, 'AgentRunCancel',
      { run_id: evictedRun.run_id, scene_instance_id: instCId }, 'ERR_SCENE_RUN_MISMATCH', 'p22-s5h-evicted-cancel');
    ok('S5h 台账淘汰后，别的实例仍取消不了该运行（取消同样按权威归属核验）',
      /归属/.test(String(evictedWrongCancel.message || '')),
      String(evictedWrongCancel.message || '').slice(0, 60));

    /* ── S6 收敛与回归：擦除实例授权的资料 → 实例连同运行摘要一并收敛 ── */
    // 擦除门要求先完成三元化激活：必须「先关进程 → 主进程激活入口 → 再冷启动」，
    // 顺序颠倒会让激活后的进程因 activation-required 直接退出（firstWindow 拿不到窗口）。
    await app.close();
    app = null;
    win = null;
    // 必须 await：激活入口与业务进程并发时，业务进程启动期的 ActivationFileTransaction.recover
    // 会把正在提交的 prepared stage 丢弃，guard 随即报「缺少 stage 文件 event-envelopes.json」。
    await promoteToTripleInMain(a2.ud, tmp);
    const a3 = await launch(tmp, 'ud-p22-main');
    app = a3.app;
    win = a3.win;

    const beforeErase = readSceneStore(a3.ud);
    ok('S6 前置：盘上有实例与运行摘要（擦除归属可观测）',
      beforeErase.present && beforeErase.instances.length >= 4 && beforeErase.run_summaries.length >= 3,
      JSON.stringify({ instances: beforeErase.instances.length, summaries: beforeErase.run_summaries.length }));

    const reg = await cmd(app, 'RequestErasure', {
      subject_ref: 'document:' + seeded.docId,
      scope_kind: 'single_object',
      target_kinds: ['growth_object', 'content_body'],
      hard_delete: false,
      reason: 'P2-2 S6：场景实例资料引用擦除收敛',
    }, 'p22-s6-erase-doc');
    const reqObj = (reg.objects || []).find((o) => o.type === 'erasure_request');
    if (!reqObj) throw new Error('S6 擦除请求登记失败: ' + JSON.stringify(reg).slice(0, 200));
    const exec = await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    if (!exec || exec.ok !== true) throw new Error('S6 擦除受理失败: ' + JSON.stringify(exec).slice(0, 200));
    await waitFor(async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, reqObj.id);
      const rq = st && st.request;
      return rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle';
    }, 90000, 'S6 擦除收敛');

    const afterErase = readSceneStore(a3.ud);
    ok('S6 授权该资料的实例 A 被归属收敛（连同它的运行摘要一并删除）',
      afterErase.present
      && !afterErase.instances.some((x) => x.instance_id === instAId)
      && !afterErase.run_summaries.some((x) => x.instance_id === instAId),
      JSON.stringify({ instances: afterErase.instances.length, summaries: afterErase.run_summaries.length }));
    await cmdFails(app, 'SceneInstanceGet', { instance_id: instAId }, 'ERR_SCENE_INSTANCE_NOT_FOUND', 'p22-s6-get-gone');
    ok('S6 被收敛实例 Get → ERR_SCENE_INSTANCE_NOT_FOUND', true);
    ok('S6 无关对照实例（未授权该资料）不受影响',
      afterErase.instances.some((x) => x.instance_id === instCId));

    await app.close();
    app = null;
    win = null;
    const a4 = await launch(tmp, 'ud-p22-main');
    app = a4.app;
    win = a4.win;
    await cmdFails(app, 'SceneInstanceGet', { instance_id: instAId }, 'ERR_SCENE_INSTANCE_NOT_FOUND', 'p22-s6-cold-get');
    ok('S6 冷重启后被收敛实例仍不可读（对照实例仍可读）',
      ((await cmd(app, 'SceneInstanceGet', { instance_id: instCId })).instance).instance_id === instCId);

    await app.close();
    app = null;
    win = null;
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\nVERIFY_P22_SCENE_INSTANCES_PASS (' + pass + ' assertions)');
  } catch (e) {
    console.error('VERIFY_P22_SCENE_INSTANCES_FAIL:', e && e.stack ? e.stack : e);
    if (app) { try { await app.close(); } catch { /* 已退出 */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清理失败不掩盖主错误 */ }
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('VERIFY_P22_SCENE_INSTANCES_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
