// P12 / 2A：生活来源与授权 —— 定向契约专项（纯函数零 IO + 静态门）。
// 与真机脚本 verify-p12-life-source-electron.cjs 互补：这里锁定契约语义，
// 真机脚本锁定「正式入口 → 读回三态 → 场景授权隔离 → 撤销/冷重启」用户可见结果。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron/vendor/kernel-main.cjs'));

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log(`[PASS] ${name}${extra !== undefined ? '  ' + extra : ''}`); }
  else { fail += 1; console.log(`[FAIL] ${name}${extra !== undefined ? '  ' + extra : ''}`); }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function throwsCode(fn, code) {
  try { fn(); } catch (e) { return e && e.code === code; }
  return false;
}

// ── A 段：ICS 日期语义（全天原串 / 排他结束日 / 非法日期标 unsupported） ──
function parse(text) {
  return B.parseIcsCalendar({ text, fileName: '测试日历.ics' });
}
const ALL_DAY = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//P12//CN',
  'BEGIN:VEVENT', 'UID:allday-1@test', 'DTSTAMP:20261101T000000Z',
  'DTSTART;VALUE=DATE:20261220', 'DTEND;VALUE=DATE:20261221',
  'SUMMARY:数学建模课程截止', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');
const allDay = parse(ALL_DAY);
ok('A1 全天项解析成功且保留日历日原串（不经 Date.UTC 漂移）',
  allDay.ok && allDay.events.length === 1
  && allDay.events[0].allDay === true
  && allDay.events[0].start === '2026-12-20'
  && allDay.events[0].end === '2026-12-21',
  JSON.stringify(allDay.ok ? allDay.events[0] : allDay));

const ALL_DAY_NO_END = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//P12//CN',
  'BEGIN:VEVENT', 'UID:allday-2@test', 'DTSTAMP:20261101T000000Z',
  'DTSTART;VALUE=DATE:20261220', 'SUMMARY:全天无名截止', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');
const allDayNoEnd = parse(ALL_DAY_NO_END);
ok('A2 全天项缺 DTEND → 排他结束日按日历日 +1（2026-12-20→21）',
  allDayNoEnd.ok && allDayNoEnd.events[0].end === '2026-12-21',
  JSON.stringify(allDayNoEnd.ok ? allDayNoEnd.events[0] : allDayNoEnd));

const INVALID_DATE = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//P12//CN',
  'BEGIN:VEVENT', 'UID:bad-date@test', 'DTSTAMP:20261101T000000Z',
  'DTSTART;VALUE=DATE:20260230', 'SUMMARY:非法日期', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');
const invalidDate = parse(INVALID_DATE);
ok('A3 非法日历日不会被归一成另一天：保留原串并标 unsupported、不计占用',
  invalidDate.ok && invalidDate.events[0].start === '2026-02-30'
  && invalidDate.events[0].interpretable === false
  && invalidDate.events[0].counted === false
  && typeof invalidDate.events[0].unsupportedReason === 'string',
  JSON.stringify(invalidDate.ok ? invalidDate.events[0] : invalidDate));

const FLOATING = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//P12//CN',
  'BEGIN:VEVENT', 'UID:float@test', 'DTSTAMP:20261101T000000Z',
  'DTSTART:20261220T100000', 'SUMMARY:浮游时间', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');
const floating = parse(FLOATING);
ok('A4 浮游时间（无 Z / 无 TZID）标 unsupported，不猜测时区',
  floating.ok && floating.events[0].interpretable === false
  && floating.events[0].counted === false,
  JSON.stringify(floating.ok ? floating.events[0] : floating));

const TIMED = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//P12//CN',
  'BEGIN:VEVENT', 'UID:timed@test', 'DTSTAMP:20261101T000000Z',
  'DTSTART:20261220T220000Z', 'DTEND:20261221T010000Z',
  'SUMMARY:跨日定时（UTC）', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');
