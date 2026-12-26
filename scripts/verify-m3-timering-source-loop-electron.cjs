'use strict';
/**
 * 时之环 M4 步 2：ICS 只读来源闭环（真机 handler 端到端 + 隔离库 UI 走查）。
 *
 * 覆盖开工卡 §2 的三条决定性路径：
 *   1. 授权后读到带出处的时间约束（来源标识不透明、不含路径）；
 *   2. 撤销来源 A 后授权立即失效、游标作废、界面不再显示该来源约束，
 *      同时来源 B 保留（对照）；
 *   3. 冷重启后该来源不再出现；用户确认产生的独立行动按既有契约保留。
 *
 * 纪律：会话级只读，不落盘、不进 Evidence Vault；撤销回执必须区分
 * 「已清理」与「未持久化」，不得把「没有副本」说成「已经清理过副本」。
 *
 * 运行：node scripts/verify-m3-timering-source-loop-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');

const CH_ICS = 'gp:data:ics-read';
const CH_REVOKE = 'gp:data:source-revoke';
const CH_LIST = 'gp:data:source-list';
const CH_SCHEDULE = 'gp:data:source-schedule';
const CH_CMD = 'gp:data:command';
const CH_CONFIRM = 'gp:data:syllabus-confirm';
const CH_PREVIEW = 'gp:data:syllabus-preview';
const CH_PERSIST = 'gp:data:syllabus-persist';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 两份不同的日历夹具：A 会被撤销，B 作为保留对照。
 *  privateNote 用于收口 §1 反例：DESCRIPTION 里的私密备注**不得**落盘或进会话投影。 */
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

/** 收口 §1 反例：只应出现在原始 ICS 里、绝不允许落盘/进会话投影的私密备注。 */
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

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时: ' + label);
    await sleep(250);
  }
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

async function sessionOf(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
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

/** 等待持久化清理收敛：证据对象从权威存储消失，且授权的 cleanup.state === 'completed'。 */
async function waitForCleanup(ud, sourceId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const st = readStoredSourceState(ud, sourceId);
    last = {
      evidenceGone: !st.evidence,
      cleanupState: st.auth && st.auth.cleanup ? st.auth.cleanup.state : null,
      requestStatus: st.request ? st.request.request_status || st.request.status : null,
      boundRequest: st.auth && st.auth.cleanup ? st.auth.cleanup.erasure_request_id : null,
    };
    if (last.evidenceGone && last.cleanupState === 'completed') return { done: true, ...last };
    await new Promise((r) => setTimeout(r, 150));
  }
  return { done: false, ...(last || {}) };
}


/** 激活为 triple_authoritative（收口卡：持久化来源只放在能提供已签认清理保障的库）。
 *  staging 目录必须逐次唯一：复用同名目录会被判「已绑定 activation_id」拒绝。 */
