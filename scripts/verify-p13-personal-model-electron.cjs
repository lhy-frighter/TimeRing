'use strict';
/**
 * P13「个人记忆与画像」真机端到端（Electron + 隔离 profile，零仓库写入）。
 *
 * 开工卡四组验收：
 *   ① 确认与历史：周复盘形成带出处的认识候选 → 拒绝不写入 → 编辑确认推进一版 →
 *      冷重启后成长页读到当前版本与完整历史（旧版 superseded 仍在链上）。
 *   ② 实际使用：实例 A 显式授权该认识后，预览与运行都带回 model_context 并展示
 *      版本/摘要/证据；实例 B 不继承；适用范围不匹配的运行跳过该条且不报错。
 *   ③ 撤销与擦除：撤销场景授权后旧预览被拒；擦除关键证据后（模型对象上按成员移除，
 *      逐条活体校验看不见）靠授权时冻结的 evidence_ids 比对拒绝；冷重启仍拒；
 *      无关对照认识与对照场景照常可用。
 *   ④ 工程证据：本脚本 + 契约专项 verify-p13-personal-model.cjs + 既有周复盘/场景回归。
 *
 * 运行：node scripts/verify-p13-personal-model-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const CH_ERASURE_STATUS = 'gp:data:erasure-status';
const CH_EXECUTE_ERASURE = 'gp:data:execute-erasure';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) {
    throw new Error('断言失败: ' + name
      + (extra !== undefined ? '  ' + String(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 600) : ''));
  }
  pass += 1;
  console.log('[PASS] ' + name
    + (extra !== undefined ? '  ' + String(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 260) : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(label, fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await sleep(200);
  }
  throw new Error('等待超时: ' + label + '  last=' + String((last && last.message) || last).slice(0, 240));
}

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
      return { __threw: String((e && e.stack) || e).slice(0, 500) };
    } finally {
      dialog.showOpenDialog = prev;
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled });
}

async function cmd(app, command, input, idempotencyKey) {
  const r = await invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: idempotencyKey || undefined });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 400));
  return r;
}

/** 期望失败：返回 {code} 供断言，不抛。 */
async function cmdFail(app, command, input, idempotencyKey) {
  const r = await invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: idempotencyKey || undefined });
  if (!r) return { code: 'NO_RESPONSE' };
  if (r.__threw) return { code: 'THREW', detail: r.__threw };
  return { code: r.ok === true ? 'UNEXPECTED_OK' : String(r.code || ''), message: String(r.message || '') };
}

