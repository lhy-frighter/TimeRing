'use strict';
/**
 * M4 首片 hardening：课程大纲 → 可确认行动候选（真机 handler 端到端 + 隔离库 UI 走查）。
 *
 * 本脚本在**真实 Electron 主进程**内通过 ipcMain._invokeHandlers 驱动已注册 handler，
 * 并在隔离 tmp userData / 空库上启动真实窗口走 UI 点击，补上真机链路证据。
 * 不触生产库、不触网。
 *
 * 三阶段纪律（hardening 卡）：
 *   选择预览（零写入）→ 明确保存来源并生成候选（落盘）→ 确认行动。
 *
 * 真实擦除入口：来源失效用 D3b 真机擦除链路验证（先 D2 迁移 + D3a 激活提升为
 * triple_authoritative，再 gp:data:command 登记 RequestErasure(single_object) →
 * execute-erasure），不用测试专用软删代替。
 *
 * 运行：node scripts/verify-m3-m4-syllabus-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');

const FIXTURE = [
  '# 课程大纲（脱敏夹具）',
  '',
  '- 作业一：完成第一章习题，截止 2026-12-01',
  '- 小测：下周进行，具体日期待定',
  '- 期末考试：2026-12-20',
  '- 阅读：第三章（非事项）',
  '- 项目提交：2026-12-05 或 2026-12-08 二选一',
  '- 作业二：完成第二章习题',
  '',
].join('\n');

const CH_CMD = 'gp:data:command';
const CH_PREVIEW = 'gp:data:syllabus-preview';
// 文本导入版（粘贴正文/统一文档导入共用）：与对话框版同计划、同验签，只是来源不进文件
const CH_PREVIEW_TEXT = 'gp:data:syllabus-preview-from-text';
const CH_PERSIST = 'gp:data:syllabus-persist';
const CH_CANDIDATES = 'gp:data:syllabus-candidates';
const CH_CONFIRM = 'gp:data:syllabus-confirm';
const CH_ERASURE_REQUESTS = 'gp:data:erasure-requests';
const CH_ERASURE_STATUS = 'gp:data:erasure-status';
const CH_EXECUTE_ERASURE = 'gp:data:execute-erasure';
const CH_KNOWLEDGE = 'gp:data:source-knowledge';

/** 步 1.2 夹具：同时含「要求」类知识点行与任务行，用于验证原文定位 → 知识点 → 任务候选这条链。 */
const KNOW_FIXTURE = [
  '# 数学建模课程大纲（脱敏夹具）',
  '',
  '要求：先画变量关系图，把模型假设写清楚，再开始检验模型。',
  '作业一：完成一次完整的数学建模时间规划练习，截止 2026-12-20。',
  '',
  '注意：敏感性分析只扫一个参数。',
  '',
  '作业二：完成模型检验与灵敏度分析，截止 2026-12-22。',
  '',
].join('\n');

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

/** 在主进程内驱动已注册 handler，覆写 dialog.showOpenDialog。 */
async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    dialog.showOpenDialog = async () => (opts.canceled
      ? { canceled: true, filePaths: [] }
      : { canceled: false, filePaths: [opts.filePath] });
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath, canceled: !!canceled });
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时: ' + label);
    await new Promise((r) => setTimeout(r, 250));
  }
}

function activeActions(s) {
  return ((s && s.projection && s.projection.objects) || [])
    .filter((o) => o.type === 'action' && o.status === 'active');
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** D2 迁移 + D3a 激活：把 growth-data 库提升为 triple_authoritative（擦除执行前提）。
 *  与 verify-m3-d3b-5-electron.cjs 同一真实入口，不造第二实现。 */
async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  // staging 目录必须逐次唯一：同一 tmp 内二次激活复用同名目录会被判「已绑定 activation_id」拒绝。
  const stagingDir = path.join(tmp, 'staging-b-' + activationId.slice(0, 8));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-result-' + activationId.slice(0, 8) + '.json');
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
  if (out.status !== 'committed_restart_required') {
    throw new Error('主进程激活状态异常: ' + JSON.stringify(out));
  }
}

