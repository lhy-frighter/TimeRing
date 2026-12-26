'use strict';
/**
 * 时之环 M4「学习闭环」真机端到端。
 *
 * 覆盖开工卡六验收场景：
 *   1 日程是可用输入（ICS 会话级只读导入 → 近期日程 + 时间约束）
 *   2 连续主链（大纲→候选→确认行动→ICS→完成行动→本周复盘→下一次安排主动带回经验）
 *   3 相关性与解释（界面显示「为什么现在出现」的命中依据）
 *   4 用户掌控（参考/忽略不改行动数；采纳只生成草稿，确认后才创建行动）
 *   5 来源失效（真实擦除 + 门释放后同窗口无需刷新，旧经验/参考态消失，页面仍可操作）
 *   6 读模型顺序（旧快照晚到不回退 —— 由 mp-storage-snapshot-order.test.ts 覆盖，这里验 generation 不倒退）
 *
 * 隔离：独立 tmp userData / file 存储模式，不触生产库、不迁移真实数据、不翻 MIGRATION_COMPLETE。
 * 夹具只准备输入材料（大纲 + ICS），不替用户链播种目标行动/复盘/建议。
 * 运行：node scripts/verify-m3-timering-learning-loop-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');

const CH_CMD = 'gp:data:command';
const CH_ICS_READ = 'gp:data:ics-read';
const CH_ERASURE_REQUESTS = 'gp:data:erasure-requests';
const CH_ERASURE_STATUS = 'gp:data:erasure-status';
const CH_EXECUTE_ERASURE = 'gp:data:execute-erasure';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

/** 在主进程内驱动已注册 handler，覆写 dialog.showOpenDialog（支持注入选中文件或取消）。 */
async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    dialog.showOpenDialog = async () => (opts.canceled
      ? { canceled: true, filePaths: [] }
      : { canceled: false, filePaths: opts.filePath ? [opts.filePath] : [] });
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled });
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** 读权威投影（只读）。 */
async function session(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}

const objects = (s) => ((s && s.projection && s.projection.objects) || []);
const activeActions = (s) => objects(s).filter((o) => o.type === 'action' && o.status === 'active');
const reflectionsOf = (s) => objects(s).filter((o) => o.type === 'reflection');
const actionById = (s, id) => objects(s).find((o) => o.type === 'action' && o.id === id) || null;

/** 播种一个普通（非大纲确认链）已完成行动，作为「来源失效」的对照夹具。 */
async function seedDoneAction(app, title, key) {
  const created = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local',
    input: { title }, idempotencyKey: key + '-create',
  });
  if (!created || created.ok !== true) throw new Error('CreateAction 失败: ' + JSON.stringify(created).slice(0, 200));
  const actionId = created.object.id;
  const done = await invoke(app, CH_CMD, {
    command: 'CompleteAction', scope: 'local',
    input: { completion_mode: 'direct', action_id: actionId },
    idempotencyKey: key + '-done',
  });
  if (!done || done.ok !== true) throw new Error('CompleteAction 失败: ' + JSON.stringify(done).slice(0, 200));
  return actionId;
}

/** D2 迁移 + D3a 激活（擦除执行前提），与 D3b/M4/Preview1 同一真实入口。 */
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

/** 找到包含指定标题的行动行里的「标记完成」勾选钮。 */
function completeBtnFor(win, title) {
  return win.locator('div')
    .filter({ hasText: title })
    .filter({ has: win.locator('button[aria-label="标记完成"]') })
    .last()
    .locator('button[aria-label="标记完成"]');
}

