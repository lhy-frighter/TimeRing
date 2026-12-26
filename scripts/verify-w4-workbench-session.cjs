'use strict';
/**
 * W4「临时工作台」契约专项（纯 Node，无 Electron）。
 *
 * 覆盖开工卡边界 2/3/5 的存储与治理面：
 *   A. 应用侧会话存储（electron/lib/workbench/workbench-sessions.cjs）：
 *      幂等创建 / 乐观并发 / 追忆去重 / 相位机 / 挂行动幂等与冲突 / 归档幂等与冲突 /
 *      放弃 / TTL / 缺失。
 *   B. 擦除闭包（electron/lib/erasure/erasure-workbench-sessions.cjs）：
 *      严格读 / 损坏 fail-closed / TTL 分区 / 引用收集 / 子集过滤对账 / 全局删除。
 *   C. kernel vendor 接线：TTL 常量、Schema、ErasureDraftsPlanSchema.workbench_plan
 *      optional 兼容（旧计划体仍解析）。
 *   D. 静态接线门：命令白名单、main.cjs 分发、协调器 workbench_plan、UI 会话挂点。
 *
 * 运行：node scripts/verify-w4-workbench-session.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
async function throwsCode(name, code, fn) {
  try {
    await fn();
  } catch (e) {
    ok(name, e && e.code === code, 'actual=' + String(e && (e.code || e.message)).slice(0, 120));
    return;
  }
  throw new Error('断言失败: ' + name + '（未抛出 ' + code + '）');
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-w4-contract-'));
const dataDir = path.join(tmp, 'growth-data');
fs.mkdirSync(dataDir, { recursive: true });

const K = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const Store = require(path.join(ROOT, 'electron', 'lib', 'workbench', 'workbench-sessions.cjs'));
const Wbs = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-workbench-sessions.cjs'));

const NOW = '2026-11-24T10:00:00.000Z';
const baseCreate = {
  title: '准备数学建模比赛',
  request_text: '我要准备数学建模比赛，需要梳理备赛计划',
  origin: 'chat',
  created_at: NOW,
  expires_at: '2026-12-24T10:00:00.000Z',
};
const uuidA = 'aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa';
const uuidB = 'bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb';
const uuidC = 'cccccccc-3333-4ccc-8ccc-cccccccccccc';

async function main() {
  console.log('\n── W4 临时工作台契约专项（存储 + 擦除闭包 + vendor + 静态接线）──');

  /* ══ A. 应用侧会话存储 ══ */
  const created = await Store.createSession(dataDir, { ...baseCreate, session_id: uuidA });
  ok('A1 创建会话：draft 相位、revision=1、change_log seq=1',
    created.session.phase === 'draft' && created.session.revision === 1
    && created.session.change_log.length === 1 && created.session.change_log[0].intent === 'create',
    'phase=' + created.session.phase);
  ok('A1b 创建会话：origin/标题/需求正文落盘',
    created.session.origin === 'chat' && created.session.title === baseCreate.title
    && created.session.request_text === baseCreate.request_text);
  const replay = await Store.createSession(dataDir, { ...baseCreate, session_id: uuidA });
  ok('A2 同 session_id 重放幂等（existing:true，同一实例）',
    replay.existing === true && replay.session.session_id === uuidA && replay.session.revision === 1);
  const otherKey = await Store.createSession(dataDir, { ...baseCreate, session_id: uuidB });
  ok('A2b 不同 session_id 各自成实例（同名需求可区分）',
    otherKey.existing !== true && otherKey.session.session_id === uuidB);

  const upd = await Store.updateSession(dataDir, {
    session_id: uuidA, base_revision: 1,
    append_material_ids: ['11111111-aaaa-4111-8111-111111111111', '22222222-aaaa-4222-8222-222222222222'], append_capability_ids: ['33333333-aaaa-4333-8333-333333333333'],
    detail: '装配工作台',
    at: NOW,
  });
  ok('A3 更新：revision=2、材料追忆去重、change_log seq=2 actor=user',
    upd.session.revision === 2 && upd.session.selected_material_ids.length === 2
    && upd.session.change_log.length === 2 && upd.session.change_log[1].seq === 2
    && upd.session.change_log[1].actor === 'user',
    'rev=' + upd.session.revision);
  const capStr = await Store.updateSession(dataDir, {
    session_id: uuidA, base_revision: 2,
    append_capability_ids: ['builtin.deterministic-filter'],
    detail: '勾选内置能力（W4 收口 1：能力 ID 放宽为非空字符串）', at: NOW,
  });
  ok('A3b 合法能力 ID builtin.* 不再被 UUID 校验拒绝',
    capStr.session.selected_capability_ids.includes('builtin.deterministic-filter'),
    'caps=' + capStr.session.selected_capability_ids.join(','));
  await throwsCode('A4 旧 base_revision 更新 → ERR_SESSION_REVISION_CONFLICT', 'ERR_SESSION_REVISION_CONFLICT',
    () => Store.updateSession(dataDir, { session_id: uuidA, base_revision: 1, detail: '', at: NOW }));
  const noop = await Store.updateSession(dataDir, { session_id: uuidA, base_revision: capStr.session.revision, detail: '', at: NOW });
  ok('A5 空更新不 bump revision', noop.session.revision === capStr.session.revision && noop.changed === false);

  await throwsCode('A6 draft 相位直接挂行动 → ERR_SESSION_PHASE_TRANSITION', 'ERR_SESSION_PHASE_TRANSITION',
    () => Store.attachAction(dataDir, { session_id: uuidA, base_revision: capStr.session.revision, action_id: uuidC, at: NOW }));
  const adv = await Store.updateSession(dataDir, {
    session_id: uuidA, base_revision: capStr.session.revision, advance_phase_to: 'awaiting_confirmation',
    confirmed_snapshot: { request_text: baseCreate.request_text, capability_ids: ['33333333-aaaa-4333-8333-333333333333'], knowledge_ids: ['11111111-aaaa-4111-8111-111111111111'], anchor: { type: 'knowledge_unit', id: '11111111-aaaa-4111-8111-111111111111' } },
    detail: '确认发送范围', at: NOW,
  });
  ok('A7 推进到 awaiting_confirmation 并写确认快照（不含票据）',
    adv.session.phase === 'awaiting_confirmation' && adv.session.confirmed_snapshot
    && adv.session.confirmed_snapshot.knowledge_ids.length === 1
    && !adv.session.confirmed_snapshot.confirmation_id,
    'phase=' + adv.session.phase);
  const pend = await Store.updateSession(dataDir, {
    session_id: uuidA, base_revision: adv.session.revision,
    pending_action: { title: '完成一次灵敏度分析练习', due_date: null },
    detail: '记录待挂回行动意图（W4 收口 1：崩溃窗口恢复凭据）', at: NOW,
  });
  ok('A7c pending_action 意图落会话（Update 可写、change_log 留痕）',
    !!pend.session.pending_action && pend.session.pending_action.title === '完成一次灵敏度分析练习'
    && pend.session.change_log.some((c) => c.fields.includes('pending_action')),
    'rev=' + pend.session.revision);
  await throwsCode('A8 running 相位写确认快照 → 拒绝（快照仅落 awaiting_confirmation）', 'ERR_SESSION_PHASE_TRANSITION',
    () => Store.updateSession(dataDir, {
      session_id: uuidA, base_revision: pend.session.revision, advance_phase_to: 'running',
      confirmed_snapshot: { x: 1 }, detail: '', at: NOW,
    }));
  const advB1 = await Store.updateSession(dataDir, {
    session_id: uuidB, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
    confirmed_snapshot: { request_text: baseCreate.request_text, capability_ids: ['builtin.deterministic-filter'], knowledge_ids: ['11111111-aaaa-4111-8111-111111111111'], anchor: { type: 'knowledge_unit', id: '11111111-aaaa-4111-8111-111111111111' } },
    detail: '确认发送范围', at: NOW,
  });
  const advB2 = await Store.updateSession(dataDir, {
    session_id: uuidB, base_revision: advB1.session.revision, advance_phase_to: 'running', detail: '启动运行', at: NOW,
  });
  const advB3 = await Store.updateSession(dataDir, {
    session_id: uuidB, base_revision: advB2.session.revision, advance_phase_to: 'awaiting_confirmation', detail: '重启后重新确认（W4 收口 2）', at: NOW,
  });
  ok('A8b running→awaiting_confirmation 重确认出路（状态机放行）',
    advB2.session.phase === 'running' && advB3.session.phase === 'awaiting_confirmation');
  const att = await Store.attachAction(dataDir, {
    session_id: uuidA, base_revision: pend.session.revision, action_id: uuidC,
    run_status: { run_id: 'run-1', status: 'completed', steps: 3, ended_at: NOW }, at: NOW,
  });
  ok('A9 挂行动：action_created、saved_action_id、run_status 终态摘要、pending_action 消费置空',
    att.session.phase === 'action_created' && att.session.saved_action_id === uuidC
    && att.session.run_status && att.session.run_status.status === 'completed'
    && att.session.pending_action === null,
    'phase=' + att.session.phase);
  const att2 = await Store.attachAction(dataDir, {
    session_id: uuidA, base_revision: att.session.revision, action_id: uuidC, at: NOW,
  });
  ok('A9b 同一行动重复挂载幂等（existing:true）', att2.existing === true && att2.session.revision === att.session.revision);
  await throwsCode('A10 挂不同行动 → ERR_SESSION_ACTION_CONFLICT', 'ERR_SESSION_ACTION_CONFLICT',
    () => Store.attachAction(dataDir, { session_id: uuidA, base_revision: att.session.revision, action_id: uuidB, at: NOW }));

  const keepPlan = { action_ids: [uuidC], reflection_ids: ['44444444-bbbb-4444-8444-444444444444'], knowledge_ids: [] };
  const arch = await Store.archiveSession(dataDir, {
    session_id: uuidA, base_revision: att.session.revision, keep_plan: keepPlan,
    archived_refs: [
      { id: uuidC, kind: 'action', title: '行动' },
      { id: '44444444-bbbb-4444-8444-444444444444', kind: 'reflection', title: '复盘记录' },
    ],
    archive_receipt_id: 'arch-1', detail: '归档', at: NOW,
  });
  ok('A11 归档：archived 相位、keep_plan、archived_refs（镜像）、回执 id',
    arch.session.phase === 'archived' && arch.session.archive_receipt_id === 'arch-1'
    && arch.session.keep_plan.action_ids[0] === uuidC && arch.session.archived_refs.length === 2,
    'phase=' + arch.session.phase);
  ok('A11e 归档清理：需求正文/确认快照/所选材料能力/待挂意图全部收敛（W4 收口 3）',
    arch.session.request_text === '' && arch.session.confirmed_snapshot === null
    && arch.session.selected_material_ids.length === 0 && arch.session.selected_capability_ids.length === 0
    && arch.session.pending_action === null);
  const arch2 = await Store.archiveSession(dataDir, {
    session_id: uuidA, base_revision: arch.session.revision, keep_plan: keepPlan,
    archived_refs: [], archive_receipt_id: 'arch-1', detail: '重复归档', at: NOW,
  });
  ok('A11b 重复归档同一回执+同一保留计划 → 幂等 existing:true', arch2.existing === true);
  await throwsCode('A11c 同回执不同保留计划 → ERR_SESSION_ARCHIVE_CONFLICT', 'ERR_SESSION_ARCHIVE_CONFLICT',
    () => Store.archiveSession(dataDir, {
      session_id: uuidA, base_revision: arch.session.revision,
      keep_plan: { action_ids: [uuidB], reflection_ids: [], knowledge_ids: [] },
      archived_refs: [], archive_receipt_id: 'arch-1', detail: '', at: NOW,
    }));
  await throwsCode('A11d 归档后放弃 → ERR_SESSION_TERMINAL', 'ERR_SESSION_TERMINAL',
    () => Store.abandonSession(dataDir, { session_id: uuidA, base_revision: arch.session.revision, reason: 'x', at: NOW }));

  const ab = await Store.abandonSession(dataDir, { session_id: uuidB, base_revision: advB3.session.revision, reason: '用户放弃', run_id: 'run-9', at: NOW });
  ok('A12 放弃：abandoned 相位 + failure_note 留痕（带 run_id 终止运行语义）',
    ab.session.phase === 'abandoned' && ab.session.failure_note === '用户放弃');
  const ab2 = await Store.abandonSession(dataDir, { session_id: uuidB, base_revision: ab.session.revision, reason: '再放弃', at: NOW });
  ok('A12b 重复放弃幂等', ab2.existing === true && ab2.session.phase === 'abandoned');

  const listed = Store.listSessions(dataDir);
  ok('A13 列表按 updated_at 倒序、TTL 内会话可见',
    listed.length === 2 && listed[0].session_id === uuidA, 'n=' + listed.length);
  const expired = await Store.createSession(dataDir, {
    ...baseCreate, session_id: uuidC, title: '过期会话',
    created_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-02T00:00:00.000Z',
  });
  ok('A13b 过期会话创建成功但列表默认排除',
    !!expired.session && Store.listSessions(dataDir).length === 2
    && Store.listSessions(dataDir, { includeExpired: true }).length === 3);
  ok('A14 读取缺失会话 → null（main.cjs Get 分支映射 ERR_SESSION_NOT_FOUND）',
    (await Store.getSession(dataDir, 'dddddddd-4444-4ddd-8ddd-dddddddddddd')) === null);
  await throwsCode('A15 未知键输入 → ERR_PAYLOAD（strict schema）', 'ERR_PAYLOAD',
    () => Store.createSession(dataDir, { ...baseCreate, session_id: uuidC, hack: 1 }));

  /* ══ B. 擦除闭包 ══ */
  const missing = Wbs.readSessionsStrict(path.join(tmp, 'no-such-dir'));
  ok('B1 会话文件不存在 → present:false（首启零噪声）', missing.present === false && missing.sessions.length === 0);
  const corruptDir = path.join(tmp, 'corrupt');
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'workbench-sessions.json'), '{oops', 'utf8');
  throwsCodeSync('B2 会话文件损坏 → ERR_STORAGE_CORRUPT（fail-closed）', 'ERR_STORAGE_CORRUPT',
    () => Wbs.readSessionsStrict(corruptDir));
  const { live: liveSessions } = Wbs.partitionLiveSessions(listed.concat([expired.session]), '2026-11-24T10:00:00.000Z');
  ok('B3 TTL 分区：过期会话只读排除', liveSessions.length === 2 && !liveSessions.some((s) => s.session_id === uuidC),
    'live=' + liveSessions.map((s) => s.session_id).join(','));
  const refs = new Set(Wbs.sessionReferences(arch.session));
  ok('B4 引用收集：行动/复盘/保留计划/归档出处全入引用集',
    refs.has(uuidC) && refs.has('44444444-bbbb-4444-8444-444444444444'), 'refs=' + refs.size);
  const snapRefs = new Set(Wbs.sessionReferences({
    ...arch.session,
    confirmed_snapshot: { knowledge_ids: ['55555555-cccc-4555-8555-555555555555'], anchor: { type: 'knowledge_unit', id: '66666666-dddd-4666-8666-666666666666' } },
    selected_material_ids: [],
  }));
  ok('B4b 引用收集含确认快照知识与锚点（W4 收口 4：磁盘残留引用不漏出）',
    snapRefs.has('55555555-cccc-4555-8555-555555555555') && snapRefs.has('66666666-dddd-4666-8666-666666666666'),
    'refs=' + snapRefs.size);
  const subsetDir = path.join(tmp, 'subset');
  fs.mkdirSync(subsetDir, { recursive: true });
  fs.writeFileSync(path.join(subsetDir, 'workbench-sessions.json'), JSON.stringify({
    schema_version: 1, sessions: [arch.session, ab.session],
  }), 'utf8');
  const del = Wbs.applySubsetFilter(subsetDir, [uuidA]);
  ok('B5 子集过滤：planned 恰被删除，其余保留',
    del.deleted_ids.length === 1 && del.deleted_ids[0] === uuidA && del.already_absent_ids.length === 0
    && Wbs.readSessionsStrict(subsetDir).sessions.length === 1);
  fs.rmSync(path.join(subsetDir, 'workbench-sessions.json'));
  throwsCodeSync('B5b 文件整体缺失且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT', 'ERR_ERASURE_DRAFTS_DRIFT',
    () => Wbs.applySubsetFilter(subsetDir, [uuidA]));
  const absentOk = Wbs.applySubsetFilter(subsetDir, []);
  ok('B5c 文件缺失但 planned 为空 → 零动作幂等', absentOk.file_present === false && absentOk.deleted_ids.length === 0);
  fs.mkdirSync(subsetDir, { recursive: true });
  fs.writeFileSync(path.join(subsetDir, 'workbench-sessions.json'), JSON.stringify({
    schema_version: 1, sessions: [ab.session],
  }), 'utf8');
  const globDir = path.join(tmp, 'global');
  fs.mkdirSync(globDir, { recursive: true });
  fs.writeFileSync(path.join(globDir, 'workbench-sessions.json'), JSON.stringify({ schema_version: 1, sessions: [arch.session] }), 'utf8');
  Wbs.applyGlobalFileDelete(globDir);
  ok('B6 全局删除：文件移除且幂等',
    !fs.existsSync(path.join(globDir, 'workbench-sessions.json')));
  Wbs.applyGlobalFileDelete(globDir);
  ok('B6b 全局删除幂等（文件已不在）', true);

  /* ══ C. kernel vendor 接线 ══ */
  ok('C1 TTL 常量 = 30 天', K.WORKBENCH_SESSION_TTL_MS === 30 * 24 * 60 * 60 * 1000,
    String(K.WORKBENCH_SESSION_TTL_MS));
  const parsed = K.WorkbenchSessionSchema.safeParse(arch.session);
  ok('C2 vendor WorkbenchSessionSchema 解析真实会话', parsed.success,
    parsed.success ? '' : JSON.stringify(parsed.error.issues).slice(0, 160));
  const planNew = K.ErasureDraftsPlanSchema.safeParse({
    mode: 'subset_filter', file_present_at_plan: true, planned_ids: [uuidA], unattributed_count: 0,
    workbench_plan: { mode: 'subset_filter', file_present_at_plan: true, planned_ids: [uuidA], unattributed_count: 0 },
  });
  const planOld = K.ErasureDraftsPlanSchema.safeParse({
    mode: 'subset_filter', file_present_at_plan: true, planned_ids: [uuidA], unattributed_count: 0,
  });
  ok('C3 ErasureDraftsPlanSchema：新计划体（含 workbench_plan）与旧计划体（缺席）均合法',
    planNew.success && planOld.success,
    (planNew.success ? '' : 'new:' + JSON.stringify(planNew.error.issues).slice(0, 120))
    + (planOld.success ? '' : ' old:' + JSON.stringify(planOld.error.issues).slice(0, 120)));
  ok('C4 擦除矩阵 drafts_and_temp 含 workbench_session（文件内声明）',
    /workbench_session/.test(fs.readFileSync(path.join(ROOT, 'packages/kernel/src/schema/domain-erasure.ts'), 'utf8')));

  /* ══ D. 静态接线门 ══ */
  const dc = fs.readFileSync(path.join(ROOT, 'electron/lib/domain-commands.cjs'), 'utf8');
  ok('D1 命令白名单登记 7 个 WorkbenchSession* 命令',
    ['Create', 'Update', 'AttachAction', 'Archive', 'Abandon', 'List', 'Get']
      .every((k) => dc.includes(`'WorkbenchSession${k}'`)));
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron/main.cjs'), 'utf8');
  ok('D2 main.cjs 分发 7 个会话命令（单一写者队列内）',
    ['Create', 'Update', 'AttachAction', 'Archive', 'Abandon', 'List', 'Get']
      .every((k) => mainSrc.includes(`'WorkbenchSession${k}'`)));
  ok('D3 main.cjs 会话存储走 growth-data 目录 + 30 天 TTL 注入',
    mainSrc.includes('workbench-sessions.cjs') && mainSrc.includes('WORKBENCH_SESSION_TTL_MS'));
  const coord = fs.readFileSync(path.join(ROOT, 'electron/lib/erasure/erasure-coordinator.cjs'), 'utf8');
  ok('D4 擦除协调器：workbench_plan 规划 + 执行 + 对账（DRIFT 收敛）',
    coord.includes('workbench_plan') && coord.includes('applySubsetFilter') && coord.includes('ERR_ERASURE_DRAFTS_DRIFT'));
  const sw = fs.readFileSync(path.join(ROOT, 'apps/web/src/pages/ScenarioWorkbench.tsx'), 'utf8');
  ok('D5 工作台 UI：会话卡/可找回列表/归档面板/中断如实标示挂点齐备',
    sw.includes('gp-workbench-session') && sw.includes('gp-workbench-session-list')
    && sw.includes('gp-workbench-archive') && sw.includes('重启后不会再向外发送'));
  const chat = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ChatPanel.tsx'), 'utf8');
  ok('D6 指定回复进入并排计划编辑，再显式创建工作台',
    chat.includes('onStartWorkbench') && chat.includes('整理成工作台') && chat.includes('WorkbenchPlanEditor'));
  const appSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/App.tsx'), 'utf8');
  ok('D7 App 接线：稳定回复身份幂等创建 origin=chat 会话并保留来源ID',
    appSrc.includes('openWorkbenchFromChat') && appSrc.includes("origin: 'chat'")
    && appSrc.includes('chat-workbench:') && appSrc.includes('sourceMessageId: seed.messageId'));
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron/vendor/erasure-persistence-manifest.json'), 'utf8'));
  const manifestPaths = new Set((manifest.files || []).map((f) => f.path));
  const violationCount = Array.isArray(manifest.violations) ? manifest.violations.length : manifest.violations;
  ok('D8 写点清单已含会话存储与擦除闭包模块（N-6e7 同步，violations=0）',
    manifestPaths.has('electron/lib/workbench/workbench-sessions.cjs')
    && manifestPaths.has('electron/lib/erasure/erasure-workbench-sessions.cjs')
    && violationCount === 0,
    'files=' + manifest.files.length + ' violations=' + violationCount);
  ok('D9 main.cjs 归档由主进程核定（活体/类型/归属）+ 放弃接通运行终止（W4 收口 2/3）',
    mainSrc.includes('保留清单包含不属于本会话')
    && mainSrc.includes('broker.cancelRun') && mainSrc.includes('broker.getRunState'));
  ok('D10 工作台 UI：确定性幂等键 + 崩溃窗口找回 + 放弃轮询守卫 + 逐类保留勾选（W4 收口 1/2/3）',
    sw.includes('workbenchActionIdempotencyKey') && sw.includes('recoverPendingAction')
    && sw.includes('abandonRunGuardRef') && sw.includes('archiveState'));

  /* ══ E. 二次退回收口（权威恢复/放弃回执/清单稳定/旧档兼容） ══ */
  // E1/E2：契约 v2.0 旧档（同 schema_version:1，缺 pending_action）必须可读、可擦除。
  const legacyDir = path.join(tmp, 'legacy');
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacySession = { ...arch.session };
  delete legacySession.pending_action; // v2.0 字段形状（22 键）
  fs.writeFileSync(path.join(legacyDir, 'workbench-sessions.json'),
    JSON.stringify({ schema_version: 1, sessions: [legacySession] }), 'utf8');
  const legacyRead = Wbs.readSessionsStrict(legacyDir);
  ok('E1 旧档兼容：v2.0 会话（22 键缺 pending_action）可读，读时归一 pending_action=null',
    legacyRead.present && legacyRead.sessions.length === 1 && legacyRead.sessions[0].pending_action === null
    && legacyRead.sessions[0].session_id === arch.session.session_id);
  const legacyDel = Wbs.applySubsetFilter(legacyDir, [arch.session.session_id]);
  ok('E2 旧档可擦除：子集过滤按计划收敛（deleted 恰为 planned）',
    legacyDel.deleted_ids.length === 1 && legacyDel.deleted_ids[0] === arch.session.session_id
    && Wbs.readSessionsStrict(legacyDir).sessions.length === 0);
  // E3：CreateAction 幂等命中必须解析原始对象；解析不到 fail-closed（绝不退幽灵对象）。
  ok('E3 main.cjs CreateAction：幂等命中走 getObjectIdByIdempotencyKey 解析原对象，解析不到 fail-closed',
    mainSrc.includes('getObjectIdByIdempotencyKey') && mainSrc.includes('ERR_IDEMPOTENCY_ORIGINAL_MISSING'));
  // E4：放弃先核对会话/版本/归属，再取消；按 Broker 终态如实回读 run_outcome。
  ok('E4 main.cjs 放弃：先核验（NOT_FOUND/REVISION_CONFLICT/TERMINAL）再取消，getRunState 归属核对 + MISMATCH 拒绝 + run_outcome 回读',
    mainSrc.includes('getRunState') && mainSrc.includes('ERR_AGENT_RUN_MISMATCH') && mainSrc.includes('run_outcome'));
  const brokerSrc = fs.readFileSync(path.join(ROOT, 'electron/lib/agent/agent-run-broker.cjs'), 'utf8');
  ok('E5 Broker 暴露 getRunState（窗口归属 + 当前状态 + 任务指令）',
    brokerSrc.includes('function getRunState') && brokerSrc.includes('getRunState,'));
  // E6：恢复只有主进程权威确认落盘后才显示成功（phase/saved_action_id 读回比对）。
  ok('E6 UI 恢复：recoverPendingAction 以主进程读回确认（挂接未落盘即报错，不假成功）',
    sw.includes('这次关联还没有确认写入档案')
    && sw.includes("confirmed.phase !== 'action_created'")
    && sw.includes('confirmed.saved_action_id !== actionId')
    && sw.includes('getWorkbenchSession(s.session_id)'));
  // E7：意图落盘失败先中止提交行动（无凭据不裸奔）。
  ok('E7 UI 提交：pending_action 落盘失败先中止（已暂停提交行动），不再继续创建行动',
    sw.includes('已暂停提交行动'));
  // E8：归档清单同步稳定门 + 勾选保留。
  ok('E8 UI 归档：清单两轮一致（archiveListStable）才可归档 + 刷新保留已作勾选',
    sw.includes('archiveListStable') && sw.includes('gp-archive-syncing') && !sw.includes('archiveChecks'));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nVERIFY_W4_WORKBENCH_SESSION_PASS (' + pass + ' assertions)');
}

function throwsCodeSync(name, code, fn) {
  try {
    fn();
  } catch (e) {
    ok(name, e && e.code === code, 'actual=' + String(e && (e.code || e.message)).slice(0, 120));
    return;
  }
  throw new Error('断言失败: ' + name + '（未抛出 ' + code + '）');
}

main().catch((e) => {
  console.error('VERIFY_W4_WORKBENCH_SESSION_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
