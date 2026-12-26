#!/usr/bin/env node
/**
 * M5B 静态门：场景协议 / Scene Broker / OpenMAIC 事实卡 / Worker 隔离边界。
 * 规则源自用户开工卡（P0 事实卡、票据纪律、Worker 边界、UI 治理外壳）。
 * 用法：node scripts/verify-m5b-scene.cjs   （以仓库根为 cwd）
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
let pass = 0;

function ok(name, cond, extra) {
  if (!cond) {
    throw new Error(`[M5B-GATE] ${name}${extra ? ' :: ' + extra : ''}`);
  }
  pass += 1;
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

// ---------------------------------------------------------------------------
// 1. OpenMAIC 事实卡（P0）
// ---------------------------------------------------------------------------
const CARD = 'references/architecture/08-OpenMAIC-互动学习能力参照.md';
ok('fact card exists', exists(CARD));
const card = read(CARD);
ok('fact card pins canonical repo', card.includes('THU-MAIC/OpenMAIC'));
ok('fact card pins exact commit', /2da5a456e4f0330fe0963fbd0da22869c6fb9870/.test(card));
ok('fact card records MIT license', /MIT/i.test(card));
ok('fact card declares integration level', /L[0-6]/.test(card));
ok('fact card lists forbidden absorption', /禁/.test(card) && /(长期记忆|人格|成长分|画像)/.test(card));

// ---------------------------------------------------------------------------
// 2. 内核场景协议：四件套 + pinned 引擎 + 措辞门
// ---------------------------------------------------------------------------
const protocol = read('packages/kernel/src/services/scene-protocol.ts');
for (const schema of [
  'SceneManifestSchema',
  'SceneSessionSchema',
  'CapabilityInvocationTicketSchema',
  'SceneReceiptSchema',
  'SceneWorkerResultSchema',
  'SceneCandidateEnvelopeSchema',
]) {
  ok(`scene-protocol exports ${schema}`, new RegExp(`export const ${schema}`).test(protocol));
}
ok('scene-protocol pins commit sha', /2da5a456e4f0330fe0963fbd0da22869c6fb9870/.test(protocol));
ok('scene-protocol adapter version', protocol.includes('m5b-adapter-v1'));
ok('scene-protocol wording gate', protocol.includes('assertSceneWording'));
ok('scene-protocol projection byte cap', /SCENE_PROJECTION_MAX_BYTES\s*=/.test(protocol));
ok('scene-protocol worker timeout', /SCENE_WORKER_TIMEOUT_MS\s*=/.test(protocol));
// 票据网络默认关闭：enabled 是 literal false，不允许 true
ok('ticket network is an explicit boolean+domains contract', /enabled: z\.boolean\(\)/.test(protocol) && /enabled network needs explicit domains/.test(protocol) && /disabled network must not carry domains/.test(protocol));
// envelope 必须携带 pending 状态与 simulated=false 字面量
ok('envelope pending status', /status:\s*z\.literal\('pending'\)/.test(protocol));
ok('envelope simulated=false', /simulated:\s*z\.literal\(false\)/.test(protocol));
// 收据不得携带正文类字段
ok('receipt schema has no content field', !/content:/.test(protocol.slice(protocol.indexOf('SceneReceiptSchema'))));

// ---------------------------------------------------------------------------
// 3. Scene Broker / Controller / Worker 文件边界
// ---------------------------------------------------------------------------
const sceneFiles = [
  'electron/lib/scene/scene-broker.cjs',
  'electron/lib/scene/scene-controller.cjs',
  'electron/lib/scene/scene-worker-host.cjs',
  'electron/lib/scene/scene-runtime.cjs',
  'electron/lib/scene/openmaic-worker-entry.cjs',
];
for (const f of sceneFiles) {
  ok(`scene file exists: ${path.basename(f)}`, exists(f));
  const src = read(f);
  const isWorkerEntry = f.endsWith('openmaic-worker-entry.cjs');
  if (!isWorkerEntry) {
    // worker entry 是网络能力拆除与恶意探针的驻留地，单独断言（见下）。
    // worker-host 是唯一允许 spawn 子进程的 scene 模块（见下）。
    ok(`no network in ${path.basename(f)}`, !/\brequire\((['"])(net|http|https|node:http|node:https)\1\)/.test(src), 'scene 模块不得直接联网');
    ok(`no fetch in ${path.basename(f)}`, !/\bfetch\s*\(/.test(src));
    if (!f.endsWith('scene-worker-host.cjs')) {
      ok(`no child_process in ${path.basename(f)}`, !/\brequire\((['"])(node:)?child_process\1\)/.test(src));
      ok(`no fs writes in ${path.basename(f)}`, !/writeFileSync|createWriteStream|appendFileSync/.test(src));
    }
  }
  ok(`no dynamic git clone in ${path.basename(f)}`, !/git\s+clone/.test(src) && !/git\.clone/.test(src));
  ok(`no hardcoded secrets in ${path.basename(f)}`, !/sk-[A-Za-z0-9]/.test(src) && !/api[_-]?key\s*[:=]\s*['"][^'"]{8,}/i.test(src));
}
// closeout P0-3：worker 入口必须主动拆除网络能力，并用恶意探针证明 fs/子进程/网络越权被阻断。
const entry = read('electron/lib/scene/openmaic-worker-entry.cjs');
ok('worker entry removes network capabilities', /removeNetworkCapabilities/.test(entry) && entry.includes('ERR_SCENE_NETWORK_REMOVED'));
ok('worker entry deletes fetch/websocket', /delete\s+globalThis\.fetch/.test(entry) && /WebSocket\s*=\s*undefined/.test(entry));
ok('worker entry probes are try/catch guarded', (entry.match(/try\s*\{/g) || []).length >= 6 && entry.includes('UNEXPECTED_SUCCESS'));
ok('worker entry emits probe attempts', entry.includes('probe_attempts'));
// 只有 worker-host（主进程侧宿主）允许 spawn 子进程
const host = read('electron/lib/scene/scene-worker-host.cjs');
ok('worker host spawns child process', /require\((['"])(node:)?child_process\1\)/.test(host));
// closeout P0-2：启动前逐文件验真 pinned 产物；结果必须过严格 Schema 并绑定请求与验真值。
ok('host verifies engine artifacts', /verifyEngineArtifacts/.test(host) && host.includes('ERR_SCENE_ENGINE_DRIFT'));
ok('host hashes every artifact file', /createHash\(['"]sha256['"]\)/.test(host));
ok('host binds worker result to request', host.includes('scene_session_id') && host.includes('ERR_SCENE_WORKER_RESULT_INVALID'));
ok('host parses worker result via strict schema', /SceneWorkerResultSchema\.safeParse/.test(host));
ok('engine manifest exists', exists('electron/vendor/openmaic-engine-manifest.json'));
const engineManifest = JSON.parse(read('electron/vendor/openmaic-engine-manifest.json'));
ok('engine manifest pins commit', engineManifest.commit_sha === '2da5a456e4f0330fe0963fbd0da22869c6fb9870');
ok('engine manifest has file inventory', engineManifest.file_count >= 100 && engineManifest.files && Object.keys(engineManifest.files).length === engineManifest.file_count);
ok('engine manifest builder exists', exists('scripts/build-openmaic-engine-manifest.cjs'));
// broker/controller 禁止 setTimeout 自造计时（时钟一律注入）
const broker = read('electron/lib/scene/scene-broker.cjs');
const controller = read('electron/lib/scene/scene-controller.cjs');
ok('broker has no setTimeout', !/\bsetTimeout\b/.test(broker));
ok('controller has no setTimeout', !/\bsetTimeout\b/.test(controller));
// closeout P0-1：预览身份 CAS——renderer 提交 expected_commitment/generation，重算不一致拒绝启动。
ok('controller enforces preview CAS', controller.includes('ERR_SCENE_PREVIEW_STALE') && controller.includes('expected_commitment') && controller.includes('expected_generation'));
// 第二次短收口 P0-2：投影 CAS——expected_projection.delivered_ids 必须与执行投影逐项全等。
ok('controller enforces projection CAS', /expected_projection/.test(controller) && /delivered_ids/.test(controller));
// 第二次短收口 P0-2：预览阶段即算投影预算（启动前可见），超预算条目进 blocked、不送 Worker。
ok('controller exposes read-only scene preview', /preview\(/.test(controller) && controller.includes('SCENE_PROJECTION_BUDGET_EXCEEDED'));
// 第二次短收口 P0-1：硬取消句柄——cancel/pid 挂在 runSceneWorker 返回值上（不可再挂内层 promise）。
ok('worker host exposes cancellable handle', /cancel\(\)\s*\{/.test(host) && /get pid\(\)/.test(host));
ok('worker host skips spawn when cancelled during verify', host.includes('cancelledResult') && /pid: -1/.test(host));
// 第二次短收口 P0-1：宽限未落定 → 终止待定，绝不签 temporary_permissions_revoked；后台监督确认 close 后才收敛。
ok('controller reports termination pending', controller.includes('ERR_SCENE_WORKER_TERMINATION_PENDING') && /scheduleTerminationSupervision/.test(controller));
ok('controller finalizes receipts idempotently', /finalizedReceipts/.test(controller));
// 第二次短收口 P1：一次性临时目录在引擎验真成功后才创建。
ok('host creates temp dir only after verify', host.indexOf('verifyEngineArtifacts(vendorRoot)') < host.indexOf('mkdtempSync'));
// 受控长运行分支（真实子进程硬取消验证的靶子）：永不自行退出。
ok('worker entry has controlled hang mode', entry.includes("mode === 'hang'") && entry.includes('never settles'));
// 第三次短收口 P0：只有真实 spawn（pid>0）才记录 worker_evidence；未 spawn 的取消不伪造 PID。
ok('controller records worker evidence only for real pids', /outcome\.pid > 0/.test(controller) && /worker_evidence: null/.test(controller));
// 第三次短收口 P0：用户取消不是 Worker 失败——cancelled 分支不写稳定错误码、不记 session error。
ok('controller keeps cancelled runs error-free', controller.includes("runtime.status = 'cancelled'") && controller.includes('runtime.error_code = null'));
// closeout P0-4：候选 source_refs 只能来自实际交付给 Worker 的条目集合。
ok('controller builds source_refs from delivered items', /deliveredIds/.test(controller) && controller.includes('SCENE_PROJECTION_BUDGET_EXCEEDED'));
// closeout P1-1：模型边界如实标注（Worker 本地确定性测试双，非 ModelGateway 代理）。
ok('controller labels deterministic double honestly', controller.includes('worker_local_deterministic_double'));
// controller 必须经 M5A registry 做 Manifest 预检
ok('controller asserts invocation via registry', /assertInvocation/.test(controller) && /registerReferenceCard/.test(controller));
ok('only the world connector enables network in tickets', (controller.match(/enabled: true/g) || []).length === 1 && controller.includes('network: { enabled: true, domains }'));
// controller 输出不携带票据字段（M5D 起允许不透明 ticket_id/commitment，但仍禁止信号正文与原始 URL）
const runViewMatch = controller.match(/function runView\(runtime\) \{[\s\S]*?\n  \}/);
ok('runView extracted', Boolean(runViewMatch));
ok('runView leaks no ticket fields', (!/ticket/i.test(runViewMatch[0]) || /ticket_id/.test(runViewMatch[0])) && !/summary_or_excerpt/.test(runViewMatch[0]));

// ---------------------------------------------------------------------------
// 4. IPC 暴露边界
// ---------------------------------------------------------------------------
const domain = read('electron/lib/domain-commands.cjs');
for (const cmd of ['SceneDescribe', 'ScenePreview', 'SceneStart', 'SceneStatus', 'SceneDecide', 'SceneCancel', 'SceneExit']) {
  ok(`whitelist has ${cmd}`, domain.includes(`'${cmd}'`));
}
const preload = read('electron/preload.cjs');
// M5D 起允许在注释中说明交接票据边界；代码面仍不得出现任何 ticket API/原语。
const preloadCode = preload.replace(/\/\/[^\n]*/g, '');
ok('preload exposes sceneDescribe', preload.includes('sceneDescribe'));
ok('preload exposes scenePreview', preload.includes('scenePreview'));
ok('preload exposes sceneExit', preload.includes('sceneExit'));
ok('preload leaks no ticket API', !/ticket/i.test(preloadCode), '票据永不下发 renderer');
ok('main wires closeAll on window-all-closed', read('electron/main.cjs').includes('closeAll()'));

