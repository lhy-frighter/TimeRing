'use strict';
/**
 * M4 步 2 最终复验短卡 第 2 项：四个崩溃恢复窗口必须成为真实机器证据。
 *
 * 每个窗口独立 profile，真实构造中间态（kernel 生产 builder + JsonFileStorage
 * 对真实落盘库 commitDomain，或真实 handler 走完整撤销链路），随后冷重启，
 * 验证启动对账（reconcileSourceCleanups → cleanupRevokedSource）恢复：
 *
 *   W1 撤销已提交、请求尚未登记（erasure_request_id 为空）
 *      → 冷重启后对账登记新请求并完成清理；
 *   W2 请求 ID 已绑定、请求尚未完成（request_status=recorded）
 *      → 冷重启后续跑同一 requestId 并完成（不漂移）；
 *   W3 证据对象已消失但 Receipt 缺失/损坏/HMAC key 不可用（三形态各自独立 profile）
 *      → 破坏态不得记 completed（停 failed）；恢复合法 Receipt/密钥后再冷重启
 *      → 续跑同一请求并 completed；
 *   W4 cleanup failed（绑定同一请求、证据仍在）后冷重启
 *      → 续跑同一请求并 completed，attempts 递增且不超上限。
 *
 * 每个窗口结束统一断言：请求 ID 不漂移、Receipt 恰一份、A 不可读（证据对象
 * 不存在且授权通道 gp:data:source-schedule 不再返回 A）、B 完整可读、维护门
 * idle（正常业务写入 CreateAction 成功作间接证明）。
 *
 * 纪律：不改擦除契约语义；所有中间态都真实落盘；冷重启用新进程实例。
 *
 * 运行：node scripts/verify-m3-source-recovery-windows-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
/** 真实生产 kernel bundle（与主进程同一模块）：builder / 存储 / 校验和。 */
const bundle = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));