const timed = parse(TIMED);
// 定时按绝对时间解释，展示成本地墙上时间：字面日期随运行机时区偏移属正常，
// 跨时区稳定的判据是「可解释 + 计入占用 + start/end 合法 ISO + end 晚于 start」。
ok('A5 带时区定时跨日按绝对时间解释，保留可判读 start/end',
  timed.ok && timed.events[0].allDay === false
  && timed.events[0].counted === true
  && timed.events[0].interpretable === true
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(String(timed.events[0].start))
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(String(timed.events[0].end))
  && new Date(timed.events[0].end).getTime() > new Date(timed.events[0].start).getTime(),
  JSON.stringify(timed.ok ? timed.events[0] : timed));

// 复验退回项 2a：定时事件的非法日期曾归一成 3 月 2 日并计入占用。
const TIMED_INVALID = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//P12//CN',
  'BEGIN:VEVENT', 'UID:timed-bad@test', 'DTSTAMP:20261101T000000Z',
  'DTSTART:20260230T120000Z', 'DTEND:20260230T130000Z',
  'SUMMARY:定时非法日期', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');
const timedInvalid = parse(TIMED_INVALID);
ok('A7 定时事件的非法日期不被归一成 3 月 2 日，标 unsupported 且不计占用',
  timedInvalid.ok && timedInvalid.events[0].interpretable === false
  && timedInvalid.events[0].counted === false
  && !/2026-03-02/.test(String(timedInvalid.events[0].start))
  && typeof timedInvalid.events[0].unsupportedReason === 'string',
  JSON.stringify(timedInvalid.ok ? timedInvalid.events[0] : timedInvalid));

// 复验退回项 2b：有效 DTSTART + 无法解释的 DTEND（未知 TZID）曾被当作「缺 DTEND」
// 静默补齐结束时间，从而把说不清的时间算成占用。
const BAD_END_TZID = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//P12//CN',
  'BEGIN:VEVENT', 'UID:bad-end@test', 'DTSTAMP:20261101T000000Z',
  'DTSTART:20261220T220000Z', 'DTEND;TZID=Nowhere/Unknown:20261221T010000',
  'SUMMARY:结束时间未知时区', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');
const badEndTzid = parse(BAD_END_TZID);
ok('A8 有效 DTSTART + 未知时区 DTEND：不当作缺 DTEND 补齐，标 unsupported 且不计占用',
  badEndTzid.ok && badEndTzid.events[0].interpretable === false
  && badEndTzid.events[0].counted === false
  && badEndTzid.events[0].end === null
  && typeof badEndTzid.events[0].unsupportedReason === 'string',
  JSON.stringify(badEndTzid.ok ? badEndTzid.events[0] : badEndTzid));

// 复验再退回项：显式填写但解释不了的 DTEND，全天/定时都必须统一返回 end=null。
// 上一版只拦住「未知 TZID 的定时 DTEND」（parseIcsDate 返回 null 的情形），
// 全天项仍会掉进「缺 DTEND 补次日」、浮游 DTEND 又返回 INVALID_MS 被 toLocalIso
// 写成 -271821… 哨兵时间。两者虽都不计占用，但 end 字段与契约不符。
const BAD_END_VARIANTS = [
  ['全天项 + 未知时区 DTEND', 'DTSTART;VALUE=DATE:20261220', 'DTEND;TZID=Nowhere/Unknown:20261221T010000'],
  ['全天项 + 浮游 DTEND', 'DTSTART;VALUE=DATE:20261220', 'DTEND:20261221T010000'],
  ['定时项 + 浮游 DTEND', 'DTSTART:20261220T220000Z', 'DTEND:20261221T010000'],
];
for (const [label, startLine, endLine] of BAD_END_VARIANTS) {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//P12//CN',
    'BEGIN:VEVENT', `UID:bad-end-${label}@test`, 'DTSTAMP:20261101T000000Z',
    startLine, endLine, `SUMMARY:${label}`, 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const r = parse(ics);
  ok(`A10 ${label}：显式写了但解释不了 → end=null、标 unsupported、不计占用`,
    r.ok && r.events[0].end === null
    && r.events[0].interpretable === false && r.events[0].counted === false
    && !String(r.events[0].end).includes('-271821'),
    JSON.stringify(r.ok ? r.events[0] : r));
}