async function launch(tmp, name) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${ud}`, `--gp-storage-mode=file`],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return { app, win, ud };
}
async function session(win) { return win.evaluate(() => window.electronAPI.gpData.session()); }
const objects = (s) => ((s && s.projection && s.projection.objects) || []);
const typeOf = (s, t) => objects(s).filter((o) => o && o.type === t);

async function promoteToTripleInMain(ud, tmp) {
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const growthDir = path.join(ud, 'growth-data');
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-p13-' + activationId.slice(0, 8));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-p13-' + activationId.slice(0, 8) + '.json');
  if (fs.existsSync(resultFile)) fs.rmSync(resultFile);
  const entry = path.join(ROOT, 'scripts', 'e2e-activation-entry.cjs');
  const app2 = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [entry, `--gp-user-data=${ud}`, `--growth-dir=${growthDir}`, `--staging-dir=${stagingDir}`,
      `--activation-id=${activationId}`, `--result-file=${resultFile}`],
  });
  for (let i = 0; i < 120 && !fs.existsSync(resultFile); i += 1) await sleep(500);
  try { await app2.close(); } catch { /* 入口自退 */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error || out.status !== 'committed_restart_required') throw new Error('激活失败: ' + JSON.stringify(out));
}

const NOTES = [
  '# 数学建模复盘笔记', '',
  '## 灵敏度分析', '',
  '要求：先固定其他变量，每次只调整一个因子；先按区域分组，再看光照点的影响，最后称量误差。',
  '方法：对每个关键因子做扰动，记录结果变化并按影响排序。', '',
  '## 时间规划', '',
  '先把变量关系图画出来，再写清模型假设，最后才开始检验。', '',
].join('\n');

async function seedKnowledge(app, win, tmp, tag) {
  const md = path.join(tmp, `p13-notes-${tag}.md`);
  fs.writeFileSync(md, NOTES, 'utf8');
  const pv = await invoke(app, 'gp:data:syllabus-preview', null, md, false);
  if (!pv || pv.ok !== true || !pv.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(pv).slice(0, 200));
  const ps = await invoke(app, 'gp:data:syllabus-persist', { previewId: pv.previewId, sourceDigest: pv.sourceDigest });
  if (!ps || ps.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(ps).slice(0, 200));
  const docs = typeOf(await session(win), 'document');
  const doc = docs.pop();
  if (!doc) throw new Error('资料库未找到播种文档');
  const kp = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  if (!kp || kp.ok !== true || !(kp.points || []).length) throw new Error('knowledge-preview 失败');
  const kuIds = [];
  for (let i = 0; i < Math.min(3, kp.points.length); i += 1) {
    const p = kp.points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id, source_digest: kp.source_digest, content: p.content,
      knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
    }, `p13-${tag}-ku-p-${i}`);
    const pid = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: pid }, `p13-${tag}-ku-c-${i}`);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) kuIds.push(ku.id);
  }
  if (!kuIds.length) throw new Error('知识单元播种失败');
  return { docId: doc.id, digest: kp.source_digest, kuIds };
}

/** 播种一条已完成行动 + 一条复盘（模型候选的证据来源）。 */
async function seedDoneActionWithReflection(app, win, title, reflection, key) {
  const created = await cmd(app, 'CreateAction', { title }, key + '-create');
  const actionId = created.object.id;
  await cmd(app, 'CompleteActionWithReflection', {
    action_id: actionId, content: reflection, reflection_source: 'freeform',
  }, key + '-complete');
  const refl = typeOf(await session(win), 'reflection').find((r) => r.action_ref_id === actionId);
  if (!refl) throw new Error('复盘未落库');
  return { actionId, reflectionId: refl.id };
}

async function previewFor(app, anchorKuId, selectedIds, key, instanceId) {
  return cmd(app, 'GetKnowledgeContextPackagePreview', {
    purpose: 'knowledge_review',
    anchor: { type: 'knowledge_unit', id: anchorKuId },
    selected_ids: selectedIds,
    ...(instanceId ? { scene_instance_id: instanceId } : {}),
  }, key);
}

function runInputFor(anchorKuId, selectedIds, pv, instanceId, text) {
  const cp = pv.context_package;
  const requested = Array.from(new Set([cp.anchor.id, ...cp.selected_items.map((it) => it.object_id)]));
  return {
    purpose: 'knowledge_review',
    anchor: { type: 'knowledge_unit', id: anchorKuId },
    selected_ids: selectedIds,
    expected_commitment: cp.selection_commitment,
    expected_projection_commitment: pv.agent_projection.projection_commitment,
    expected_generation: pv.generation,
    expected_delivered_ids: requested,
    task_directive: { request_text: text, capability_ids: [], expected_output: 'deliberation_note' },
    scene_instance_id: instanceId,
    scene_preview_id: pv.scene_preview && pv.scene_preview.preview_id ? pv.scene_preview.preview_id : null,
  };
}

const TERMINAL = new Set(['completed', 'stopped', 'cancelled', 'failed', 'termination_pending']);
async function awaitRunTerminal(app, runId, instanceId, timeoutMs = 90000) {
  return waitFor('运行终态 ' + runId, async () => {
    const st = await invoke(app, CH_CMD, {
      command: 'AgentRunStatus', scope: 'local', input: { run_id: runId, scene_instance_id: instanceId },
    });
    if (st && st.ok === true && st.run && TERMINAL.has(st.run.status)) return st.run;
    return null;
  }, timeoutMs);
}

async function runsTotal(app) {
  const st = await invoke(app, CH_CMD, { command: 'AgentRunStatus', scope: 'local', input: {} });
  return st && st.ok === true && st.broker ? Number(st.broker.runs_total || 0) : 0;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p13-'));
  let app = null;
  let win = null;
  try {
    /* ── 阶段 0：播种两条已完成行动 + 复盘 → 激活 triple ── */
    let boot = await launch(tmp, 'ud');
    app = boot.app;
    win = boot.win;
    const seedMain = await seedDoneActionWithReflection(app, win, '完成数学建模作业二的模型检验与灵敏度分析',
      '模型检验做完了：先固定其余参数只扫一个参数，发现结果指标变化很小。', 'p13-seed-b');
    const seedCtrl = await seedDoneActionWithReflection(app, win, '整理相册并备份原始文件',
      '归档前先备份原始文件，目录命名统一带上日期。', 'p13-seed-c');
    await app.close(); app = null;
    await promoteToTripleInMain(boot.ud, tmp);
    boot = await launch(tmp, 'ud');
    app = boot.app;
    win = boot.win;
    const seeded = await seedKnowledge(app, win, tmp, 'p13');
    ok('P1 播种完成：两条带复盘的已完成行动 + 知识单元（锚点可用）',
      seeded.kuIds.length >= 2 && !!seedMain.reflectionId && !!seedCtrl.reflectionId,
      { ku: seeded.kuIds.length, mainRefl: !!seedMain.reflectionId, ctrlRefl: !!seedCtrl.reflectionId,
        reflections: typeOf(await session(win), 'reflection').length });

    /* ══════════ ① 确认与历史 ══════════ */
    const MODELS_BEFORE = typeOf(await session(win), 'model').length;
    const prop1 = await cmd(app, 'ProposeWeeklyModel', {
      action_id: seedMain.actionId, reflection_id: seedMain.reflectionId,
      dimension: '敏感性分析', scope: '固定其他变量',
      content: '先固定其余参数、单参数扫描，可作为本类模型的默认检验步骤。',
    }, 'p13-model-r1');
    const propId1 = (prop1.record && prop1.record.id) || '';
    ok('A1 周复盘形成带出处的认识候选（出处=行动+复盘，状态 hypothesis，未晋升）',
      !!propId1 && prop1.record.object_type === 'model'
      && prop1.record.proposal_status === 'pending'
      && JSON.stringify(prop1.record.proposed_object.supporting_evidence_ids) === JSON.stringify([seedMain.actionId, seedMain.reflectionId]),
      { proposal: propId1, evidence: prop1.record.proposed_object.supporting_evidence_ids });

    // 拒绝：不写入任何 model
    const rej = await cmd(app, 'DecideWeeklyProposal', { proposal_id: propId1, decision: 'rejected' }, 'p13-model-rej');
    ok('A2 拒绝候选后 Model 数量不变（拒绝不晋升、不写正式对象）',
      typeOf(await session(win), 'model').length === MODELS_BEFORE
      && rej.record && rej.record.proposal_status === 'rejected');

    // 编辑后确认 → v1
    const prop2 = await cmd(app, 'ProposeWeeklyModel', {
      action_id: seedMain.actionId, reflection_id: seedMain.reflectionId,
      dimension: '敏感性分析', scope: '固定其他变量',
      content: '先固定其余参数、单参数扫描，可作为本类模型的默认检验步骤。',
    }, 'p13-model-r2');
    const propId2 = (prop2.record && prop2.record.id) || '';
    const conf1 = await cmd(app, 'ConfirmWeeklyProposal', {
      proposal_id: propId2, decision: 'confirmed',
      edited_content: '先固定其余参数、单参数扫描；每次只动一个因子，归因才可靠。',
    }, 'p13-model-c1');
    const v1 = (conf1.objects || []).find((o) => o.type === 'model' && o.model_status === 'hypothesis');
    ok('A3 编辑后确认 → 恰好一版 v1，正文按用户编辑落库，仍是 hypothesis（不是已确认事实）',
      !!v1 && v1.version === 1 && v1.previous_version_id === null
      && /每次只动一个因子/.test(v1.content) && v1.model_status === 'hypothesis',
      v1 && { version: v1.version, status: v1.model_status });

    // 同维度再确认一次 → v2，v1 superseded
    const prop3 = await cmd(app, 'ProposeWeeklyModel', {
      action_id: seedMain.actionId, reflection_id: seedMain.reflectionId,
      dimension: '敏感性分析', scope: '固定其他变量',
      content: '单参数扫描前先做一次全参数基线跑，便于对比灵敏度。',
    }, 'p13-model-r3');
    const propId3 = (prop3.record && prop3.record.id) || '';
    await cmd(app, 'ConfirmWeeklyProposal', { proposal_id: propId3, decision: 'confirmed' }, 'p13-model-c2');
    const modelsAfter = typeOf(await session(win), 'model');
    const v2 = modelsAfter.find((m) => m.version === 2 && m.dimension === '敏感性分析');
    const v1Now = modelsAfter.find((m) => m.id === v1.id);
    ok('A4 同维度再次确认 → v2，previous_version_id 指向 v1，v1 同事务置 superseded',
      !!v2 && v2.previous_version_id === v1.id && v1Now.model_status === 'superseded'
      && modelsAfter.filter((m) => m.dimension === '敏感性分析' && m.model_status !== 'superseded').length === 1,
      { v2: v2 && v2.version, v1: v1Now && v1Now.model_status });

    // 对照认识（不同维度，用于「无关对照照常可用」）
    const propC = await cmd(app, 'ProposeWeeklyModel', {
      action_id: seedCtrl.actionId, reflection_id: seedCtrl.reflectionId,
      dimension: '文件归档', scope: null,
      content: '归档前先备份原始文件，目录命名统一带上日期。',
    }, 'p13-model-rc');
    const propIdC = (propC.record && propC.record.id) || '';
    const confC = await cmd(app, 'ConfirmWeeklyProposal', { proposal_id: propIdC, decision: 'confirmed' }, 'p13-model-cc');
    const vCtrl = (confC.objects || []).find((o) => o.type === 'model' && o.dimension === '文件归档');
    ok('A5 对照认识（不同维度、scope=通用）单独成链 v1', !!vCtrl && vCtrl.version === 1 && vCtrl.scope === null);

    // 条件不适用的对照认识：范围写「非参数检验」，而本次材料（灵敏度分析/时间规划）里没有这个词。
    // 授权成立、运行照常，但这条认识不参与本次运行的上下文，也不产生建议。
    const propG = await cmd(app, 'ProposeWeeklyModel', {
      action_id: seedMain.actionId, reflection_id: seedMain.reflectionId,
      dimension: '非参数检验', scope: '非参数检验',
      content: '做非参数检验前先检查样本独立性，否则结论不成立。',
    }, 'p13-model-rg');
    const propIdG = (propG.record && propG.record.id) || '';
    const confG = await cmd(app, 'ConfirmWeeklyProposal', { proposal_id: propIdG, decision: 'confirmed' }, 'p13-model-cg');
    const vScope = (confG.objects || []).find((o) => o.type === 'model' && o.dimension === '非参数检验');
    ok('A5b 条件不适用的对照认识成链（scope 非空且与材料无关）',
      !!vScope && vScope.version === 1 && vScope.scope === '非参数检验');

    // 冷重启后成长页读到版本链与历史
    await app.close(); app = null;
    boot = await launch(tmp, 'ud');
    app = boot.app;
    win = boot.win;
    await win.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    // 成长页现在有三条认识链（敏感性分析 / 文件归档 / 非参数检验），
    // 必须按 data-dimension 选中目标链，不能取 .first()（排序变了断言就假红）。
    const chainOf = (dimension) => win.locator(`[data-testid="gp-model-chain"][data-dimension="${dimension}"]`).first();
    const chainText = await waitFor('成长页认识链出现', async () => {
      const el = chainOf('敏感性分析');
      if ((await el.count()) === 0) return null;
      return el.innerText();
    }, 25000);
    ok('A6 冷重启后成长页展示当前认识（维度/版本/正文/范围/证据）',
      /敏感性分析/.test(chainText) && /v2/.test(chainText) && /每次只动一个因子|全参数基线跑/.test(chainText),
      chainText.slice(0, 220));
    const histToggle = chainOf('敏感性分析').locator('[data-testid="gp-model-history-toggle"]').first();
    await histToggle.click();
    const histRows = await waitFor('历史版本出现', async () => {
      const rows = chainOf('敏感性分析').locator('[data-testid="gp-model-history-row"]');
      const n = await rows.count();
      if (n === 0) return null;
      const out = [];
      for (let i = 0; i < n; i += 1) out.push(await rows.nth(i).getAttribute('data-version'));
      return out;
    }, 20000);
    ok('A7 历史展开后列出旧版本（旧版仍可见、不被隐藏）',
      histRows.includes('1') && histRows.includes('2'), histRows);

    /* ══════════ ② 实际使用 ══════════ */
    const now = new Date().toISOString();
    const v2Row = typeOf(await session(win), 'model').find((m) => m.version === 2 && m.dimension === '敏感性分析');
    const instA = (await cmd(app, 'SceneInstanceCreate', {
      title: 'P13 场景 A：授权这条认识',
      purpose: 'knowledge_review',
      goal_text: '数学建模类任务里，用已授权的认识辅助建议。',
      material_authorizations: [{ document_id: seeded.docId, authorized_at: now, source_digest: seeded.digest }],
      capability_bindings: [],
      // 收口卡 1 反例：客户端只声明「要授权哪条认识」，版本与证据快照提交空值。
      // 主进程必须从权威档案重算——首片这里会原样保存 0 条证据，plan 阶段的冻结比对
      // 因空集整体跳过，擦掉一条证据后这条认识仍能进新预览。
      model_authorizations: [{
        model_id: v2Row.id,
        version: null,
        authorized_at: now,
        evidence_ids: [],
      }],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p13-inst-a')).instance;
    const instB = (await cmd(app, 'SceneInstanceCreate', {
      title: 'P13 场景 B：不继承',
      purpose: 'knowledge_review',
      goal_text: '同样资料，但没有授权任何认识。',
      material_authorizations: [{ document_id: seeded.docId, authorized_at: now, source_digest: seeded.digest }],
      capability_bindings: [],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p13-inst-b')).instance;
    ok('B1 实例 A 授权一条认识，证据快照由主进程核定（提交空快照也存成完整活体集合）',
      instA.model_authorizations.length === 1
      && instA.model_authorizations[0].model_id === v2Row.id
      && instA.model_authorizations[0].version === v2Row.version
      && instA.model_authorizations[0].evidence_ids.length === v2Row.supporting_evidence_ids.length
      && v2Row.supporting_evidence_ids.every((id) => instA.model_authorizations[0].evidence_ids.includes(id))
      && instB.model_authorizations.length === 0,
      { a: instA.model_authorizations, expected: v2Row.supporting_evidence_ids, b: instB.model_authorizations });

    // 卡 1 反例 2：伪造证据 ID（既不在当前集合、也不存在）不得被保存——核定只看权威。
    const forgedId = '11111111-1111-4111-8111-111111111111';
    const instForged = (await cmd(app, 'SceneInstanceCreate', {
      title: 'P13 场景 F：伪造证据快照',
      purpose: 'knowledge_review',
      goal_text: '提交一份伪造的证据快照，主进程必须忽略它。',
      material_authorizations: [{ document_id: seeded.docId, authorized_at: now, source_digest: seeded.digest }],
      capability_bindings: [],
      model_authorizations: [{
        model_id: v2Row.id, version: v2Row.version, authorized_at: now,
        evidence_ids: [forgedId],
      }],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p13-inst-f')).instance;
    ok('B1b 提交伪造证据 ID 时被权威集合覆盖（不保留调用方给的任何证据 ID）',
      instForged.model_authorizations.length === 1
      && !instForged.model_authorizations[0].evidence_ids.includes(forgedId)
      && instForged.model_authorizations[0].evidence_ids.length === v2Row.supporting_evidence_ids.length,
      instForged.model_authorizations);

    await cmd(app, 'SceneInstanceEnter', { instance_id: instA.instance_id, base_revision: instA.revision }, 'p13-inst-a-enter');
    await cmd(app, 'SceneInstanceEnter', { instance_id: instB.instance_id, base_revision: instB.revision }, 'p13-inst-b-enter');

    const pvA = await previewFor(app, seeded.kuIds[0], seeded.kuIds, 'p13-pv-a', instA.instance_id);
    const ctxA = pvA.scene_scope.model_context;
    ok('B2 实例 A 预览带回 model_context：版本/维度/摘要/证据数/适用原因齐备，不含正文',
      Array.isArray(ctxA) && ctxA.length === 1
      && ctxA[0].model_id === v2Row.id && ctxA[0].version === 2
      && ctxA[0].dimension === '敏感性分析'
      && /^md-[0-9a-f]{24}$/.test(ctxA[0].content_digest)
      && ctxA[0].supporting_evidence_ids.length === v2Row.supporting_evidence_ids.length
      && /敏感性分析/.test(ctxA[0].reason)
      && !/全参数基线跑/.test(JSON.stringify(ctxA)),
      { len: Array.isArray(ctxA) ? ctxA.length : null, ctx: ctxA, scope: v2Row.scope });

    const pvB = await previewFor(app, seeded.kuIds[0], seeded.kuIds, 'p13-pv-b', instB.instance_id);
    ok('B3 实例 B 预览 model_context 为空（授权是实例级，不继承）',
      Array.isArray(pvB.scene_scope.model_context) && pvB.scene_scope.model_context.length === 0,
      pvB.scene_scope.model_context);

    /* ── 收口卡 2：场景本地建议（由这条认识实际推导，不是模板） ── */
    const sugA = pvA.scene_scope.model_suggestion;
    ok('B3a 实例 A 的预览给出一条由该认识推导的建议（正文来自认识内容，不是元数据模板）',
      !!sugA
      && sugA.model_id === v2Row.id && sugA.version === 2
      && sugA.dimension === '敏感性分析'
      && typeof sugA.suggestion === 'string' && sugA.suggestion.length > 0
      && v2Row.content.includes(sugA.suggestion.replace(/…$/, ''))
      && sugA.content_digest === ctxA[0].content_digest,
      { sug: sugA, modelContent: v2Row.content });
    ok('B3b 建议附适用理由（说明凭什么在本次运行里适用）',
      !!sugA && /固定其他变量/.test(sugA.applicability_reason)
      && /2 条有效证据/.test(sugA.applicability_reason)
      && /v2/.test(sugA.applicability_reason),
      sugA && sugA.applicability_reason);
    ok('B3c 未授权的实例 B 预览没有任何建议（不是空壳占位）',
      pvB.scene_scope.model_suggestion === null || pvB.scene_scope.model_suggestion === undefined,
      pvB.scene_scope.model_suggestion);
    ok('B3d 建议不进入外发集合（projection 里没有认识正文）',
      !JSON.stringify(pvA.agent_projection || {}).includes(sugA.suggestion.slice(0, 12))
      && !JSON.stringify(pvA.context_package || {}).includes(sugA.suggestion.slice(0, 12)),
      { projection: Object.keys(pvA.agent_projection || {}) });

    const runA = await cmd(app, 'AgentRunStart', runInputFor(seeded.kuIds[0], seeded.kuIds, pvA, instA.instance_id,
      '数学建模类任务：按已授权的认识安排下一步。'), 'p13-run-a');
    const runIdA = runA.run && runA.run.run_id;
    const doneA = await awaitRunTerminal(app, runIdA, instA.instance_id);
    ok('B4 实例 A 真实运行到终态（认识的授权不阻断运行）', doneA.status === 'completed', doneA.status);

    const summaries = await cmd(app, 'SceneRunSummaryList', { instance_id: instA.instance_id }, 'p13-sum-list');
    const sumA = (summaries.run_summaries || []).find((r) => r.run_id === runIdA);
    ok('B5 运行摘要落盘 model_context，与预览逐字一致（回执可核对是哪一版、凭什么）',
      !!sumA && JSON.stringify(sumA.scope_summary.model_context) === JSON.stringify(ctxA),
      sumA && sumA.scope_summary.model_context);

    // 适用范围：scope=通用 的认识在任意条件下都适用（不误拒）
    const vCtrlNow = typeOf(await session(win), 'model').find((m) => m.id === vCtrl.id);
    const instC = (await cmd(app, 'SceneInstanceCreate', {
      title: 'P13 场景 C：授权通用认识',
      purpose: 'knowledge_review',
      goal_text: '数学建模类任务。',
      material_authorizations: [{ document_id: seeded.docId, authorized_at: now, source_digest: seeded.digest }],
      capability_bindings: [],
      model_authorizations: [{
        model_id: vCtrlNow.id, version: vCtrlNow.version, authorized_at: now,
        evidence_ids: [...vCtrlNow.supporting_evidence_ids],
      }],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p13-inst-c')).instance;
    ok('B6 实例 C 绑定一条 scope=通用 的认识', instC.model_authorizations.length === 1);
    await cmd(app, 'SceneInstanceEnter', { instance_id: instC.instance_id, base_revision: instC.revision }, 'p13-inst-c-enter');
    const pvC = await previewFor(app, seeded.kuIds[0], seeded.kuIds, 'p13-pv-c', instC.instance_id);
    ok('B7 scope=通用 的认识在任意条件下都适用（进入 model_context，不误拒）',
      Array.isArray(pvC.scene_scope.model_context) && pvC.scene_scope.model_context.length === 1
      && pvC.scene_scope.model_context[0].model_id === vCtrlNow.id,
      pvC.scene_scope.model_context);

    /* 条件不适用：授权成立、运行照常，但这条认识不参与本次运行的上下文，也不产生建议。 */
    const vScopeNow = typeOf(await session(win), 'model').find((m) => m.id === vScope.id);
    const instD = (await cmd(app, 'SceneInstanceCreate', {
      title: 'P13 场景 D：授权但条件不适用',
      purpose: 'knowledge_review',
      goal_text: '同样资料，授权的认识范围与本次条件不符。',
      material_authorizations: [{ document_id: seeded.docId, authorized_at: now, source_digest: seeded.digest }],
      capability_bindings: [],
      model_authorizations: [{ model_id: vScopeNow.id, version: null, authorized_at: now, evidence_ids: [] }],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p13-inst-d')).instance;
    await cmd(app, 'SceneInstanceEnter', { instance_id: instD.instance_id, base_revision: instD.revision }, 'p13-inst-d-enter');
    const pvD = await previewFor(app, seeded.kuIds[0], seeded.kuIds, 'p13-pv-d', instD.instance_id);
    ok('B8 条件不适用：授权成立但认识不进入本次上下文，也不给建议（不误给）',
      Array.isArray(pvD.scene_scope.model_context) && pvD.scene_scope.model_context.length === 0
      && (pvD.scene_scope.model_suggestion === null || pvD.scene_scope.model_suggestion === undefined),
      { ctx: pvD.scene_scope.model_context, sug: pvD.scene_scope.model_suggestion });

    /* ── 卡 2 界面证据：真机上用户在场景页看得见这条建议，看不见不该给的建议 ── */
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar-children [data-page="scenes"]').click();
    const openInstance = async (instanceId) => {
      const card = win.locator(`[data-testid="gp-scene-instance-card"][data-instance-id="${instanceId}"]`).first();
      await card.waitFor({ state: 'visible', timeout: 20000 });
      await card.click();
      const pvBtn = win.locator('[data-testid="gp-scene-instance-preview"]').first();
      await pvBtn.waitFor({ state: 'visible', timeout: 20000 });
      await pvBtn.click();
      await waitFor('范围预览出现', async () => {
        const el = win.locator('[data-testid="gp-scene-instance-scope-preview"]').first();
        if ((await el.count()) === 0) return null;
        return (await el.getAttribute('data-instance-id')) === instanceId ? el : null;
      }, 30000);
    };

    await openInstance(instA.instance_id);
    const uiSug = await waitFor('界面出现建议块', async () => {
      const el = win.locator('[data-testid="gp-scene-instance-model-suggestion"]').first();
      if ((await el.count()) === 0) return null;
      return {
        modelId: await el.getAttribute('data-model-id'),
        version: await el.getAttribute('data-version'),
        text: await win.locator('[data-testid="gp-scene-instance-model-suggestion-text"]').first().innerText(),
        why: await win.locator('[data-testid="gp-scene-instance-model-suggestion-why"]').first().innerText(),
      };
    }, 30000);
    ok('B9 界面：授权且适用的场景里，用户看得见一条具体建议（正文来自这条认识）',
      uiSug.modelId === v2Row.id && uiSug.version === '2'
      && v2Row.content.includes(uiSug.text.replace(/…$/, '')),
      uiSug);
    ok('B10 界面：建议附适用理由，且出处可展开（可核对是哪条认识、凭什么）',
      /固定其他变量/.test(uiSug.why)
      && (await win.locator('[data-testid="gp-scene-instance-model-suggestion-source"]').first().count()) === 1,
      uiSug.why);

    await openInstance(instB.instance_id);
    ok('B11 界面：未授权的场景里看不到任何建议（不是空壳占位）',
      (await win.locator('[data-testid="gp-scene-instance-model-suggestion"]').count()) === 0);

    await openInstance(instD.instance_id);
    ok('B12 界面：授权但条件不适用的场景里同样看不到建议',
      (await win.locator('[data-testid="gp-scene-instance-model-suggestion"]').count()) === 0);

    /* ══════════ ③ 撤销授权与擦除证据 ══════════ */
    // 先签发一张预览，再撤销授权 → 旧预览必须被拒（副作用前拒）
    const pvA2 = await previewFor(app, seeded.kuIds[0], seeded.kuIds, 'p13-pv-a2', instA.instance_id);
    const runsBeforeRevoke = await runsTotal(app);
    const removed = await cmd(app, 'SceneInstanceUpdate', {
      instance_id: instA.instance_id, base_revision: pvA2.scene_preview.instance_revision,
      remove_model_ids: [v2Row.id], detail: 'P13 撤销认识授权',
    }, 'p13-inst-a-unbind');
    ok('C1 撤销场景认识授权后实例回到 draft（范围变更必须重新进入复核）',
      removed.instance.model_authorizations.length === 0 && removed.instance.phase === 'draft',
      { phase: removed.instance.phase, n: removed.instance.model_authorizations.length });
    const reEnter = await cmd(app, 'SceneInstanceEnter', {
      instance_id: instA.instance_id, base_revision: removed.instance.revision,
    }, 'p13-inst-a-reenter');
    ok('C2 撤销后重新进入可成功（授权已移除，不再是范围变更）', reEnter.instance.phase === 'active');
    const pvAfterRevoke = await previewFor(app, seeded.kuIds[0], seeded.kuIds, 'p13-pv-a3', instA.instance_id);
    ok('C3 撤销后新预览 model_context 为空（旧认识不再影响建议）',
      Array.isArray(pvAfterRevoke.scene_scope.model_context) && pvAfterRevoke.scene_scope.model_context.length === 0);
    // 用撤销前签发的那张旧预览依据启动：必须被拒且零调用
    const staleRun = await cmdFail(app, 'AgentRunStart',
      runInputFor(seeded.kuIds[0], seeded.kuIds, pvA2, instA.instance_id, 'P13 撤销后用旧依据启动'), 'p13-run-stale');
    ok('C4 撤销授权后提交旧预览依据被拒（不是照常启动）',
      staleRun.code !== 'UNEXPECTED_OK' && /ERR_SCENE_/.test(staleRun.code), staleRun);
    ok('C5 被拒的启动没有新增运行（副作用前拒）', (await runsTotal(app)) === runsBeforeRevoke,
      { before: runsBeforeRevoke, after: await runsTotal(app) });

    // 重新授权 → 擦除一条关键证据（模型对象上按成员移除，逐条活体校验看不见）
    const v2Now = typeOf(await session(win), 'model').find((m) => m.id === v2Row.id);
    const reBind = await cmd(app, 'SceneInstanceUpdate', {
      instance_id: instA.instance_id, base_revision: reEnter.instance.revision,
      append_model_authorizations: [{
        model_id: v2Now.id, version: v2Now.version, authorized_at: now,
        evidence_ids: [...v2Now.supporting_evidence_ids],
      }],
      detail: 'P13 重新授权（用于擦除反例）',
    }, 'p13-inst-a-rebind');
    await cmd(app, 'SceneInstanceEnter', {
      instance_id: instA.instance_id, base_revision: reBind.instance.revision,
    }, 'p13-inst-a-enter2');

    const reqErase = await cmd(app, 'RequestErasure', {
      subject_ref: 'action:' + seedMain.actionId, scope_kind: 'single_object',
      target_kinds: ['growth_object', 'content_body'], hard_delete: false,
      reason: 'P13 反例：擦除关键证据后认识必须停止影响建议',
    }, 'p13-erase-req');
    const eraseObj = (reqErase.objects || []).find((o) => o.type === 'erasure_request');
    if (!eraseObj) throw new Error('擦除申请未落库');
    await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: eraseObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    await waitFor('擦除完成', async () => {
      // 注意：gp:data:erasure-status 的入参就是 requestId 字符串本身（不是 {requestId}）
      const st = await invoke(app, CH_ERASURE_STATUS, eraseObj.id);
      return st && st.ok === true && st.request && st.request.request_status === 'completed' ? st : null;
    }, 60000);
    await waitFor('生成追平', async () => {
      const before = (await session(win)).generation;
      await sleep(1500);
      return (await session(win)).generation === before;
    }, 20000);

    const v2AfterErase = typeOf(await session(win), 'model').find((m) => m.id === v2Row.id);
    ok('C6 擦除关键证据后模型对象上的证据按成员移除（逐条活体校验看不见这条缺失）',
      !!v2AfterErase && !v2AfterErase.supporting_evidence_ids.includes(seedMain.actionId),
      v2AfterErase && v2AfterErase.supporting_evidence_ids);

    const runsBeforeEraseRun = await runsTotal(app);
    const erasePreview = await cmdFail(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'knowledge_review',
      anchor: { type: 'knowledge_unit', id: seeded.kuIds[0] },
      selected_ids: seeded.kuIds,
      scene_instance_id: instA.instance_id,
    }, 'p13-pv-erased');
    ok('C7 擦除关键证据后预览被拒（授权时冻结的证据集合比对发现缺一条）',
      erasePreview.code === 'ERR_SCENE_MODEL_EVIDENCE_INVALID', erasePreview);
    ok('C8 被拒的预览没有新增运行', (await runsTotal(app)) === runsBeforeEraseRun);

    /* 收口卡 1 后半句：证据失效后，同一旧版本重新授权也不得恢复资格。
       注意 v2 此刻仍是非 superseded 的当前版本、model_id 仍存在——客户端完全可以
       再次提交这条 model_id，主进程必须靠「曾经声明过的支持证据」拦下来。 */
    const rebindAfterErase = await cmdFail(app, 'SceneInstanceUpdate', {
      instance_id: instA.instance_id,
      base_revision: (await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id }, 'p13-get-a')).instance.revision,
      append_model_authorizations: [{
        model_id: v2Row.id, version: null, authorized_at: new Date().toISOString(), evidence_ids: [],
      }],
      detail: 'P13 擦除后重新授权（必须被拒）',
    }, 'p13-rebind-after-erase');
    ok('C7b 擦除后重新授权同一旧版本被拒（失效证据不能靠重新授权洗回资格）',
      rebindAfterErase.code === 'ERR_SCENE_MODEL_EVIDENCE_INVALID', rebindAfterErase);

    const afterRebindGet = await cmd(app, 'SceneInstanceGet', { instance_id: instA.instance_id }, 'p13-get-a2');
    ok('C7c 被拒的重新授权没有改动实例（授权集合与相位不变）',
      afterRebindGet.instance.model_authorizations.length === 1
      && afterRebindGet.instance.model_authorizations[0].model_id === v2Row.id,
      afterRebindGet.instance.model_authorizations);

    /* 冷重启：旧认识仍不得影响新建议；对照认识仍可用 */
    await app.close(); app = null;
    boot = await launch(tmp, 'ud');
    app = boot.app;
    win = boot.win;
    const restartPreview = await cmdFail(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'knowledge_review',
      anchor: { type: 'knowledge_unit', id: seeded.kuIds[0] },
      selected_ids: seeded.kuIds,
      scene_instance_id: instA.instance_id,
    }, 'p13-pv-erased-restart');
    ok('C9 冷重启后仍拒（旧认识不能靠重启复活）',
      restartPreview.code === 'ERR_SCENE_MODEL_EVIDENCE_INVALID', restartPreview);
    const ctrlPreview = await previewFor(app, seeded.kuIds[0], seeded.kuIds, 'p13-pv-ctrl', instC.instance_id);
    ok('C10 对照认识（未受擦除影响）与对照场景冷重启后照常可用',
      Array.isArray(ctrlPreview.scene_scope.model_context)
      && ctrlPreview.scene_scope.model_context.length === 1
      && ctrlPreview.scene_scope.model_context[0].model_id === vCtrlNow.id,
      ctrlPreview.scene_scope.model_context);

    console.log(`\nVERIFY_P13_PERSONAL_MODEL_PASS (${pass} assertions)`);
  } finally {
    if (app) { try { await app.close(); } catch { /* ignore */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((e) => {
  console.error('\nVERIFY_P13_PERSONAL_MODEL_FAIL: ' + ((e && e.message) || e));
  if (e && e.stack) console.error(e.stack.split('\n').slice(0, 6).join('\n'));
  process.exitCode = 1;
});