async function main() {
  console.log('\n── M4 首片 hardening：课程大纲候选真机端到端（三阶段 + 真实擦除）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m4-syllabus-e2e-'));
  const fixtureFile = path.join(tmp, 'outline.md');
  fs.writeFileSync(fixtureFile, FIXTURE, 'utf8');

  let app = null;
  const allResp = [];
  try {
    /* ── T 段：主进程 invoke（隔离库 ud）── */
    const t = await launch(tmp, 'ud');
    app = t.app;
    let win = t.win;
    const session = () => win.evaluate(() => window.electronAPI.gpData.session());
    const candidates = () => win.evaluate(() => window.electronAPI.gpData.syllabusCandidates());

    /* T1 通道注册 + preload 桥 */
    const keys = await app.evaluate(({ ipcMain }) =>
      [...ipcMain._invokeHandlers.keys()].filter((k) => k.includes('syllabus')), null);
    ok('T1 M4 恰 5 通道（preview/preview-from-text/persist/candidates/confirm）且全部注册',
      keys.length === 5 && [CH_PREVIEW, CH_PREVIEW_TEXT, CH_PERSIST, CH_CANDIDATES, CH_CONFIRM].every((c) => keys.includes(c)),
      keys.join(','));
    ok('T1b 测试用 invalidate-source 通道不在生产注册',
      !keys.some((k) => k.includes('invalidate')), keys.join(','));
    const preloadKeys = await win.evaluate(() => {
      const b = window.electronAPI?.gpData;
      return b ? Object.keys(b).filter((k) => k.includes('syllabus')) : [];
    });
    ok('T1c preload 恰 5 桥，invalidate 不暴露',
      preloadKeys.length === 5 && ['syllabusPreview', 'syllabusPreviewFromText', 'syllabusPersist', 'syllabusCandidates', 'syllabusConfirm']
        .every((k) => preloadKeys.includes(k)), preloadKeys.join(','));

    /* T2 取消选择 → 零写入 */
    const cancel = await invoke(app, CH_PREVIEW, null, null, true);
    allResp.push(cancel);
    ok('T2 取消 → canceled:true 且不返回候选', cancel.ok === true && cancel.canceled === true
      && !cancel.sourceDigest && !cancel.candidates, JSON.stringify(cancel));
    const s0 = await session();
    ok('T2b 取消后库内零写入（无对象/候选/行动）',
      s0.ok === true && ((s0.projection?.objects) || []).length === 0
      && (await candidates()).candidates.length === 0 && activeActions(s0).length === 0);

    /* T3 预览零写入 */
    const p1 = await invoke(app, CH_PREVIEW, null, fixtureFile, false);
    allResp.push(p1);
    ok('T3 预览返回 5 候选摘要 + 一次性 previewId（不落盘）',
      p1.ok === true && p1.canceled === false && p1.candidateCount === 5
      && Array.isArray(p1.candidates) && p1.candidates.length === 5
      && typeof p1.sourceDigest === 'string' && p1.sourceDigest.length > 0
      && typeof p1.previewId === 'string' && p1.previewId.length > 0, JSON.stringify(p1));
    ok('T3b 预览后库内仍零写入（无 document/事件/候选）',
      ((await session()).projection?.objects || []).length === 0
      && (await candidates()).candidates.length === 0);
    ok('T3c 预览响应不下发原文/绝对路径',
      !JSON.stringify(p1).includes(FIXTURE.slice(0, 20)) && !JSON.stringify(p1).includes(tmp));

    /* T3d 保存来源（persist）→ 落盘：必须携带预览返回的一次性 previewId */
    const persist1 = await invoke(app, CH_PERSIST, { sourceDigest: p1.sourceDigest, previewId: p1.previewId }, null, false);
    allResp.push(persist1);
    ok('T3d persist 落盘 1 document + 6 事件 + 5 候选',
      persist1.ok === true && persist1.appliedObjects === 1 && persist1.appliedEvents === 6
      && persist1.candidateCount === 5, JSON.stringify(persist1));
    const cands1 = (await candidates()).candidates;
    ok('T3e 候选投影 5 条且来源 active、未确认',
      cands1.length === 5 && cands1.every((c) => c.sourceActive === true && c.confirmed === false),
      'count=' + cands1.length);

    /* T4 日期判定：只有明确截止/提交才填 due_date；未声明用途 → unspecified 不填 */
    const explicit = cands1.filter((c) => c.dateStatus === 'explicit');
    const unspecified = cands1.filter((c) => c.dateStatus === 'unspecified');
    const ambiguous = cands1.filter((c) => c.dateStatus === 'ambiguous');
    const missing = cands1.filter((c) => c.dateStatus === 'missing');
    ok('T4a explicit 1 条填 dueDate；未声明用途（期末考试）→ unspecified 1 条 dueDate null',
      explicit.length === 1 && explicit.every((c) => typeof c.dueDate === 'string' && c.dueDate.length > 0)
      && unspecified.length === 1 && unspecified.every((c) => c.dueDate === null),
      'exp=' + explicit.length + ' unspec=' + unspecified.length);
    ok('T4b ambiguous 2 条 + missing 1 条 dueDate 恒 null 且不自动补齐',
      ambiguous.length === 2 && missing.length === 1
      && [...ambiguous, ...missing].every((c) => c.dueDate === null)
      && [...ambiguous, ...missing].every((c) => /未自动补齐|待确认|待定/.test(c.dateNote || '')),
      'amb=' + ambiguous.length + ' miss=' + missing.length);
    ok('T4c 确认前库内无 action（不写日历/不触发提醒）', activeActions(await session()).length === 0);

    /* T5 重复导入 → 幂等零写入 */
    const p2 = await invoke(app, CH_PREVIEW, null, fixtureFile, false);
    allResp.push(p2);
    const persist2 = await invoke(app, CH_PERSIST, { sourceDigest: p2.sourceDigest, previewId: p2.previewId }, null, false);
    allResp.push(persist2);
    ok('T5 重复导入同一文件 → commitDomain 幂等零写入（零对象零事件）',
      persist2.ok === true && persist2.appliedObjects === 0 && persist2.appliedEvents === 0,
      JSON.stringify(persist2));
    ok('T5b 重复导入不刷重复候选',
      (await candidates()).candidates.length === 5);

    /* T5c 一次性 previewId 已被 T3d 消费 → 再次 persist 拒绝（旧凭据不可复用） */
    const persist3 = await invoke(app, CH_PERSIST, { sourceDigest: p1.sourceDigest, previewId: p1.previewId }, null, false);
    allResp.push(persist3);
    ok('T5c 已消费的 previewId 再次 persist → 拒绝且零写入',
      persist3.ok === false && persist3.code === 'ERR_SYLLABUS_PREVIEW_INVALID'
      && persist3.appliedObjects === undefined, JSON.stringify(persist3));

    /* T5d 同正文不同文件名：previewId 逐一绑定，旧预览不能保存另一份来源。
       必须用尚未入库的新正文——若复用已导入正文，commitDomain 幂等跳过会保留
       旧文件名，无法证明「这次确实新写入的是 A」。 */
    const bindContent = '# 课程大纲（绑定验证用）\n- 作业三：完成第三章习题，截止 2026-12-15\n';
    const bindA = path.join(tmp, 'bind-a.md');
    const bindB = path.join(tmp, 'bind-b.md');
    fs.writeFileSync(bindA, bindContent, 'utf8');
    fs.writeFileSync(bindB, bindContent, 'utf8');
    const pa = await invoke(app, CH_PREVIEW, null, bindA, false);
    const pb = await invoke(app, CH_PREVIEW, null, bindB, false);
    allResp.push(pa, pb);
    ok('T5d-1 同正文不同文件名 → 两次预览各自独立 previewId（不共享单槽）',
      pa.ok && pb.ok && pa.sourceDigest === pb.sourceDigest
      && typeof pa.previewId === 'string' && typeof pb.previewId === 'string'
      && pa.previewId !== pb.previewId,
      'da=' + (pa.previewId || '').slice(0, 8) + ' db=' + (pb.previewId || '').slice(0, 8));
    const persistA = await invoke(app, CH_PERSIST, { sourceDigest: pa.sourceDigest, previewId: pa.previewId }, null, false);
    allResp.push(persistA);
    const bindDoc = ((await session()).projection?.objects || [])
      .find((o) => o.type === 'document' && o.metadata && o.metadata.filename === 'bind-a.md');
    ok('T5d-2 用 A 的 previewId 落盘 → 真实新写入 A 的计划（appliedObjects=1 且文件名为 A）',
      persistA.ok === true && persistA.appliedObjects === 1
      && !!bindDoc && bindDoc.metadata.filename === 'bind-a.md',
      'applied=' + persistA.appliedObjects + ' file=' + (bindDoc && bindDoc.metadata.filename));
    const persistA2 = await invoke(app, CH_PERSIST, { sourceDigest: pa.sourceDigest, previewId: pa.previewId }, null, false);
    allResp.push(persistA2);
    ok('T5d-3 A 的 previewId 已一次性消费 → 复用被拒',
      persistA2.ok === false && persistA2.code === 'ERR_SYLLABUS_PREVIEW_INVALID', JSON.stringify(persistA2));

    /* T7 确认一条 → 行动 +1（限定被擦来源 outline.md，保证 T8「已确认行动保留」语义成立） */
    const target = cands1.find((c) => c.dateStatus === 'explicit' && c.sourceFileName === 'outline.md');
    const beforeAct = activeActions(await session()).length;
    const c1 = await invoke(app, CH_CONFIRM, { candidateId: target.candidateId }, null, false);
    allResp.push(c1);
    ok('T7 确认一条 → 行动数 +1 且 alreadyConfirmed=false',
      c1.ok === true && c1.alreadyConfirmed === false && c1.appliedObjects === 1
      && activeActions(await session()).length === beforeAct + 1, JSON.stringify(c1));

    /* T6 重复确认 → 幂等 */
    const c2 = await invoke(app, CH_CONFIRM, { candidateId: target.candidateId }, null, false);
    allResp.push(c2);
    ok('T6 重复确认 → alreadyConfirmed:true 零写入',
      c2.ok === true && c2.alreadyConfirmed === true && c2.appliedObjects === 0
      && activeActions(await session()).length === beforeAct + 1, JSON.stringify(c2));

    /* T8 真实擦除入口：先提升 triple，再登记 RequestErasure(single_object) → execute → 旧候选被拒 */
    const docObj = ((await session()).projection?.objects || [])
      .find((o) => o.type === 'document' && o.metadata && o.metadata.filename === 'outline.md');
    ok('T8a 库内存在来源 document', !!docObj && typeof docObj.id === 'string');
    const docId = docObj.id;

    await app.close();
    app = null;
    await promoteToTripleInMain(t.ud, tmp);
    const t2 = await launch(tmp, 'ud');
    app = t2.app;
    win = t2.win;
    ok('T8a2 库已提升为 triple_authoritative（真实激活入口）', true);

    // 擦除前先记下一个未确认候选 ID：擦除收敛后用它调**正式确认 handler**，
    // 不在测试里自造 {ok:false}（closeout ③）。
    const listBeforeErase = (await candidates()).candidates;
    // 只统计被擦除来源（outline.md）的候选：T5d 另写入的 bind-a.md 不在本次擦除范围。
    const outlineCandIds = listBeforeErase
      .filter((c) => c.sourceFileName === 'outline.md')
      .map((c) => c.candidateId);
    const pendingBeforeErase = listBeforeErase
      .find((c) => c.sourceFileName === 'outline.md' && !c.confirmed && c.sourceActive);
    ok('T8a3 擦除前存在未确认候选，可供擦除后真实拒绝验证',
      !!pendingBeforeErase && typeof pendingBeforeErase.candidateId === 'string',
      'pending=' + (pendingBeforeErase && pendingBeforeErase.candidateId));
    // 擦除前预览一次，留作「擦除前预览、收敛后保存旧预览」反例（closeout ①②）。
    const preErasePreview = await invoke(app, CH_PREVIEW, null, fixtureFile, false);
    allResp.push(preErasePreview);

    const reg = await invoke(app, CH_CMD, {
      command: 'RequestErasure', scope: 'local',
      input: { subject_ref: 'document:' + docId, scope_kind: 'single_object', target_kinds: ['growth_object', 'content_body'], hard_delete: false },
    }, null, false);
    allResp.push(reg);
    ok('T8b 真实擦除登记成功且即 ready（single_object）',
      reg && reg.ok === true && reg.execution_availability === 'ready',
      'code=' + (reg && reg.code) + ' avail=' + (reg && reg.execution_availability));
    const reqList = await invoke(app, CH_ERASURE_REQUESTS, null, null, false);
    const reqObj = ((reqList && reqList.requests) || []).find((r) => r.subject_ref === 'document:' + docId)
      || ((reqList && reqList.requests) || [])[0];
    ok('T8c 擦除请求可查询且绑定目标 document',
      reqObj && typeof reqObj.id === 'string' && reqObj.scope_kind === 'single_object',
      JSON.stringify(reqObj && { id: reqObj.id, scope: reqObj.scope_kind, subject: reqObj.subject_ref }));
    const exec = await invoke(app, CH_EXECUTE_ERASURE, { requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed' }, null, false);
    allResp.push(exec);
    ok('T8d 真实擦除执行已受理',
      exec && exec.ok === true, 'code=' + (exec && exec.code) + ' msg=' + (exec && exec.message));
    // 等待条件收紧为「completed 且维护门 idle」：只到任意终态不够——
    // 门未释放时确认会被 ERR_ERASURE_RECOVERY_REQUIRED 拒，不能拿它冒充来源失效。
    // bootstrap_decision 由 erasure-status 视图带出（liveBootstrapDecision()）。
    await waitFor(async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, reqObj.id, null, false);
      const rs = st && st.request && st.request.request_status;
      const bd = st && st.request && st.request.bootstrap_decision;
      return rs === 'completed' && bd === 'idle';
    }, 60000, '擦除请求 completed 且维护门 idle');
    // 轮询直到被擦来源（outline.md）的候选失效：文档驱动投影随源移除，
    // 或源被墓碑化后 sourceActive=false。T5d 写入的 bind-a.md 不在擦除范围，不参与判定。
    await waitFor(async () => {
      const list = (await candidates()).candidates;
      const stillActive = (list || []).filter((c) => outlineCandIds.includes(c.candidateId) && c.sourceActive !== false);
      return stillActive.length === 0;
    }, 60000, '来源擦除收敛（outline.md 候选全部失效）');
    const listAfter = (await candidates()).candidates;
    const outlineAfter = (listAfter || []).filter((c) => outlineCandIds.includes(c.candidateId));
    ok('T8e 真机擦除后被擦来源失效（outline.md 候选清空或全部 sourceActive=false）',
      outlineAfter.length === 0 || outlineAfter.every((c) => c.sourceActive === false),
      'outline残留=' + outlineAfter.length + '/' + outlineCandIds.length);
    const docAfter = ((await session()).projection?.objects || []).find((o) => o.id === docId);
    ok('T8f 来源 document 已被真机擦除（移除或不再 active）',
      !docAfter || docAfter.status !== 'active', 'status=' + (docAfter && docAfter.status));
    // 门已 idle：先快照确认前的库状态（行动列表），再调正式确认 handler，比较前后。
    // 仍保留稳定码轮询作为兜底（正常情况下门已 idle，应立即返回稳定码）。
    const actionsBeforeConfirm = activeActions(await session());
    const actBefore8 = actionsBeforeConfirm.length;
    let c3 = null;
    await waitFor(async () => {
      c3 = await invoke(app, CH_CONFIRM, { candidateId: pendingBeforeErase.candidateId }, null, false);
      return !!(c3 && c3.code !== 'ERR_ERASURE_RECOVERY_REQUIRED');
    }, 60000, '确认返回稳定码（门已 idle）');
    allResp.push(c3);
    const actionsAfterConfirm = activeActions(await session());
    ok('T8g 擦除收敛后用旧候选 ID 调正式确认 → 稳定拒绝且零写入（行动列表前后一致）',
      c3 && c3.ok === false
      && (c3.code === 'ERR_SYLLABUS_SOURCE_INVALID' || c3.code === 'ERR_SYLLABUS_CANDIDATE_MISSING')
      && actionsAfterConfirm.length === actBefore8,
      'code=' + (c3 && c3.code) + ' before=' + actBefore8 + ' after=' + actionsAfterConfirm.length);
    ok('T8h 已确认行动不被擦除连带清除（用户已确认的真实行动保留）',
      actionsAfterConfirm.length === beforeAct + 1,
      'actions=' + actionsAfterConfirm.length);
    // closeout 反例②：擦除前预览、收敛后尝试保存旧预览 → 库版本已变，旧预览必须失效。
    const stalePersist = await invoke(app, CH_PERSIST, { sourceDigest: preErasePreview.sourceDigest, previewId: preErasePreview.previewId }, null, false);
    allResp.push(stalePersist);
    ok('T8i 擦除前预览、收敛后保存旧预览 → 拒绝（库已变化，旧预览失效）',
      stalePersist && stalePersist.ok === false
      && (stalePersist.code === 'ERR_SYLLABUS_STALE_PREVIEW' || stalePersist.code === 'ERR_SYLLABUS_PREVIEW_INVALID'),
      'code=' + (stalePersist && stalePersist.code));

    /* T9 错误响应不泄漏 tmp 绝对路径 */
    const blob = JSON.stringify(allResp);
    const leaked = blob.includes(tmp) || blob.includes(tmp.replace(/\\/g, '/'));
    ok('T9 全部响应不泄漏 tmp 绝对路径', !leaked);

    await app.close();
    app = null;

    /* ── UI 段：新隔离库真实点击（ud-ui）── */
    const u = await launch(tmp, 'ud-ui');
    app = u.app;
    const win2 = u.win;
    const consoleMsgs = [];
    win2.on('console', (m) => consoleMsgs.push(m.type() + ': ' + m.text()));
    win2.on('pageerror', (e) => consoleMsgs.push('pageerror: ' + (e && e.message)));
    const session2 = () => win2.evaluate(() => window.electronAPI.gpData.session());
    const candidates2 = () => win2.evaluate(() => window.electronAPI.gpData.syllabusCandidates());

    /* U1 侧栏按钮 → 面板 → 选大纲 → 面板显示候选但库内零写入 */
    const actU0 = activeActions(await session2()).length;
    await win2.click('#gp-sidebar-syllabus');
    await win2.waitForSelector('#gp-syllabus-panel', { timeout: 5000 });
    ok('U1a 面板可见', await win2.isVisible('#gp-syllabus-panel'));
    // S3 起课程大纲走 renderer 侧全格式解码（docx/pdf/xlsx…），不再 mock 主进程 dialog：
    // 直接把文件交给隐藏 input，等价于用户在选择器里选中这份大纲。
    await win2.locator('#gp-syllabus-file').setInputFiles(fixtureFile);
    await win2.waitForFunction(
      () => document.querySelectorAll('[data-candidate-id]').length === 5,
      null, { timeout: 15000 });
    ok('U1b 预览后面板显示 5 张候选卡', true);
    ok('U1c 预览后**库内候选数为 0（预览零写入）**',
      (await candidates2()).candidates.length === 0,
      'store=' + (await candidates2()).candidates.length);
    ok('U1d 预览后行动数不变', activeActions(await session2()).length === actU0, 'before=' + actU0);
    ok('U1e 状态文案提示尚未保存',
      /尚未保存/.test(await win2.textContent('#gp-syllabus-status') || ''));
    const persistBtn = await win2.$('#gp-syllabus-persist');
    ok('U1f 「保存来源」按钮存在且可点（预览后启用）',
      persistBtn !== null && await persistBtn.isEnabled());

    /* U1g 点击保存来源 → 库内候选 5 条 */
    await persistBtn.click();
    await win2.waitForFunction(() => /已保存来源/.test(document.getElementById('gp-syllabus-status')?.textContent || ''),
      null, { timeout: 8000 });
    ok('U1g 保存来源后库内候选 5 条',
      (await candidates2()).candidates.length === 5, 'store=' + (await candidates2()).candidates.length);
    ok('U1h 保存后状态文案含写入说明',
      /已保存来源/.test(await win2.textContent('#gp-syllabus-status') || ''));

    /* U2 点击确认一条 → 状态文案 + 行动数 +1 */
    const actU1 = activeActions(await session2()).length;
    await win2.waitForFunction(
      () => document.querySelector('button[data-confirm-id]:not([disabled])') !== null,
      null, { timeout: 8000 });
    const confirmBtn = await win2.$('button[data-confirm-id]:not([disabled])');
    ok('U2a 保存后存在可确认候选按钮', confirmBtn !== null);
    const candidateId = await confirmBtn.getAttribute('data-confirm-id');
    await confirmBtn.click();
    await win2.waitForFunction(
      () => /已确认/.test(document.getElementById('gp-syllabus-status')?.textContent || '')
        && /行动列表/.test(document.getElementById('gp-syllabus-status')?.textContent || ''),
      null, { timeout: 8000 });
    const statusText = await win2.textContent('#gp-syllabus-status');
    ok('U2b 确认后状态文案含已确认+行动列表新增',
      /已确认/.test(statusText || '') && /行动列表/.test(statusText || ''), statusText);
    ok('U2c 确认一条后行动数恰 +1',
      activeActions(await session2()).length === actU1 + 1,
      'before=' + actU1 + ' after=' + activeActions(await session2()).length);

    /* U3 出处回查 */
    const card = await win2.$(`#gp-syllabus-candidate-${candidateId}`);
    const cardText = await card.textContent();
    ok('U3a 卡片含来源文件名', /outline\.md/.test(cardText || ''), cardText && cardText.slice(0, 60));
    ok('U3b 卡片含行号与字符偏移',
      /第 \d+ 行/.test(cardText || '') && /字符偏移 \d+/.test(cardText || ''));
    ok('U3c 卡片含提取理由与出处',
      /提取理由/.test(cardText || '') && /出处/.test(cardText || ''));

    /* U4 重启后候选仍 5 条、出处仍可查、行动仍 +1 */
    const actU2 = activeActions(await session2()).length;
    await app.close();
    app = null;
    const r = await launch(tmp, 'ud-ui');
    app = r.app;
    const win3 = r.win;
    const candsReopen = (await win3.evaluate(() => window.electronAPI.gpData.syllabusCandidates())).candidates;
    ok('U4a 重启后候选仍 5 条', candsReopen.length === 5, 'count=' + candsReopen.length);
    const confirmedReopen = candsReopen.find((c) => c.candidateId === candidateId);
    ok('U4b 重启后该候选已确认标记保留',
      confirmedReopen && confirmedReopen.confirmed === true,
      JSON.stringify(confirmedReopen && confirmedReopen.confirmed));
    ok('U4c 重启后出处仍可查（sourceActive + sourceFileName）',
      confirmedReopen && confirmedReopen.sourceActive === true
      && confirmedReopen.sourceFileName === 'outline.md',
      JSON.stringify(confirmedReopen && confirmedReopen.sourceFileName));
    ok('U4d 重启后行动数仍 +1',
      activeActions(await win3.evaluate(() => window.electronAPI.gpData.session())).length === actU2,
      'before=' + actU2);

    /* ── T10 大纲确认的行动单独擦除（本轮收口：metadata 不再持有行动 UUID）──
       同一隔离 profile：导入大纲 → 确认行动 A 与 B → 单独擦除 A →
       收敛后原大纲与 B 仍可用；A 的旧候选/旧确认/命令重放都不能让 A 复活；冷重启结论一致。 */
    await app.close();
    app = null;
    const e = await launch(tmp, 'ud-act');
    app = e.app;
    let win4 = e.win;
    const session4 = () => win4.evaluate(() => window.electronAPI.gpData.session());
    const candidates4 = () => win4.evaluate(() => window.electronAPI.gpData.syllabusCandidates());

    const p4 = await invoke(app, CH_PREVIEW, null, fixtureFile, false);
    allResp.push(p4);
    const persist4 = await invoke(app, CH_PERSIST, { sourceDigest: p4.sourceDigest, previewId: p4.previewId }, null, false);
    allResp.push(persist4);
    ok('T10a 独立库导入大纲 → 5 候选落盘',
      persist4.ok === true && persist4.candidateCount === 5 && persist4.appliedObjects === 1,
      JSON.stringify({ applied: persist4.appliedObjects, cands: persist4.candidateCount }));

    const c4 = (await candidates4()).candidates.filter((c) => c.sourceFileName === 'outline.md');
    const candA = c4[0];
    const candB = c4[1];
    const docId4 = candA.sourceDocumentId;
    const rA = await invoke(app, CH_CONFIRM, { candidateId: candA.candidateId }, null, false);
    const rB = await invoke(app, CH_CONFIRM, { candidateId: candB.candidateId }, null, false);
    allResp.push(rA, rB);
    ok('T10b 确认两条候选 → 两条 active 行动（A/B 均由大纲确认产生）',
      rA.ok === true && rB.ok === true && rA.actionId === candA.candidateId
      && rB.actionId === candB.candidateId
      && activeActions(await session4()).length === 2,
      'actions=' + activeActions(await session4()).length);

    // 擦除执行前提：提升为 triple_authoritative（真实激活入口，restart-required）
    await app.close();
    app = null;
    await promoteToTripleInMain(e.ud, tmp);
    const e2 = await launch(tmp, 'ud-act');
    app = e2.app;
    win4 = e2.win;
    ok('T10c 库已提升为 triple_authoritative（真实激活入口）', true);

    const regA = await invoke(app, CH_CMD, {
      command: 'RequestErasure', scope: 'local',
      input: {
        subject_ref: 'action:' + candA.candidateId, scope_kind: 'single_object',
        target_kinds: ['growth_object', 'content_body'], hard_delete: false,
      },
    }, null, false);
    allResp.push(regA);
    ok('T10d 大纲确认的行动 A 可单独登记擦除（不再被 open-dict 引用阻断）',
      regA && regA.ok === true && regA.execution_availability === 'ready',
      'code=' + (regA && regA.code) + ' avail=' + (regA && regA.execution_availability));
    const reqListA = await invoke(app, CH_ERASURE_REQUESTS, null, null, false);
    const reqA = ((reqListA && reqListA.requests) || [])
      .find((r) => r.subject_ref === 'action:' + candA.candidateId);
    ok('T10e 擦除请求可查询且绑定目标行动 A',
      !!reqA && reqA.scope_kind === 'single_object',
      JSON.stringify(reqA && { id: reqA.id, subject: reqA.subject_ref }));

    const execA = await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: reqA.id, confirmation: 'gp-erasure-confirm-v1',
      unmappedKeysPolicy: 'tombstone_all_confirmed',
    }, null, false);
    allResp.push(execA);
    ok('T10f 大纲行动单独擦除执行被受理（不再是 ERR_ERASURE_BLOCKING / UNMAPPABLE_KEYS）',
      execA && execA.ok === true,
      'code=' + (execA && execA.code) + ' msg=' + (execA && execA.message));
    await waitFor(async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, reqA.id, null, false);
      // 收敛判据必须同时看「请求 completed」「启动分类 idle」「维护门 idle」三者：
      // 只看前两者会撞上收敛瞬间的时间差（分类已 idle、门仍持锁），
      // 后续业务写就会拿到 ERR_ERASURE_IN_PROGRESS 的假失败。
      return st && st.request && st.request.request_status === 'completed'
        && st.request.bootstrap_decision === 'idle'
        && st.maintenance && st.maintenance.state === 'idle';
    }, 60000, '行动 A 擦除收敛且维护门 idle');

    const objsA = (await session4()).projection?.objects || [];
    const actA = objsA.find((o) => o.id === candA.candidateId);
    const actB = objsA.find((o) => o.id === candB.candidateId);
    const doc4 = objsA.find((o) => o.id === docId4);
    ok('T10g 收敛后行动 A 已移除或不再 active',
      !actA || actA.status !== 'active', 'status=' + (actA && actA.status));
    ok('T10h 收敛后原大纲仍可用（未被连带擦除）',
      !!doc4 && doc4.status === 'active', 'status=' + (doc4 && doc4.status));
    ok('T10i 收敛后另一条行动 B 仍可用（未受连带影响）',
      !!actB && actB.status === 'active' && actB.type === 'action',
      'status=' + (actB && actB.status));
    const viewAfter = (await candidates4()).candidates;
    const viewB = viewAfter.find((c) => c.candidateId === candB.candidateId);
    ok('T10j 大纲候选投影仍可用：B 的候选仍在、已确认、来源 active',
      !!viewB && viewB.confirmed === true && viewB.sourceActive === true,
      JSON.stringify(viewB && { c: viewB.confirmed, s: viewB.sourceActive }));

    // A 的旧候选 / 旧确认 / 命令重放都不能让 A 复活
    const replayConfirm = await invoke(app, CH_CONFIRM, { candidateId: candA.candidateId }, null, false);
    allResp.push(replayConfirm);
    ok('T10k 用 A 的旧候选 ID 再确认 → 稳定拒绝且零写入（旧确认不能让 A 复活）',
      replayConfirm && replayConfirm.ok === false
      && ['ERR_SYLLABUS_CANDIDATE_MISSING', 'ERR_SYLLABUS_SOURCE_INVALID'].includes(replayConfirm.code)
      && !((await session4()).projection?.objects || []).some((o) => o.id === candA.candidateId && o.status === 'active'),
      'code=' + (replayConfirm && replayConfirm.code));
    const replayPersist = await invoke(app, CH_PERSIST, { sourceDigest: p4.sourceDigest, previewId: p4.previewId }, null, false);
    allResp.push(replayPersist);
    ok('T10l 重放导入（旧 previewId/旧摘要）→ 拒绝且不重建 A',
      replayPersist && replayPersist.ok === false
      && !((await session4()).projection?.objects || []).some((o) => o.id === candA.candidateId && o.status === 'active'),
      'code=' + (replayPersist && replayPersist.code));

    // 冷重启：结论一致
    await app.close();
    app = null;
    const e3 = await launch(tmp, 'ud-act');
    app = e3.app;
    const win5 = e3.win;
    const s5 = await win5.evaluate(() => window.electronAPI.gpData.session());
    const objs5 = s5.projection?.objects || [];
    const actA5 = objs5.find((o) => o.id === candA.candidateId);
    const actB5 = objs5.find((o) => o.id === candB.candidateId);
    const doc5 = objs5.find((o) => o.id === docId4);
    const view5 = (await win5.evaluate(() => window.electronAPI.gpData.syllabusCandidates())).candidates;
    const viewB5 = view5.find((c) => c.candidateId === candB.candidateId);
    ok('T10m 冷重启后结论一致：A 不在、大纲在、B 在、B 的候选仍可查',
      (!actA5 || actA5.status !== 'active')
      && !!doc5 && doc5.status === 'active'
      && !!actB5 && actB5.status === 'active'
      && !!viewB5 && viewB5.confirmed === true && viewB5.sourceActive === true,
      JSON.stringify({
        a: actA5 && actA5.status, doc: doc5 && doc5.status,
        b: actB5 && actB5.status, vb: viewB5 && viewB5.sourceActive,
      }));

    /* ── T11 擦除后重新选择同一份文件、取得新凭据、走真实保存入口 ──
       与 T10l（重放旧 previewId）不同：这里是完整三阶段真实路径，
       证明「重新导入不会把已擦除的 A 重建出来」，并记录实际稳定结果。 */
    const genBeforeReimport = s5.generation;
    const session5 = () => win5.evaluate(() => window.electronAPI.gpData.session());
    const candidates5 = () => win5.evaluate(() => window.electronAPI.gpData.syllabusCandidates());
    const p5 = await invoke(app, CH_PREVIEW, null, fixtureFile, false);
    allResp.push(p5);
    ok('T11a 重新选择同一份文件 → 取得新的预览凭据（与擦除前不同）',
      !!p5 && p5.ok === true && typeof p5.previewId === 'string'
      && p5.previewId !== p4.previewId && p5.sourceDigest === p4.sourceDigest,
      JSON.stringify({
        ok: p5 && p5.ok, fresh: p5 && p5.previewId !== p4.previewId,
        digestSame: p5 && p5.sourceDigest === p4.sourceDigest,
      }));
    ok('T11b 新预览仍按原稿解析出候选，且预览阶段零写入',
      !!p5 && Array.isArray(p5.candidates) && p5.candidates.length === 5
      && (await session5()).generation === genBeforeReimport,
      'cands=' + (p5 && p5.candidates && p5.candidates.length));

    const persist5 = await invoke(app, CH_PERSIST, { sourceDigest: p5.sourceDigest, previewId: p5.previewId }, null, false);
    allResp.push(persist5);
    const genAfterReimport = (await session5()).generation;
    // 实际稳定结果：擦除把该来源的导入命令键一并封存，重新保存同一版本被稳定拒绝
    // （ERR_CONTENT_ERASED 墓碑），零写入、不新建第二份权威事实。
    ok('T11c 重新保存同一来源 → 稳定拒绝且零写入（导入命令键已随擦除封存，不重建权威事实）',
      !!persist5 && persist5.ok === false
      && persist5.code === 'ERR_CONTENT_ERASED'
      && genAfterReimport === genBeforeReimport,
      JSON.stringify({
        ok: persist5 && persist5.ok, code: persist5 && persist5.code,
        message: persist5 && persist5.message,
        gen: genBeforeReimport + '->' + genAfterReimport,
      }));

    const objsR = (await session5()).projection?.objects || [];
    const actAR = objsR.find((o) => o.id === candA.candidateId);
    const actBR = objsR.find((o) => o.id === candB.candidateId);
    const docR = objsR.find((o) => o.id === docId4);
    ok('T11d 重新导入后已擦除的行动 A 未被重建（旧候选与旧行动都没有复活）',
      !actAR || actAR.status !== 'active', 'a=' + (actAR && actAR.status));
    ok('T11e 重新导入后原大纲与行动 B 仍可用',
      !!docR && docR.status === 'active' && !!actBR && actBR.status === 'active',
      JSON.stringify({ doc: docR && docR.status, b: actBR && actBR.status }));

    const viewR = (await candidates5()).candidates;
    ok('T11f 候选集合稳定：B 仍已确认且来源有效，A 的候选没有重建出来',
      !!viewR.find((c) => c.candidateId === candB.candidateId && c.confirmed === true && c.sourceActive === true)
      && !viewR.some((c) => c.candidateId === candA.candidateId && c.confirmed === true),
      'count=' + viewR.length);
    ok('T11g 行动集合未增长：仍只有 B 一条 active 行动',
      activeActions(await session5()).length === 1,
      'actions=' + activeActions(await session5()).length);

    /* ── T12 步 1.2：原文定位 → 带出处的原子知识点 → 同源任务候选 → 用户确认 ──
       用独立隔离 profile，走真实三阶段入口；知识点是读取时从已落盘的来源正文派生的
       只读投影（不落盘、不进新桶），因此这里同时核对「零写入」与「出处可回查」。 */
    const knowFile = path.join(tmp, 'know-outline.md');
    fs.writeFileSync(knowFile, KNOW_FIXTURE, 'utf8');
    const k = await launch(tmp, 'ud-k');
    const kw = k.win;
    const kSession = () => kw.evaluate(() => window.electronAPI.gpData.session());
    const kKnowledge = () => kw.evaluate(() => window.electronAPI.gpData.sourceKnowledge());
    const kCandidates = () => kw.evaluate(() => window.electronAPI.gpData.syllabusCandidates());
    const genK0 = (await kSession()).generation;

    const kp = await invoke(k.app, CH_PREVIEW, null, knowFile, false);
    allResp.push(kp);
    ok('T12a 选入来源后按原稿解析出任务候选，预览阶段零写入',
      !!kp && kp.ok === true && kp.candidates.length === 2
      && (await kSession()).generation === genK0,
      'cands=' + (kp && kp.candidates && kp.candidates.length));

    const kPersist = await invoke(k.app, CH_PERSIST,
      { sourceDigest: kp.sourceDigest, previewId: kp.previewId }, null, false);
    allResp.push(kPersist);
    ok('T12b 保存来源后候选落盘', !!kPersist && kPersist.ok === true,
      JSON.stringify({ ok: kPersist && kPersist.ok, code: kPersist && kPersist.code }));

    const genK1 = (await kSession()).generation;
    const k1 = await kKnowledge();
    allResp.push(k1);
    const chain = k1 && k1.chains && k1.chains[0];
    ok('T12c 原文定位：知识点带行号/字符偏移/段落序号/原文摘录',
      !!chain && chain.points.length === 2
      && chain.points[0].lineNumber === 3
      && typeof chain.points[0].charPosition === 'number'
      && chain.points[0].charPosition === KNOW_FIXTURE.indexOf('要求：')
      && typeof chain.points[0].paragraphIndex === 'number'
      && chain.points[0].excerpt.startsWith('要求：')
      && chain.points[1].lineNumber === 6,
      chain ? `l1=${chain.points[0].lineNumber} pos=${chain.points[0].charPosition}` : 'no-chain');
    ok('T12d 知识点正文是材料原句，不改写成结论',
      !!chain
      && chain.points[0].content === '先画变量关系图，把模型假设写清楚，再开始检验模型。'
      && chain.points[1].content === '敏感性分析只扫一个参数。');
    ok('T12e 知识点只读投影零写入（读取不改变库 generation）',
      (await kSession()).generation === genK1, 'gen=' + genK1 + '->' + (await kSession()).generation);
    ok('T12f 知识点、同源任务候选与显式同源关系构成一条链（同源是记录，不是行号推断）',
      !!chain && Array.isArray(chain.candidates) && chain.candidates.length === 2
      && chain.candidates.map((c) => c.lineNumber).join(',') === '4,8'
      && chain.candidates.every((c) => typeof c.candidateId === 'string' && c.candidateId.length > 0)
      && Array.isArray(chain.relations) && chain.relations.length === 4
      && chain.relations.every((r) => r.basis === 'same_source'
        && typeof r.knowledgeId === 'string' && typeof r.candidateId === 'string'),
      'cands=' + (chain && chain.candidates && chain.candidates.length)
      + ' rels=' + (chain && chain.relations && chain.relations.length));
    ok('T12g 同一来源重复读取得到同一组知识点身份（不制造第二份事实）',
      (await kKnowledge()).chains[0].points
        .map((p) => p.knowledgeId).join(',') === chain.points.map((p) => p.knowledgeId).join(','));

    const kTarget = (await kCandidates()).candidates[0];
    const kConfirm = await invoke(k.app, CH_CONFIRM, { candidateId: kTarget.candidateId }, null, false);
    allResp.push(kConfirm);
    const kObjs = (await kSession()).projection?.objects || [];
    ok('T12h 用户确认后生成行动，且知识点链仍指向同一来源',
      !!kConfirm && kConfirm.ok === true
      && !!kObjs.find((o) => o.id === kConfirm.actionId && o.type === 'action' && o.status === 'active')
      && (await kKnowledge()).chains[0].sourceDocumentId === chain.sourceDocumentId
      && (await kKnowledge()).chains[0].sourceActive === true,
      JSON.stringify({ ok: kConfirm && kConfirm.ok, id: kConfirm && kConfirm.actionId }));
    try { await k.app.close(); } catch { /* 已退出 */ }
  } finally {
    if (app) { try { await app.close(); } catch { /* 已退出 */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('\nVERIFY_M3_M4_SYLLABUS_ELECTRON_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_M3_M4_SYLLABUS_ELECTRON_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