// 复验退回项 2c：夏令时切换样本——核对本片支持范围（只解释 UTC 定时与日历日，
// 不解释 TZID/浮游时间），并确认跨 DST 的 UTC 定时仍按绝对时间解释。
// 支持范围口径：TZID 形式的 DTSTART 本片**不猜偏移**，整条显式跳过并给 notice，
// 而不是按本地时区蒙一个时刻。
const DST_SAMPLE = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//P12//CN',
  'BEGIN:VEVENT', 'UID:dst-utc@test', 'DTSTAMP:20261101T000000Z',
  'DTSTART:20260308T090000Z', 'DTEND:20260308T100000Z',
  'SUMMARY:DST 切换日（UTC 定时，跨美西切换）', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:dst-tzid@test', 'DTSTAMP:20261101T000000Z',
  'DTSTART;TZID=America/Los_Angeles:20260308T020000',
  'SUMMARY:DST 切换日（TZID 形式，本片不解释）', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');
const dst = parse(DST_SAMPLE);
const dstUtc = dst.ok ? dst.events.find((e) => e.uid === 'dst-utc@test') : null;
const dstTzidKept = dst.ok ? dst.events.some((e) => e.uid === 'dst-tzid@test') : true;
const dstNotice = dst.ok
  ? dst.notices.some((n) => String(n).includes('开始时间格式本版无法解析'))
  : false;
ok('A9 DST 切换样本：UTC 定时按绝对时间解释且计入；TZID 形式不猜偏移（显式跳过 + notice 说明）',
  !!dstUtc && dstUtc.interpretable === true && dstUtc.counted === true
  && dstTzidKept === false && dstNotice === true,
  JSON.stringify(dst.ok
    ? { events: dst.events.map((e) => ({ uid: e.uid, start: e.start, interpretable: e.interpretable, counted: e.counted })), notices: dst.notices }
    : dst));

// 全天项约束比较口径：与解析一致（UTC 午夜），跨时区只看日历日。
const constraint = B.deriveIcsConstraint(allDay.events, new Date('2026-12-19T12:00:00Z'), '测试来源');
ok('A6 deriveIcsConstraint 对全天项按日历日比较（不构造本地 Date）',
  constraint && typeof constraint === 'object'
  && String(constraint.text).includes('数学建模课程截止'),
  JSON.stringify(constraint));

// ── B 段：三态正交（停用可逆 / 撤销不可逆 / 清理绑定） ──
const AT = new Date('2026-11-28T04:00:00Z');
const AUTH_BASE = {
  type: 'source_authorization',
  id: '11111111-1111-4111-8111-111111111111',
  source_id: 'ics:abcdef0123456789',
  content_version: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
  adapter: 'local-ics',
  account_id: 'local-file',
  scopes: ['calendar.events.read'],
  consent_state: 'granted',
  connection_state: 'active',
  purpose: '为时之环提供只读日程时间约束与安排提示',
  granted_at: '2026-11-01T00:00:00.000Z',
  revoked_at: null,
  cleanup: { state: 'none', requested_at: null, attempts: 0, last_error_code: null, erasure_request_id: null },
  // CommonFieldsSchema 必填字段
  source: 'tool',
  status: 'active',
  confidence: null,
  tags: [],
  created_at: '2026-11-01T00:00:00.000Z',
  updated_at: '2026-11-01T00:00:00.000Z',
};
const disabled = B.buildSourceConnectionStateChange(AUTH_BASE, { source_id: AUTH_BASE.source_id, intent: 'disable' }, AT);
ok('B1 停用只改 connection_state，不动 consent_state / cleanup',
  disabled.unchanged === false
  && disabled.objects[0].connection_state === 'disabled'
  && disabled.objects[0].consent_state === 'granted'
  && disabled.objects[0].cleanup.state === 'none'
  && disabled.events.length === 1,
  JSON.stringify({ cs: disabled.objects[0].connection_state, consent: disabled.objects[0].consent_state }));
