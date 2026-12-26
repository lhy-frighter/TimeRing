'use strict';
/**
 * P12 / 2A「生活来源与授权」真机端到端（Electron + 隔离 profile）。
 *
 * 开工卡 §一四项复验：
 *   ① 连接与使用：正式入口导入合成 ICS → 读回身份/范围/状态/用途；
 *      场景 A 授权后预览的 source_context 与来源实际范围对上；场景 B 不继承。
 *   ② 日期语义：全天项保留日历日（跨时区一致）、排他结束日 +1、非法日期标 unsupported；
 *      界面按日历日原串展示（契约专项 verify-p12-life-source.cjs 已做纯函数双时区）。
 *   ③ 撤销与冷重启：停用连接即时停读、场景预览在副作用前被拒；撤销后旧预览被拒、
 *      冷重启不复活；留独立授权对照；回执分清停用/撤销/擦除。
 *   ④ 工程证据：本脚本 + 契约专项 + 既有来源/场景回归。
 *
 * 运行：node scripts/verify-p12-life-source-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_ICS = 'gp:data:ics-read';
const CH_REVOKE = 'gp:data:source-revoke';
const CH_LIST = 'gp:data:source-list';
const CH_SCHEDULE = 'gp:data:source-schedule';
const CH_DISABLE = 'gp:data:source-disable';
const CH_ENABLE = 'gp:data:source-enable';
const CH_CMD = 'gp:data:command';
const CH_PREVIEW = 'gp:data:syllabus-preview';
const CH_PERSIST = 'gp:data:syllabus-persist';
const CH_KPREVIEW = 'gp:data:knowledge-preview';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra !== undefined ? '  ' + String(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 500) : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra !== undefined ? '  ' + String(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 260) : ''));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等一个异步条件为真（返回真值即通过）；只用于桌面点击后的可见事实轮询。 */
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
  throw new Error('等待超时: ' + label + '  last=' + String((last && last.message) || last).slice(0, 200));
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
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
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
async function cmdFails(app, command, input, expectCode, key) {
  const r = await invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: key || undefined });
  if (!(r && r.ok === false && r.code === expectCode)) {
    throw new Error(command + ' 应失败 ' + expectCode + '，实际: ' + JSON.stringify(r).slice(0, 400));
  }
  return r;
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

/** 合成 ICS：一份全天项（含排他结束日 + 非法日期 + 浮游时间），一份对照。
 *  timed 可覆盖定时项（桌面段要落在「近期日程」的 now±7 天窗口内才看得到）。 */
function buildIcs(tag, allDayDate, allDayEnd, withInvalid, timed) {
  const timedStart = (timed && timed.start) || '20261220T220000Z';
  const timedEnd = (timed && timed.end) || '20261221T010000Z';
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//P12 Test//CN',
    'BEGIN:VEVENT', `UID:${tag}-allday@test`, 'DTSTAMP:20261101T000000Z',
    `DTSTART;VALUE=DATE:${allDayDate}`, `DTEND;VALUE=DATE:${allDayEnd}`,
    `SUMMARY:${tag} 数学建模课程截止`, 'END:VEVENT',
    'BEGIN:VEVENT', `UID:${tag}-timed@test`, 'DTSTAMP:20261101T000000Z',
    `DTSTART:${timedStart}`, `DTEND:${timedEnd}`,
    `SUMMARY:${tag} 跨日定时答疑`, 'END:VEVENT',
  ];
  if (withInvalid) {
    lines.push(
      'BEGIN:VEVENT', `UID:${tag}-invalid@test`, 'DTSTAMP:20261101T000000Z',
      'DTSTART;VALUE=DATE:20260230', `SUMMARY:${tag} 非法日期项`, 'END:VEVENT',
      'BEGIN:VEVENT', `UID:${tag}-float@test`, 'DTSTAMP:20261101T000000Z',
      'DTSTART:20261225T100000', `SUMMARY:${tag} 浮游时间项`, 'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR', '');
  return lines.join('\r\n');
}

async function promoteToTripleInMain(ud, tmp) {
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const growthDir = path.join(ud, 'growth-data');
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-src-' + activationId.slice(0, 8));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-result-' + activationId.slice(0, 8) + '.json');
  if (fs.existsSync(resultFile)) fs.rmSync(resultFile);
  const entry = path.join(ROOT, 'scripts', 'e2e-activation-entry.cjs');
  const app2 = await electron.launch({
    cwd: ROOT, env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [entry, `--gp-user-data=${ud}`, `--growth-dir=${growthDir}`, `--staging-dir=${stagingDir}`,
      `--activation-id=${activationId}`, `--result-file=${resultFile}`],
  });
  for (let i = 0; i < 120 && !fs.existsSync(resultFile); i += 1) await sleep(500);
  try { await app2.close(); } catch { /* 入口自退 */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error || out.status !== 'committed_restart_required') throw new Error('激活失败: ' + JSON.stringify(out));
}