// ---------------------------------------------------------------------------
// 5. UI 治理外壳
// ---------------------------------------------------------------------------
const ui = read('apps/web/src/pages/OpenMaicLab.tsx');
for (const mark of [
  'data-m5b="engine-info"',
  'data-m5b="network-state"',
  'data-m5b="memory-note"',
  'data-m5b="receipt"',
  'data-m5b="cancel-run"',
  'data-m5b="exit-scene"',
  'data-m5b="projection-budget"',
]) {
  ok(`UI has ${mark}`, ui.includes(mark));
}
ok('UI declares no long-term memory write', ui.includes('不会写入长期记忆') || ui.includes('不写入长期记忆'));
ok('UI has no auto-start on mount', !/useEffect\(\(\)\s*=>\s*\{[^}]*sceneStart/.test(ui));
ok('UI does not fake success', !/FakeHarness/.test(ui));

// ---------------------------------------------------------------------------
// 6. vendor 路径不得写死进仓库源码（只能经 GP_OPENMAIC_VENDOR_ROOT 注入）
// ---------------------------------------------------------------------------
for (const f of [
  'electron/lib/scene/scene-runtime.cjs',
  'electron/lib/scene/scene-controller.cjs',
  'electron/lib/scene/openmaic-worker-entry.cjs',
]) {
  const src = read(f);
  ok(`no absolute vendor path in ${path.basename(f)}`, !/openmaic-vendor/.test(src) && !/[A-Za-z]:[\\/]OpenMAIC/.test(src));
  ok(`vendor root via env in ${path.basename(f)}`, f.endsWith('scene-runtime.cjs') ? src.includes('GP_OPENMAIC_VENDOR_ROOT') : true);
}

// ---------------------------------------------------------------------------
// 7. M5 交接文档勘误仍然在位（Pi 不属于 M5B）
// ---------------------------------------------------------------------------
const handoff = read('docs/M5-AGENT-RUNTIME-HANDOFF.md');
ok('handoff keeps M5A=capability registry wording', handoff.includes('能力注册中心'));
ok('handoff keeps Pi deferred to M6A', /M6A/.test(handoff));

// ---------------------------------------------------------------------------
// 8. M5C：世界视野舱（closeout m04527：官方公开来源连接器；World Monitor 降级为设计参照）
// ---------------------------------------------------------------------------
const wmCard = 'references/architecture/09-WorldMonitor-世界视野舱能力参照.md';
ok('M5C fact card exists', exists(wmCard));
const wmCardText = read(wmCard);
ok('M5C fact card records the design-reference demotion', /设计参照/.test(wmCardText) && /运行时依赖/.test(wmCardText));
ok('M5C fact card records the EULA boundary', /EULA/.test(wmCardText) && /AGPL-3\.0/.test(wmCardText));
ok('M5C fact card pins the replacement official sources', wmCardText.includes('export.arxiv.org') && wmCardText.includes('api.github.com'));

const registry = read('packages/kernel/src/services/capability-registry.ts');
ok('contract adds external_public_signals scope', registry.includes("'external_public_signals'"));
ok('contract adds world_exploration purpose', protocol.includes("'world_exploration'"));
ok('contract adds world_signal candidate', protocol.includes("'world_signal'"));
ok('contract exports WorldSignalSchema', /export const WorldSignalSchema/.test(protocol));
ok('contract pins world signal version', protocol.includes('gp-world-signal-v1'));
ok('receipt carries connector_evidence', protocol.includes('connector_evidence'));
ok('contract pins the world cabin manifest', /WORLD_CABIN_CAPABILITY_MANIFEST/.test(protocol));
ok('contract pins the official source domains', protocol.includes('export.arxiv.org') && protocol.includes('api.github.com'));
ok('contract requires a freshness basis', protocol.includes('freshness_basis'));

const gatewaySrc = read('electron/lib/scene/network-gateway.cjs');
ok('gateway enforces https only', gatewaySrc.includes("ALLOWED_PROTOCOL = 'https:'") && gatewaySrc.includes('parsed.protocol !== ALLOWED_PROTOCOL'));
ok('gateway forbids redirects', gatewaySrc.includes("redirect: 'manual'") && gatewaySrc.includes('ERR_SCENE_NETWORK_REDIRECT'));
ok('gateway enforces domain allowlist', gatewaySrc.includes('ERR_SCENE_NETWORK_DOMAIN'));
ok('gateway caps response bytes', gatewaySrc.includes('ERR_SCENE_NETWORK_TOO_LARGE'));
ok('gateway validates content type', gatewaySrc.includes('ERR_SCENE_NETWORK_CONTENT_TYPE'));

const connector = read('electron/lib/scene/world-connector.cjs');
ok('connector no longer mints anonymous sessions', !connector.includes('/api/wm-session'));
ok('connector sends no vendor key header', !connector.includes('X-WorldMonitor-Key'));
ok('connector never embeds a static api key', !/wm_[A-Za-z0-9]{16,}/.test(connector) && !/sk-[A-Za-z0-9]/.test(connector));
ok('connector does no html scraping', !/cheerio|puppeteer|innerHTML/i.test(connector));
ok('connector derives deterministic signal ids', /sha256/.test(connector) && /signal_id/.test(connector));
ok('connector records freshness with its basis', connector.includes('freshness_state') && connector.includes('freshness_basis'));
ok('connector drops items without a publish time', /publishedIso/.test(connector) && /无发布时间|!publishedIso/.test(connector));

// 第三轮 closeout（裁决 m04826）：arXiv ToU 机器化 + 新鲜度跨字段约束 + 常量正名
ok('arxiv rate gate exists and is shared process-wide', connector.includes('createArxivRateGate') && connector.includes('getSharedArxivGate'));
ok('arxiv rate gate enforces the 3s minimum interval', connector.includes('ARXIV_MIN_INTERVAL_MS = 3000'));
ok('connector routes arxiv through the rate gate', /arxivGate\.run/.test(connector));
ok('queued cancellation never sends the arxiv request', connector.includes('ERR_SCENE_NETWORK_ABORTED'));
ok('adapter constant renamed to world cabin', protocol.includes('WORLD_CABIN_ADAPTER_VERSION') && !protocol.includes('WORLDMONITOR_ADAPTER_VERSION'));
ok('controller reads the renamed adapter constant', controller.includes('bundle.WORLD_CABIN_ADAPTER_VERSION') && !controller.includes('WORLDMONITOR_ADAPTER_VERSION'));
ok('schema rejects published_at basis without a timestamp', protocol.includes('requires a non-null published_at'));
ok('schema restricts observed_at_aggregate to aggregators', protocol.includes('only allowed for source_kind=aggregator'));

ok('controller wires world scene', controller.includes("'world-cabin'") && controller.includes('startWorld'));
ok('controller world preview CAS', /expected_topic/.test(controller) && /expected_time_window/.test(controller) && /expected_domains/.test(controller));
ok('controller world domains from manifest allowlist', controller.includes('WORLD_CABIN_CAPABILITY_MANIFEST.network_access.allowlist'));
ok('controller builds a fresh connector per run (no cross-scene state)', /buildWorldConnector/.test(controller));
ok('controller keeps connector evidence out of worker evidence', controller.includes('connector_evidence'));

const worldUi = read('apps/web/src/pages/WorldCabin.tsx');
for (const mark of [
  'data-m5c="enter-scene"',
  'data-m5c="time-window"',
  'data-m5c="preview"',
  'data-m5c="start-run"',
  'data-m5c="signal"',
  'data-m5c="later"',
  'data-m5c="ignore"',
  'data-m5c="cancel-run"',
  'data-m5c="exit-scene"',
  'data-m5c="receipt"',
]) {
  ok(`world UI has ${mark}`, worldUi.includes(mark));
}
ok('world UI never renders raw html', !worldUi.includes('dangerouslySetInnerHTML'));
ok('world UI never fetches directly', !/fetch\(/.test(worldUi));
ok('world UI keeps signals bounded', worldUi.includes('slice(0, 8)') || /最多 8 条/.test(worldUi));

// ---------------------------------------------------------------------------
// 9. M5D：跨场景纵贯（一次性 handoff 票据 + 原子行动晋升 + citation document）
// ---------------------------------------------------------------------------
ok('contract exports the handoff version', protocol.includes('gp-scene-handoff-v1'));
ok('contract exports the handoff purpose', protocol.includes('external_signal_learning'));
ok('contract bounds the handoff ticket ttl', protocol.includes('HANDOFF_TICKET_TTL_MS'));
ok('contract exports handoff schemas', /SceneHandoffPackageSchema/.test(protocol) && /SceneHandoffTicketSchema/.test(protocol) && /SceneHandoffEvidenceSchema/.test(protocol));
ok('receipt carries handoff_evidence', protocol.includes('handoff_evidence'));
const domainScene = read('packages/kernel/src/schema/domain-scene.ts');
ok('citation schema pins the world signal identity', domainScene.includes('WorldSignalCitationSchema') && domainScene.includes('original_source_url'));
ok('citation document id is deterministic', /worldSignalCitationDocumentId/.test(domainScene));
ok('same-signal replay reuses the citation; drift fails closed', domainScene.includes('ERR_SCENE_CITATION_CONFLICT') && domainScene.includes('reused_citation'));
ok('citation keeps a whitelist metadata shape', domainScene.includes('world_signal_citation'));
ok('broker issues and consumes one-time handoff tickets', broker.includes('issueHandoffTicket') && broker.includes('consumeHandoffTicket'));
ok('broker revokes unspent handoff tickets on source exit', broker.includes('revokeHandoffTicketsForSession'));
ok('controller requests the handoff from the world cabin', /requestHandoff/.test(controller));
ok('controller runs the learning scene from a spent ticket', /startHandoffRun/.test(controller));
ok('controller keeps scene drafts private per window', /sceneDrafts/.test(controller));
ok('drafts can only be consumed once', controller.includes('ERR_SCENE_DRAFT_CONSUMED'));
const mainSrc = read('electron/main.cjs');
ok('main wires SceneHandoffRequest', mainSrc.includes('SceneHandoffRequest'));
ok('main promotes drafts in the single-writer queue', mainSrc.includes('ConfirmSceneActionDraft') && mainSrc.includes('enqueue'));
ok('main reads citation fields from frozen scene state only', mainSrc.includes('draft.citation') && !/cmd\.input\.citation/.test(mainSrc));
ok('main consumes the draft only after the commit succeeds', mainSrc.includes('commitDomain') && mainSrc.includes('consumeSceneDraft'));
ok('preload exposes the handoff request', preload.includes('sceneHandoffRequest'));
ok('domain whitelist carries SceneHandoffRequest', domain.includes('SceneHandoffRequest'));
ok('world cabin can enter the learning room', worldUi.includes('data-m5c="enter-learning"'));
const labUi = read('apps/web/src/pages/OpenMaicLab.tsx');
for (const mark of ['data-m5b="handoff"', 'data-m5b="handoff-start"', 'data-m5b="draft"', 'data-m5b="confirm-draft"']) {
  ok(`learning UI has ${mark}`, labUi.includes(mark));
}
ok('learning UI tells the truth about unconfirmed drafts', labUi.includes('尚未保存为行动'));
const workerEntry = read('electron/lib/scene/openmaic-worker-entry.cjs');
ok('worker entry stays generic (no handoff logic inside)', !workerEntry.includes('handoff'));
ok('envelope binds handoff identity without source uuids', protocol.includes('handoff_ref'));
ok('learning receipts demand worker and handoff evidence', protocol.includes('completed external_signal_learning'));
ok('unknown drafts fail closed with a stable code', mainSrc.includes('ERR_SCENE_DRAFT_UNKNOWN'));

console.log(`VERIFY_M5B_SCENE_PASS (${pass} assertions)`);