const reEnabled = B.buildSourceConnectionStateChange(disabled.objects[0], { source_id: AUTH_BASE.source_id, intent: 'enable' }, AT);
ok('B2 启用是可逆开关，回到 active 且不触发清理',
  reEnabled.objects[0].connection_state === 'active'
  && reEnabled.objects[0].consent_state === 'granted'
  && reEnabled.objects[0].cleanup.state === 'none');
const disabledAgain = B.buildSourceConnectionStateChange(disabled.objects[0], { source_id: AUTH_BASE.source_id, intent: 'disable' }, AT);
ok('B3 重复停用幂等（unchanged，不重复写事件）',
  disabledAgain.unchanged === true && disabledAgain.events.length === 0);
const revokedAuth = { ...AUTH_BASE, consent_state: 'revoked', cleanup: { ...AUTH_BASE.cleanup, state: 'pending' } };
ok('B4 已撤销来源不可重新启用（拒绝复活）',
  throwsCode(() => B.buildSourceConnectionStateChange(revokedAuth, { source_id: AUTH_BASE.source_id, intent: 'enable' }, AT), 'ERR_SOURCE_REVOKED'));

// ── C 段：场景来源授权与隔离（身份/版本/范围门禁 + 摘要不含正文） ──
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const binding = {
  source_id: 'ics:abcdef0123456789',
  content_version: SHA_A,
  scopes: ['calendar.events.read'],
  authorized_at: '2026-11-01T00:00:00.000Z',
};
const authority = (over) => ({
  source_id: 'ics:abcdef0123456789',
  content_version: SHA_A,
  scopes: ['calendar.events.read'],
  consent_state: 'granted',
  connection_state: 'active',
  item_count: 3,
  constraint_count: 1,
  ...over,
});
const lookupOk = { getSourceAuthority: (id) => (id === binding.source_id ? authority({}) : null) };
const ctx = B.buildSceneSourceContext([binding], lookupOk);
ok('C1 场景来源上下文产出 identity/version/scope/count/digest 摘要',
  Array.isArray(ctx) && ctx.length === 1
  && ctx[0].source_id === binding.source_id
  && ctx[0].version === SHA_A
  && ctx[0].item_count === 3 && ctx[0].constraint_count === 1
  && typeof ctx[0].digest === 'string',
  JSON.stringify(ctx));