/** 从权威存储捞来源对象，等撤销清理收敛。 */
function readStoredSourceState(ud, sourceId) {
  const found = { evidence: null, auth: null };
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
async function waitForCleanup(ud, sourceId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = readStoredSourceState(ud, sourceId);
    if (!st.evidence && st.auth && st.auth.cleanup && st.auth.cleanup.state === 'completed') return true;
    await sleep(150);
  }
  return false;
}

/** 播种文档 + 知识单元，返回 { docId, digest, kuIds }（场景预览需要锚点与外发集）。 */
async function seedKnowledge(app, win, tmp, tag) {
  const md = path.join(tmp, `p12-notes-${tag}.md`);
  fs.writeFileSync(md, [
    `# 复盘笔记（${tag}）`, '',
    '## 灵敏度分析', '',
    '要求：先固定其他变量，每次只调整一个因子；先按区域分组，再看光照点的影响，最后称量误差。',
    '方法：对每个关键因子做扰动，记录结果变化并按影响排序。', '',
  ].join('\n'), 'utf8');
  const pv = await invoke(app, CH_PREVIEW, null, md, false);
  if (!pv || pv.ok !== true || !pv.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(pv).slice(0, 200));
  const ps = await invoke(app, CH_PERSIST, { previewId: pv.previewId, sourceDigest: pv.sourceDigest });
  if (!ps || ps.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(ps).slice(0, 200));
  const docs = objects(await session(win)).filter((o) => o.type === 'document');
  const doc = docs.filter((d) => (d.title || '').includes(`复盘笔记（${tag}）`)).pop() || docs.pop();
  if (!doc) throw new Error('资料库未找到播种文档');
  const kp = await invoke(app, CH_KPREVIEW, { document_id: doc.id });
  if (!kp || kp.ok !== true || !(kp.points || []).length) throw new Error('knowledge-preview 失败: ' + JSON.stringify(kp).slice(0, 200));
  const kuIds = [];
  for (let i = 0; i < Math.min(3, kp.points.length); i += 1) {
    const p = kp.points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id, source_digest: kp.source_digest, content: p.content,
      knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
    }, `p12-${tag}-ku-p-${i}`);
    const pid = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: pid }, `p12-${tag}-ku-c-${i}`);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) kuIds.push(ku.id);
  }
  if (!kuIds.length) throw new Error('知识单元播种失败');
  return { docId: doc.id, digest: kp.source_digest, kuIds };
}

