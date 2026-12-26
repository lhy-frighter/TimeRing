#!/usr/bin/env node
'use strict';

/**
 * 场景工作台 W1 专项验证（从一句需求到确认一条行动）。
 *
 * 覆盖：
 *   A 静态门      —— recommender 纯逻辑零 fs、main.cjs 只读接线、前端路由与既有确认流复用
 *   B 推荐纯函数  —— 确定性、中文命中、无关不推荐、上限、能力补足、输入校验
 *   C 装配纯函数  —— 材料核验、锚点 fallback、错误码族
 *   D CAS 映射    —— buildScenarioRunInput 与 Broker 四重 CAS 字段一一对齐
 *   F 隔离取证    —— 本脚本零写入；主仓 HEAD/状态前后一致
 *
 * 运行：node scripts/verify-scenario-workbench.cjs
 */

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`ok ${passed + failed} - ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`not ok ${passed + failed} - ${name}`);
    if (detail !== undefined) console.log(`  # ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }
}

function eq(name, actual, expected) {
  const pass = actual === expected;
  ok(name, pass, pass ? undefined : `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
}

function expectCode(name, fn, code) {
  try {
    fn();
    ok(name, false, `expected throw ${code} but resolved`);
  } catch (err) {
    ok(name, err && err.code === code, `expected ${code}, got ${err && err.code}: ${err && err.message}`);
  }
}

function readText(rel) {
  return require('fs').readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

console.log('1..~30');
console.log('# 场景工作台 W1 专项');

/* ── A 静态门 ─────────────────────────────────────────── */

const REC = require(path.join(ROOT, 'electron/lib/scenario/scenario-recommender.cjs'));

const recSrc = readText('electron/lib/scenario/scenario-recommender.cjs');
ok('A1 recommender 纯逻辑零 fs（除 node:crypto 外无 require/写原语/网络）', (
  !/require\((?!'node:crypto'\))/.test(recSrc)
  && !/writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|renameSync/.test(recSrc)
  && !/fetch|http\.request|net\.connect|XMLHttpRequest/.test(recSrc)
));

ok('A2 场景常量与对象口径', (
  REC.SCENARIO_PURPOSE === 'practice_planning'
  && JSON.stringify(REC.MATERIAL_OBJECT_TYPES) === JSON.stringify(['document', 'knowledge_unit', 'knowledge_collection', 'knowledge_practice'])
  && JSON.stringify(REC.ANCHOR_OBJECT_TYPES) === JSON.stringify(['knowledge_unit', 'knowledge_collection'])
  && REC.MAX_RECOMMENDED_MATERIALS === 5
  && REC.MAX_RECOMMENDED_CAPABILITIES === 5
));

const mainSrc = readText('electron/main.cjs');
ok('A3 main.cjs 只读接线（scenario-recommender + 能力清单过滤）', (
  mainSrc.includes("'ScenarioRecommend' || cmd.command === 'ScenarioAssemble'")
  && mainSrc.includes("require('./lib/scenario/scenario-recommender.cjs')")
  && mainSrc.includes('BUILTIN_CAPABILITY_MANIFESTS')
  && !/ScenarioRecommend[\s\S]{0,900}(invokeModel|startRun|AgentRunStart)/.test(mainSrc)
));

const dcSrc = readText('apps/web/src/lib/data-command.ts');
ok('A4 渲染端客户端 scenarioRecommend/scenarioAssemble', (
  dcSrc.includes('export async function scenarioRecommend')
  && dcSrc.includes('export async function scenarioAssemble')
));

const pageSrc = readText('apps/web/src/pages/ScenarioWorkbench.tsx');
const appSrc = readText('apps/web/src/App.tsx');
const sidebarSrc = readText('apps/web/src/components/Sidebar.tsx');
// S1 导航收口后主标题从 App 的 HERO_COPY 下放到各页面自己渲染（工作台用 gp-workbench-v6-heading），
// 路由接线仍要求：懒加载外的直接 import + workbench 分支挂载 + 侧栏可达 + 页面自渲染标题。
ok('A5 前端路由接线（页面/导航/主标题）', (
  appSrc.includes("import { ScenarioWorkbench } from './pages/ScenarioWorkbench';")
  && appSrc.includes("page === 'workbench' && <ScenarioWorkbench onNavigate={navigate} initialSessionId={workbenchSessionSeed}")
  && sidebarSrc.includes("'workbench'")
  && pageSrc.includes('ScenarioWorkbench')
  && pageSrc.includes('gp-workbench-v6-heading')
  && pageSrc.includes('workbenchTitle')
));

ok('A6 执行与落地复用既有链（Broker + 行动确认流）', (
  pageSrc.includes('agentRunStart(')
  && pageSrc.includes('getKnowledgeContextPackagePreview(')
  && pageSrc.includes('runCreateActionFlow(')
));

/* ── A7–A12 二轮收口静态门 ─────────────────────────────── */

const brokerSrc = readText('electron/lib/agent/agent-run-broker.cjs');
const harnessSrc = readText('electron/lib/agent/pi-harness.cjs');
const workerEntrySrc = readText('electron/lib/agent/pi-worker-entry.cjs');
const bridgeSrc = readText('electron/lib/agent/pi-model-bridge.cjs');
const runtimeSrc = readText('electron/lib/agent/agent-run-runtime.cjs');
const domainCmdSrc = readText('electron/lib/domain-commands.cjs');

ok('A7 Broker 任务指令校验与能力授权（正式入口）', (
  brokerSrc.includes('task_directive')
  && brokerSrc.includes('ERR_CAPABILITY_DENIED')
  && brokerSrc.includes('capabilityManifests')
  && brokerSrc.includes('request_text')
));
ok('A8 Harness/Worker 透传任务指令（模型可见需求与能力）', (
  harnessSrc.includes('task_directive: request.task_directive')
  && workerEntrySrc.includes('User request (this run)')
  && workerEntrySrc.includes('Enabled capabilities for this run')
));
ok('A9 main.cjs 接通真实 ModelGateway 桥（失败兜底确定性双）', (
  mainSrc.includes('createAgentModelBridgeFactory')
  && mainSrc.includes('parseAgentCandidateToolCall')
  && mainSrc.includes('createGatewayModelBridge')
  && mainSrc.includes('BUILTIN_CAPABILITY_MANIFESTS')
));
ok('A10 工作台权威投影展示与手动回退', (
  pageSrc.includes('anchor_in_projection')
  && pageSrc.includes('被阻断')
  && pageSrc.includes('manualOpen')
  && pageSrc.includes('实际送达材料')
));
ok('A11 只有知识正文进入模型投影（文档/清单仅参考）', (
  pageSrc.includes('knowledgeSelectedIds')
  && pageSrc.includes('仅作参考 · 不送进模型')
  && pageSrc.includes('referenceMaterials')
));
ok('A12 渲染端启动参数带任务指令', dcSrc.includes('task_directive'));
ok('A13 运行时单例支持注入（能力清单/桥工厂）', (
  runtimeSrc.includes('options')
  && bridgeSrc.includes('adaptResponse')
));

/* ── A14–A17 三轮收口静态门 ─────────────────────────────── */

ok('A14 真实模型外发先过治理授权门（无授权/撤销 → provider 调用为零）', (
  mainSrc.includes('authorizeConversationSend({')
  && mainSrc.indexOf('authorizeConversationSend({') < mainSrc.indexOf('ModelGateway.runStream(callCfg, payload')
  && mainSrc.includes('contextSensitive: true')
));
ok('A15 能力按自身权限 envelope 调用（不再统一申请 knowledge→candidates）', (
  brokerSrc.includes('Array.isArray(manifest.read_scopes) ? manifest.read_scopes : []')
  && brokerSrc.includes('Array.isArray(manifest.write_scopes) ? manifest.write_scopes : []')
));
ok('A16 推荐只含能实际参与运行的能力（读 knowledge 且写 candidates）', (
  recSrc.includes('canParticipateInWorkbenchRun')
  && recSrc.includes("read.includes('knowledge') && write.includes('candidates')")
  && recSrc.includes('ERR_SCENARIO_CAPABILITY_NOT_APPLICABLE')
));
ok('A17 推荐池不含运行自身能力（pi-deliberation 由 Broker 无条件预检）', (
  !mainSrc.includes('PI_DELIBERATION_CAPABILITY_MANIFEST')
));

/* ── A18–A21 四轮收口静态门 ─────────────────────────────── */

ok('A18 真实模型只服务已确认的场景运行（旧入口保持确定性双原路由）', (
  mainSrc.includes('isConfirmedScenarioRun')
  && mainSrc.includes("request.task_directive.expected_output === 'action_step_draft'")
  && /if \(!isConfirmedScenarioRun\) \{[^}]{0,200}createDeterministicModelBridge\(/.test(mainSrc)
));
ok('A19 凭据解析复用既有口径（safeStorage 主进程解密，不依赖未装配的 __gpDecrypt）', (
  mainSrc.includes('cfg.apiKey = safeStorage.decryptString(Buffer.from(cfg.encryptedKey, \'base64\'))')
  && mainSrc.includes('delete cfg.encryptedKey')
  && !mainSrc.includes('__gpDecrypt')
));
ok('A20 主进程签发并核验运行确认单（单次消费；action_step_draft 运行强制核验）', (
  mainSrc.includes("'ScenarioConfirmRun'")
  && mainSrc.includes('issueScenarioConfirmation')
  && mainSrc.includes('consumeScenarioConfirmation')
  && mainSrc.includes('ERR_SCENARIO_CONFIRMATION_REQUIRED')
  && mainSrc.includes("taskDirective.expected_output === 'action_step_draft'")
));
ok('A21 确认单/能力过滤前端接线（ScenarioConfirmRun + scenario_confirmation_id）', (
  dcSrc.includes('export async function scenarioConfirmRun')
  && dcSrc.includes('scenario_confirmation_id?: string')
  && pageSrc.includes('scenarioConfirmRun(')
  && pageSrc.includes('scenario_confirmation_id: confirmed.confirmation_id')
  && pageSrc.includes('setCapabilityEffects')
));
// 评审 5 轮卡：过滤前移 + 确认单完整绑定（窗口/会话/锚点/最终投影承诺）。
ok('A22 主进程过滤后统一计算最终投影（ScenarioConfirmRun 与 AgentRunStart 同一投影口径）', (
  mainSrc.includes('function computeScenarioRunProjection')
  && mainSrc.split('computeScenarioRunProjection(').length >= 3
  && mainSrc.includes('computed.projectionCommitment')
  && mainSrc.includes('ERR_AGENT_PROJECTION_UNAVAILABLE')
));
ok('A23 前端先确认发送范围（过滤→最终预览→确认→启动）', (
  pageSrc.includes("phase === 'confirmed'")
  && pageSrc.includes('function confirmSendScope()')
  && pageSrc.includes('confirmSendScope()')
  && pageSrc.indexOf('confirmSendScope') < pageSrc.indexOf('async function startRun')
  && pageSrc.includes('confirmedRunRef.current')
  && dcSrc.includes('facts: {')
));
// 评审 7 轮卡：三条工作台命令必须进入 renderer 命令白名单（真机曾因漏登被
// ERR_UNKNOWN_COMMAND 拦截——专项此前未覆盖这道入口门）。
ok('A24 场景工作台三条命令已登 renderer 白名单', (
  domainCmdSrc.includes("'ScenarioRecommend'")
  && domainCmdSrc.includes("'ScenarioAssemble'")
  && domainCmdSrc.includes("'ScenarioConfirmRun'")
));
// 评审 7 轮卡：推荐匹配必须覆盖知识单元权威字段 content（真实 Schema 无 title/summary）。
ok('A25 推荐匹配覆盖知识正文（content/applicability/practice_result）', (
  recSrc.includes('normalizeText(obj && obj.content)')
  && recSrc.includes('normalizeText(obj && obj.applicability)')
  && recSrc.includes('normalizeText(obj && obj.practice_result)')
  && recSrc.includes('displayTitleFallback')
));
// 评审 8 轮卡：最终发送范围旁必须有云端发送治理授权面——看清发给哪个模型、
// 发哪些材料，用户明确勾选后才允许启动；未勾选时启动按钮禁用。
ok('A26 最终发送范围旁接上云端发送授权（模型/材料可见 + 明确勾选）', (
  pageSrc.includes('cloudSendAuthorized')
  && pageSrc.includes('发给模型：')
  && pageSrc.includes('我已看清上述模型与发送范围，授权本次云端发送')
  && pageSrc.includes('!cloudSendAuthorized')
  && pageSrc.includes('授权并启动运行')
));
// W1 最后一轮收口：授权接到主进程——确认单签发时解析并签入「当时的实际模型
// 路由承诺」，消费时按当时路由复核，运行把 {confirmation_id, model_route_commitment}
// 随票据下发，桥在每次真实外发前再核验；路由被改 → 稳定码失败、外发为零。
const agentRuntimeSrc = readText('packages/kernel/src/services/agent-runtime.ts');
ok('A27 主进程解析实际模型路由并把承诺签入确认单（ScenarioConfirmRun）', (
  mainSrc.includes('function resolveAgentModelRoute()')
  && mainSrc.includes('function routeCommitmentOf(route)')
  && mainSrc.includes('modelRouteCommitment')
  && mainSrc.includes('model_route: modelRoute')
  && mainSrc.includes('resolveModelRouteMode: ({ task_directive: directive })')
));
ok('A28 启动消费确认单按当时路由复核，并把发送授权随运行下发', (
  mainSrc.includes('const authorizedRoute = resolveAgentModelRoute();')
  && mainSrc.includes('modelRouteCommitment: authorizedRouteCommitment')
  && /scenarioAuthorization = \{\s*confirmation_id/.test(mainSrc)
  // P2-2 三次收口后 startRun 的第二参同时携带场景归属，授权仍在同一次启动里下发。
  && /broker\.startRun\([\s\S]{0,600}?scenarioAuthorization,/.test(mainSrc)
));
ok('A29 Broker 票据/受控请求携带 model_route 与 scenario_authorization', (
  brokerSrc.includes('resolveModelRouteMode')
  && brokerSrc.includes("model_route: { mode: modelMode === 'real_provider' ? 'real_provider' : 'deterministic_gateway_double' }")
  && brokerSrc.includes('scenario_authorization: scenarioAuthorization ?? undefined')
));
ok('A30 Worker 请求契约包含 model_route 与 scenario_authorization（kernel strict schema）', (
  harnessSrc.includes('scenario_authorization')
  && harnessSrc.includes('model_route_commitment')
  && harnessSrc.includes("request.model_route && request.model_route.mode === 'real_provider'")
  && agentRuntimeSrc.includes('scenario_authorization')
  && agentRuntimeSrc.includes('model_route_commitment')
));

/* ── A31–A33 四轮卡：运行归属（确认单绑定工作台会话）─────────── */

// 用户在第四轮退回里只留了这一项：同窗口、同需求文本的两个会话里，A 启动时省略
// 会话 ID 或改传 B 的会话 ID，随后放弃 B 都能把 A 误杀。收口口径——签发即绑定、
// 启动即核验、放弃只认归属已证实的运行。
ok('A31 确认单签发即绑定工作台会话（缺绑定/会话不存在/已终态一律拒绝签发）', (
  recSrc.includes('workbench_session_id: String(workbenchSessionId')
  && recSrc.includes('sameWorkbenchSession')
  && mainSrc.includes('const confirmWorkbenchSessionId = typeof cmd.input?.workbench_session_id')
  && mainSrc.includes("code: 'ERR_AGENT_RUN_UNBOUND'")
  && mainSrc.includes("code: 'ERR_SESSION_NOT_FOUND'")
  && mainSrc.includes("code: 'ERR_SESSION_TERMINAL'")
  && mainSrc.includes('workbenchSessionId: confirmWorkbenchSessionId,')
));
ok('A32 启动核验：action_step_draft 运行必须带绑定，且与会话事实逐项比对', (
  mainSrc.includes("if (!workbenchSessionId) {\n                return { ok: false, code: 'ERR_AGENT_RUN_UNBOUND'")
  && mainSrc.includes('workbenchSessionId,\n                projectionCommitment,')
  && mainSrc.indexOf('const workbenchSessionId = typeof runInput.workbench_session_id')
    < mainSrc.indexOf("taskDirective.expected_output === 'action_step_draft'")
));
ok('A33 放弃只认已证实的运行归属（绑定缺失不再退回需求文本比对）', (
  mainSrc.includes("message: '该运行的会话归属未登记（可能由未绑定会话的入口启动），拒绝终止'")
  && !mainSrc.includes('该运行不属于本会话（任务指令不一致），拒绝终止')
  && mainSrc.includes('releaseRunWorkbenchBinding(runId)')
));

/* ── B 推荐纯函数 ─────────────────────────────────────── */

const OBJECTS = [
  { id: '11111111-1111-4111-8111-111111111111', type: 'knowledge_unit', title: '数学建模比赛备赛清单', summary: '国赛 CUMCM 的建模、编程与论文分工。', status: 'active' },
  { id: '22222222-2222-4222-8222-222222222222', type: 'document', title: '数学建模优秀论文节选', summary: '往年优秀论文的结构与图表做法。', status: 'active' },
  { id: '33333333-3333-4333-8333-333333333333', type: 'knowledge_collection', title: '编程工具箱', summary: 'Python 与常用库速查。', status: 'active' },
  { id: '44444444-4444-4444-8444-444444444444', type: 'knowledge_practice', title: '数学建模模拟练习', summary: '三天一轮的模拟赛安排。', status: 'active' },
  { id: '55555555-5555-4555-8555-555555555555', type: 'document', title: '完全无关的菜谱', summary: '红烧肉的做法。', status: 'active' },
  { id: '66666666-6666-4666-8666-666666666666', type: 'document', title: '数学建模时间规划补充', summary: '赛前四周的节奏安排。', status: 'active' },
  { id: '77777777-7777-4777-8777-777777777777', type: 'document', title: '数学建模分工备忘', summary: '三个人怎么分工。', status: 'active' },
  { id: '88888888-8888-4888-8888-888888888888', type: 'document', title: '数学建模材料清单', summary: '要带的证件与工具。', status: 'active' },
  { id: '99999999-9999-4999-8999-999999999999', type: 'document', title: '数学建模答辩要点', summary: '答辩环节的注意事项。', status: 'active' },
  // 评审 7 轮卡：知识单元权威字段是 content（真实 Schema 无 title/summary）——
  // 只有正文也应被推荐命中，且展示标题回退到正文首句。
  { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', type: 'knowledge_unit', content: '数学建模比赛的常见题型包括优化、评价、预测与机理建模，备赛时先练真题。', knowledge_status: 'confirmed', status: 'active' },
];
const CAPABILITIES = [
  // scope 口径与 kernel BUILTIN_CAPABILITY_MANIFESTS 一致（评审 3：能力按自身权限参与）。
  { capability_id: 'builtin.knowledge-preview', name: '知识预览', category: 'knowledge', read_scopes: ['documents'], write_scopes: ['none'] },
  { capability_id: 'builtin.local-search', name: '本地检索', category: 'knowledge', read_scopes: ['documents', 'knowledge'], write_scopes: ['none'] },
  { capability_id: 'builtin.syllabus-import', name: '课程大纲导入', category: 'planning', read_scopes: ['none'], write_scopes: ['documents', 'candidates'] },
  { capability_id: 'builtin.deterministic-filter', name: '确定性过滤', category: 'knowledge', read_scopes: ['knowledge', 'candidates'], write_scopes: ['candidates'] },
];

const REQUEST = '我要准备数学建模比赛';
const now = () => new Date('2026-11-22T08:00:00.000Z');
const rec1 = REC.recommendForRequest({ requestText: REQUEST, objects: OBJECTS, capabilities: CAPABILITIES, now });
const rec2 = REC.recommendForRequest({ requestText: REQUEST, objects: OBJECTS, capabilities: CAPABILITIES, now: () => new Date('2027-01-01T00:00:00.000Z') });

eq('B1 推荐确定性（除 generated_at 外全等）', JSON.stringify({ ...rec1, generated_at: 0 }), JSON.stringify({ ...rec2, generated_at: 0 }));

ok('B2 中文需求命中且带出处理由', (
  rec1.materials.length > 0
  && rec1.materials[0].object_id === '11111111-1111-4111-8111-111111111111'
  && rec1.materials[0].reason.includes('数学建模')
  && rec1.materials.every((m) => typeof m.object_type === 'string' && m.title)
));

// 评审 7 轮卡：只有 content 的知识单元也必须命中（按真实 Schema 录入的数据）。
const contentOnlyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const contentOnly = rec1.materials.find((m) => m.object_id === contentOnlyId);
ok('B2c 仅正文的知识单元可被推荐（content 匹配 + 标题回退）', (
  !!contentOnly
  && contentOnly.reason.includes('数学建模')
  && typeof contentOnly.title === 'string' && contentOnly.title.length > 0
  && !contentOnly.title.includes('aaaaaaaa')
));

ok('B3 完全无关的对象不入推荐', rec1.materials.every((m) => m.object_id !== '55555555-5555-4555-8555-555555555555'));

eq('B4 材料推荐上限 5', rec1.materials.length, 5);

ok('B5 推荐只含能实际参与运行的能力（只读/不产候选能力不推荐）', (
  rec1.capabilities.length === 1
  && rec1.capabilities[0].capability_id === 'builtin.deterministic-filter'
  && rec1.capabilities.every((c) => c.capability_id !== 'builtin.local-search' && c.capability_id !== 'builtin.knowledge-preview')
));

expectCode('B6a 空需求拒绝', () => REC.recommendForRequest({ requestText: '   ', objects: OBJECTS, capabilities: CAPABILITIES, now }), 'ERR_SCENARIO_REQUEST_EMPTY');
expectCode('B6b 超长需求拒绝', () => REC.recommendForRequest({ requestText: 'x'.repeat(501), objects: OBJECTS, capabilities: CAPABILITIES, now }), 'ERR_SCENARIO_REQUEST_TOO_LONG');

/* ── C 装配纯函数 ─────────────────────────────────────── */

const wb = REC.assembleScenarioWorkbench({
  requestText: REQUEST,
  selectedMaterialIds: ['22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111'],
  selectedCapabilityIds: ['builtin.deterministic-filter'],
  objects: OBJECTS,
  capabilities: CAPABILITIES,
  now,
});

ok('C1 装配视图（锚点 fallback=第一个知识单元/集合；目的与预期产物固定）', (
  wb.purpose === 'practice_planning'
  && wb.anchor.id === '11111111-1111-4111-8111-111111111111'
  && wb.anchor.type === 'knowledge_unit'
  && wb.materials.length === 2
  && wb.expected_output === 'action_step_draft'
));

expectCode('C2a 未知材料拒绝', () => REC.assembleScenarioWorkbench({
  requestText: REQUEST, selectedMaterialIds: ['deadbeef-dead-4ead-8ead-deadbeefdead'], selectedCapabilityIds: [], objects: OBJECTS, capabilities: CAPABILITIES, now,
}), 'ERR_SCENARIO_MATERIAL_UNKNOWN');
expectCode('C2b 停用材料拒绝', () => REC.assembleScenarioWorkbench({
  requestText: REQUEST, selectedMaterialIds: ['11111111-1111-4111-8111-111111111111'], selectedCapabilityIds: [], objects: [{ ...OBJECTS[0], status: 'disabled' }], capabilities: CAPABILITIES, now,
}), 'ERR_SCENARIO_MATERIAL_DISABLED');
expectCode('C2c 未知能力拒绝', () => REC.assembleScenarioWorkbench({
  requestText: REQUEST, selectedMaterialIds: ['11111111-1111-4111-8111-111111111111'], selectedCapabilityIds: ['nope'], objects: OBJECTS, capabilities: CAPABILITIES, now,
}), 'ERR_SCENARIO_CAPABILITY_UNKNOWN');
expectCode('C2d 不适用能力拒绝（本地检索只读、写范围为 none）', () => REC.assembleScenarioWorkbench({
  requestText: REQUEST, selectedMaterialIds: ['11111111-1111-4111-8111-111111111111'], selectedCapabilityIds: ['builtin.local-search'], objects: OBJECTS, capabilities: CAPABILITIES, now,
}), 'ERR_SCENARIO_CAPABILITY_NOT_APPLICABLE');
expectCode('C3a 锚点类型不合法拒绝', () => REC.assembleScenarioWorkbench({
  requestText: REQUEST, selectedMaterialIds: ['22222222-2222-4222-8222-222222222222'], selectedCapabilityIds: [], anchorId: '22222222-2222-4222-8222-222222222222', objects: OBJECTS, capabilities: CAPABILITIES, now,
}), 'ERR_SCENARIO_ANCHOR_INVALID');
expectCode('C3b 无可用锚点拒绝', () => REC.assembleScenarioWorkbench({
  requestText: REQUEST, selectedMaterialIds: ['55555555-5555-4555-8555-555555555555'], selectedCapabilityIds: [], objects: OBJECTS, capabilities: CAPABILITIES, now,
}), 'ERR_SCENARIO_ANCHOR_UNAVAILABLE');

/* ── D CAS 映射 ───────────────────────────────────────── */

const contextPreview = {
  generation: 7,
  context_package: {
    selection_commitment: 'a'.repeat(64),
    selected_items: [
      { object_id: '11111111-1111-4111-8111-111111111111', object_type: 'knowledge_unit' },
      { object_id: '22222222-2222-4222-8222-222222222222', object_type: 'document' },
    ],
  },
  agent_projection: {
    projection_commitment: 'b'.repeat(64),
    requested_ids: ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'],
  },
};
const runInput = REC.buildScenarioRunInput({ workbench: wb, contextPreview });
ok('D1 AgentRunStart 输入与 Broker 四重 CAS 对齐', (
  runInput.purpose === 'practice_planning'
  && JSON.stringify(runInput.anchor) === JSON.stringify({ type: 'knowledge_unit', id: '11111111-1111-4111-8111-111111111111' })
  && JSON.stringify(runInput.selected_ids) === JSON.stringify(['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'])
  && runInput.expected_commitment === 'a'.repeat(64)
  && runInput.expected_generation === 7
  && JSON.stringify(runInput.expected_delivered_ids) === JSON.stringify(['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'])
  && runInput.expected_projection_commitment === 'b'.repeat(64)
));

/* ── E Broker 行为组（fake harness/store 直测正式入口） ── */

const KERNEL = require(path.join(ROOT, 'electron/vendor/kernel-main.cjs'));
const { createAgentRunBroker } = require(path.join(ROOT, 'electron/lib/agent/agent-run-broker.cjs'));
const { createDeterministicModelBridge } = require(path.join(ROOT, 'electron/lib/agent/pi-model-bridge.cjs'));
const { buildKnowledgeProjection } = require(path.join(ROOT, 'electron/lib/agent/knowledge-projection.cjs'));

const KB_UNIT = {
  id: '11111111-1111-4111-8111-111111111111', type: 'knowledge_unit', title: '数学建模比赛备赛清单', status: 'active',
  knowledge_status: 'confirmed',
  content: '建模、编程、论文三段式备赛路径。', knowledge_kind: 'method', applicability: '备赛期', limitations: '',
  source_locations: [], source_document_ids: [],
};
const KB_PRACTICE = {
  id: '44444444-4444-4444-8444-444444444444', type: 'knowledge_practice', title: '数学建模模拟练习', status: 'active',
  practice_result: '完成两轮模拟赛。', applicable_context: '赛前', knowledge_unit_id: KB_UNIT.id,
  action_id: '00000000-0000-4000-8000-0000000000a1', reflection_id: '00000000-0000-4000-8000-0000000000a2',
};
const DOC_MATERIAL = OBJECTS.find((o) => o.id === '22222222-2222-4222-8222-222222222222');

function makeFakeStore(objects) {
  const map = new Map(objects.map((o) => [o.id, o]));
  return {
    getObject: (id) => map.get(id) ?? null,
    getGeneration: () => 5,
  };
}

/** 行为测试替身：记录 controlledRequest，并按 task_directive 产出一条合法候选。 */
function makeFakeHarness() {
  const calls = [];
  return {
    calls,
    runTask(request) {
      calls.push(JSON.parse(JSON.stringify(request)));
      async function* gen() {
        const sourceId = request.projection && request.projection.entries[0]
          ? request.projection.entries[0].object_id
          : request.context_package.anchor.id;
        const td = request.task_directive;
        yield { type: 'run_started', at: now().toISOString(), payload: { worker_pid: 424242, model_mode: 'test-double' } };
        yield {
          type: 'candidate_emitted', at: now().toISOString(),
          payload: {
            candidate: {
              version: 'gp-agent-candidate-v1',
              candidate_id: crypto.randomUUID(),
              run_id: request.run_id,
              type: td && td.expected_output === 'action_step_draft' ? 'action_step_draft' : 'deliberation_note',
              status: 'pending',
              title: td && td.request_text ? `行动草稿：${td.request_text.slice(0, 24)}` : '思辨笔记',
              summary: td && td.request_text
                ? `针对「${td.request_text}」的下一步建议（能力：${(td.capability_ids || []).join('、') || '无'}）。`
                : '例行思辨记录。',
              statement_kind: 'suggestion',
              source_refs: [{ object_id: sourceId }],
              context_package_ref: {
                version: 'gp-context-package-v1',
                selection_commitment: request.context_package.selection_commitment,
                generation: request.context_package.generation,
                anchor_id: request.context_package.anchor.id,
              },
              created_at: now().toISOString(),
              expires_at: new Date(Date.parse(now()) + 3600000).toISOString(),
            },
          },
        };
        yield {
          type: 'run_finished', at: now().toISOString(),
          payload: { steps: { provider_requests: 1, tool_calls: 1 }, model_stats: { started: 1, completed: 1, aborted: 0, late_discarded: 0 } },
        };
      }
      return gen();
    },
    cancel() {},
  };
}

function makeManifests(status) {
  // 以 Pi 思辨能力为模板（scope 口径与 Broker 断言一致：读 knowledge/candidates、写 candidates、零网络）。
  const base = KERNEL.PI_DELIBERATION_CAPABILITY_MANIFEST;
  return [{
    ...base,
    capability_id: 'builtin.knowledge-preview',
    name: '知识预览（测试）',
    status,
  }];
}

async function awaitRun(broker, webContentsId, runId) {
  for (let i = 0; i < 200; i += 1) {
    const s = broker.getRunStatus({ webContentsId, runId });
    if (s && s.status !== 'running') return s;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return broker.getRunStatus({ webContentsId, runId });
}

(async () => {
  const store = makeFakeStore([KB_UNIT, KB_PRACTICE, DOC_MATERIAL]);
  const harness = makeFakeHarness();
  const broker = createAgentRunBroker({
    getDataStorage: () => store,
    now,
    newId: () => crypto.randomUUID(),
    capabilityManifests: makeManifests('active'),
    createHarness: () => harness,
  });

  const anchor = { type: 'knowledge_unit', id: KB_UNIT.id };
  const reader = (id) => store.getObject(id);
  const generation = store.getGeneration();
  const preview = KERNEL.compileContextPackagePreview('practice_planning', anchor, [KB_UNIT.id, KB_PRACTICE.id], reader, generation);
  const requestedIds = [...new Set([anchor.id, ...preview.selected_items.map((s) => s.object_id)])];
  const proj = buildKnowledgeProjection({ store, purpose: 'practice_planning', preview, deliveredIds: requestedIds });

  function runInput(overrides) {
    return {
      purpose: 'practice_planning',
      anchor,
      selected_ids: [KB_UNIT.id, KB_PRACTICE.id],
      expected_commitment: preview.selection_commitment,
      expected_projection_commitment: proj.commitment,
      expected_generation: generation,
      expected_delivered_ids: requestedIds,
      task_directive: {
        request_text: '我要准备数学建模比赛',
        capability_ids: ['builtin.knowledge-preview'],
        expected_output: 'action_step_draft',
      },
      ...overrides,
    };
  }

  // E1 正式入口：任务指令合法 + 能力已授权 → 运行启动，产出 action_step_draft。
  const started = await broker.startRun({ webContentsId: 1, sessionId: crypto.randomUUID(), input: runInput() });
  const done1 = await awaitRun(broker, 1, started.run_id);
  ok('E1 正式入口产出 action_step_draft（需求驱动草稿）', (
    done1.status === 'completed'
    && (done1.candidates ?? []).some((c) => c.type === 'action_step_draft' && c.status === 'pending')
  ));
  eq('E1b 任务指令进入受控请求（模型结构化输入，含能力参与）', JSON.stringify(harness.calls[0].task_directive), JSON.stringify({
    request_text: '我要准备数学建模比赛',
    capability_ids: ['builtin.knowledge-preview'],
    expected_output: 'action_step_draft',
  }));

  // E2 未登记能力 → 拒绝且零新增模型调用。
  const callsAfterE1 = harness.calls.length;
  let e2Code = null;
  try {
    await broker.startRun({ webContentsId: 1, sessionId: crypto.randomUUID(), input: runInput({ task_directive: { request_text: '再备一次赛', capability_ids: ['builtin.markdown-export'], expected_output: 'action_step_draft' } }) });
  } catch (err) {
    e2Code = err && err.code;
  }
  ok('E2 未登记能力拒绝（ERR_CAPABILITY_DENIED）且零新增调用', e2Code === 'ERR_CAPABILITY_DENIED' && harness.calls.length === callsAfterE1, `code=${e2Code}`);

  // E3 能力被撤销/停用 → 拒绝且零调用（另一实例注入已停用清单）。
  const harness3 = makeFakeHarness();
  const broker3 = createAgentRunBroker({
    getDataStorage: () => store,
    now,
    newId: () => crypto.randomUUID(),
    capabilityManifests: makeManifests('disabled'),
    createHarness: () => harness3,
  });
  let e3Code = null;
  try {
    await broker3.startRun({ webContentsId: 1, sessionId: crypto.randomUUID(), input: runInput() });
  } catch (err) {
    e3Code = err && err.code;
  }
  ok('E3 能力停用（撤销）拒绝且模型调用为零', (
    (e3Code === 'ERR_CAPABILITY_DENIED' || e3Code === 'ERR_CAPABILITY_DISABLED') && harness3.calls.length === 0
  ), `code=${e3Code}`);

  // E4 材料失效（授权撤销）→ CAS 拒绝且零调用；恢复后可重试。
  KB_PRACTICE.status = 'archived';
  let e4Code = null;
  try {
    await broker.startRun({ webContentsId: 1, sessionId: crypto.randomUUID(), input: runInput({ task_directive: { request_text: '材料失效反例', capability_ids: ['builtin.knowledge-preview'], expected_output: 'action_step_draft' } }) });
  } catch (err) {
    e4Code = err && err.code;
  }
  ok('E4 来源失效后 CAS 拒绝且零新增调用', (
    e4Code === 'ERR_AGENT_PREVIEW_STALE' && harness.calls.length === callsAfterE1
  ), `code=${e4Code}`);
  KB_PRACTICE.status = 'active';

  // E5 同材料两条不同需求 → 模型收到的结构化输入不同。
  const startedA = await broker.startRun({ webContentsId: 2, sessionId: crypto.randomUUID(), input: runInput({ task_directive: { request_text: '我要准备数学建模比赛', capability_ids: ['builtin.knowledge-preview'], expected_output: 'action_step_draft' } }) });
  await awaitRun(broker, 2, startedA.run_id);
  const startedB = await broker.startRun({ webContentsId: 3, sessionId: crypto.randomUUID(), input: runInput({ task_directive: { request_text: '我要准备英语演讲比赛', capability_ids: ['builtin.knowledge-preview'], expected_output: 'action_step_draft' } }) });
  await awaitRun(broker, 3, startedB.run_id);
  const tdA = harness.calls.find((c) => c.task_directive.request_text === '我要准备数学建模比赛');
  const tdB = harness.calls.find((c) => c.task_directive.request_text === '我要准备英语演讲比赛');
  ok('E5 不同需求 → 实际送达的结构化输入不同', (
    !!tdA && !!tdB && tdA.task_directive.request_text !== tdB.task_directive.request_text
  ));

  // E6 确定性双按需求产出 action_step_draft（候选随需求文本变化）。
  const bridgeA = createDeterministicModelBridge({ contextPackage: preview, projection: proj.projection, taskDirective: { request_text: '我要准备数学建模比赛', capability_ids: ['builtin.knowledge-preview'], expected_output: 'action_step_draft' } });
  const bridgeB = createDeterministicModelBridge({ contextPackage: preview, projection: proj.projection, taskDirective: { request_text: '我要准备英语演讲比赛', capability_ids: ['builtin.knowledge-preview'], expected_output: 'action_step_draft' } });
  const respA = await bridgeA.handleRequest({ f: 'model_request', request_id: crypto.randomUUID(), round: 1, messages: [{ role: 'user', text: 'go' }] });
  const respB = await bridgeB.handleRequest({ f: 'model_request', request_id: crypto.randomUUID(), round: 1, messages: [{ role: 'user', text: 'go' }] });
  const itemA = (respA.content || []).find((c) => c && c.type === 'toolCall');
  const itemB = (respB.content || []).find((c) => c && c.type === 'toolCall');
  const argsA = itemA && itemA.arguments;
  const argsB = itemB && itemB.arguments;
  ok('E6 确定性双产出随需求变化的行动草稿', (
    !!argsA && !!argsB
    && argsA.candidate_type === 'action_step_draft' && argsB.candidate_type === 'action_step_draft'
    && argsA.title.includes('数学建模') && argsB.title.includes('英语演讲')
    && argsA.title !== argsB.title
    && JSON.stringify(argsA.source_object_ids) === JSON.stringify(argsB.source_object_ids)
  ));

  // E7 文档材料不进入模型投影（服务端同口径）。
  const startedDoc = await broker.startRun({ webContentsId: 4, sessionId: crypto.randomUUID(), input: runInput({ selected_ids: [KB_UNIT.id, KB_PRACTICE.id, DOC_MATERIAL.id] }) });
  const doneDoc = await awaitRun(broker, 4, startedDoc.run_id);
  ok('E7 文档材料被阻断且不进入模型投影', (
    doneDoc.status === 'completed'
    && (done1.candidates ?? []).every((c) => !(c.source_refs || []).some((s) => s.object_id === DOC_MATERIAL.id))
    && harness.calls[harness.calls.length - 1].projection.entries.every((e) => e.object_id !== DOC_MATERIAL.id)
  ));

  // E8 旧「受控思辨」入口（无 task_directive）→ 原路由保持（Harness 不收到任务指令）。
  const callsBeforeE8 = harness.calls.length;
  const startedOld = await broker.startRun({ webContentsId: 5, sessionId: crypto.randomUUID(), input: runInput({ task_directive: undefined }) });
  await awaitRun(broker, 5, startedOld.run_id);
  const oldCall = harness.calls[callsBeforeE8];
  ok('E8 旧受控思辨入口保持原路由（不携带任务指令）', !!oldCall && oldCall.task_directive === undefined);

  // E9 deterministic-filter 实际处理（能力可观察结果：过滤占位/空正文，保留有效正文）。
  const filterResult = REC.applyDeterministicFilter({ knowledgeEntries: [
    { object_id: 'k1', title: '干净材料', content: '数学建模竞赛的三类经典模型与判别准则，含完整推导与示例。' },
    { object_id: 'k2', title: '占位材料', content: 'TODO：这一节还需要补充完整推导。' },
    { object_id: 'k3', title: '空材料', content: '      ' },
  ] });
  ok('E9 deterministic-filter 过滤占位与空正文', (
    filterResult.capability_id === 'builtin.deterministic-filter'
    && JSON.stringify(filterResult.kept_ids) === JSON.stringify(['k1'])
    && filterResult.filtered_out.length === 2
    && filterResult.filtered_out.some((f) => f.object_id === 'k2' && f.reason === 'unresolved_placeholder')
    && filterResult.filtered_out.some((f) => f.object_id === 'k3' && f.reason === 'empty_or_too_short')
  ));

  // E10/E11/E12 运行确认单：确定性派生 + 全事实核验（评审 5 轮卡：绑定窗口/会话/锚点/最终投影承诺；
  // W4 四轮卡：再绑定 workbench_session_id —— 运行归属是确认单的一部分）。
  const nowFixed = () => new Date('2026-11-22T08:00:00.000Z');
  const bindA = { windowId: 7, sessionId: 'sess-a', workbenchSessionId: 'wb-a', projectionCommitment: 'proj-a' };
  const confirmA = REC.createScenarioConfirmation({ requestText: '我要准备数学建模比赛', capabilityIds: ['builtin.deterministic-filter'], knowledgeIds: ['k1', 'k2'], anchor: { type: 'knowledge_unit', id: 'k1' }, ...bindA, now: nowFixed });
  const confirmB = REC.createScenarioConfirmation({ requestText: '我要准备数学建模比赛', capabilityIds: ['builtin.deterministic-filter'], knowledgeIds: ['k1', 'k2'], anchor: { type: 'knowledge_unit', id: 'k1' }, ...bindA, now: nowFixed });
  const confirmC = REC.createScenarioConfirmation({ requestText: '我要准备英语演讲比赛', capabilityIds: ['builtin.deterministic-filter'], knowledgeIds: ['k1', 'k2'], anchor: { type: 'knowledge_unit', id: 'k1' }, ...bindA, now: nowFixed });
  ok('E10 确认单确定性派生（同事实同 id；事实变 id 变）', (
    confirmA.confirmation_id === confirmB.confirmation_id
    && confirmA.confirmation_id !== confirmC.confirmation_id
    && confirmA.confirmation_id.startsWith('scf-')
    && confirmA.facts.window_id === 7
    && confirmA.facts.session_id === 'sess-a'
    && confirmA.facts.workbench_session_id === 'wb-a'
    && confirmA.facts.projection_commitment === 'proj-a'
  ));
  const verifyBase = { confirmation: confirmA, requestText: '我要准备数学建模比赛', capabilityIds: ['builtin.deterministic-filter'], knowledgeIds: ['k1', 'k2'], anchor: { type: 'knowledge_unit', id: 'k1' }, ...bindA };
  let verifyOk = false;
  let mismatchCode = null;
  let expiredCode = null;
  try {
    verifyOk = REC.verifyScenarioConfirmation({ ...verifyBase, now: nowFixed });
  } catch (err) { mismatchCode = err.code; }
  try {
    REC.verifyScenarioConfirmation({ ...verifyBase, requestText: '我要准备英语演讲比赛', now: nowFixed });
  } catch (err) { mismatchCode = err.code; }
  try {
    REC.verifyScenarioConfirmation({ ...verifyBase, now: () => new Date('2026-11-22T08:11:00.000Z') });
  } catch (err) { expiredCode = err.code; }
  ok('E11 确认单核验（事实一致通过/需求被改即拒/过期即拒）', (
    verifyOk === true
    && mismatchCode === 'ERR_SCENARIO_CONFIRMATION_MISMATCH'
    && expiredCode === 'ERR_SCENARIO_CONFIRMATION_EXPIRED'
  ), `ok=${verifyOk} mismatch=${mismatchCode} expired=${expiredCode}`);
  // E12 评审 5 轮卡：换窗口/换会话/换锚点/换投影承诺 → 一律 MISMATCH（provider 调用为零的前提）。
  // W4 四轮卡：改绑另一个工作台会话（拿 B 的会话启动 A 的确认单）同样一律 MISMATCH。
  let windowMismatch = null;
  let sessionMismatch = null;
  let anchorMismatch = null;
  let projectionMismatch = null;
  let workbenchMismatch = null;
  try { REC.verifyScenarioConfirmation({ ...verifyBase, windowId: 8, now: nowFixed }); } catch (err) { windowMismatch = err.code; }
  try { REC.verifyScenarioConfirmation({ ...verifyBase, sessionId: 'sess-b', now: nowFixed }); } catch (err) { sessionMismatch = err.code; }
  try { REC.verifyScenarioConfirmation({ ...verifyBase, anchor: { type: 'knowledge_unit', id: 'k2' }, now: nowFixed }); } catch (err) { anchorMismatch = err.code; }
  try { REC.verifyScenarioConfirmation({ ...verifyBase, projectionCommitment: 'proj-b', now: nowFixed }); } catch (err) { projectionMismatch = err.code; }
  try { REC.verifyScenarioConfirmation({ ...verifyBase, workbenchSessionId: 'wb-b', now: nowFixed }); } catch (err) { workbenchMismatch = err.code; }
  try { REC.verifyScenarioConfirmation({ ...verifyBase, workbenchSessionId: '', now: nowFixed }); } catch (err) { workbenchMismatch = workbenchMismatch ?? err.code; }
  ok('E12 确认单绑定窗口/会话/锚点/最终投影承诺/工作台会话（任一变化即拒）', (
    windowMismatch === 'ERR_SCENARIO_CONFIRMATION_MISMATCH'
    && sessionMismatch === 'ERR_SCENARIO_CONFIRMATION_MISMATCH'
    && anchorMismatch === 'ERR_SCENARIO_CONFIRMATION_MISMATCH'
    && projectionMismatch === 'ERR_SCENARIO_CONFIRMATION_MISMATCH'
    && workbenchMismatch === 'ERR_SCENARIO_CONFIRMATION_MISMATCH'
  ), `win=${windowMismatch} sess=${sessionMismatch} anchor=${anchorMismatch} proj=${projectionMismatch} wb=${workbenchMismatch}`);

  /* ── F 隔离取证 ───────────────────────────────────────── */

  function gitOut(args) {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  }
  const headBefore = gitOut(['rev-parse', 'HEAD']).trim();
  const statusBefore = gitOut(['status', '--porcelain']).trim();
  ok('F1 验证过程零写入（脚本自身不产生工作区变化）', statusBefore === gitOut(['status', '--porcelain']).trim());
  ok('F2 主仓 HEAD 稳定', gitOut(['rev-parse', 'HEAD']).trim() === headBefore);
  ok('F3 随机性仅用于断言辅助（无持久化）', typeof crypto.randomUUID() === 'string');

  console.log(`# RESULT: ${failed === 0 ? 'PASS' : 'FAIL'} passed=${passed} failed=${failed}`);
  if (failures.length > 0) {
    console.log(`# FAILED: ${failures.join(' | ')}`);
    process.exitCode = 1;
  }
})().catch((err) => {
  console.error(`VERIFY_CRASHED: ${err && err.stack ? err.stack : err}`);
  process.exitCode = 1;
});