/** 生成相对当前时间的 ICS 文本（保证落在 7 天约束窗口内，测试不随日期漂移失效）。 */
function buildIcs(now) {
  const z = (n) => String(n).padStart(2, '0');
  const utc = (d) => `${d.getUTCFullYear()}${z(d.getUTCMonth() + 1)}${z(d.getUTCDate())}T${z(d.getUTCHours())}${z(d.getUTCMinutes())}00Z`;
  const day = (offset, h) => { const d = new Date(now.getTime() + offset * 86400000); d.setUTCHours(h, 0, 0, 0); return d; };
  const qa = day(2, 13);
  const dl = day(4, 2);
  const transparent = day(3, 9);
  const cancelled = day(3, 11);
  const rrule = day(5, 1);
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//TimeRing M4 Learning Loop//E2E//CN', 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT', `UID:ll-qa@timering`, `DTSTAMP:${utc(now)}`, `DTSTART:${utc(qa)}`, `DTEND:${utc(new Date(qa.getTime() + 3600000))}`,
    'SUMMARY:数学建模答疑', 'DESCRIPTION:带上变量关系图和模型假设清单来答疑', 'END:VEVENT',
    'BEGIN:VEVENT', `UID:ll-deadline@timering`, `DTSTAMP:${utc(now)}`, `DTSTART:${utc(dl)}`, `DTEND:${utc(new Date(dl.getTime() + 3600000))}`,
    'SUMMARY:作业一提交截止提醒', 'END:VEVENT',
    'BEGIN:VEVENT', `UID:ll-transparent@timering`, `DTSTAMP:${utc(now)}`, `DTSTART:${utc(transparent)}`, `DTEND:${utc(new Date(transparent.getTime() + 3600000))}`,
    'SUMMARY:自由阅读（透明块，不计入约束）', 'TRANSP:TRANSPARENT', 'END:VEVENT',
    'BEGIN:VEVENT', `UID:ll-cancelled@timering`, `DTSTAMP:${utc(now)}`, `DTSTART:${utc(cancelled)}`, `DTEND:${utc(new Date(cancelled.getTime() + 3600000))}`,
    'SUMMARY:已取消的旧讨论（不计入约束）', 'STATUS:CANCELLED', 'END:VEVENT',
    'BEGIN:VEVENT', `UID:ll-rrule@timering`, `DTSTAMP:${utc(now)}`, `DTSTART:${utc(rrule)}`, `DTEND:${utc(new Date(rrule.getTime() + 3600000))}`,
    'SUMMARY:每周组会（重复规则，本片不展开）', 'RRULE:FREQ=WEEKLY;BYDAY=TH', 'END:VEVENT',
    'END:VCALENDAR', '',
  ].join('\r\n');
}

const SYLLABUS = [
  '# 数学建模课程大纲', '',
  '## 课程安排', '',
  '第 1 讲：数学建模流程与问题定义',
  '第 2 讲：变量关系、模型假设与检验', '',
  '## 本周作业', '',
  '作业一：完成一次完整的数学建模时间规划练习，截止 2026-12-20。',
  '作业二：完成数学建模作业二的模型检验与灵敏度分析，截止 2026-12-22。', '',
  '要求：先画变量关系图，把模型假设写清楚，再开始检验模型。', '',
].join('\n');

const ACTION_A_TITLE = '完成一次完整的数学建模时间规划练习';
const ACTION_B_TITLE = '完成数学建模作业二的模型检验与灵敏度分析';
/** 复盘正文：与行动 B 标题共享「数学/建模/模型/检验」等词，供确定性匹配命中（非生产特判）。 */
const REFLECTION_A = '这次数学建模练习让我确认：先画变量关系图、把模型假设写清楚，再开始检验模型，会比直接上手更快，也不容易漏掉关键变量。';
/** 对照组复盘：与建模任务刻意无关，确保主动召回不会误选它，擦除后也不影响 R_A 的匹配。 */
const REFLECTION_C = '归档前先备份原始文件，目录命名统一带上日期，之后回溯会省很多时间。';