ok('C2 摘要不含正文/标题/路径（只有身份与计数）',
  !/SUMMARY|BEGIN:VEVENT|私密|C:\\|\/Users\//.test(JSON.stringify(ctx)));
ok('C3 同一来源上下文可重现（digest 稳定，可跨预览与回执逐字比对）',
  JSON.stringify(B.buildSceneSourceContext([binding], lookupOk)) === JSON.stringify(ctx));
ok('C4 撤销的来源被拒（场景不得继承已撤销授权）',
  throwsCode(() => B.buildSceneSourceContext([binding], { getSourceAuthority: () => authority({ consent_state: 'revoked' }) }), 'ERR_SCENE_SOURCE_REVOKED'));
ok('C5 停用的来源被拒（停用即时停读）',
  throwsCode(() => B.buildSceneSourceContext([binding], { getSourceAuthority: () => authority({ connection_state: 'disabled' }) }), 'ERR_SCENE_SOURCE_DISABLED'));
ok('C6 版本漂移被拒（装了新版本，旧场景绑定不能继续用）',
  throwsCode(() => B.buildSceneSourceContext([binding], { getSourceAuthority: () => authority({ content_version: SHA_B }) }), 'ERR_SCENE_SOURCE_VERSION_DRIFT'));
ok('C7 范围越界被拒（来源授权范围不含请求 scope）',
  throwsCode(() => B.buildSceneSourceContext([binding], { getSourceAuthority: () => authority({ scopes: ['calendar.freebusy.read'] }) }), 'ERR_SCENE_SOURCE_SCOPE_DENIED'));
ok('C8 来源不存在被拒（未绑定的来源不能读）',
  throwsCode(() => B.buildSceneSourceContext([binding], { getSourceAuthority: () => null }), 'ERR_SCENE_SOURCE_UNAVAILABLE'));
ok('C9 请求未绑定的来源 → 拒绝（场景 B 不继承场景 A 的授权）',
  throwsCode(() => B.buildSceneSourceContext([binding], lookupOk, ['ics:other-source']), 'ERR_SCENE_SOURCE_NOT_AUTHORIZED'));
ok('C10 上下文按 source_id 排序（多条来源的稳定口径）',
  (() => {
    const b2 = { ...binding, source_id: 'ics:0000000000000000' };
    const look = { getSourceAuthority: (id) => (id === binding.source_id ? authority({}) : (id === b2.source_id ? authority({ source_id: b2.source_id }) : null)) };
    const out = B.buildSceneSourceContext([binding, b2], look);
    return out.length === 2 && out[0].source_id < out[1].source_id;
  })());

// ── D 段：静态门（主进程通道 / 桥 / 页面测试点 / 冻结键表） ──
const MAIN = read('electron/main.cjs');
const PRELOAD = read('electron/preload.cjs');
const UPCOMING = read('apps/web/src/components/UpcomingSchedule.tsx');
const SCENE_PAGE = read('apps/web/src/pages/SceneInstancesPage.tsx');
const ERASURE = read('electron/lib/erasure/erasure-scene-instances.cjs');
const CONTRACT = read('docs/LIFE-SOURCE-CONTRACT.md');
ok('D1 主进程注册 source-disable / source-enable / source-list / source-schedule 通道',
  MAIN.includes("ipcMain.handle('gp:data:source-disable'")
  && MAIN.includes("ipcMain.handle('gp:data:source-enable'")
  && MAIN.includes("ipcMain.handle('gp:data:source-list'")
  && MAIN.includes("ipcMain.handle('gp:data:source-schedule'"));
ok('D2 source-schedule 停用即时停读（过滤 connection_state==disabled）',
  /connection_state\s*!==\s*'disabled'/.test(MAIN));
ok('D3 preload 暴露 sourceDisable/sourceEnable 桥方法',
  PRELOAD.includes('sourceDisable:') && PRELOAD.includes('sourceEnable:'));
ok('D4 桌面来源页展示三态/用途并提供停用启用入口（固定测试点）',
  UPCOMING.includes('gp-ics-status') && UPCOMING.includes('gp-ics-disable')
  && UPCOMING.includes('gp-ics-enable') && UPCOMING.includes('data-ics-purpose'));
ok('D5 桌面来源页全天项按日历日原串展示（不经 new Date 退化）',
  /function formatAllDayCalendarDate/.test(UPCOMING)
  && /Date\.parse\(`\$\{ev\.start\}T00:00:00Z`\)/.test(UPCOMING));
ok('D6 场景页可勾选来源授权并展示来源上下文摘要（固定测试点）',
  SCENE_PAGE.includes('gp-scene-instance-source-bindings')
  && SCENE_PAGE.includes('gp-scene-instance-source-context')
  && SCENE_PAGE.includes('gp-scene-instance-sources'));
ok('D7 擦除冻结键表同步 source_authorizations 与 source_context',
  ERASURE.includes("'source_authorizations'") && ERASURE.includes("'source_context'"));
ok('D8 契约文档包含三态正交/日期语义/场景隔离三节',
  CONTRACT.includes('停用') && CONTRACT.includes('日期语义') && CONTRACT.includes('来源授权'));

console.log(`\n# RESULT: ${fail === 0 ? 'PASS' : 'FAIL'} passed=${pass} failed=${fail}`);
process.exitCode = fail === 0 ? 0 : 1;