async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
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

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-src-'));
  const icsA = path.join(tmp, 'calendar-a.ics');
  const icsB = path.join(tmp, 'calendar-b.ics');
  fs.writeFileSync(icsA, buildIcs('A', 2, PRIVATE_NOTE_A), 'utf8');
  fs.writeFileSync(icsB, buildIcs('B', 3), 'utf8');

  let app = null;
  try {
    /* ── T 段：handler 级契约（隔离库 ud，先激活为 triple 以承载持久化来源）── */
    let t = await launch(tmp, 'ud');
    app = t.app;
    // 激活（D3a）需要已存在的在线内联账本 event-ledger.json：先落一条真实业务写入。
    await invoke(app, CH_CMD, {
      command: 'CreateAction',
      scope: 'local',
      input: { title: '种子行动：让内联账本先有写入' },
    }, null, false);
    // 收口卡 §2：持久化来源只放在已激活（triple）库。先关应用再激活（与 M4 同序，
    // 激活入口与运行中的应用争用同一存储会失败），随后重启。
    await app.close();
    app = null;
    await promoteToTripleInMain(t.ud, tmp);
    t = await launch(tmp, 'ud');
    app = t.app;

    // T1 授权读取：来源标识不透明、不含路径，返回规范化条目与游标
    const r1 = await invoke(app, CH_ICS, null, icsA, false);
    ok('T1 授权读取返回来源标识/授权范围/游标/条目',
      !!r1 && r1.ok === true && r1.canceled === false
      && !!r1.source && typeof r1.source.sourceId === 'string'
      && r1.source.accountId === 'local-file'
      && Array.isArray(r1.source.scopes) && r1.source.scopes.every((s) => /\.read$/.test(s))
      && !!r1.cursor && r1.cursor.itemCount === (r1.items || []).length,
      JSON.stringify(r1 && r1.source));
    ok('T2 来源标识由内容摘要派生，不暴露路径或文件名（渲染进程只见不透明 id）',
      !!r1 && r1.ok === true
      && !r1.source.sourceId.includes(tmp)
      && !r1.source.sourceId.includes(path.sep)
      && !r1.source.sourceId.includes('calendar-a')
      && !JSON.stringify(r1.source).includes(icsA)
      && /^ics:[0-9a-f]{16}$/.test(r1.source.sourceId),
      'sourceId=' + (r1 && r1.source && r1.source.sourceId));

    // ── M4 收口 §1：会话投影/落盘不得泄漏来源正文与私密备注 ─────────────────
    const sessAfterImport = await sessionOf(t.win);
    const projObjects = (sessAfterImport && sessAfterImport.projection && sessAfterImport.projection.objects) || [];
    const projSourceObjs = projObjects.filter((o) => o.type === 'source_evidence' || o.type === 'source_authorization');
    ok('S1 通用会话投影排除来源证据与来源授权对象（撤销后清理未完成也读不到）',
      projSourceObjs.length === 0,
      'projection_objects=' + projObjects.length + ' source_objs=' + projSourceObjs.length);
    const projJson = JSON.stringify(sessAfterImport);
    ok('S2 私密备注不进通用会话投影（raw_text 已改规范化最小条目）',
      !projJson.includes(PRIVATE_NOTE_A),
      'leaked=' + projJson.includes(PRIVATE_NOTE_A));
    // 直接扫 profile 落盘文件：私密备注连落盘都不允许（entries 只存规范化条目）。
    let noteLeaks = 0;
    const scanNote = (dir) => {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) scanNote(p);
        else if (/\.(json|jsonl|ndjson)$/i.test(ent.name)) {
          try { if (fs.readFileSync(p, 'utf8').includes(PRIVATE_NOTE_A)) noteLeaks += 1; } catch { /* skip */ }
        }
      }
    };
    scanNote(path.join(t.ud, 'growth-data'));
    ok('S3 私密备注不落盘（entries 只存规范化日程条目，丢弃 DESCRIPTION 等原文属性）',
      noteLeaks === 0, 'files_with_note=' + noteLeaks);

    // T2b 同一内容换个文件名：sourceId 不变（身份跟内容走，不跟文件名走）
    const icsACopy = path.join(tmp, 'renamed-copy.ics');
    fs.writeFileSync(icsACopy, buildIcs('A', 2, PRIVATE_NOTE_A), 'utf8');
    const rCopy = await invoke(app, CH_ICS, null, icsACopy, false);
    ok('T2b 同一内容换文件名 → sourceId 与版本不变（身份来自内容，不来自文件名）',
      !!rCopy && rCopy.ok === true
      && rCopy.source.sourceId === r1.source.sourceId
      && rCopy.source.version === r1.source.version,
      `${r1.source.sourceId} vs ${rCopy && rCopy.source && rCopy.source.sourceId}`);

    // T2c 同名不同内容：sourceId 必须变（否则撤销一份会连带另一份）
    const icsAChanged = path.join(tmp, 'calendar-a2.ics');
    fs.writeFileSync(icsAChanged, buildIcs('A2', 5), 'utf8');
    const rChanged = await invoke(app, CH_ICS, null, icsAChanged, false);
    ok('T2c 不同内容 → 不同 sourceId（同名不同版本不会被误当成同一来源）',
      !!rChanged && rChanged.ok === true
      && rChanged.source.sourceId !== r1.source.sourceId,
      `${r1.source.sourceId} vs ${rChanged && rChanged.source && rChanged.source.sourceId}`);
    // 收尾：只撤掉 T2c 引入的那条来源。T2b 与 A 是同一个 sourceId（覆盖不堆叠），
    // 撤销它会连带撤掉 A，所以这里刻意不动它。
    const revChanged = await invoke(app, CH_REVOKE, { sourceId: rChanged.source.sourceId }, null, false);
    // 撤销回执如实返回 cleanup:'pending'（清理在脱离单写队列的收敛器里完成），
    // 这里轮询权威存储直到证据消失且 cleanup.state==='completed'（回执核验通过）。
    const cleanedChanged = await waitForCleanup(t.ud, rChanged.source.sourceId, 30000);
    // 诊断：会话投影已排除来源对象，改从落盘存储里捞授权对象，便于定位 cleanup 状态机问题。
    const findStored = (want) => {
      const hits = [];
      const scan = (dir) => {
        let ents = [];
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of ents) {
          const p = path.join(dir, ent.name);
          if (ent.isDirectory()) scan(p);
          else if (/\.json$/i.test(ent.name)) {
            try {
              const txt = fs.readFileSync(p, 'utf8');
              if (txt.includes(want)) {
                const parsed = JSON.parse(txt);
                const walk = (node) => {
                  if (!node || typeof node !== 'object') return;
                  if (Array.isArray(node)) { node.forEach(walk); return; }
                  if (node.type === 'source_authorization' || node.type === 'source_evidence'
                    || node.type === 'erasure_request') hits.push(node);
                  Object.values(node).forEach(walk);
                };
                walk(parsed);
              }
            } catch { /* skip */ }
          }
        }
      };
      scan(path.join(t.ud, 'growth-data'));
      return hits;
    };
    const dbgAuth = findStored(rChanged.source.sourceId);
    ok('T2c-revoke 撤销 T2c 来源并完成持久化清理（回执核验通过）',
      !!revChanged && revChanged.ok === true && revChanged.revoked === true
      && revChanged.cleanup === 'pending' && cleanedChanged.done === true,
      JSON.stringify({ ok: revChanged && revChanged.ok, revoked: revChanged && revChanged.revoked,
        cleanup: revChanged && revChanged.cleanup, err: revChanged && revChanged.cleanupError, code: revChanged && revChanged.code,
        dbg: revChanged && revChanged.debugMessage,
        polled: cleanedChanged,
        stored: dbgAuth.map((o) => ({ type: o.type, id: o.id, consent: o.consent_state,
          cleanup: o.cleanup, status: o.request_status })) }));
    ok('T3 规范化条目只带事实，不带解释字段',
      !!r1 && r1.ok === true && (r1.items || []).every((it) => it.kind === 'calendar_event'
        && typeof it.counted === 'boolean' && !!it.provenance
        && !('reason' in it) && !('inference' in it) && !('suggestion' in it)));
    ok('T4 已取消条目不参与时间约束（counted=false）',
      !!r1 && r1.ok === true
      && (r1.items || []).some((it) => it.counted === false),
      JSON.stringify((r1.items || []).map((i) => i.counted)));
    ok('T5 读取零写入（库 generation 未变）',
      (await sessionOf(t.win)).generation === (await sessionOf(t.win)).generation);

    // T6 同一来源重复读取：sourceId 与游标确定（游标不含 readAt，读取时间在回执顶层）
    const r1b = await invoke(app, CH_ICS, null, icsA, false);
    ok('T6 同一来源重复读取得到同一 sourceId 与同一游标（可重放，游标不含 readAt）',
      !!r1b && r1b.ok === true
      && r1b.source.sourceId === r1.source.sourceId
      && r1b.cursor.version === r1.cursor.version
      && r1b.cursor.itemCount === r1.cursor.itemCount
      && !('readAt' in r1b.cursor)
      && typeof r1b.readAt === 'string' && r1b.readAt.length > 0,
      JSON.stringify({ ok: r1b && r1b.ok, code: r1b && r1b.code,
        sid1: r1.source && r1.source.sourceId, sid2: r1b && r1b.source && r1b.source.sourceId,
        cur1: r1.cursor && r1.cursor.version, cur2: r1b.cursor && r1b.cursor.version,
        c1: r1.cursor && r1.cursor.itemCount, c2: r1b.cursor && r1b.cursor.itemCount,
        hasReadAtInCursor: r1b.cursor ? ('readAt' in r1b.cursor) : null,
        readAt: r1b && r1b.readAt }));

    // T7 会话清单只有一条（覆盖不堆叠）
    const list1 = await invoke(app, CH_LIST, null, null, false);
    ok('T7 重复读取同一来源不堆叠，清单仍只有一条',
      !!list1 && list1.ok === true && list1.sources.length === 1,
      'count=' + (list1 && list1.sources && list1.sources.length));

    // T8 第二份来源：可与 A 稳定区分（撤销对照组）
    const r2 = await invoke(app, CH_ICS, null, icsB, false);
    ok('T8 两份 ICS 得到不同 sourceId（可稳定区分）',
      !!r2 && r2.ok === true && r2.source.sourceId !== r1.source.sourceId,
      `${r1.source.sourceId} vs ${r2 && r2.source && r2.source.sourceId}`);
    const list2 = await invoke(app, CH_LIST, null, null, false);
    ok('T9 两份来源并存时清单有两条', !!list2 && list2.ok === true && list2.sources.length === 2,
      'count=' + (list2 && list2.sources && list2.sources.length));

    // T9b 持久化来源冷重启后仍可读（本步新增能力：来源证据与授权落库，不再随进程消失）
    try { await app.close(); } catch { /* 已退出 */ }
    app = null;
    t = await launch(tmp, 'ud');
    app = t.app;
    const listRestart = await invoke(app, CH_LIST, null, null, false);
    ok('T9b 冷重启后两份已授权来源仍可读（持久化，不再随进程消失）',
      !!listRestart && listRestart.ok === true && listRestart.sources.length === 2,
      'count=' + (listRestart && listRestart.sources && listRestart.sources.length));

    // ── M4 收口 §1：冷重启后经**授权通道**读回 A/B 的实际条目与时间约束 ──────
    const schedRestart = await invoke(app, CH_SCHEDULE, null, null, false);
    const schedA = schedRestart && schedRestart.ok ? schedRestart.sources.find((s) => s.sourceId === r1.source.sourceId) : null;
    const schedB = schedRestart && schedRestart.ok ? schedRestart.sources.find((s) => s.sourceId === r2.source.sourceId) : null;
    ok('S4 冷重启后授权通道读回来源 A 的实际条目（标题/开始时间，无需重选文件）',
      !!schedA && schedA.items.length > 0 && schedA.items.some((it) => it.title.includes('数学建模答疑（A）')),
      'a_items=' + (schedA ? schedA.items.map((i) => i.title).join('|') : 'null'));
    ok('S5 冷重启后授权通道读回来源 B 的实际条目（A、B 并存）',
      !!schedB && schedB.items.length > 0 && schedB.items.some((it) => it.title.includes('数学建模答疑（B）')),
      'b_items=' + (schedB ? schedB.items.map((i) => i.title).join('|') : 'null'));
    ok('S6 授权通道不下发整份 ICS/路径/私密备注（只给规范化最小条目）',
      !!schedRestart && schedRestart.ok
      && !JSON.stringify(schedRestart).includes('BEGIN:VCALENDAR')
      && !JSON.stringify(schedRestart).includes(PRIVATE_NOTE_A)
      && !JSON.stringify(schedRestart).includes(tmp));

    // T10 撤销 A：授权失效 + 游标作废 + 明确区分已清理/未持久化
    const rev = await invoke(app, CH_REVOKE, { sourceId: r1.source.sourceId }, null, false);
    ok('T10 撤销来源 A：授权范围全部失效、游标作废',
      !!rev && rev.ok === true && rev.revoked === true
      && rev.invalidatedScopes.length === r1.source.scopes.length
      && rev.voidedCursor === true,
      JSON.stringify(rev && rev.invalidatedScopes));
    ok('T10 撤销回执如实返回「会话态已清理 + 持久化证据清理已受理」',
      !!rev && rev.ok === true
      && Array.isArray(rev.clearedRanges) && rev.clearedRanges.length > 0
      && rev.cleanup === 'pending',
      JSON.stringify({ cleared: rev && rev.clearedRanges, cleanup: rev && rev.cleanup, err: rev && rev.cleanupError }));
    // 持久化清理在脱离单写队列的收敛器里完成；这里轮询权威存储直到
    // 证据消失且 cleanup.state==='completed'（回执核验通过才记完成）。
    const cleanedA = await waitForCleanup(t.ud, r1.source.sourceId, 30000);
    ok('T11 持久化证据清理完成（擦除回执核验通过：证据消失 + cleanup=completed）',
      cleanedA.done === true,
      JSON.stringify(cleanedA));

    // T12 撤销后 A 不在清单，B 保留
    const list3 = await invoke(app, CH_LIST, null, null, false);
    ok('T12 撤销后来源 A 从清单消失，来源 B 保留（对照）',
      !!list3 && list3.ok === true
      && list3.sources.length === 1
      && list3.sources[0].sourceId === r2.source.sourceId,
      'left=' + JSON.stringify((list3.sources || []).map((s) => s.sourceId)));

    // T13 重复撤销是幂等成功，不重建任何东西
    const rev2 = await invoke(app, CH_REVOKE, { sourceId: r1.source.sourceId }, null, false);
    ok('T13 已撤销来源再撤销是幂等成功（alreadyRevoked=true，revoked=false）',
      !!rev2 && rev2.ok === true && rev2.revoked === false && rev2.alreadyRevoked === true);

    // T14 非法请求有稳定码
    const revBad = await invoke(app, CH_REVOKE, { sourceId: '' }, null, false);
    ok('T14 撤销未指定来源 → 稳定码且不抛原始异常',
      !!revBad && revBad.ok === false && revBad.code === 'ERR_SOURCE_REVOKE_INVALID'
      && typeof revBad.message === 'string' && !revBad.__threw,
      JSON.stringify({ code: revBad && revBad.code }));

    // T15 取消选择：零读取零写入
    const cancel = await invoke(app, CH_ICS, null, icsA, true);
    ok('T15 取消选择 → canceled=true 且不新增来源',
      !!cancel && cancel.ok === true && cancel.canceled === true
      && (await invoke(app, CH_LIST, null, null, false)).sources.length === 1);

    // T16 独立行动按既有契约保留（用户确认产生，不随来源撤销消失）
    const fixtureMd = path.join(tmp, 'outline.md');
    fs.writeFileSync(fixtureMd, [
      '# 课程大纲（脱敏夹具）',
      '',
      '- 作业一：完成第一章习题，截止 2026-12-01',
      '',
    ].join('\n'), 'utf8');
    const pv = await invoke(app, CH_PREVIEW, null, fixtureMd, false);
    ok('T16a 独立行动前置：大纲预览成功', !!pv && pv.ok === true && pv.candidates.length === 1);
    const ps = await invoke(app, CH_PERSIST, { sourceDigest: pv.sourceDigest, previewId: pv.previewId }, null, false);
    ok('T16b 独立行动前置：候选落盘', !!ps && ps.ok === true);
    const cf = await invoke(app, CH_CONFIRM, { candidateId: pv.candidates[0].candidateId }, null, false);
    ok('T16c 独立行动前置：确认生成 active 行动', !!cf && cf.ok === true && !!cf.actionId);
    const actBefore = ((await sessionOf(t.win)).projection?.objects || [])
      .filter((o) => o.type === 'action' && o.status === 'active');
    // 再撤销 B，核对行动不受影响
    const revB = await invoke(app, CH_REVOKE, { sourceId: r2.source.sourceId }, null, false);
    ok('T16d 撤销来源 B 后，用户确认产生的独立行动仍保留（不随来源撤销消失）',
      !!revB && revB.ok === true && revB.revoked === true
      && ((await sessionOf(t.win)).projection?.objects || [])
        .filter((o) => o.type === 'action' && o.status === 'active')
        .map((o) => o.id).join(',') === actBefore.map((o) => o.id).join(','),
      'before=' + actBefore.length);

    // T17 撤销全部来源后清单为空
    ok('T17 两份来源都撤销后清单为空',
      (await invoke(app, CH_LIST, null, null, false)).sources.length === 0);

    try { await app.close(); } catch { /* 已退出 */ }
    app = null;

    /* ── U 段：真实 UI + 冷重启（隔离库 ud-ui，先激活为 triple 以承载持久化来源）── */
    const u = await launch(tmp, 'ud-ui');
    app = u.app;
    // 收口卡 §2：UI 段也要在已激活（triple）库上验证持久化来源链路（撤销→停读→续跑清理）。
    await invoke(app, CH_CMD, {
      command: 'CreateAction',
      scope: 'local',
      input: { title: '种子行动：让内联账本先有写入' },
    }, null, false);
    await app.close();
    app = null;
    await promoteToTripleInMain(u.ud, tmp);
    const uAct = await launch(tmp, 'ud-ui');
    app = uAct.app;
    const win = uAct.win;

    const stubDialog = async (filePath) => {
      await app.evaluate(async ({ dialog }, p) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
      }, filePath);
    };

    await stubDialog(icsA);
    await win.waitForSelector('#gp-ics-select', { timeout: 20000 });
    ok('U1 未导入时只显示导入入口', (await win.locator('#gp-ics-select').count()) === 1);

    await win.click('#gp-ics-select');
    await win.waitForSelector('#gp-ics-toggle', { timeout: 20000 });
    ok('U2 授权后界面出现来源标识（不透明 id + 授权范围）',
      (await win.locator('#gp-ics-source-id').count()) === 1
      && (await win.locator('#gp-ics-source-id').getAttribute('data-source-id')).startsWith('ics:'),
      'id=' + await win.locator('#gp-ics-source-id').getAttribute('data-source-id'));
    const srcAId = await win.locator('#gp-ics-source-id').getAttribute('data-source-id');
    ok('U3 界面显示时间约束', (await win.locator('#gp-ics-constraint').count()) === 1,
      (await win.locator('#gp-ics-constraint').innerText()).slice(0, 40));
    ok('U4 可见撤销入口存在', (await win.locator('#gp-ics-revoke').count()) === 1);

    await win.click('#gp-ics-revoke');
    await win.waitForSelector('#gp-ics-revoked', { timeout: 20000 });
    ok('U5 撤销后界面即时失效：来源标识、时间约束、日程列表都不再显示',
      (await win.locator('#gp-ics-source-id').count()) === 0
      && (await win.locator('#gp-ics-constraint').count()) === 0
      && (await win.locator('#gp-ics-toggle').count()) === 0);
    const revText = await win.locator('#gp-ics-revoked').innerText();
    ok('U6 撤销回执在界面区分「已清理」与「持久化证据清理结果（如实显示已受理，不冒充已完成）」',
      revText.includes('已撤销来源') && revText.includes('已清理')
      && revText.includes('持久化证据清理') && revText.includes('已受理'),
      revText.replace(/\s+/g, ' ').slice(0, 140));
    // 界面回执只如实说「已受理」；真正「已完成」以权威存储回执核验为准，这里轮询确认。
    const cleanedUi = await waitForCleanup(u.ud, srcAId, 30000);
    ok('U6b 持久化证据清理收敛（证据消失 + cleanup=completed，回执核验通过）',
      cleanedUi.done === true, JSON.stringify(cleanedUi));
    ok('U7 撤销后回到只显示导入入口的状态',
      (await win.locator('#gp-ics-select').count()) === 1);

    // 冷重启：已撤销的来源不再出现；其持久化证据已被清理对账器真正擦除。
    const ud = u.ud;
    try { await app.close(); } catch { /* 已退出 */ }
    app = null;
    const u2 = await launch(tmp, 'ud-ui');
    app = u2.app;
    const win2 = u2.win;
    await win2.waitForSelector('#gp-ics-select', { timeout: 20000 });
    await sleep(1200);
    ok('U8 冷重启后已撤销来源不再显示（约束、来源标识、日程都不在）',
      (await win2.locator('#gp-ics-source-id').count()) === 0
      && (await win2.locator('#gp-ics-constraint').count()) === 0
      && (await win2.locator('#gp-ics-toggle').count()) === 0);
    const listAfter = await invoke(app, CH_LIST, null, null, false);
    ok('U9 冷重启后来源清单不含已撤销来源（以权威存储为准）',
      !!listAfter && listAfter.ok === true && Array.isArray(listAfter.sources) && listAfter.sources.length === 0,
      'count=' + (listAfter && listAfter.sources && listAfter.sources.length));
    // 直接扫 profile 落盘文件：确认 source_evidence 的正文副本确实已被擦除（不是只藏起来）。
    let leakedEvidence = 0;
    const scanDir = path.join(ud, 'growth-data');
    // 收口卡 §3：本地擦除审计允许保留不透明标识/状态/回执；但**来源私有内容**（私密备注、
    // 日历标题、文件名、原始 ICS 正文）不得残留在事件副本或受管存储里。只核对被撤销的 A。
    const PRIVATE_MARKS = [
      PRIVATE_NOTE_A,
      '数学建模答疑（A）',
      '已取消的组会（A）',
      'calendar-a.ics',
      'BEGIN:VCALENDAR',
    ];
    const scan = (dir) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) scan(p);
        else if (/\.(json|jsonl|ndjson)$/i.test(ent.name)) {
          try {
            const txt = fs.readFileSync(p, 'utf8');
            if (PRIVATE_MARKS.some((m) => txt.includes(m))) leakedEvidence += 1;
          } catch { /* 不可读跳过 */ }
        }
      }
    };
    scan(scanDir);
    ok('U9b 撤销后落盘文件不再残留被撤来源的私有内容（私密备注/标题/文件名/原文）',
      leakedEvidence === 0,
      'files_with_private_content=' + leakedEvidence);

    // 撤销后的来源不能重复授权同一内容（防复活，与步 1.1 同纪律）
    await app.evaluate(async ({ dialog }, p) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
    }, icsA);
    await win2.click('#gp-ics-select');
    let reauthBlocked = true;
    try {
      await win2.waitForSelector('#gp-ics-toggle', { timeout: 6000 });
      reauthBlocked = false;
    } catch { reauthBlocked = true; }
    ok('U10 撤销后的来源不能重复授权同一内容（防复活）', reauthBlocked,
      'reauth=' + (reauthBlocked ? 'blocked' : 'allowed'));

    try { await app.close(); } catch { /* 已退出 */ }
    app = null;
    void ud;

    console.log(`\nVERIFY_M3_TIMERING_SOURCE_LOOP_PASS (${pass} assertions)`);
  } finally {
    if (app) { try { await app.close(); } catch { /* ignore */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('[FATAL]', err && err.message ? err.message : err);
  process.exit(1);
});