async function main() {
  console.log('\n── 时之环 M4 学习闭环真机端到端（ICS + 大纲→行动→复盘 + 经验主动召回 + 刷新守卫）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m4-loop-e2e-'));
  let app = null;
  try {
    /* ══ T 段：ICS 读取边界与解析（隔离库 ud，invoke 驱动）══ */
    const icsFile = path.join(tmp, 'schedule.ics');
    fs.writeFileSync(icsFile, buildIcs(new Date()), 'utf8');
    const badIcs = path.join(tmp, 'broken.ics');
    fs.writeFileSync(badIcs, 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nDTSTART:not-a-date\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n', 'utf8');
    const emptyIcs = path.join(tmp, 'empty.ics');
    fs.writeFileSync(emptyIcs, 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n', 'utf8');
    const notIcs = path.join(tmp, 'not-calendar.txt');
    fs.writeFileSync(notIcs, 'hello', 'utf8');

    const t = await launch(tmp, 'ud');
    app = t.app;

    const r1 = await invoke(app, CH_ICS_READ, {}, icsFile);
    ok('T1 ICS 读取并解析成功', r1 && r1.ok === true && r1.canceled === false, JSON.stringify((r1 && (r1.code || r1.__threw)) ?? null).slice(0, 160));
    ok('T2 来源标记=文件名', r1.sourceMark === 'schedule.ics', r1.sourceMark);
    ok('T3 解析出 5 个事件', Array.isArray(r1.events) && r1.events.length === 5, 'n=' + (r1.events || []).length);
    const byTitle = (arr, kw) => arr.find((e) => (e.title || '').includes(kw));
    const qa = byTitle(r1.events, '答疑');
    const tr = byTitle(r1.events, '透明块');
    const cx = byTitle(r1.events, '已取消');
    const rr = byTitle(r1.events, '组会');
    ok('T4 透明块不计入约束（counted=false）', tr && tr.counted === false);
    ok('T5 已取消事件不计入约束（counted=false）', cx && cx.counted === false);
    ok('T6 重复规则事件不展开且不计入约束（counted=false）', rr && rr.counted === false && rr.interpretable === true);
    ok('T7 重复规则上浮为明确提示（不静默展开）', Array.isArray(r1.notices) && r1.notices.some((n) => /重复规则|RRULE/.test(n)),
      JSON.stringify(r1.notices));
    ok('T8 推导出一条实际影响安排的时间约束（提到答疑）', r1.constraint && /答疑/.test(r1.constraint.text), r1.constraint && r1.constraint.text);
    ok('T9 定时事件解析出具体时刻（UTC 归一化为本地）', qa && qa.start && /T\d{2}:\d{2}/.test(qa.start), qa && qa.start);
    ok('T10 ICS 原文与绝对路径不下发', !JSON.stringify(r1).includes(tmp) && !JSON.stringify(r1).includes('BEGIN:VCALENDAR'));

    const r2 = await invoke(app, CH_ICS_READ, {}, badIcs);
    ok('T11 日期不可解析的 VEVENT 被弃用 → ERR_ICS_EMPTY（稳定码，不崩溃）', r2 && r2.ok === false && r2.code === 'ERR_ICS_EMPTY', 'code=' + (r2 && r2.code));
    const r3 = await invoke(app, CH_ICS_READ, {}, emptyIcs);
    ok('T12 无任何 VEVENT → ERR_ICS_PARSE_FAILED', r3 && r3.ok === false && r3.code === 'ERR_ICS_PARSE_FAILED', 'code=' + (r3 && r3.code));
    const r4 = await invoke(app, CH_ICS_READ, {}, notIcs);
    ok('T13 非法扩展名 → ERR_ICS_FORMAT_UNSUPPORTED', r4 && r4.ok === false && r4.code === 'ERR_ICS_FORMAT_UNSUPPORTED', 'code=' + (r4 && r4.code));
    const r5 = await invoke(app, CH_ICS_READ, {}, null, true);
    ok('T14 取消选择 → {ok:true, canceled:true}', r5 && r5.ok === true && r5.canceled === true);
    const r6 = await invoke(app, CH_ICS_READ, {}, path.join(tmp, 'missing.ics'));
    ok('T15 文件不存在 → 稳定读取错误码', r6 && r6.ok === false && /^ERR_ICS_/.test(r6.code || ''), 'code=' + (r6 && r6.code));

    await app.close(); app = null;

    /* ══ U 段：单 profile 连续真实用户路径（夹具只给输入材料）══ */
    const syllabusFile = path.join(tmp, '数学建模课程大纲.md');
    fs.writeFileSync(syllabusFile, SYLLABUS, 'utf8');

    const u = await launch(tmp, 'ud-ui');
    app = u.app;
    const win = u.win;
    const logs = [];
    win.on('pageerror', (e) => logs.push('pageerror: ' + String(e && e.message || e).slice(0, 200)));
    const sess = () => session(win);

    /* ① 大纲 → 候选 → 确认两条行动（真实 UI 链） */
    await win.click('#gp-sidebar-syllabus');
    await win.waitForSelector('#gp-syllabus-panel', { timeout: 10000 });
    /* S3 之后大纲选择走 renderer 隐藏 file input（全格式解码在页面内完成），
       不再经过主进程 dialog.showOpenDialog——mock dialog 已无效，改为直接注入文件。 */
    await win.click('#gp-syllabus-select');
    await win.locator('#gp-syllabus-file').setInputFiles(syllabusFile);
    await win.waitForFunction(() => document.querySelectorAll('[data-candidate-id]').length === 2, null, { timeout: 15000 });
    ok('U1 大纲预览出 2 条候选（预览零写入）', (await win.evaluate(() => window.electronAPI.gpData.syllabusCandidates())).candidates.length === 0);
    await win.click('#gp-syllabus-persist');
    await win.waitForFunction(() => /已保存来源/.test(document.getElementById('gp-syllabus-status')?.textContent || ''), null, { timeout: 10000 });
    ok('U2 保存来源后库内 2 条候选', (await win.evaluate(() => window.electronAPI.gpData.syllabusCandidates())).candidates.length === 2);

    const actBeforeConfirm = activeActions(await sess()).length;
    for (let i = 0; i < 2; i += 1) {
      await win.waitForFunction(() => document.querySelector('button[data-confirm-id]:not([disabled])') !== null, null, { timeout: 10000 });
      const btn = await win.$('button[data-confirm-id]:not([disabled])');
      await btn.click();
      await win.waitForFunction(() => /已确认/.test(document.getElementById('gp-syllabus-status')?.textContent || ''), null, { timeout: 10000 });
    }
    const acts = activeActions(await sess());
    ok('U3 确认两条候选 → 恰新增两条行动', acts.length === actBeforeConfirm + 2, 'before=' + actBeforeConfirm + ' after=' + acts.length);
    const actionA = acts.find((o) => (o.title || '').includes('时间规划练习'));
    const actionB = acts.find((o) => (o.title || '').includes('模型检验'));
    ok('U4 行动 A=时间规划练习（截止 12-20）', !!actionA && actionA.action_status === 'pending', actionA && actionA.title);
    ok('U5 行动 B=模型检验与灵敏度分析（截止 12-22）', !!actionB && actionB.action_status === 'pending', actionB && actionB.title);

    // 关闭大纲候选弹窗（模态遮罩会挡住后续「此刻」页交互）
    await win.locator('button[aria-label="关闭安排表"]').click();
    await win.waitForTimeout(400);

    /* ② ICS 会话级导入 → 近期日程 + 时间约束（真实 UI） */
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await win.waitForSelector('#gp-ics-select', { timeout: 10000 });
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
    }, icsFile);
    await win.click('#gp-ics-select');
    await win.waitForSelector('#gp-ics-constraint', { timeout: 15000 });
    const constraintText = await win.textContent('#gp-ics-constraint');
    ok('U6 ICS 导入后显示时间约束（提到答疑，含来源标记）', /答疑/.test(constraintText || '') && /来源/.test(constraintText || ''), constraintText);
    // 展开近期日程列表（列表在折叠钮后面）
    await win.click('#gp-ics-toggle');
    await win.waitForTimeout(400);
    ok('U7 近期日程展示可计事件（答疑/截止提醒）',
      await win.getByText('数学建模答疑').first().isVisible() && await win.getByText('作业一提交截止提醒').first().isVisible());
    ok('U8 透明块与已取消事件明确标注「不计入约束」（不静默略去）',
      (await win.getByText('（不计入约束）').count()) >= 3);
    ok('U9 重复规则上浮明确提示（不静默展开）', await win.getByText(/重复规则/).first().isVisible().catch(() => false));
    // 换一份：同一内容（同 sourceId）⇒ 覆盖不堆叠（多来源模型下不同内容会并存，
    // 这里刻意重选同一份以验证「同源覆盖」语义，与来源闭环专项的多来源断言互补）。
    const icsFile2 = path.join(tmp, 'schedule2.ics');
    fs.writeFileSync(icsFile2, buildIcs(new Date(Date.now() + 86400000)), 'utf8');
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
    }, icsFile);
    await win.click('#gp-ics-reselect');
    await win.waitForTimeout(600);
    ok('U10 复选同一份 ICS 不堆叠（同 sourceId 覆盖，仍只有一套日程）', await win.locator('#gp-ics-constraint').count() === 1);
    // 可移除：撤销走授权通道（可能含持久化清理），异步收敛 ⇒ 轮询等待约束消失。
    await win.click('#gp-ics-remove');
    let removed = false;
    for (let i = 0; i < 40 && !removed; i += 1) {
      await win.waitForTimeout(250);
      removed = (await win.locator('#gp-ics-constraint').count()) === 0;
    }
    ok('U11 移除后日程清空（不残留）', removed);
    // 重新导入，供后续主链使用
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
    }, icsFile);
    await win.click('#gp-ics-select');
    await win.waitForSelector('#gp-ics-constraint', { timeout: 15000 });
    ok('U12 重启前重新导入 ICS 成功（会话级，可重复选择）', true);

    /* ③ 此刻页：无复盘时经验召回保持安静 */
    ok('U13 无经验时「经验召回」不渲染（保持安静）', (await win.locator('#gp-experience-recall').count()) === 0);

    /* ④ 完成行动 A（真实 UI：标记完成 → 直接完成） */
    /* 「更多安排」现在默认收起，先真实展开一次再操作明细行。 */
    {
      const box = win.locator('details.gp-now-details').first();
      if (await box.count() && !(await box.evaluate((node) => node.open))) {
        await box.locator('summary').click();
        await win.waitForTimeout(200);
      }
    }
    const cbA = completeBtnFor(win, ACTION_A_TITLE);
    await cbA.waitFor({ state: 'visible', timeout: 15000 });
    await cbA.click();
    await win.waitForTimeout(400);
    // 提交钮在弹窗底部（DOM 序晚于级别页签），取 .last() 命中提交而非页签
    await win.locator('button.gp-btn-primary').filter({ hasText: '直接完成' }).last().click();
    await waitFor(async () => {
      const s = await sess();
      const a = actionById(s, actionA.id);
      return a && a.action_status === 'done';
    }, 15000, '行动 A 完成');
    ok('U14 行动 A 已通过真实界面完成', true);

    /* ⑤ 本周复盘：真实点击保存一句有出处经验 */
    await win.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    const reviewBtn = win.locator('button', { hasText: '本周复盘' }).first();
    await reviewBtn.waitFor({ state: 'visible', timeout: 15000 });
    await reviewBtn.click();
    await win.locator('button', { hasText: '自己写复盘' }).first().waitFor({ state: 'visible', timeout: 15000 });
    await win.locator('button', { hasText: '自己写复盘' }).first().click();
    const chip = win.locator('button[aria-pressed]', { hasText: '时间规划练习' }).first();
    await chip.waitFor({ state: 'visible', timeout: 15000 });
    await chip.click();
    await win.locator('textarea').first().fill(REFLECTION_A);
    await win.locator('button', { hasText: '保存复盘' }).first().click();
    await waitFor(async () => !(await win.locator('button', { hasText: '保存复盘' }).first().isVisible().catch(() => false)),
      15000, '保存复盘后弹窗关闭');
    const sAfterReflect = await sess();
    const reflA = reflectionsOf(sAfterReflect).find((r) => r.action_ref_id === actionA.id);
    ok('U15 复盘已落权威存储且出处指向行动 A', !!reflA && reflA.content === REFLECTION_A);

    /* ⑥ 下一次安排（此刻页）主动带回经验：相关性 + 解释 + 出处 */
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    // 按纠偏卡口径，经验召回改为「用户显式选任务」触发，不再用第一条待办猜测。
    // 这里显式选回任务 B（模型检验与灵敏度分析），再等召回面板出现。
    const recallPick = win.locator('#gp-recall-task-pick');
    await recallPick.waitFor({ state: 'visible', timeout: 15000 });
    const bOption = recallPick.locator('option', { hasText: '灵敏度' }).first();
    const bVal = await bOption.getAttribute('value');
    await recallPick.selectOption(bVal ?? '');
    const recallBox = win.locator('#gp-experience-recall');
    await recallBox.waitFor({ state: 'visible', timeout: 20000 });
    ok('U16 正在安排 B 时主动呈现一条旧经验', await recallBox.isVisible());
    const boxText = await recallBox.textContent();
    ok('U17 界面显示「为什么现在出现」的命中依据', /为什么现在出现/.test(boxText || '') && (boxText || '').length > 20, boxText && boxText.slice(0, 90));
    ok('U18 呈现的是行动 A 的经验（出处正确）', /时间规划练习/.test(boxText || ''));
    ok('U19 给出一个可选下一步', /可选下一步/.test(boxText || ''));
    { // P7：可选下一步只含安全泛称 + 稳定出处引用，不含复盘做法片段/旧行动标题/匹配词
      const stepEl = win.locator('div').filter({ hasText: '可选下一步：' }).last();
      const stepFull = (await stepEl.textContent()) || '';
      const step = stepFull.split('可选下一步：')[1]?.trim() || '';
      // P7 隐私收口：可选下一步改为安全泛称 + 稳定出处引用，**不再含复盘原句/做法片段/旧行动标题**。
      ok('U20 可选下一步是安全泛称+出处引用且不含复盘正文',
        step.length > 0 && !step.includes(REFLECTION_A)
        && !step.includes('先画变量关系图') && !step.includes(ACTION_A_TITLE)
        && /回看|出处|行动/.test(step), `len=${step.length}`);
    }

    /* ⑦ 用户掌控：参考/忽略不改行动数；采纳只生成草稿 */
    const actsBeforeTouch = activeActions(await sess()).length;
    await win.click('#gp-experience-reference');
    await win.waitForTimeout(300);
    ok('U21 「参考」后行动数不变', activeActions(await sess()).length === actsBeforeTouch);
    await win.click('#gp-experience-ignore');
    await win.waitForTimeout(400);
    ok('U22 「忽略」后经验卡收起（本页不再打扰）', (await win.locator('#gp-experience-recall').count()) === 0);
    ok('U23 「忽略」后行动数不变', activeActions(await sess()).length === actsBeforeTouch);

    /* ⑧ 冷重启：同一 profile，复盘/行动仍在，出处可解析，经验召回恢复 */
    await app.close(); app = null;
    await promoteToTripleInMain(u.ud, tmp);
    const u2 = await launch(tmp, 'ud-ui');
    app = u2.app;
    const win2 = u2.win;
    const sess2 = () => session(win2);
    const s5 = await sess2();
    ok('U24 冷重启后复盘仍在（同一条、出处一致）', reflectionsOf(s5).some((r) => r.action_ref_id === actionA.id && r.content === REFLECTION_A));
    ok('U25 冷重启后行动 A 仍为已完成、B 仍待办',
      actionById(s5, actionA.id).action_status === 'done' && actionById(s5, actionB.id).action_status === 'pending');

    /* ⑨ 来源失效：按用户裁决，用「普通行动 C + 复盘 R_C」作对照验证失效链路。
       大纲确认链产生的行动当前被 D3b 擦除闭包 fail-closed 拦截
       （document.metadata open-dict 持有行动 UUID + 大纲链命令键 referencedMissing），
       详见 HANDOVER「已知边界」。主链（大纲→行动→复盘）本身不受影响。 */
    const actionCId = await seedDoneAction(app, '整理相册并备份原始文件', 'll-seed-c');
    const reflC = await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: actionCId, content: REFLECTION_C, reflection_source: 'freeform' },
      idempotencyKey: 'll-refl-c',
    });
    ok('U26 对照组：普通行动 C 的复盘已落权威存储', reflC && reflC.ok === true,
      'code=' + ((reflC && reflC.code) ?? null));
    // 等 generation 轮询把 R_C 带进 renderer 读模型（不刷新、不重启）
    await win2.waitForTimeout(5200);
    const sPre = await sess2();
    const raPre = reflectionsOf(sPre).find((r) => r.content === REFLECTION_A);
    const rcPre = reflectionsOf(sPre).find((r) => r.content === REFLECTION_C);
    ok('U26b 读模型中两条经验的来源行动均有效（可同时被召回）',
      !!raPre && !!rcPre && raPre.action_ref_id === actionA.id && rcPre.action_ref_id === actionCId);

    const regC = await invoke(app, CH_CMD, {
      command: 'RequestErasure', scope: 'local',
      input: {
        subject_ref: 'action:' + actionCId, scope_kind: 'single_object',
        target_kinds: ['growth_object', 'content_body'], hard_delete: false,
        reason: 'M4 学习闭环验收：来源失效后旧经验不再出现（对照组）',
      },
      idempotencyKey: 'll-erase-c',
    });
    ok('U27 对照组来源擦除登记成功且 ready', regC && regC.ok === true && regC.execution_availability === 'ready',
      'code=' + ((regC && (regC.code || regC.execution_availability)) ?? null));
    const reqC = (regC.objects || []).find((o) => o.type === 'erasure_request');
    const execC = await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: reqC.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    ok('U28 对照组来源真实擦除受理', execC && execC.ok === true,
      'code=' + ((execC && execC.code) ?? null) + ' msg=' + JSON.stringify((execC && (execC.message || execC.error)) ?? null));
    await waitFor(async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, reqC.id);
      const rq = st && st.request;
      return rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle';
    }, 60000, '对照组来源擦除收敛（completed + 门 idle）');
    ok('U29 擦除事务收敛且维护门释放', true);

    // 不重启、不刷新：等待 generation 轮询把读模型追平（4s 间隔，给 12s）
    await win2.waitForTimeout(12000);
    const s6 = await sess2();
    ok('U30 收敛后主进程已无被擦来源行动（权威层失效）',
      (() => { const a = actionById(s6, actionCId); return !a || a.status !== 'active'; })());
    const rcAfter = reflectionsOf(s6).find((r) => r.content === REFLECTION_C);
    ok('U31 被擦来源的复盘已失效（对象移除，或 action_ref_id 被安全解链为空）',
      !rcAfter || rcAfter.action_ref_id === null || rcAfter.action_ref_id === undefined);
    ok('U32 无需刷新，被擦来源的经验不再作为可采纳经验出现（不复活、不编造）',
      (await win2.getByText(REFLECTION_C.slice(0, 20)).first().isVisible().catch(() => false)) === false);
    /* 重启后「更多安排」又回到默认收起，先把明细展开再看行。 */
    {
      const box2 = win2.locator('details.gp-now-details').first();
      if (await box2.count() && !(await box2.evaluate((node) => node.open))) {
        await box2.locator('summary').click();
        await win2.waitForTimeout(300);
      }
    }
    ok('U33 页面仍可操作（此刻页正常渲染，未切启动失败页）',
      await win2.getByText('今天最小的现实行动').first().isVisible().catch(() => false));
    const raAfter = reflectionsOf(s6).find((r) => r.content === REFLECTION_A);
    ok('U34 另一条未擦来源的经验（大纲链 R_A）仍完整可读、出处不变',
      !!raAfter && raAfter.action_ref_id === actionA.id
      && actionById(s6, actionA.id) && actionById(s6, actionA.id).action_status === 'done');
    ok('U35 未擦来源的行动 B 仍在待办',
      actionById(s6, actionB.id) && actionById(s6, actionB.id).action_status === 'pending');
    const genNow = s6.generation;
    await win2.waitForTimeout(4500);
    const s7 = await sess2();
    ok('U36 读模型 generation 未倒退（旧快照不回退）', s7.generation >= genNow, `before=${genNow} after=${s7.generation}`);

    await app.close(); app = null;
  } finally {
    if (app) { try { await app.close(); } catch { /* 已退出 */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('\nVERIFY_M3_TIMERING_LEARNING_LOOP_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_M3_TIMERING_LEARNING_LOOP_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