const CH_ICS = 'gp:data:ics-read';
const CH_REVOKE = 'gp:data:source-revoke';
const CH_LIST = 'gp:data:source-list';
const CH_SCHEDULE = 'gp:data:source-schedule';
const CH_CMD = 'gp:data:command';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 两份不同的日历夹具：A 会被撤销，B 作为保留对照。 */
function buildIcs(tag, offsetDays, privateNote) {
  const now = Date.now();
  const at = (d, h) => {
    const t = new Date(now + d * 86400000);
    t.setHours(h, 0, 0, 0);
    return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}T${String(h).padStart(2, '0')}0000Z`;
  };
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//TimeRing Test//CN',
    'BEGIN:VEVENT',
    `UID:${tag}-review@timering.test`,
    `DTSTAMP:${at(0, 0)}`,
    `DTSTART:${at(offsetDays, 21)}`,
    `SUMMARY:数学建模答疑（${tag}）`,
    ...(privateNote ? [`DESCRIPTION:${privateNote}`] : []),
    'END:VEVENT',
    'BEGIN:VEVENT',
    `UID:${tag}-cancelled@timering.test`,
    `DTSTAMP:${at(0, 0)}`,
    `DTSTART:${at(offsetDays + 1, 10)}`,
    `SUMMARY:已取消的组会（${tag}）`,
    'STATUS:CANCELLED',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

const PRIVATE_NOTE_A = '私密备注：这是我个人的健康状况说明，不要存进任何记录。';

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

async function closeApp(app) {
  if (app) { try { await app.close(); } catch { /* 已退出 */ } }
}

/** 激活为 triple_authoritative（持久化来源只放在已激活库）。staging 目录必须逐次唯一。 */
async function promoteToTripleInMain(ud, tmp) {
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-src-' + activationId.slice(0, 8));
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

/** 每窗口公共前置：独立 profile → 种子写入 → 激活 triple → 重启可用应用。 */
async function seedAndActivate(tmp, name) {
  let t = await launch(tmp, name);
  // 激活（D3a）需要已存在的在线内联账本 event-ledger.json：先落一条真实业务写入。
  await invoke(t.app, CH_CMD, {
    command: 'CreateAction',
    scope: 'local',
    input: { title: '种子行动：让内联账本先有写入' },
  }, null, false);
  await closeApp(t.app);
  await promoteToTripleInMain(t.ud, tmp);
  t = await launch(tmp, name);
  return t;
}

/** 授权导入一份 ICS，返回不透明 sourceId。 */
async function importSource(app, icsPath, label) {
  const r = await invoke(app, CH_ICS, null, icsPath, false);
  if (!r || r.ok !== true || !r.source || !r.source.sourceId) {
    throw new Error((label || 'ICS') + ' 导入失败: ' + JSON.stringify(r).slice(0, 300));
  }
  return r.source.sourceId;
}

/** 从隔离库落盘文件里捞来源对象（会话投影已排除来源对象，只能读权威存储）。 */
function readStoredSourceState(ud, sourceId) {
  const found = { evidence: null, auth: null, request: null };
  const scan = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) scan(p);
      else if (/\.json$/i.test(ent.name)) {
        try {
          if (!fs.readFileSync(p, 'utf8').includes(sourceId)) continue;
          const walk = (node) => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) { node.forEach(walk); return; }
            if (node.type === 'source_evidence' && node.source_id === sourceId && !found.evidence) found.evidence = node;
            if (node.type === 'source_authorization' && node.source_id === sourceId && !found.auth) found.auth = node;
            if (node.type === 'erasure_request' && found.auth && node.id === found.auth.cleanup.erasure_request_id && !found.request) found.request = node;
            Object.values(node).forEach(walk);
          };
          walk(JSON.parse(fs.readFileSync(p, 'utf8')));
        } catch { /* skip */ }
      }
    }
  };
  scan(path.join(ud, 'growth-data'));
  return found;
}

/** 轮询授权 cleanup 状态机直到谓词成立；返回最新快照。 */
async function waitForAuthCleanup(ud, sourceId, pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const st = readStoredSourceState(ud, sourceId);
    last = {
      evidenceGone: !st.evidence,
      cleanupState: st.auth && st.auth.cleanup ? st.auth.cleanup.state : null,
      attempts: st.auth && st.auth.cleanup ? st.auth.cleanup.attempts : null,
      boundRequest: st.auth && st.auth.cleanup ? st.auth.cleanup.erasure_request_id : null,
      requestStatus: st.request ? (st.request.request_status || st.request.status) : null,
    };
    if (pred(last)) return { done: true, ...last };
    await sleep(200);
  }
  return { done: false, ...(last || {}) };
}

/** 等待持久化清理收敛：证据对象消失且 cleanup.state === 'completed'。 */
function waitForCleanup(ud, sourceId, timeoutMs) {
  return waitForAuthCleanup(ud, sourceId,
    (s) => s.evidenceGone && s.cleanupState === 'completed',
    timeoutMs || 90000, 'cleanup');
}

/** 统计绑定到指定擦除请求的永久 Receipt 文件数（损坏文件不计入）。 */
function countReceiptsFor(ud, requestId) {
  const dir = path.join(ud, 'growth-data', 'erasure-receipts');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    if (!/\.json$/i.test(name)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (parsed && parsed.erasure_request_id === requestId) n += 1;
    } catch { /* 损坏文件跳过 */ }
  }
  return n;
}

/** 找到绑定到指定请求的 Receipt 文件路径（恰一份语义下取第一份）。 */
function findReceiptFile(ud, requestId) {
  const dir = path.join(ud, 'growth-data', 'erasure-receipts');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const name of names.sort()) {
    if (!/\.json$/i.test(name)) continue;
    const p = path.join(dir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && parsed.erasure_request_id === requestId) return p;
    } catch { /* skip */ }
  }
  return null;
}

/* ────────────────────────────────────────────────────────────────────────
 * Node 侧真实生产构造器：应用已关闭，直接对 <ud>/growth-data 落盘库
 * 用与主进程完全相同的生产 builder / commitDomain 构造中间态。
 * 注意：注入用的 idempotencyKey 统一加 '-inj' 后缀，避免与生产已用键
 * （幂等索引会静默重放旧事件，导致注入被吞）冲突。
 * ──────────────────────────────────────────────────────────────────────── */

function openStore(ud) {
  return new bundle.JsonFileStorage(path.join(ud, 'growth-data'));
}

function findAuth(store, sourceId) {
  return store.getAllObjects().find((o) => o.type === 'source_authorization' && o.source_id === sourceId);
}

/** W1：只落撤销（与 revoke handler 同一生产变更函数），不登记任何擦除请求。 */
function nodeRevokeSourceOnly(ud, sourceId) {
  const store = openStore(ud);
  const auth = findAuth(store, sourceId);
  if (!auth) throw new Error('nodeRevokeSourceOnly: 未找到授权 ' + sourceId);
  const w = bundle.buildSourceAuthorizationRevocation(auth, { source_id: sourceId }, new Date());
  if (!w.unchanged) {
    store.commitDomain({
      command: 'RevokeSourceConsent',
      idempotencyKey: 'source-revoke-' + sourceId,
      fingerprint: bundle.checksumOf({ sourceId }),
      updateObjects: w.objects,
      appendEvents: w.events,
    });
  }
  return findAuth(store, sourceId);
}

/** 与 main.cjs cleanupRevokedSource 完全同构的请求登记（生产 builder + 覆盖 + 幂等键）。 */
function nodeRegisterErasureRequest(ud, sourceId) {
  const store = openStore(ud);
  const evidence = store.getAllObjects().find((o) => o.type === 'source_evidence' && o.source_id === sourceId);
  if (!evidence) throw new Error('nodeRegisterErasureRequest: 未找到证据对象 ' + sourceId);
  const ledgerHead = store.getLedgerHead();
  const cutoffs = bundle.buildErasureCutoffs(ledgerHead);
  const subjectRef = 'source_evidence:' + evidence.id;
  const built = bundle.buildRequestErasure({
    subject_ref: subjectRef,
    scope_kind: 'single_object',
    target_kinds: ['source_evidence'],
    hard_delete: false,
    cutoff_generation: cutoffs.cutoff_generation,
    cutoff_event_seq: cutoffs.cutoff_event_seq,
    scope_snapshot: bundle.buildErasureScopeSnapshot({
      scopeKind: 'single_object',
      subjectRef,
      objects: store.getAllObjects(),
      head: ledgerHead,
      cutoffs,
    }),
  });
  for (const obj of built.objects) {
    if (obj.type === 'erasure_request') {
      obj.execution_availability = 'ready';
      obj.execution_note = bundle.EXECUTION_READY_NOTE;
    }
  }
  for (const ev of built.events) {
    if (ev.payload && ev.payload.execution_availability === 'requires_migration_and_activation') {
      ev.payload.execution_availability = 'ready';
    }
  }
  built.events.forEach((ev, i) => { ev.idempotency_key = 'source-cleanup-' + sourceId + ':' + i; });
  store.commitDomain({
    command: 'RequestErasure',
    idempotencyKey: 'source-cleanup-' + sourceId,
    fingerprint: bundle.checksumOf({ sourceId }),
    upsertObjects: built.objects,
    appendEvents: built.events,
  });
  return built.objects.find((o) => o.type === 'erasure_request').id;
}

/** markSourceCleanup 的 Node 侧镜像（真实生产 builder）。keySuffix 供注入区分幂等键。 */
function nodeMarkCleanup(ud, sourceId, state, errorCode, erasureRequestId, keySuffix) {
  const store = openStore(ud);
  const auth = findAuth(store, sourceId);
  if (!auth) throw new Error('nodeMarkCleanup: 未找到授权 ' + sourceId);
  const built = bundle.buildSourceCleanupStateChange(auth, {
    source_id: sourceId,
    state,
    error_code: errorCode === undefined ? null : errorCode,
    ...(erasureRequestId === undefined ? {} : { erasure_request_id: erasureRequestId }),
  }, new Date());
  if (built.unchanged) return auth.cleanup;
  const attempts = auth.cleanup ? auth.cleanup.attempts : 0;
  store.commitDomain({
    command: 'SourceCleanupStateChange',
    idempotencyKey: 'source-cleanup-state-' + auth.id + '-' + state + '-' + attempts + (keySuffix || ''),
    fingerprint: bundle.checksumOf({ authId: auth.id, state, req: erasureRequestId ?? null }),
    updateObjects: built.objects,
    appendEvents: built.events,
  });
  return findAuth(store, sourceId).cleanup;
}

/** 每窗口收尾四件套 + 门 idle。 */
async function assertWindowEnd(t, label, sourceA, sourceB, boundRequest) {
  const { app, ud } = t;
  const st = readStoredSourceState(ud, sourceA);
  ok(label + ' 请求ID不漂移（绑定同一请求）',
    !!st.auth && !!st.auth.cleanup && st.auth.cleanup.erasure_request_id === boundRequest,
    JSON.stringify({ bound: st.auth && st.auth.cleanup ? st.auth.cleanup.erasure_request_id : null, want: boundRequest }));
  const receiptCount = countReceiptsFor(ud, boundRequest);
  ok(label + ' Receipt恰一份（绑定同一请求）', receiptCount === 1, 'count=' + receiptCount);
  ok(label + ' A证据对象已消失（权威存储不可读）', !st.evidence);
  const stB = readStoredSourceState(ud, sourceB);
  ok(label + ' B证据对象与授权完整保留',
    !!stB.evidence && !!stB.auth && stB.auth.consent_state === 'granted'
    && stB.auth.cleanup && stB.auth.cleanup.state !== 'revoked',
    JSON.stringify({ evidence: !!stB.evidence, consent: stB.auth && stB.auth.consent_state }));

  const sched = await invoke(app, CH_SCHEDULE, null, null, false);
  const sources = sched && sched.ok ? (sched.sources || []) : [];
  const ids = sources.map((s) => s.sourceId);
  const itemsB = (sources.find((s) => s.sourceId === sourceB) || { items: [] }).items;
  ok(label + ' 授权通道不再返回A、B仍完整可读',
    !ids.includes(sourceA) && ids.includes(sourceB) && itemsB.length > 0,
    'ids=' + JSON.stringify(ids) + ' b_items=' + itemsB.length);
  const lst = await invoke(app, CH_LIST, null, null, false);
  const listIds = lst && lst.ok ? (lst.sources || []).map((s) => s.sourceId) : [];
  ok(label + ' 会话清单只含B', listIds.length === 1 && listIds[0] === sourceB, 'ids=' + JSON.stringify(listIds));

  // 维护门 idle 的间接证明：擦除/对账收敛后，正常业务写入必须成功
  //（门未 idle 时 gp:data:command 会以 ERR_ERASURE_RECOVERY_REQUIRED 拒绝）。
  const probe = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local', input: { title: '门空闲探针：' + label },
  }, null, false);
  ok(label + ' 维护门idle（正常业务写入成功）', !!probe && probe.ok === true,
    JSON.stringify({ ok: probe && probe.ok, code: probe && probe.code, message: probe && probe.message }));
}

/* ────────────────────────────────────────────────────────────────────────
 * 四个窗口
 * ──────────────────────────────────────────────────────────────────────── */

/** W1 撤销已提交、请求尚未登记 → 冷重启后对账登记新请求并完成清理。 */
async function windowW1(tmp, icsA, icsB) {
  const label = 'W1';
  let t = await seedAndActivate(tmp, 'w1');
  let app = t.app;
  const sourceA = await importSource(app, icsA, label + '/A');
  const sourceB = await importSource(app, icsB, label + '/B');

  // 构造中间态：只落撤销，不登记擦除请求（erasure_request_id 保持空）。
  await closeApp(app); app = null;
  const revoked = nodeRevokeSourceOnly(t.ud, sourceA);
  ok(label + ' 中间态：撤销已提交（revoked + cleanup.pending）',
    revoked.consent_state === 'revoked' && revoked.cleanup && revoked.cleanup.state === 'pending',
    JSON.stringify(revoked.cleanup));
  ok(label + ' 中间态：erasure_request_id 为空（未登记任何擦除请求）',
    !revoked.cleanup.erasure_request_id, 'bound=' + revoked.cleanup.erasure_request_id);
  const stPre = readStoredSourceState(t.ud, sourceA);
  ok(label + ' 中间态：证据对象仍在、擦除请求不存在', !!stPre.evidence && !stPre.request,
    'evidence=' + !!stPre.evidence + ' request=' + !!stPre.request);

  // 冷重启：启动对账应登记新请求并完成清理。
  t = await launch(tmp, 'w1'); app = t.app;
  const conv = await waitForCleanup(t.ud, sourceA, 90000);
  ok(label + ' 冷重启后对账收敛（证据消失 + cleanup=completed）', conv.done, JSON.stringify(conv));
  ok(label + ' 对账登记了新擦除请求（绑定非空）', !!conv.boundRequest, 'bound=' + conv.boundRequest);
  const reqObj = readStoredSourceState(t.ud, sourceA).request;
  ok(label + ' 新请求真实存在且已 completed', !!reqObj && reqObj.request_status === 'completed',
    'status=' + (reqObj ? reqObj.request_status : 'null'));

  await assertWindowEnd(t, label, sourceA, sourceB, conv.boundRequest);
  await closeApp(app); app = null;
}

/** W2 请求 ID 已绑定、请求尚未完成 → 冷重启续跑同一 requestId 并完成。 */
async function windowW2(tmp, icsA, icsB) {
  const label = 'W2';
  let t = await seedAndActivate(tmp, 'w2');
  let app = t.app;
  const sourceA = await importSource(app, icsA, label + '/A');
  const sourceB = await importSource(app, icsB, label + '/B');

  // 构造中间态：真实生产函数登记擦除请求并绑定，请求停在 recorded（未 completed）。
  await closeApp(app); app = null;
  nodeRevokeSourceOnly(t.ud, sourceA);
  const requestId = nodeRegisterErasureRequest(t.ud, sourceA);
  const cleanupAfter = nodeMarkCleanup(t.ud, sourceA, 'pending', null, requestId, '');
  ok(label + ' 中间态：撤销已提交且请求已绑定',
    cleanupAfter.state === 'pending' && cleanupAfter.erasure_request_id === requestId,
    JSON.stringify(cleanupAfter));
  const stPre = readStoredSourceState(t.ud, sourceA);
  ok(label + ' 中间态：请求存在且尚未完成（recorded）',
    !!stPre.request && stPre.request.request_status === 'recorded',
    'status=' + (stPre.request ? stPre.request.request_status : 'null'));
  ok(label + ' 中间态：证据对象仍在（擦除尚未执行）', !!stPre.evidence);

  // 冷重启：对账续跑同一请求（确定性找回），不新开请求。
  t = await launch(tmp, 'w2'); app = t.app;
  const conv = await waitForCleanup(t.ud, sourceA, 90000);
  ok(label + ' 冷重启后对账收敛（证据消失 + cleanup=completed）', conv.done, JSON.stringify(conv));
  ok(label + ' 续跑同一请求（重启前后不漂移）', conv.boundRequest === requestId,
    'before=' + requestId + ' after=' + conv.boundRequest);

  await assertWindowEnd(t, label, sourceA, sourceB, requestId);
  await closeApp(app); app = null;
}

/** W3 证据对象已消失但 Receipt 缺失/损坏/HMAC key 不可用 → 不得记 completed；恢复后续跑同一请求。 */
async function windowW3(tmp, icsA, icsB, shape) {
  const label = 'W3-' + shape;
  let t = await seedAndActivate(tmp, 'w3-' + shape);
  let app = t.app;
  const sourceA = await importSource(app, icsA, label + '/A');
  const sourceB = await importSource(app, icsB, label + '/B');

  // 前置：真实撤销链路完整走一遍，得到 completed + Receipt + 绑定请求。
  const rev = await invoke(app, CH_REVOKE, { sourceId: sourceA }, null, false);
  ok(label + ' 前置：真实撤销成功', !!rev && rev.ok === true && rev.revoked === true,
    JSON.stringify({ ok: rev && rev.ok, revoked: rev && rev.revoked, code: rev && rev.code }));
  const cleaned = await waitForCleanup(t.ud, sourceA, 60000);
  ok(label + ' 前置：清理收敛（证据消失 + completed）', cleaned.done, JSON.stringify(cleaned));
  const boundReq = cleaned.boundRequest;
  ok(label + ' 前置：请求已绑定', !!boundReq, 'bound=' + boundReq);
  const receiptFile = findReceiptFile(t.ud, boundReq);
  ok(label + ' 前置：Receipt 文件存在', !!receiptFile, receiptFile || 'null');
  await closeApp(app); app = null;

  // 一次性注入（真实落盘一次性修改）：cleanup 拉回 pending（模拟收敛前退出），保留同一请求绑定。
  const resetCleanup = nodeMarkCleanup(t.ud, sourceA, 'pending', null, boundReq, '-inj');
  ok(label + ' 注入：cleanup 拉回 pending 且绑定不变',
    resetCleanup.state === 'pending' && resetCleanup.erasure_request_id === boundReq,
    JSON.stringify(resetCleanup));

  // 一次性破坏（只做一次）：Receipt 缺失 / 损坏 / HMAC key 不可用。
  let restore = null;
  if (shape === 'missing') {
    const hidden = receiptFile + '.hidden';
    fs.renameSync(receiptFile, hidden);
    restore = () => fs.renameSync(hidden, receiptFile);
  } else if (shape === 'corrupt') {
    const original = fs.readFileSync(receiptFile, 'utf8');
    fs.writeFileSync(receiptFile, '{"__damaged__":true', 'utf8'); // 非法 JSON
    restore = () => fs.writeFileSync(receiptFile, original, 'utf8');
  } else if (shape === 'key') {
    const keyFile = path.join(t.ud, 'config', 'erasure-hmac-keys.json');
    ok(label + ' 前置：HMAC key 文件存在', fs.existsSync(keyFile), keyFile);
    const hidden = keyFile + '.hidden';
    fs.renameSync(keyFile, hidden);
    restore = () => fs.renameSync(hidden, keyFile);
  } else {
    throw new Error('未知 W3 形态: ' + shape);
  }

  // 冷重启（破坏态）：对象已消失但 Receipt 不可用 → 只能保持 failed，绝不伪造 completed。
  t = await launch(tmp, 'w3-' + shape); app = t.app;
  const damaged = await waitForAuthCleanup(t.ud, sourceA,
    (s) => s.cleanupState === 'failed' || s.cleanupState === 'completed', 90000, label + '/damaged');
  ok(label + ' 破坏态：不得记 completed（cleanup 停 failed）',
    damaged.done && damaged.cleanupState === 'failed', JSON.stringify(damaged));
  ok(label + ' 破坏态：请求ID不漂移', damaged.boundRequest === boundReq,
    'want=' + boundReq + ' got=' + damaged.boundRequest);
  ok(label + ' 破坏态：证据对象仍消失（未被复活）', damaged.evidenceGone);
  ok(label + ' 破坏态：attempts 递增（首次失败=1）', damaged.attempts === 1, 'attempts=' + damaged.attempts);
  await closeApp(app); app = null;

  // 恢复合法 Receipt / 密钥，再冷重启 → 续跑同一请求并 completed。
  restore();
  t = await launch(tmp, 'w3-' + shape); app = t.app;
  const conv = await waitForCleanup(t.ud, sourceA, 90000);
  ok(label + ' 恢复后冷重启收敛（completed）', conv.done, JSON.stringify(conv));
  ok(label + ' 续跑同一请求（不漂移）', conv.boundRequest === boundReq,
    'want=' + boundReq + ' got=' + conv.boundRequest);

  await assertWindowEnd(t, label, sourceA, sourceB, boundReq);
  await closeApp(app); app = null;
}

/** W4 cleanup failed 后冷重启 → 续跑同一请求并 completed，attempts 递增且不超上限。 */
async function windowW4(tmp, icsA, icsB) {
  const label = 'W4';
  let t = await seedAndActivate(tmp, 'w4');
  let app = t.app;
  const sourceA = await importSource(app, icsA, label + '/A');
  const sourceB = await importSource(app, icsB, label + '/B');

  // 构造中间态（真实生产函数，应用关闭后对真实落盘一次性修改）：
  // 撤销 + 登记请求 + 绑定，再把 cleanup 置 failed（attempts 0→1），证据仍在、请求未完成。
  await closeApp(app); app = null;
  nodeRevokeSourceOnly(t.ud, sourceA);
  const requestId = nodeRegisterErasureRequest(t.ud, sourceA);
  nodeMarkCleanup(t.ud, sourceA, 'pending', null, requestId, '');
  const failedCleanup = nodeMarkCleanup(t.ud, sourceA, 'failed', 'ERR_ERASURE_RESUME_WINDOW', requestId, '-inj');
  ok(label + ' 中间态：cleanup=failed 且 attempts=1（递增）',
    failedCleanup.state === 'failed' && failedCleanup.attempts === 1, JSON.stringify(failedCleanup));
  ok(label + ' 中间态：绑定同一请求', failedCleanup.erasure_request_id === requestId,
    'want=' + requestId + ' got=' + failedCleanup.erasure_request_id);
  const stPre = readStoredSourceState(t.ud, sourceA);
  ok(label + ' 中间态：证据仍在、请求尚未完成', !!stPre.evidence
    && !!stPre.request && stPre.request.request_status === 'recorded',
    'evidence=' + !!stPre.evidence + ' status=' + (stPre.request ? stPre.request.request_status : 'null'));

  // 冷重启：对账续跑同一请求并 completed（attempts 不超上限）。
  t = await launch(tmp, 'w4'); app = t.app;
  const conv = await waitForCleanup(t.ud, sourceA, 90000);
  ok(label + ' 冷重启后对账收敛（证据消失 + cleanup=completed）', conv.done, JSON.stringify(conv));
  ok(label + ' 续跑同一请求（不漂移）', conv.boundRequest === requestId,
    'want=' + requestId + ' got=' + conv.boundRequest);
  ok(label + ' attempts 递增且不超上限（1 <= attempts < 5）',
    conv.attempts >= 1 && conv.attempts < 5, 'attempts=' + conv.attempts);

  await assertWindowEnd(t, label, sourceA, sourceB, requestId);
  await closeApp(app); app = null;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-recovery-'));
  const icsA = path.join(tmp, 'calendar-a.ics');
  const icsB = path.join(tmp, 'calendar-b.ics');
  fs.writeFileSync(icsA, buildIcs('A', 2, PRIVATE_NOTE_A), 'utf8');
  fs.writeFileSync(icsB, buildIcs('B', 3), 'utf8');

  try {
    await windowW1(tmp, icsA, icsB);
    await windowW2(tmp, icsA, icsB);
    // W3 三形态各自独立 profile，参数化覆盖。
    await windowW3(tmp, icsA, icsB, 'missing');
    await windowW3(tmp, icsA, icsB, 'corrupt');
    await windowW3(tmp, icsA, icsB, 'key');
    await windowW4(tmp, icsA, icsB);

    console.log(`\nVERIFY_M3_SOURCE_RECOVERY_WINDOWS_PASS (${pass} assertions)`);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('[FATAL]', err && err.message ? err.message : err);
  process.exit(1);
});