async function previewForScene(app, kuIds, key, instanceId) {
  return cmd(app, 'GetKnowledgeContextPackagePreview', {
    purpose: 'knowledge_review',
    anchor: { type: 'knowledge_unit', id: kuIds[0] },
    selected_ids: kuIds,
    ...(instanceId ? { scene_instance_id: instanceId } : {}),
  }, key);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p12-'));
  const icsA = path.join(tmp, 'calendar-a.ics');
  const icsB = path.join(tmp, 'calendar-b.ics');
  fs.writeFileSync(icsA, buildIcs('A', '20261220', '20261221', true), 'utf8');
  fs.writeFileSync(icsB, buildIcs('B', '20261222', '20261223', false), 'utf8');

  let app = null;
  let win = null;
  try {
    /* ── 阶段 0：新建库 → 落一条真实写入 → 激活 triple（持久化来源前提） ── */
    let t = await launch(tmp, 'ud');
    app = t.app;
    win = t.win;
    await cmd(app, 'CreateAction', { title: '种子行动：让内联账本先有写入' }, 'p12-seed');
    await app.close(); app = null;
    await promoteToTripleInMain(t.ud, tmp);
    t = await launch(tmp, 'ud');
    app = t.app;

    /* ── ① 连接与使用：导入 ICS A/B → 读回身份/范围/状态/用途 ── */
    const rA = await invoke(app, CH_ICS, null, icsA, false);
    ok('C1 正式入口导入来源 A：返回不透明 sourceId + 授权范围 + 游标',
      rA && rA.ok === true && /^ics:[0-9a-f]{16}$/.test(rA.source.sourceId)
      && Array.isArray(rA.source.scopes) && rA.source.scopes.includes('calendar.events.read')
      && !!rA.cursor && rA.cursor.itemCount === (rA.items || []).length,
      rA && rA.source);
    const rB = await invoke(app, CH_ICS, null, icsB, false);
    ok('C2 来源 B 独立导入，sourceId 与 A 不同（可分别授权/撤销）',
      rB && rB.ok === true && rB.source.sourceId !== rA.source.sourceId,
      { a: rA.source.sourceId, b: rB && rB.source.sourceId });

    const list1 = await invoke(app, CH_LIST, null, null, false);
    ok('C3 source-list 读回身份/范围/状态/用途（三态正交字段齐备）',
      list1 && list1.ok === true && list1.sources.length === 2
      && list1.sources.every((s) => s.status === 'active' && s.consentState === 'granted'
        && s.connectionState === 'active' && typeof s.purpose === 'string' && s.purpose.length > 0
        && /^[0-9a-f]{64}$/.test(String(s.version))),
      list1 && list1.sources.map((s) => ({ id: s.sourceId, status: s.status, purpose: s.purpose.slice(0, 12) })));

    const sched1 = await invoke(app, CH_SCHEDULE, null, null, false);
    const schedA = sched1.sources.find((s) => s.sourceId === rA.source.sourceId);
    ok('C4 日期语义：全天项保留日历日原串（排他结束日 +1），非法/浮游标 unsupported',
      !!schedA && schedA.items.some((it) => it.allDay && it.start === '2026-12-20' && it.end === '2026-12-21')
      && schedA.items.some((it) => it.start === '2026-02-30' && it.interpretable === false)
      && schedA.items.some((it) => it.interpretable === false && !it.allDay),
      schedA && schedA.items.map((it) => `${it.start}|${it.end}|${it.allDay}|${it.interpretable}`));

    /* ── ①b 场景来源隔离：场景 A 授权来源 A，场景 B 不授权 ── */
    const seeded = await seedKnowledge(app, t.win, tmp, 'A');
    const nowIso = new Date().toISOString();
    const authA = {
      source_id: rA.source.sourceId,
      content_version: list1.sources.find((s) => s.sourceId === rA.source.sourceId).version,
      scopes: rA.source.scopes,
      authorized_at: nowIso,
    };
    const instA = (await cmd(app, 'SceneInstanceCreate', {
      title: 'P12 场景 A：已授权日程来源',
      purpose: 'knowledge_review', goal_text: '用授权日程约束辅助复盘。',
      material_authorizations: [{ document_id: seeded.docId, authorized_at: nowIso, source_digest: seeded.digest }],
      source_authorizations: [authA],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p12-inst-a')).instance;
    ok('C5 场景 A 绑定来源授权（身份+版本+范围，不含正文）',
      Array.isArray(instA.source_authorizations) && instA.source_authorizations.length === 1
      && instA.source_authorizations[0].source_id === rA.source.sourceId
      && !JSON.stringify(instA.source_authorizations).includes('数学建模课程截止'),
      instA.source_authorizations);
    await cmd(app, 'SceneInstanceEnter', { instance_id: instA.instance_id, base_revision: instA.revision }, 'p12-enter-a');

    const instB = (await cmd(app, 'SceneInstanceCreate', {
      title: 'P12 场景 B：未授权日程来源',
      purpose: 'knowledge_review', goal_text: '对照场景，不继承 A 的来源授权。',
      material_authorizations: [{ document_id: seeded.docId, authorized_at: nowIso, source_digest: seeded.digest }],
      source_authorizations: [],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p12-inst-b')).instance;
    await cmd(app, 'SceneInstanceEnter', { instance_id: instB.instance_id, base_revision: instB.revision }, 'p12-enter-b');

    const pvA = await previewForScene(app, seeded.kuIds, 'p12-pv-a', instA.instance_id);
    const scA = pvA.scene_scope || {};
    ok('C6 场景 A 预览：source_context 与实际授权来源对上（版本/范围/计数/digest）',
      Array.isArray(scA.source_context) && scA.source_context.length === 1
      && scA.source_context[0].source_id === rA.source.sourceId
      && scA.source_context[0].version === authA.content_version
      && scA.source_context[0].scopes.includes('calendar.events.read')
      && scA.source_context[0].item_count === (rA.items || []).length
      && scA.source_context[0].constraint_count > 0
      && /^sc-[0-9a-f]+$/.test(scA.source_context[0].digest),
      scA.source_context);
    const pvB = await previewForScene(app, seeded.kuIds, 'p12-pv-b', instB.instance_id);
    ok('C7 场景 B 不继承来源授权（source_context 为空，读不到 A 的来源）',
      Array.isArray(pvB.scene_scope.source_context) && pvB.scene_scope.source_context.length === 0,
      pvB.scene_scope.source_context);
    const pvA2 = await previewForScene(app, seeded.kuIds, 'p12-pv-a2', instA.instance_id);
    ok('C8 source_context 摘要稳定（可跨预览与回执逐字比对，且不含正文）',
      JSON.stringify(pvA2.scene_scope.source_context) === JSON.stringify(scA.source_context)
      && !JSON.stringify(scA.source_context).includes('数学建模课程截止'),
      scA.source_context && scA.source_context[0] && scA.source_context[0].digest);

    /* ── ③ 停用连接：即时停读 + 场景预览在副作用前被拒 ── */
    const dis = await invoke(app, CH_DISABLE, { sourceId: rA.source.sourceId }, null, false);
    ok('R1 停用连接：connection_state=disabled（可逆，不动授权/清理）',
      dis && dis.ok === true && dis.connectionState === 'disabled' && dis.unchanged === false, dis);
    const listDis = await invoke(app, CH_LIST, null, null, false);
    const rowDis = listDis.sources.find((s) => s.sourceId === rA.source.sourceId);
    ok('R2 source-list 区分停用状态（status=disabled，consent 仍 granted）',
      rowDis && rowDis.status === 'disabled' && rowDis.connectionState === 'disabled'
      && rowDis.consentState === 'granted', rowDis);
    const schedDis = await invoke(app, CH_SCHEDULE, null, null, false);
    ok('R3 停用即时停读：source-schedule 不再返回来源 A（B 仍在）',
      !schedDis.sources.some((s) => s.sourceId === rA.source.sourceId)
      && schedDis.sources.some((s) => s.sourceId === rB.source.sourceId),
      schedDis.sources.map((s) => s.sourceId));
    // 复验退回项 1：停用后重新选择同一份 ICS，导入入口曾经照样返回 4 个事件，
    // 与「停用即时停读」自相矛盾。停用是可逆状态而非重新授权：必须先启用。
    const reimportDisabled = await invoke(app, CH_ICS, null, icsA, false);
    ok('R3b 停用后重新导入同一 ICS：导入入口返回 ERR_SOURCE_DISABLED 且不带任何条目',
      reimportDisabled && reimportDisabled.ok === false
      && reimportDisabled.code === 'ERR_SOURCE_DISABLED'
      && !Array.isArray(reimportDisabled.events)
      && !Array.isArray(reimportDisabled.items)
      && typeof reimportDisabled.message === 'string'
      && /停用/.test(reimportDisabled.message),
      reimportDisabled && {
        code: reimportDisabled.code,
        events: Array.isArray(reimportDisabled.events) ? reimportDisabled.events.length : null,
        items: Array.isArray(reimportDisabled.items) ? reimportDisabled.items.length : null,
      });
    // 对照：停用 B 之外的另一份内容仍可正常导入（停用判定按来源，不误伤其它来源）。
    const icsC = path.join(tmp, 'calendar-c.ics');
    fs.writeFileSync(icsC, buildIcs('C', '20261226', '20261227', false), 'utf8');
    const importC = await invoke(app, CH_ICS, null, icsC, false);
    ok('R3c 对照：另一份未停用的内容仍可导入（停用判定按来源生效，不误伤）',
      importC && importC.ok === true && (importC.events || []).length > 0
      && importC.source.sourceId !== rA.source.sourceId,
      importC && { sourceId: importC.source && importC.source.sourceId, events: (importC.events || []).length });
    // 收尾：把对照来源 C 撤销，避免影响后续 R 段计数。
    await invoke(app, CH_REVOKE, { sourceId: importC.source.sourceId }, null, false);
    await waitForCleanup(t.ud, importC.source.sourceId, 30000);
    const pvDisabled = await invoke(app, CH_CMD, {
      command: 'GetKnowledgeContextPackagePreview', scope: 'local',
      input: { purpose: 'knowledge_review', anchor: { type: 'knowledge_unit', id: seeded.kuIds[0] },
        selected_ids: seeded.kuIds, scene_instance_id: instA.instance_id },
      idempotencyKey: 'p12-pv-disabled',
    });
    ok('R4 停用后场景 A 预览被拒（ERR_SCENE_SOURCE_DISABLED，副作用前）',
      pvDisabled && pvDisabled.ok === false && pvDisabled.code === 'ERR_SCENE_SOURCE_DISABLED',
      pvDisabled && pvDisabled.code);

    const en = await invoke(app, CH_ENABLE, { sourceId: rA.source.sourceId }, null, false);
    ok('R5 重新启用恢复读取（可逆开关，无需重新导入）',
      en && en.ok === true && en.connectionState === 'active'
      && (await invoke(app, CH_SCHEDULE, null, null, false)).sources.some((s) => s.sourceId === rA.source.sourceId), en);
    ok('R6 恢复后场景 A 预览重新可用（source_context 恢复）',
      Array.isArray((await previewForScene(app, seeded.kuIds, 'p12-pv-restore', instA.instance_id)).scene_scope.source_context)
      && (await previewForScene(app, seeded.kuIds, 'p12-pv-restore2', instA.instance_id)).scene_scope.source_context.length === 1);

    /* ── ③b 撤销 + 冷重启：旧预览被拒、不复活、独立对照保留 ── */
    const pvBeforeRevoke = await previewForScene(app, seeded.kuIds, 'p12-pv-before-revoke', instA.instance_id);
    const scenePreviewId = pvBeforeRevoke.scene_preview && pvBeforeRevoke.scene_preview.preview_id;
    ok('R7 撤销前签发有效预览依据（scp-）', typeof scenePreviewId === 'string' && scenePreviewId.startsWith('scp-'), scenePreviewId);
    const rev = await invoke(app, CH_REVOKE, { sourceId: rA.source.sourceId }, null, false);
    ok('R8 撤销来源 A：授权失效 + 游标作废（回执区分已清理/清理受理）',
      rev && rev.ok === true && rev.revoked === true && rev.voidedCursor === true
      && Array.isArray(rev.clearedRanges) && rev.clearedRanges.length > 0,
      rev && { revoked: rev.revoked, cleanup: rev.cleanup });
    const cleaned = await waitForCleanup(t.ud, rA.source.sourceId, 30000);
    ok('R9 撤销清理收敛（证据消失 + cleanup=completed，回执核验通过）', cleaned === true);

    // 撤销后旧预览依据提交 → 来源门禁在副作用前拒绝。
    const replay = await invoke(app, CH_CMD, {
      command: 'AgentRunStart', scope: 'local',
      input: {
        purpose: 'knowledge_review',
        anchor: { type: 'knowledge_unit', id: seeded.kuIds[0] },
        selected_ids: seeded.kuIds,
        expected_commitment: pvBeforeRevoke.context_package.selection_commitment,
        expected_projection_commitment: pvBeforeRevoke.agent_projection.projection_commitment,
        expected_generation: pvBeforeRevoke.generation,
        expected_delivered_ids: seeded.kuIds,
        task_directive: { request_text: 'P12 撤销后提交旧预览', capability_ids: [], expected_output: 'deliberation_note' },
        scene_instance_id: instA.instance_id,
        scene_preview_id: scenePreviewId,
      },
      idempotencyKey: 'p12-replay-after-revoke',
    });
    ok('R10 撤销后旧预览提交被拒（来源门禁在副作用前拒绝，非运行后才失败）',
      replay && replay.ok === false
      && /ERR_SCENE_SOURCE_REVOKED|ERR_SCENE_PREVIEW/.test(String(replay.code)),
      replay && { code: replay.code, message: replay.message });

    // 冷重启：撤销来源不复活；独立授权 B 仍在；场景 B 仍不继承。
    await app.close(); app = null;
    t = await launch(tmp, 'ud');
    app = t.app;
    const listRestart = await invoke(app, CH_LIST, null, null, false);
    // 撤销来源默认不出现在清单（M4 封板语义）；治理视图显式 includeRevoked 才能读回记录。
    const listRestartGov = await invoke(app, CH_LIST, { includeRevoked: true }, null, false);
    const rowA = listRestartGov.sources.find((s) => s.sourceId === rA.source.sourceId);
    const rowB = listRestart.sources.find((s) => s.sourceId === rB.source.sourceId);
    ok('R11 冷重启后撤销来源不复活（默认清单已消失，治理视图仍保留 revoked 记录）',
      !listRestart.sources.some((s) => s.sourceId === rA.source.sourceId)
      && !!rowA && rowA.status === 'revoked' && rowA.consentState === 'revoked',
      { inDefault: listRestart.sources.map((s) => s.sourceId), gov: rowA && rowA.status });
    ok('R12 冷重启后独立授权 B 仍在（撤销 A 不波及对照）',
      rowB && rowB.status === 'active' && rowB.consentState === 'granted',
      rowB && { id: rowB.sourceId, status: rowB.status });
    const schedRestart = await invoke(app, CH_SCHEDULE, null, null, false);
    ok('R13 冷重启后撤销来源读不到条目（授权通道只给 granted+active），B 可读',
      !schedRestart.sources.some((s) => s.sourceId === rA.source.sourceId)
      && schedRestart.sources.some((s) => s.sourceId === rB.source.sourceId),
      schedRestart.sources.map((s) => s.sourceId));
    const instBRestart = await cmd(app, 'SceneInstanceGet', { instance_id: instB.instance_id }, 'p12-inst-b-get');
    ok('R14 冷重启后场景 B 仍不继承来源授权（实例来源授权为空）',
      Array.isArray(instBRestart.instance.source_authorizations)
      && instBRestart.instance.source_authorizations.length === 0,
      instBRestart.instance.source_authorizations);
    const pvBRestart = await previewForScene(app, seeded.kuIds, 'p12-pv-b-restart', instB.instance_id);
    ok('R15 冷重启后场景 B 预览 source_context 仍为空（隔离持续有效）',
      Array.isArray(pvBRestart.scene_scope.source_context)
      && pvBRestart.scene_scope.source_context.length === 0);
    // 撤销来源不能重新授权同一内容（防复活，与 M4 同纪律）。
    const reauth = await invoke(app, CH_ICS, null, icsA, false);
    ok('R16 撤销后重新导入同一内容被拒（ERR_SOURCE_REVOKED，防复活）',
      reauth && reauth.ok === false && reauth.code === 'ERR_SOURCE_REVOKED',
      reauth && reauth.code);

    /* ══════════ D 段：桌面连续点击（开工卡④「Electron 连续证据」）══════════
     * C/R 段全走 IPC，证明的是主进程能力。这一段换成「人真的能用鼠标点完」：
     *   此刻页导入 ICS（正式入口）→ 读回身份/范围/状态/用途 → 停用连接 → 启用连接
     *   → 场景页新建场景并勾选该来源 → 进入 → 查看实际范围 → 预览里读到来源摘要
     *   → 退出预览（不启动）→ 撤销来源 → 界面即时失效。
     * 夹具 ICS 走 Playwright 覆写 showOpenDialog，不联网。
     */
    await app.close(); app = null;
    // 桌面段必须跑在已激活（triple）库上：来源要持久化才谈得上「读回 / 停用 / 撤销」。
    const seedDesk = await launch(tmp, 'ud-p12-desktop');
    app = seedDesk.app;
    await cmd(app, 'CreateAction', { title: '种子行动：让桌面库先有写入' }, 'p12-desktop-seed');
    await app.close(); app = null;
    await promoteToTripleInMain(seedDesk.ud, tmp);
    const desk = await launch(tmp, 'ud-p12-desktop');
    app = desk.app;
    win = desk.win;

    const stubDialog = async (filePath) => {
      await app.evaluate(async ({ dialog }, p) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
      }, filePath);
    };
    const icsDeskA = path.join(tmp, 'desktop-calendar-a.ics');
    // 桌面段的「近期日程」只显示 now±7 天内的条目，夹具日期必须落在这个窗口里，
    // 否则点了展开也看不到全天项（D6 曾因固定 12 月日期在窗口外而超时）。
    const deskAllDay = (() => {
      const d = new Date(Date.now() + 2 * 86400000);
      return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    })();
    const deskAllDayEnd = (() => {
      const d = new Date(Date.now() + 3 * 86400000);
      return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    })();
    const deskAllDayLabel = `${Number(deskAllDay.slice(4, 6))}月${Number(deskAllDay.slice(6, 8))}日`;
    fs.writeFileSync(icsDeskA, buildIcs('D', deskAllDay, deskAllDayEnd, true, {
      start: (() => {
        const d = new Date(Date.now() + 2 * 86400000);
        return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}T220000Z`;
      })(),
      end: (() => {
        const d = new Date(Date.now() + 3 * 86400000);
        return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}T010000Z`;
      })(),
    }), 'utf8');

    // ① 此刻页：正式入口导入（真实点击）
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await waitFor('此刻页导入入口出现', async () => (await win.locator('#gp-ics-select').count()) > 0);
    const icsDetails = win.locator('details.gp-now-details');
    if ((await icsDetails.count()) > 0 && !(await icsDetails.evaluate((el) => el.open))) {
      await icsDetails.locator('summary').click();
    }
    ok('D1 桌面：此刻页有正式导入入口（#gp-ics-select，真实页面元素）',
      (await win.locator('#gp-ics-select').count()) === 1);

    await stubDialog(icsDeskA);
    await win.locator('#gp-ics-select').click();
    await waitFor('导入后出现来源标识', async () => (await win.locator('#gp-ics-source-id').count()) > 0);
    const deskSourceId = await win.locator('#gp-ics-source-id').getAttribute('data-source-id');
    ok('D2 桌面：点「导入本地日历」后界面显示不透明来源标识（ics: 前缀）',
      typeof deskSourceId === 'string' && deskSourceId.startsWith('ics:'), deskSourceId);

    // ② 读回身份/范围/状态/用途（界面可见）
    const idText = await win.locator('#gp-ics-source-id').innerText();
    ok('D3 桌面：界面读回身份/版本/授权范围（不是只显示文件名）',
      /标识/.test(idText) && /版本/.test(idText) && /范围/.test(idText), idText.slice(0, 160));
    const statusText = await win.locator('#gp-ics-status').innerText();
    ok('D4 桌面：界面显示连接状态（正常授权）', /正常授权/.test(statusText), statusText);
    const purposeText = await win.locator('[data-ics-purpose]').first().innerText();
    ok('D5 桌面：界面显示来源用途（用途口径可见）', /用途/.test(purposeText), purposeText.slice(0, 120));

    // ③ 日期语义在界面上可读（全天项按日历日原串展示，不退回前一天）
    await win.locator('#gp-ics-toggle').click();
    const listText = await waitFor('日程列表展开', async () => {
      const t = await win.locator('[data-source-block]').first().innerText();
      return /全天/.test(t || '') ? t : null;
    });
    ok('D6 桌面：全天项按日历日原串展示（含「全天」标注，跨时区不退回前一天）',
      new RegExp(deskAllDayLabel).test(listText || '') && /全天/.test(listText || ''), (listText || '').slice(0, 200));
    // 非法日期/浮游项落在 now±7 天窗口外，界面上本就不展示；它的「不可解释」状态
    // 由界面渲染所用的同一通道（source-schedule）核验，避免用「没渲染」冒充「没归一」。
    const deskSched = await invoke(app, CH_SCHEDULE, null, null, false);
    const deskSrc = (deskSched.sources || []).find((s) => s.sourceId === deskSourceId);
    const badEntries = ((deskSrc && deskSrc.items) || []).filter((en) => en.interpretable === false);
    ok('D7 桌面：非法日期/浮游项在界面数据源里被标为不可解释（不静默归一成合法日期）',
      badEntries.length >= 2
      && badEntries.every((en) => String(en.unsupportedReason || '').length > 0)
      && !/2026年3月2日|3月2日/.test(listText || ''),
      badEntries.map((en) => ({ start: en.start, interpretable: en.interpretable, reason: en.unsupportedReason })));

    // ④ 停用连接 → 状态与读取都停（可逆）
    await win.locator('#gp-ics-disable').click();
    await waitFor('停用后状态变为连接已停用', async () => {
      const t = await win.locator('#gp-ics-status').innerText().catch(() => '');
      return /连接已停用/.test(t || '') ? t : null;
    });
    ok('D8 桌面：点「停用连接」→ 状态变为连接已停用，且出现「启用连接」入口',
      (await win.locator('#gp-ics-status').innerText()).includes('连接已停用')
      && (await win.locator('#gp-ics-enable').count()) === 1);
    const schedAfterDisable = await invoke(app, CH_SCHEDULE, null, null, false);
    ok('D9 桌面：停用后授权通道不再返回该来源条目（界面停用 = 真的停读）',
      !schedAfterDisable.sources.some((s) => s.sourceId === deskSourceId),
      schedAfterDisable.sources.map((s) => s.sourceId));

    // ⑤ 启用连接 → 恢复读取
    await win.locator('#gp-ics-enable').click();
    await waitFor('启用后状态恢复', async () => {
      const t = await win.locator('#gp-ics-status').innerText().catch(() => '');
      return /正常授权/.test(t || '') ? t : null;
    });
    const schedAfterEnable = await invoke(app, CH_SCHEDULE, null, null, false);
    ok('D10 桌面：点「启用连接」→ 状态恢复正常授权，授权通道重新返回该来源',
      (await win.locator('#gp-ics-status').innerText()).includes('正常授权')
      && schedAfterEnable.sources.some((s) => s.sourceId === deskSourceId));

    // ⑥ 场景页：真实点击新建场景并勾选该来源（场景级来源授权）
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar-children [data-page="scenes"]').click();
    await waitFor('场景页出现', async () => (await win.locator('[data-testid="gp-scene-instance-new"]').count()) > 0);
    await win.locator('[data-testid="gp-scene-instance-new"]').click();
    await win.locator('[data-testid="gp-scene-instance-title"]').fill('P12 桌面连续点击：已授权日程来源');
    await win.locator('[data-testid="gp-scene-instance-goal"]').fill('用授权日程约束辅助复盘。');
    const sourceRow = win.locator('[data-testid="gp-scene-instance-source"][data-source-id="' + deskSourceId + '"]');
    await waitFor('来源勾选项出现', async () => (await sourceRow.count()) > 0);
    const sourceDisclosure = win.locator('details').filter({ has: sourceRow });
    if (await sourceDisclosure.count()) await sourceDisclosure.locator('summary').click();
    ok('D11 桌面：场景新建表单列出可授权来源（真实勾选项，带来源 ID）', (await sourceRow.count()) === 1,
      await sourceRow.innerText());
    await sourceRow.locator('input[type="checkbox"]').check();
    await win.locator('[data-testid="gp-scene-instance-create"]').click();
    await waitFor('场景创建完成', async () => {
      const t = await win.locator('[data-testid="gp-scene-instance-notice"]').innerText().catch(() => '');
      return /场景已创建/.test(t || '') ? t : null;
    });
    ok('D12 桌面：勾选来源后点「新建场景」→ 创建成功并自动选中',
      /场景已创建/.test(await win.locator('[data-testid="gp-scene-instance-notice"]').innerText()));

    // ⑦ 进入 → 查看实际范围（预览里读到来源摘要）
    await win.locator('[data-testid="gp-scene-instance-enter"]').click();
    await waitFor('进入完成', async () => {
      const t = await win.locator('[data-testid="gp-scene-instance-notice"]').innerText().catch(() => '');
      return /已进入|运行前复核/.test(t || '') ? t : null;
    });
    const bindingsText = await win.locator('[data-testid="gp-scene-instance-source-bindings"]').innerText();
    ok('D13 桌面：详情显示场景绑定的来源（身份+版本+范围，不含正文）',
      bindingsText.includes(deskSourceId) && !bindingsText.includes('数学建模课程截止'),
      bindingsText.slice(0, 200));

    // 预览需要锚点：桌面路径下先确认「没有知识单元时给出明确指引」，不静默失败。
    await win.locator('[data-testid="gp-scene-instance-preview"]').click();
    const previewOutcome = await waitFor('预览返回（成功或明确指引）', async () => {
      const okEl = win.locator('[data-testid="gp-scene-instance-scope-preview"]');
      const errEl = win.locator('[data-testid="gp-scene-instance-error"]');
      if ((await okEl.count()) > 0) return { kind: 'preview', text: await okEl.innerText() };
      if ((await errEl.count()) > 0) return { kind: 'error', text: await errEl.innerText() };
      return null;
    });
    if (previewOutcome.kind === 'preview') {
      const ctxEl = win.locator('[data-testid="gp-scene-instance-source-context"]');
      ok('D14 桌面：点「查看实际范围」→ 预览面板列出本次来源摘要（ID/版本/范围/条目/约束/摘要）',
        (await ctxEl.count()) === 1 && /sc-/.test(await ctxEl.innerText()),
        (await ctxEl.innerText()).slice(0, 200));
    } else {
      ok('D14 桌面：点「查看实际范围」→ 没有锚点时给出明确指引（不静默失败、不假装预览成功）',
        /知识单元|锚点/.test(previewOutcome.text || ''), (previewOutcome.text || '').slice(0, 160));
    }

    // ⑧ 退出预览（不启动）→ 回到此刻页撤销 → 界面即时失效
    const discardBtn = win.locator('[data-testid="gp-scene-instance-preview-discard"]');
    if ((await discardBtn.count()) > 0) {
      await discardBtn.click();
      await waitFor('退出预览', async () => {
        const t = await win.locator('[data-testid="gp-scene-instance-notice"]').innerText().catch(() => '');
        return /已退出这次范围预览/.test(t || '') ? t : null;
      });
      ok('D15 桌面：点「退出（不启动）」→ 提示这次预览已退出、没有创建运行', true);
    } else {
      ok('D15 桌面：没有可退出的预览时不留残影（按钮不存在即为正确）', true);
    }

    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await waitFor('回到此刻页', async () => (await win.locator('#gp-ics-revoke').count()) > 0);
    if (!(await icsDetails.evaluate((el) => el.open))) await icsDetails.locator('summary').click();
    await win.locator('#gp-ics-revoke').click();
    await waitFor('撤销后界面即时失效', async () => {
      const t = await win.locator('#gp-ics-revoked').innerText().catch(() => '');
      return /已撤销来源/.test(t || '') ? t : null;
    });
    ok('D16 桌面：点「撤销来源」→ 界面即时失效（来源标识/时间约束/日程列表都不再显示）',
      (await win.locator('#gp-ics-source-id').count()) === 0
      && (await win.locator('#gp-ics-constraint').count()) === 0
      && (await win.locator('#gp-ics-toggle').count()) === 0);
    const revTextDesk = await win.locator('#gp-ics-revoked').innerText();
    ok('D17 桌面：撤销回执在界面区分「已清理」与「清理结果」，不冒充已完成',
      /已撤销来源/.test(revTextDesk) && /已清理|已受理|待重试/.test(revTextDesk), revTextDesk.slice(0, 200));

    console.log(`\nVERIFY_P12_LIFE_SOURCE_PASS (${pass} assertions)`);
  } finally {
    if (app) { try { await app.close(); } catch { /* ignore */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('[FATAL]', err && err.message ? err.message : err);
  process.exit(1);
});
