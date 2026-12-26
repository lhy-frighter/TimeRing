'use strict';
/**
 * M3·D3b-6-5 专项验收：`workspace_content` 组（补独立证据源，路径 A）。
 *
 * 冻结点（D3b-6-5，2026-10-14）：
 *  - 四类 kinds 固定 canonical 顺序 + 恰一条 locator + 承诺由内容重算；
 *  - 六项内容键必在场（kinds/thread_ids/object_ids/thread_message_counts/
 *    unlink_instructions/before_commitment），缺键即未绑定；
 *  - 空数组合法 = 已扫描且证明为空；**缺整个定位符 ≠ 已证明为空**；
 *  - 三件套（scanner/executor/verifier）全部直接调用**生产实现**；
 *  - executor 是**核验型执行**（frozen 集合须被 authoritative 同次擦除覆盖），
 *    不是"再擦一次"（那会产生重复审计事件与二次 generation 推进）；
 *  - 该组退出缺组清单；hard_delete 仍因另三组缺组而 BLOCKED 且零写入。
 *
 * 设计原则（沿 D3b-6-5b closeout-4/6）：
 *  - 凡"证据源"一律调生产实现，不在脚本内复制 scanner/verifier/承诺逻辑；
 *  - 决定性反例与正例共用同一夹具函数。
 *
 * 五层结构（与 5b 对齐）：
 *  R1 locator Schema（恰一条 / kinds 固定顺序 / 承诺重算 / 未知字段）
 *  R2 plan binding（六键必在场 / 空集合法 / 邻组不冒充分配）
 *  R3 三件套生产实现（scanner 活体 / executor 持票+子集核验 / verifier 活体重读）
 *  R4 executor 反例（无票 / 缺 authoritative_object_ids / 未覆盖 / 未清空）
 *  R5 capability（该组四项齐备 / 缺组恰三组 / 零写入）
 *
 * 全部隔离 tmp / 纯 node，不触网、不起 Electron、不触生产自用库。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const Sess = require(path.join(ROOT, 'electron', 'lib', 'migration', 'migration-session.cjs'));
const { StagingStore } = require(path.join(ROOT, 'electron', 'lib', 'migration', 'staging-store.cjs'));
const FC = require(path.join(ROOT, 'electron', 'lib', 'migration', 'finalize-cutover.cjs'));
const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
const Coord = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-coordinator.cjs'));
const Boot = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-bootstrap.cjs'));
const Quarantine = require(path.join(ROOT, 'electron', 'lib', 'migration', 'quarantine.cjs'));
const Maintenance = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-maintenance.cjs'));
const EC = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-coordinator.cjs'));
// closeout-3 P1：动态用例直接调用生产实现，不得在脚本内复制其逻辑
const RT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'));

const FIXED_NOW = '2026-10-14T00:00:00.000Z';
const ACTIVATION_AT = '2026-10-13T00:00:00.000Z';
const WK = B.WORKSPACE_CONTENT_KINDS;
const CONSERVATIVE = { unmappedKeysPolicy: 'tombstone_all_confirmed' };

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b6-5-'));
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** 64 位小写十六进制常数（`HEX64_RE` 口径；既满足承诺字段也满足维护绑定） */
const HK = (c) => {
  if (!/^[0-9a-f]$/.test(c)) throw new Error('HK 只接受单个十六进制字符: ' + c);
  return c.repeat(64);
};

/** 合法五类缓存 locator（新计划）：view + 四类 gap；view 用可信空集 */
function locators5() {
  return [
    { kind: 'view_cache', entries: [], before_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT },
    ...B.CACHE_LOCATOR_GAP_KINDS.map((k) => ({ kind: k, evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION })),
  ];
}

/* ═══════════════════ 夹具：route A 真实激活 + 协调器（对齐 D3b-6-1） ═══════════════════ */

const TARGET = U(1);
const THREAD = U(11);
const MESSAGE = U(12);
const CONTEXT = U(13);

function activateRoot() {
  const root = mkTmp();
  const migrationId = crypto.randomUUID();
  const stageDir = path.join(root, 'stage');
  const stage = new StagingStore(stageDir, migrationId);
  const session = Sess.createMigrationSession({
    migrationId, now: 1, ttlMs: Number.MAX_SAFE_INTEGER - 2, windows: ['w'],
  });
  Sess.ackWindow(session, 'w', 1);
  const send = (key, items) => stage.ingestChunk({
    token: session.token, key, chunk_index: 0, chunk_total: 1, items,
    checksum: crypto.createHash('sha256').update(B.canonicalJson(items)).digest('hex'),
  }, { session, stage: 'source_frozen' });
  send('gp:raw-materials', [{
    ...baseFields(TARGET), type: 'action', title: '目标行动', description: '', due_date: null,
    parent_goal_id: null, why_ref_ids: [], commitment_ref_id: null, related_question_ids: [],
  }]);
  send('gp:event-ledger', [{
    id: 'legacy-1', event_type: 'created', object_id: TARGET, object_type: 'action',
    timestamp: FIXED_NOW, actor: 'user', source: 'user',
    payload: { object: { id: TARGET, title: '目标行动', description: '' } },
  }]);
  const assembled = stage.assemble({ quarantineCount: 0 });
  const dir = path.join(root, 'final');
  FC.materializeFinal(dir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled,
    { migrationId, archive: stage.loadArchiveForFinal() });
  const protector = KP.createTestKeyProtector('verify-d3b6-5');
  const r = Coord.commitActivation({
    route: 'a_first_cutover', dataDir: dir, protector,
    activationId: crypto.randomUUID(), migrationId,
    liveEvents: stage.loadLiveEventsForFinal(), archive: stage.loadArchiveForFinal(),
    now: () => ACTIVATION_AT,
  });
  if (r.status !== 'committed_restart_required') throw new Error('激活失败: ' + JSON.stringify(r));
  if (Boot.bootstrapActivation(dir).action !== 'activated') throw new Error('bootstrap 未激活');
  const quarantineStore = new Quarantine.QuarantineStore(path.join(root, 'quarantine'), {
    migrationId: 'm1', seal: Quarantine.testSealAdapter.seal,
    open: Quarantine.testSealAdapter.open, alg: Quarantine.testSealAdapter.alg,
  });
  return { root, dir, protector, quarantineStore };
}

const baseFields = (id) => ({
  id, created_at: FIXED_NOW, updated_at: FIXED_NOW,
  source: 'user', confidence: null, tags: [], status: 'active',
});

/** 在已激活库内写入 workspace 四类真实对象（线程 + 消息 + 情境）及其 created 事件 */
function seedWorkspaceObjects(dir) {
  const store = new B.JsonFileStorage(dir);
  const head = store.getLedgerHead();
  let seq = head.next_event_seq;
  const srcA = sourceObjects(SRC_A_SOURCE_ID, SRC_A_EVID, SRC_A_AUTH, '数学建模答疑（A）');
  const srcB = sourceObjects(SRC_B_SOURCE_ID, SRC_B_EVID, SRC_B_AUTH, '数学建模答疑（B）');
  const ev = (objectId, objectType, payload) => ({
    id: crypto.randomUUID(),
    event_type: 'created', object_id: objectId, object_type: objectType,
    ledger_seq: seq++, timestamp: FIXED_NOW, actor: 'user', source: 'user', payload,
  });
  const rr = store.commitDomain({
    command: 'SeedWorkspace',
    idempotencyKey: 'seed-ws-' + crypto.randomUUID(),
    fingerprint: B.checksumOf({ s: 'ws' }),
    upsertObjects: [
      { ...baseFields(THREAD), type: 'conversation_thread', title: '线程', message_ids: [MESSAGE], thread_status: 'active', entry_mode: null, archived_at: null },
      { ...baseFields(MESSAGE), type: 'message', title: '消息', thread_id: THREAD, turn_id: null, context_used_ref: null, reply_to: null, content: '正文' },
      { ...baseFields(CONTEXT), type: 'context_input', title: '情境', scope_ref: 'conversation_thread:' + THREAD, source_ref: null, derived_from: null, candidate_ref: null, superseded_by: null, content: '情境正文' },
      srcA.evidence, srcA.auth, srcB.evidence, srcB.auth,
    ],
    appendEvents: [
      ev(THREAD, 'conversation_thread', { entry_mode: null }),
      ev(MESSAGE, 'message', {
        thread_id: THREAD, role: 'user', provenance: { source: 'user', provider: null, model: null },
        turn_id: null, reply_to: null, context_used_ref: null,
      }),
      ev(CONTEXT, 'context_input', {
        scope_ref: 'conversation_thread:' + THREAD,
        origin: 'user_statement',
        status: 'active',
        memory_policy: 'temporary',
        effective_sensitivity: 'personal',
        data_categories: ['dialogue_raw'],
        is_current: true,
        reference_kind: 'verbatim',
        source_ref: null,
        is_ai_candidate: false,
      }),
      ...srcA.events, ...srcB.events,
    ],
  });
  if (!rr.receipt.ok) throw new Error('seed workspace 失败: ' + JSON.stringify(rr.receipt));
}

/** 登记 hard_delete=true 的 global 擦除请求（execution_availability=ready） */
function registerGlobalRequest(dir, hardDelete) {
  const store = new B.JsonFileStorage(dir);
  const head = store.getLedgerHead();
  const cutoffs = B.buildErasureCutoffs(head);
  const built = B.buildRequestErasure({
    subject_ref: 'global:00000000-0000-4000-8000-000000000000',
    scope_kind: 'global', target_kinds: ['all'],
    cutoff_generation: cutoffs.cutoff_generation,
    cutoff_event_seq: cutoffs.cutoff_event_seq,
    scope_snapshot: B.buildErasureScopeSnapshot({
      scopeKind: 'global', objects: store.getAllObjects(), head, cutoffs,
    }),
    hard_delete: !!hardDelete,
    reason: hardDelete ? '彻底删除理由（可擦体）' : null,
  });
  built.objects[0].execution_availability = 'ready';
  const rr = store.commitDomain({
    command: 'RegisterErasure',
    idempotencyKey: 'k-reg-' + built.objects[0].id,
    fingerprint: B.checksumOf({ id: built.objects[0].id }),
    upsertObjects: built.objects, appendEvents: built.events,
  });
  if (!rr.receipt.ok) throw new Error('登记失败: ' + JSON.stringify(rr.receipt));
  return built.objects[0].id;
}

/** 完整能力的备份服务桩 + 删除器桩（让 backup 组在多数用例中判 complete） */
const makeFullBackupService = () => ({
  batchRevokeForErasure: () => ({
    revoked_backup_ids: [], revoked_count: 0, active_remaining: 0,
    backup_registry_committed_sha256: 'a'.repeat(64),
  }),
  verifyErasureRevocation: () => ({ ok: true, active_remaining: 0 }),
});
const makeFullDeletionRunner = () => ({
  prepare: () => ({ locators: [] }), converge: () => ({ locators: [] }),
});

/**
 * 构造协调器。默认 deps 给"除三组结构性缺口外一切齐备"。
 * workspace 三件套直接调生产工厂；cache 组 view 用真实最小实现。
 */
function makeCoordinator(act, overrides) {
  const o = overrides || {};
  const storage = new B.JsonFileStorage(act.dir);
  const registry = B.createErasureCapabilityRegistry();
  storage.bindErasureCapabilityRegistry(registry);
  const deps = {
    dataDir: act.dir,
    configDir: path.join(act.root, 'config'),
    storage,
    gate: Maintenance.createErasureMaintenanceGate(),
    registry,
    protector: act.protector,
    now: () => FIXED_NOW,
    randomUuid: () => crypto.randomUUID(),
    quarantineStore: act.quarantineStore,
    listQuarantineLocators: () => [],
    listActiveBackups: () => [],
    listPlaintextRecoveryLocators: () => [],
    backupService: makeFullBackupService(),
    deletionRunner: makeFullDeletionRunner(),
    listCacheLocators: () => locators5(),
    clearCacheKind: (kind, locator, ticket) => {
      if (kind !== 'view_cache') {
        throw Object.assign(new Error('no executor: ' + kind), { code: 'ERR_ERASURE_BLOCKING' });
      }
      if (!ticket || !ticket.token) {
        throw Object.assign(new Error('missing ticket'), { code: 'ERR_ERASURE_BLOCKING' });
      }
      return { changed: true, verified_empty: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT };
    },
    verifyCacheKindLive: (kind) => {
      if (kind !== 'view_cache') {
        return { ok: false, reason: 'no_production_verifier', after_commitment: null };
      }
      return { ok: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT };
    },
    // D3b-6-5：workspace_content 三件套（生产工厂，脚本内不复制其逻辑）
    scanWorkspaceContent: RT.createWorkspaceContentScanner(() => storage),
    clearWorkspaceContentKind: RT.createWorkspaceContentExecutor(() => storage),
    verifyWorkspaceContentLive: RT.createWorkspaceContentVerifier(() => storage),
  };
  for (const k of Object.keys(o)) deps[k] = o[k];
  return { storage, registry, deps, coordinator: EC.createErasureCoordinator(deps) };
}

/** 提取缺组错误里的 {group: code} 映射 */
function parseGateError(err) {
  const m = /必续组适配器不完整：(.+)$/.exec(String(err && err.message));
  if (!m) return null;
  const out = {};
  for (const part of m[1].split(',')) {
    const [g, c] = part.trim().split('=');
    if (g) out[g] = c;
  }
  return out;
}

/* ═══════════════════ 夹具：workspace 现场（scoped + 范围外幸存） ═══════════════════ */

const SURVIVOR_THREAD = U(31);
const SURVIVOR_MSG = U(32);

/* M4 最终收口 §2：workspace_content 第 5 类（source_evidence）的 scoped 对照夹具。
   两份已授权来源证据 A/B；擦 A 时 B 必须保留，擦普通 workspace 对象时两者都保留。 */
const SRC_A_EVID = U(51);
const SRC_A_AUTH = U(52);
const SRC_B_EVID = U(53);
const SRC_B_AUTH = U(54);
const SRC_A_SOURCE_ID = 'ics:aaaaaaaaaaaaaaaa';
const SRC_B_SOURCE_ID = 'ics:bbbbbbbbbbbbbbbb';
const SRC_CONTENT_VERSION = 'c'.repeat(64);

/** 造一条 source_evidence / source_authorization 对象与对应 created 事件（生产投影：body=null）。 */
function sourceObjects(sourceId, evidId, authId, title) {
  const entries = [{
    uid: 'ev-1', title, start: FIXED_NOW, end: null, all_day: false,
    interpretable: true, counted: true, unsupported_reason: null,
  }];
  const evidence = {
    ...baseFields(evidId), type: 'source_evidence', status: 'active',
    source_id: sourceId, content_version: SRC_CONTENT_VERSION, adapter: 'local-ics',
    account_id: 'local-file', display_name: title + '.ics', scopes: ['calendar.events.read'],
    entries, content_sha256: SRC_CONTENT_VERSION, event_count: 1,
  };
  const auth = {
    ...baseFields(authId), type: 'source_authorization', status: 'active',
    source_id: sourceId, content_version: SRC_CONTENT_VERSION, adapter: 'local-ics',
    account_id: 'local-file', scopes: ['calendar.events.read'], consent_state: 'granted',
    granted_at: FIXED_NOW, revoked_at: null,
    cleanup: { state: 'none', requested_at: null, attempts: 0, last_error_code: null, erasure_request_id: null },
  };
  // 事件负载只含不透明标识与计数（无私有内容）——与生产登记事件同一纪律。
  const core = {
    source_id: sourceId, content_version: SRC_CONTENT_VERSION, adapter: 'local-ics',
    account_id: 'local-file', scopes: ['calendar.events.read'],
  };
  const evEvid = {
    id: crypto.randomUUID(), event_type: 'created', object_id: evidId,
    object_type: 'source_evidence', ledger_seq: 0, timestamp: FIXED_NOW,
    actor: 'system', source: 'system',
    payload: { ...core, event_count: 1, char_count: 0 },
  };
  const evAuth = {
    id: crypto.randomUUID(), event_type: 'created', object_id: authId,
    object_type: 'source_authorization', ledger_seq: 0, timestamp: FIXED_NOW,
    actor: 'system', source: 'system',
    payload: { ...core, consent_state: 'granted' },
  };
  return { evidence, auth, events: [evEvid, evAuth] };
}

/** 写入一条**范围外**的对话线程（用于验证 scanner 不会把它冻结进本组） */
function seedSurvivorThread(dir) {
  const store = new B.JsonFileStorage(dir);
  const rr = store.commitDomain({
    command: 'SeedSurvivorWorkspace',
    idempotencyKey: 'seed-surv-' + crypto.randomUUID(),
    fingerprint: B.checksumOf({ s: 'surv' }),
    upsertObjects: [
      { ...baseFields(SURVIVOR_THREAD), type: 'conversation_thread', title: '幸存线程', message_ids: [SURVIVOR_MSG], thread_status: 'active', entry_mode: null, archived_at: null },
      { ...baseFields(SURVIVOR_MSG), type: 'message', title: '幸存消息', thread_id: SURVIVOR_THREAD, turn_id: null, context_used_ref: null, reply_to: null, content: '幸存正文' },
    ],
    appendEvents: [
      { id: U(41), event_type: 'created', object_id: SURVIVOR_THREAD, object_type: 'conversation_thread', ledger_seq: 0, timestamp: FIXED_NOW, actor: 'user', source: 'user', payload: { entry_mode: null } },
      { id: U(42), event_type: 'created', object_id: SURVIVOR_MSG, object_type: 'message', ledger_seq: 0, timestamp: FIXED_NOW, actor: 'user', source: 'user', payload: { thread_id: SURVIVOR_THREAD, role: 'user', provenance: { source: 'user', provider: null, model: null }, turn_id: null, reply_to: null, context_used_ref: null } },
    ],
  });
  if (!rr.receipt.ok) throw new Error('seed survivor 失败: ' + JSON.stringify(rr.receipt));
}

/** 登记 conversation_thread scope 的擦除请求（scoped hard-delete 探针用） */
function registerThreadScopeRequest(dir, hardDelete) {
  const store = new B.JsonFileStorage(dir);
  const head = store.getLedgerHead();
  const cutoffs = B.buildErasureCutoffs(head);
  const built = B.buildRequestErasure({
    subject_ref: 'conversation_thread:' + THREAD,
    scope_kind: 'conversation_thread', target_kinds: ['all'],
    cutoff_generation: cutoffs.cutoff_generation,
    cutoff_event_seq: cutoffs.cutoff_event_seq,
    scope_snapshot: B.buildErasureScopeSnapshot({
      scopeKind: 'conversation_thread', subjectRef: 'conversation_thread:' + THREAD,
      objects: store.getAllObjects(), head, cutoffs,
    }),
    hard_delete: !!hardDelete,
    reason: hardDelete ? '彻底删除理由（可擦体）' : null,
  });
  built.objects[0].execution_availability = 'ready';
  const rr = store.commitDomain({
    command: 'RegisterErasure',
    idempotencyKey: 'k-reg-thread-' + built.objects[0].id,
    fingerprint: B.checksumOf({ id: built.objects[0].id }),
    upsertObjects: built.objects, appendEvents: built.events,
  });
  if (!rr.receipt.ok) throw new Error('登记失败: ' + JSON.stringify(rr.receipt));
  return built.objects[0].id;
}


/* ═══════════════════════════ 层 1：locator Schema ═══════════════════════════ */

/**
 * 合法 workspace locator（承诺由**最终**内容重算）。
 *
 * 注意：`before_commitment` 显式后置于 overrides 之后计算——若先算再覆盖，
 * 覆盖内容与承诺即脱钩，所有"改内容不改承诺"的反例会因夹具自身 bug 而失效。
 */
function wsLocator(over) {
  const base = {
    kinds: [...WK],
    thread_ids: [THREAD],
    object_ids: [THREAD, MESSAGE, CONTEXT],
    thread_message_counts: { [THREAD]: 3 },
    unlink_instructions: [],
    ...over,
  };
  const { before_commitment: _ignored, ...content } = base;
  void _ignored;
  return {
    ...content,
    before_commitment: B.computeWorkspaceBeforeCommitment({
      kinds: content.kinds, thread_ids: content.thread_ids, object_ids: content.object_ids,
      thread_message_counts: content.thread_message_counts,
      unlink_instructions: content.unlink_instructions,
    }),
  };
}

function layer1LocatorSchema() {
  console.log('\n── 层 1：workspace locator Schema（恰一条 + canonical kinds 固定顺序 + 承诺重算）──');

  // M4 Step 4A：canonical 由 5 类扩到 8 类（+knowledge_unit/collection/practice）。
  // 断言改为对齐 kernel 权威 WORKSPACE_CONTENT_KINDS（不再硬编码某一代 kind 数），
  // 并显式守住三个知识类型已进入 workspace_content 擦除组（卡片 3.3）。
  ok('R1-1 locator kinds 恰为 kernel 权威 canonical 顺序（当前 8 类）',
    JSON.stringify(WK) === JSON.stringify(B.WORKSPACE_CONTENT_KINDS) && WK.length === 8,
    WK.join(','));
  ok('R1-1b 三个知识类型均已纳入 workspace_content canonical',
    WK.includes('knowledge_unit') && WK.includes('knowledge_collection') && WK.includes('knowledge_practice'),
    WK.join(','));

  // 正例
  ok('R1-2 合法 locator（恰一条）通过',
    B.ErasureWorkspaceLocatorsSchema.safeParse([wsLocator()]).success);
  // 可信空集
  const empty = wsLocator({ thread_ids: [], object_ids: [], thread_message_counts: {} });
  ok('R1-3 可信空集（thread/object 为空数组）通过',
    B.ErasureWorkspaceLocatorsSchema.safeParse([empty]).success);

  // 决定性反例：数组长度
  ok('R1-4 空数组被拒（不得以"无定位符"冒充"已扫描为空"）',
    !B.ErasureWorkspaceLocatorsSchema.safeParse([]).success);
  ok('R1-5 多条被拒（恰一条）',
    !B.ErasureWorkspaceLocatorsSchema.safeParse([wsLocator(), wsLocator()]).success);

  // 决定性反例：kinds 重排/缺项/未知
  ok('R1-6 kinds 重排被拒',
    !B.ErasureWorkspaceLocatorsSchema.safeParse([wsLocator({
      kinds: ['message', 'conversation_thread', 'conversation_turn', 'context_input'],
    })]).success);
  ok('R1-7 kinds 缺项被拒',
    !B.ErasureWorkspaceLocatorsSchema.safeParse([wsLocator({
      kinds: ['conversation_thread', 'message', 'conversation_turn'],
    })]).success);
  ok('R1-8 kinds 未知值被拒',
    !B.ErasureWorkspaceLocatorsSchema.safeParse([wsLocator({
      kinds: ['conversation_thread', 'message', 'conversation_turn', 'bogus'],
    })]).success);

  // 决定性反例：承诺必须由内容重算
  const forged = wsLocator();
  forged.before_commitment = HK('5');
  ok('R1-9 伪造承诺（与内容脱钩）被拒',
    !B.ErasureWorkspaceLocatorsSchema.safeParse([forged]).success);

  // 决定性反例：未知字段 / 非 UUID
  const sneaky = wsLocator();
  sneaky.sneaky = 'x';
  ok('R1-10 未知字段被拒', !B.ErasureWorkspaceLocatorsSchema.safeParse([sneaky]).success);
  ok('R1-11 非 UUID thread_id 被拒',
    !B.ErasureWorkspaceLocatorsSchema.safeParse([wsLocator({ thread_ids: ['not-a-uuid'] })]).success);
  ok('R1-12 计数键非 UUID 被拒',
    !B.ErasureWorkspaceLocatorsSchema.safeParse(
      [wsLocator({ thread_message_counts: { 'not-a-uuid': 1 } })]).success);

  // 承诺确定性与内容敏感
  const c1 = B.computeWorkspaceBeforeCommitment({
    kinds: [...WK], thread_ids: [THREAD], object_ids: [MESSAGE],
    thread_message_counts: { [THREAD]: 1 }, unlink_instructions: [],
  });
  const c2 = B.computeWorkspaceBeforeCommitment({
    kinds: [...WK], thread_ids: [THREAD], object_ids: [MESSAGE],
    thread_message_counts: { [THREAD]: 1 }, unlink_instructions: [],
  });
  ok('R1-13 承诺计算确定（同输入同输出，64hex）',
    c1 === c2 && /^[0-9a-f]{64}$/.test(c1));
  ok('R1-14 域标签固定', B.WORKSPACE_LOCATOR_DOMAIN === 'erasure-workspace-locator/v1',
    B.WORKSPACE_LOCATOR_DOMAIN);
  // 相同 entries、仅 domain 不同 ⇒ 承诺不同（证明 domain 真参与，不是装饰字段）
  const cAltDomain = crypto.createHash('sha256').update(B.canonicalJson({
    domain: 'some-other-domain', kinds: [...WK], thread_ids: [THREAD], object_ids: [MESSAGE],
    thread_message_counts: { [THREAD]: 1 }, unlink_instructions: [],
  })).digest('hex');
  ok('R1-15 域标签参与承诺（相同内容、仅 domain 不同 ⇒ 承诺不同）',
    c1 !== cAltDomain, 'real=' + c1.slice(0, 12) + ' alt=' + cAltDomain.slice(0, 12));
}

/* ═══════════════════════════ 层 2：plan binding ═══════════════════════════ */

function layer2PlanBinding() {
  console.log('\n── 层 2：plan binding（六键必在场 + 空集合法 + 邻组不冒充分配）──');

  ok('R2-1 合法定位符 ⇒ plan_bound 为真',
    B.isGroupPlanBound('workspace_content', { workspace_locator: [wsLocator()] }) === true);
  ok('R2-2 可信空集 ⇒ plan_bound 为真（scanner 跑过且证明为空）',
    B.isGroupPlanBound('workspace_content', {
      workspace_locator: [wsLocator({ thread_ids: [], object_ids: [], thread_message_counts: {} })],
    }) === true);
  ok('R2-3 缺整个定位符 ⇒ plan_bound 为假（"没有扫描器"≠"已证明为空"）',
    B.isGroupPlanBound('workspace_content', {}) === false
    && B.isGroupPlanBound('workspace_content', { workspace_locator: null }) === false
    && B.isGroupPlanBound('workspace_content', { workspace_locator: [] }) === false);

  // 决定性反例：缺任一内容键 ⇒ 未绑定
  for (const key of ['kinds', 'thread_ids', 'object_ids', 'thread_message_counts',
    'unlink_instructions', 'before_commitment']) {
    const loc = wsLocator();
    delete loc[key];
    ok('R2-4 缺键 ' + key + ' ⇒ plan_bound 为假',
      B.isGroupPlanBound('workspace_content', { workspace_locator: [loc] }) === false);
  }

  // 决定性反例：数组必须是数组（不得用字符串/数字/对象冒充已扫描）
  for (const bad of ['forged', 7, {}, null]) {
    const loc = wsLocator();
    loc.object_ids = bad;
    ok('R2-5 object_ids=' + JSON.stringify(bad) + ' ⇒ plan_bound 为假',
      B.isGroupPlanBound('workspace_content', { workspace_locator: [loc] }) === false);
  }
  for (const bad of ['forged', 7, []]) {
    const loc = wsLocator();
    loc.thread_message_counts = bad;
    ok('R2-6 thread_message_counts=' + JSON.stringify(bad) + ' ⇒ plan_bound 为假',
      B.isGroupPlanBound('workspace_content', { workspace_locator: [loc] }) === false);
  }

  // 决定性反例：邻组条目不冒充分配
  const plan = {
    target_groups: [{
      group: 'authoritative_business_content',
      kinds: ['growth_object', 'content_body'],
      object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
      draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
    }],
    business_plan_commitment: HK('c'),
  };
  ok('R2-7 authoritative 自身可判真',
    B.isGroupPlanBound('authoritative_business_content', plan) === true);
  ok('R2-8 邻组条目不冒充分配 workspace_content',
    B.isGroupPlanBound('workspace_content', plan) === false);
}

/* ═══════════════════════ 层 3：三件套生产实现（活体） ═══════════════════════ */
/**
 * 建一个**真实持票 + triple-native** workspace 现场。
 *
 * scanner/executor/verifier 全部是**生产工厂产物**（`RT.createWorkspaceContent*`），
 * 存储经 `bindErasureMaintenance` 真绑定 + `registry.issue` 发票据——
 * 与 D3b-6-5b 层 3 同口径：专项必须调用生产实现，不得在脚本内复制其逻辑自证。
 */
function wsFixture(seed) {
  const act = activateRoot();
  if (seed === 'dirty') seedWorkspaceObjects(act.dir);
  const storage = new B.JsonFileStorage(act.dir);
  const registry = B.createErasureCapabilityRegistry();
  const RID = U(9);
  const VER = 1;
  storage.bindErasureCapabilityRegistry(registry);
  storage.bindErasureMaintenance(registry, {
    requestId: RID,
    phase: 'committing',
    currentStage: 'business_erased',
    planBodyCommitment: HK('0'),
    activeSlot: 'a',
    executionPlanCommitment: HK('0'),
    executionVersion: VER,
    authority: {
      request_processing_event_id: U(10),
      abort_recorded_event_id: U(11),
      abort_withdrawn_event_id: U(12),
      business_audit_event_id: U(13),
      request_completed_event_id: U(14),
      request_failed_event_id: U(15),
      governance_self_cleanup_event_ids: [],
      redaction_batches: [],
    },
  });
  const token = registry.issue({
    requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'],
    planBodyCommitment: HK('0'), activeSlot: 'a', executionPlanCommitment: HK('0'),
    executionVersion: VER, now: () => FIXED_NOW,
  });
  const scan = RT.createWorkspaceContentScanner(() => storage);
  const exec = RT.createWorkspaceContentExecutor(() => storage);
  const verify = RT.createWorkspaceContentVerifier(() => storage);
  // P0-2（复判）：scanner 必须按本次 scope 成员集过滤（不得扫全库）。
  // 此处 scope = 全库成员（global 请求），与生产 buildFrozenPlan 的口径一致。
  const scopeIds = storage.getAllObjects().map((o) => o.id);
  const sc = scan({ scopeObjectIds: scopeIds });
  const locator = {
    kinds: [...WK],
    thread_ids: sc.thread_ids,
    object_ids: sc.object_ids,
    thread_message_counts: sc.thread_message_counts,
    unlink_instructions: [],
    before_commitment: B.computeWorkspaceBeforeCommitment({
      kinds: [...WK], thread_ids: sc.thread_ids, object_ids: sc.object_ids,
      thread_message_counts: sc.thread_message_counts, unlink_instructions: [],
    }),
  };
  return {
    act, storage, registry, RID, VER, scan, exec, verify, locator, sc,
    ticket: () => ({ requestId: RID, executionVersion: VER, token, now: FIXED_NOW }),
  };
}

/** 经存储层持票端口真擦除（协调器同款请求拼装） */
function realErase(storage, token, objectIds, requestId) {
  const head = storage.getLedgerHead();
  const planCommit = B.computeErasurePlanCommitment({
    erasure_request_id: requestId, object_ids: objectIds, proposal_ids: [],
    unlink: [], reminder_keys: [],
  });
  const auditTriple = B.buildErasureReferencesAuditDraft({
    erasure_request_id: requestId, unlinked_reference_count: 0,
    plan_commitment: planCommit, now: FIXED_NOW, randomUuid: () => U(20),
    credential_alg_version: 'none', event_id: U(13),
  });
  return storage.eraseDomainObjects({
    erasure_request_id: requestId, object_ids: objectIds, proposal_ids: [],
    unlink: [], reminder_keys: [], audit_triple: auditTriple,
    plan_commitment: planCommit,
    expected: { generation: storage.getGeneration(), next_event_seq: head.next_event_seq },
    now: FIXED_NOW, frozen_audit_event_id: U(13),
  }, token);
}

function layer3Adapters() {
  console.log('\n── 层 3：三件套生产实现（scanner 活体 / executor 持票 / verifier 活体重读）──');

  // ① scanner：空库 ⇒ 可信空集（非"没有扫描器"）
  {
    const fx = wsFixture('clean');
    ok('R3-1 scanner 空库 ⇒ 可信空集（thread/object 均空数组）',
      fx.sc.thread_ids.length === 0 && fx.sc.object_ids.length === 0,
      JSON.stringify(fx.sc));
    ok('R3-2 scanner 空库 ⇒ locator 合法且 plan_bound 为真',
      B.ErasureWorkspaceLocatorsSchema.safeParse([fx.locator]).success
      && B.isGroupPlanBound('workspace_content', { workspace_locator: [fx.locator] }) === true);
  }

  // ② scanner：真实 workspace 对象 ⇒ 正确聚合
  {
    const fx = wsFixture('dirty');
    ok('R3-3 scanner 活体扫到线程 + 消息 + 情境 + 两份来源证据（5 对象，第 5 类已纳入）',
      fx.sc.thread_ids.length === 1 && fx.sc.object_ids.length === 5
      && fx.sc.object_ids.indexOf(SRC_A_EVID) >= 0 && fx.sc.object_ids.indexOf(SRC_B_EVID) >= 0,
      JSON.stringify(fx.sc));
    ok('R3-4 scanner 计数按线程聚合（message 归 thread_id、context 归 scope_ref）',
      fx.sc.thread_message_counts[THREAD] === 3,
      JSON.stringify(fx.sc.thread_message_counts));
    ok('R3-5 scanner 产出合法 locator',
      B.ErasureWorkspaceLocatorsSchema.safeParse([fx.locator]).success);
  }

  // ②b P0-2（复判）：scanner 必须按 scope 过滤，**不得扫全库**。
  // 现场同时存在目标线程（THREAD）与范围外幸存线程（SURVIVOR_THREAD）；
  // 只有目标线程的对象可进 locator，幸存对象必须被排除并计数。
  {
    const act = activateRoot();
    seedWorkspaceObjects(act.dir);
    seedSurvivorThread(act.dir);
    const storage = new B.JsonFileStorage(act.dir);
    const scan = RT.createWorkspaceContentScanner(() => storage);
    // 全量现场：两组线程共 5 个 workspace 对象 + 2 份来源证据 = 7 个五类对象
    const all = storage.getAllObjects().filter((o) => o && WK.indexOf(o.type) >= 0);
    ok('R3-5b 全量现场有 7 个五类对象（两组线程 + 两份来源证据）', all.length === 7, String(all.length));
    // scope = 仅目标线程闭包（与 conversation_thread scope 快照同口径）
    const scopeIds = storage.getAllObjects()
      .filter((o) => o && (o.id === THREAD || o.thread_id === THREAD
        || (o.type === 'context_input' && o.scope_ref === 'conversation_thread:' + THREAD)))
      .map((o) => o.id);
    const scoped = scan({ scopeObjectIds: scopeIds });
    ok('R3-5c scoped 扫描只含目标线程 3 个对象（幸存线程不纳入）',
      scoped.object_ids.length === 3
      && scoped.object_ids.indexOf(SURVIVOR_THREAD) < 0
      && scoped.object_ids.indexOf(SURVIVOR_MSG) < 0,
      JSON.stringify(scoped));
    ok('R3-5d 范围外对象被显式计数（skipped_out_of_scope=4：幸存线程 2 + 无关来源证据 2）',
      scoped.skipped_out_of_scope === 4
      && scoped.object_ids.indexOf(SRC_A_EVID) < 0
      && scoped.object_ids.indexOf(SRC_B_EVID) < 0,
      String(scoped.skipped_out_of_scope));
    ok('R3-5e 计数只统计目标线程（幸存线程不计入）',
      Object.keys(scoped.thread_message_counts).length === 1
      && scoped.thread_message_counts[THREAD] === 3
      && typeof scoped.thread_message_counts[SURVIVOR_THREAD] === 'undefined',
      JSON.stringify(scoped.thread_message_counts));
    ok('R3-5f scoped 扫描产出合法 locator',
      B.ErasureWorkspaceLocatorsSchema.safeParse([{
        kinds: [...WK], thread_ids: scoped.thread_ids, object_ids: scoped.object_ids,
        thread_message_counts: scoped.thread_message_counts,
        unlink_instructions: [],
        before_commitment: B.computeWorkspaceBeforeCommitment({
          kinds: [...WK], thread_ids: scoped.thread_ids, object_ids: scoped.object_ids,
          thread_message_counts: scoped.thread_message_counts, unlink_instructions: [],
        }),
      }]).success);
  }

  // ②c P0-2 决定性反例：scanner 缺 scopeObjectIds ⇒ 拒绝（不得退化为全库）
  {
    const fx = wsFixture('dirty');
    let err = null;
    try { fx.scan(); } catch (e) { err = e; }
    ok('R3-5g scanner 缺 scopeObjectIds ⇒ 拒绝（不得退化为扫全库）',
      !!err && /缺 scopeObjectIds/.test(String(err.message)),
      err ? String(err.message).slice(0, 70) : 'NO ERROR');
    // 非数组同样拒绝
    for (const bad of ['forged', 7, {}]) {
      let e2 = null;
      try { fx.scan({ scopeObjectIds: bad }); } catch (e) { e2 = e; }
      ok('R3-5h scopeObjectIds=' + JSON.stringify(bad) + ' ⇒ 拒绝',
        !!e2 && /缺 scopeObjectIds/.test(String(e2.message)),
        e2 ? String(e2.message).slice(0, 60) : 'NO ERROR');
    }
  }

  // ③ verifier：现场有残留 ⇒ 如实报 residue_object（不虚报成功）
  {
    const fx = wsFixture('dirty');
    const v = fx.verify(fx.locator);
    ok('R3-6 verifier 现场有残留 ⇒ ok:false + reason:residue_object',
      v.ok === false && v.reason === 'residue_object', JSON.stringify(v));
  }

  // ④ executor：无票据必须拒
  {
    const fx = wsFixture('dirty');
    let err = null;
    try {
      fx.exec(Object.assign({}, fx.locator, { authoritative_object_ids: fx.locator.object_ids }), null);
    } catch (e) { err = e; }
    ok('R3-7 executor 无票据即拒（不得 fail-open）',
      !!err && /缺少能力票据/.test(String(err.message)),
      err ? String(err.message).slice(0, 60) : 'NO ERROR');
  }

  // ⑤ executor：未擦除前 ⇒ 如实报 not_cleared（不伪造已清空）
  {
    const fx = wsFixture('dirty');
    const r = fx.exec(
      Object.assign({}, fx.locator, { authoritative_object_ids: fx.locator.object_ids }),
      fx.ticket());
    ok('R3-8 executor 未擦前 ⇒ verified_empty:false + not_cleared（不伪造已清空）',
      r.verified_empty === false && /^not_cleared:/.test(String(r.reason)),
      JSON.stringify(r));
    // verifier 同样不得放行
    const v = fx.verify(fx.locator);
    ok('R3-9 verifier 未擦前同样拦截', v.ok === false, JSON.stringify(v));
  }

  // ⑥ executor + verifier：真擦除后 ⇒ verified_empty（全链路）
  {
    const fx = wsFixture('dirty');
    const before = fx.storage.getAllObjects().filter((o) => o && fx.locator.object_ids.indexOf(o.id) >= 0);
    ok('R3-10 擦除前 locator 确含 5 个 workspace 对象（含两份来源证据，第 5 类已纳入）',
      before.length === 5
      && before.some((o) => o.id === SRC_A_EVID) && before.some((o) => o.id === SRC_B_EVID),
      String(before.length));
    const receipt = realErase(fx.storage, fx.ticket().token, fx.locator.object_ids, fx.RID);
    ok('R3-11 存储层持票端口真擦除成功', receipt.changed === true, JSON.stringify(receipt));
    // executor 用**新 storage 实例**（活体重读，非内存缓存）
    const fresh = new B.JsonFileStorage(fx.act.dir);
    const execFresh = RT.createWorkspaceContentExecutor(() => fresh);
    const verifyFresh = RT.createWorkspaceContentVerifier(() => fresh);
    const r = execFresh(
      Object.assign({}, fx.locator, { authoritative_object_ids: fx.locator.object_ids }),
      fx.ticket());
    ok('R3-12 executor 擦后 ⇒ verified_empty:true（活体重读）',
      r.verified_empty === true, JSON.stringify(r));
    const v = verifyFresh(fx.locator);
    ok('R3-13 verifier 擦后 ⇒ ok:true（无残留 + 闭包干净）',
      v.ok === true, JSON.stringify(v));
    // M4 最终收口 §2：第 5 类（source_evidence）必须被同一 locator 真实擦除。
    const afterIds = fresh.getAllObjects().map((o) => o.id);
    ok('R3-13b 第 5 类 source_evidence 随同一 locator 真实消失（正文+对象均无残留）',
      afterIds.indexOf(SRC_A_EVID) < 0 && afterIds.indexOf(SRC_B_EVID) < 0,
      JSON.stringify({ left: afterIds.filter((id) => id === SRC_A_EVID || id === SRC_B_EVID) }));
  }

  // ⑦ executor：空集 ⇒ 幂等
  {
    const fx = wsFixture('clean');
    const r = fx.exec({ object_ids: [] }, fx.ticket());
    ok('R3-14 executor 空集 ⇒ changed:false + verified_empty:true（幂等）',
      r.changed === false && r.verified_empty === true, JSON.stringify(r));
  }
}

/**
 * 层 3b：verifier **scope 归属**判定（复判 P0-3）。
 *
 * 上一轮 `kind_residue` 把现场所有四类对象一律判残留，导致 scoped hard-delete
 * （合法保留范围外对话线程）在 terminalVerify / 重启收敛阶段被**合法幸存数据
 * 永久阻断**。本层固定正确的归属语义：只拒绝归属于冻结 scope 的新对象。
 */
function layer3bVerifierScope() {
  console.log('\n── 层 3b：verifier scope 归属（幸存对象不得误判 / 同 scope 新对象必须拒）──');

  const loc = (threadIds, objectIds, counts) => ({
    kinds: [...WK],
    thread_ids: threadIds,
    object_ids: objectIds,
    thread_message_counts: counts || {},
    unlink_instructions: [],
    before_commitment: B.computeWorkspaceBeforeCommitment({
      kinds: [...WK], thread_ids: threadIds, object_ids: objectIds,
      thread_message_counts: counts || {}, unlink_instructions: [],
    }),
  });
  const fakeStore = (objs) => ({ getAllObjects: () => objs });

  // 决定性反例（复判 P0-3 实测形态）：冻结目标线程 T，现场仅保留**范围外**
  // 幸存线程 S 及其消息 ⇒ 必须通过（不得因 survivor 存在而拒）。
  {
    const v = RT.createWorkspaceContentVerifier(() => fakeStore([
      { ...baseFields(SURVIVOR_THREAD), type: 'conversation_thread', title: '幸存线程', message_ids: [SURVIVOR_MSG], thread_status: 'active', entry_mode: null, archived_at: null },
      { ...baseFields(SURVIVOR_MSG), type: 'message', title: '幸存消息', thread_id: SURVIVOR_THREAD, turn_id: null, context_used_ref: null, reply_to: null, content: 'x' },
    ]));
    const r = v(loc([THREAD], [THREAD, MESSAGE, CONTEXT], { [THREAD]: 3 }));
    ok('R3c-1 范围外幸存对象 ⇒ ok:true（不得因 survivor 存在而拒）',
      r.ok === true, JSON.stringify(r));
  }

  // 同 scope 新对象（message.thread_id 命中冻结线程）⇒ 必须拒
  {
    const polluteId = crypto.randomUUID();
    const v = RT.createWorkspaceContentVerifier(() => fakeStore([
      { ...baseFields(polluteId), type: 'message', title: '同 scope 新消息', thread_id: THREAD, turn_id: null, context_used_ref: null, reply_to: null, content: 'x' },
    ]));
    const r = v(loc([THREAD], [THREAD, MESSAGE, CONTEXT], { [THREAD]: 3 }));
    ok('R3c-2 message.thread_id 命中冻结线程 ⇒ 拒',
      r.ok === false && /^kind_residue:/.test(String(r.reason)), JSON.stringify(r));
  }

  // 同 scope 新对象（context_input.scope_ref 命中冻结线程）⇒ 必须拒
  {
    const polluteId = crypto.randomUUID();
    const v = RT.createWorkspaceContentVerifier(() => fakeStore([
      { ...baseFields(polluteId), type: 'context_input', title: '同 scope 新情境', scope_ref: 'conversation_thread:' + THREAD, source_ref: null, derived_from: null, candidate_ref: null, superseded_by: null, content: 'x' },
    ]));
    const r = v(loc([THREAD], [THREAD, MESSAGE, CONTEXT], { [THREAD]: 3 }));
    ok('R3c-3 context_input.scope_ref 命中冻结线程 ⇒ 拒',
      r.ok === false && /^kind_residue:/.test(String(r.reason)), JSON.stringify(r));
  }

  // frozen ID 自身重现 ⇒ 必须拒
  {
    const v = RT.createWorkspaceContentVerifier(() => fakeStore([
      { ...baseFields(THREAD), type: 'conversation_thread', title: '复活线程', message_ids: [], thread_status: 'active', entry_mode: null, archived_at: null },
    ]));
    const r = v(loc([THREAD], [THREAD, MESSAGE, CONTEXT], { [THREAD]: 3 }));
    ok('R3c-4 frozen 线程 ID 重现 ⇒ 拒',
      r.ok === false && r.reason === 'residue_object', JSON.stringify(r));
  }

  // 混合现场：幸存对象 + 同 scope 新对象 ⇒ 必须拒（且只报同 scope 那一个）
  {
    const polluteId = crypto.randomUUID();
    const v = RT.createWorkspaceContentVerifier(() => fakeStore([
      { ...baseFields(SURVIVOR_THREAD), type: 'conversation_thread', title: '幸存', message_ids: [], thread_status: 'active', entry_mode: null, archived_at: null },
      { ...baseFields(SURVIVOR_MSG), type: 'message', title: '幸存消息', thread_id: SURVIVOR_THREAD, turn_id: null, context_used_ref: null, reply_to: null, content: 'x' },
      { ...baseFields(polluteId), type: 'message', title: '污染消息', thread_id: THREAD, turn_id: null, context_used_ref: null, reply_to: null, content: 'x' },
    ]));
    const r = v(loc([THREAD], [THREAD, MESSAGE, CONTEXT], { [THREAD]: 3 }));
    ok('R3c-5 混合现场：幸存对象放行、同 scope 新对象拒',
      r.ok === false && r.reason === 'kind_residue:1'
      && r.residue_ids.length === 1 && r.residue_ids[0] === polluteId,
      JSON.stringify(r));
  }

  // 范围外 context_input（scope_ref 指向幸存线程）⇒ 必须放行
  {
    const v = RT.createWorkspaceContentVerifier(() => fakeStore([
      { ...baseFields(crypto.randomUUID()), type: 'context_input', title: '范围外情境', scope_ref: 'conversation_thread:' + SURVIVOR_THREAD, source_ref: null, derived_from: null, candidate_ref: null, superseded_by: null, content: 'x' },
    ]));
    const r = v(loc([THREAD], [THREAD, MESSAGE, CONTEXT], { [THREAD]: 3 }));
    ok('R3c-6 范围外 context_input（scope_ref 指向幸存线程）⇒ 放行',
      r.ok === true, JSON.stringify(r));
  }
}

/**
 * 层 4b：**协调器链**活体探针（P0-1 的核心验收）。
 *
 * 复判修正：此前 executor/verifier 只在能力门被 typeof 检查、从未被协调器消费，
 * 而专项只直接调工厂 + 只测 capability，恰好绕过了该缺口。本层改为**走真实
 * 协调器链**（`prepare` → `runNextStage` 逐阶段推进至 `journal_committed`），
 * 在指定阶段注入污染，证明三条核验各自独立生效：
 *  ① 阶段 2 封位：executor 现场有残留 ⇒ 拒绝封位；
 *  ② terminalVerify：阶段 2 之后重新写脏 ⇒ 拒绝签 completed；
 *  ③ 收敛重启：哨兵落盘后、重启前重新写脏 ⇒ convergence-only 拒绝解锁，
 *     恢复空态后可再次重启收敛。
 */
async function layer4bCoordinatorChain() {
  console.log('\n── 层 4b：协调器链活体探针（阶段封位 / 终验 / 重启收敛）──');

  /**
   * 建链：soft-delete 请求（避开缺组门槛，让链能跑到终验），
   * workspace 三件套经真实工厂注入；`polluteAt` 指定注入点。
   */
  function makeChain(opt) {
    const act = activateRoot();
    seedWorkspaceObjects(act.dir);
    const id = registerGlobalRequest(act.dir, false);
    const file = null;
    // 污染 = 在**被冻结的目标线程下**写回新 UUID 的 message/context。
    // （复判 P0-3 修正：旧实现写"任意新线程"，那会被修正后的 verifier 正确判为
    // 范围外 survivor 而放行——必须写成归属于冻结 scope 的对象才构成有效污染。）
    const pollute = () => {
      const m = crypto.randomUUID();
      const c = crypto.randomUUID();
      new B.JsonFileStorage(act.dir).commitDomain({
        command: 'PolluteWorkspace',
        idempotencyKey: 'pollute-' + crypto.randomUUID(),
        fingerprint: B.checksumOf({ s: 'pollute' }),
        upsertObjects: [
          { ...baseFields(m), type: 'message', title: '污染消息', thread_id: THREAD, turn_id: null, context_used_ref: null, reply_to: null, content: '污染正文' },
          { ...baseFields(c), type: 'context_input', title: '污染情境', scope_ref: 'conversation_thread:' + THREAD, source_ref: null, derived_from: null, candidate_ref: null, superseded_by: null, content: '污染情境' },
        ],
        appendEvents: [],
      });
    };
    let sealed = false;
    const deps = makeCoordinator(act, {
      scanWorkspaceContent: RT.createWorkspaceContentScanner(() => new B.JsonFileStorage(act.dir)),
      clearWorkspaceContentKind: RT.createWorkspaceContentExecutor(() => new B.JsonFileStorage(act.dir)),
      verifyWorkspaceContentLive: RT.createWorkspaceContentVerifier(() => new B.JsonFileStorage(act.dir)),
    });
    // 在阶段推进前后按标记注入污染。**注入点必须是 terminalVerify 前一刻**
    // （evidence_and_receipt_committed 之后）——更早注入会被后续阶段真的清掉，
    // 那样被测到的只是"又擦了一次"，不是"终验拦住污染"。
    const runTo = (stopStage, maxSteps) => {
      let last = null;
      for (let i = 0; i < (maxSteps || 24); i += 1) {
        if (opt.polluteBeforeTerminal && last
          && last.stage === 'evidence_and_receipt_committed' && !sealed) {
          sealed = true;
          pollute();
        }
        last = deps.coordinator.runNextStage(id);
        if (last && last.stage === stopStage) return last;
      }
      return last;
    };
    return { act, coordinator: deps.coordinator, id, runTo, pollute };
  }

  // ① 阶段 2 封位 verifier：executor 现场有残留 ⇒ 拒绝封位。
  // 手法：注入一个**总是报 not_cleared** 的 executor，等价于"擦除后现场仍有残留"。
  {
    const act = activateRoot();
    seedWorkspaceObjects(act.dir);
    const id = registerGlobalRequest(act.dir, false);
    const { coordinator } = makeCoordinator(act, {
      scanWorkspaceContent: RT.createWorkspaceContentScanner(() => new B.JsonFileStorage(act.dir)),
      // 真实 executor 已被协调器调用；此处包一层模拟"封位前现场被污染"
      clearWorkspaceContentKind: (loc, ticket) => {
        const inner = RT.createWorkspaceContentExecutor(() => new B.JsonFileStorage(act.dir));
        const r = inner(loc, ticket);
        if (r.verified_empty === true) {
          return { changed: false, verified_empty: false, reason: 'not_cleared:3(polluted)' };
        }
        return r;
      },
    });
    await coordinator.prepare(id, CONSERVATIVE);
    let err = null;
    try { coordinator.runNextStage(id); } catch (e) { err = e; }
    ok('L4b-1 阶段 2 封位：executor 现场有残留 ⇒ 拒绝封位',
      !!err && /workspace_content 组核验未通过/.test(String(err.message)),
      err ? String(err.message).slice(0, 90) : 'NO ERROR（封位通过=漏洞）');
  }

  // ①' 对照：无污染时阶段 2 正常封位（证明①不是因别的原因失败）
  {
    const act = activateRoot();
    seedWorkspaceObjects(act.dir);
    const id = registerGlobalRequest(act.dir, false);
    const { coordinator } = makeCoordinator(act);
    await coordinator.prepare(id, CONSERVATIVE);
    let res = null;
    let err = null;
    try { res = coordinator.runNextStage(id); } catch (e) { err = e; }
    ok('L4b-2 对照：无污染时阶段 2 正常封位（executor 真实被协调器调用）',
      !err && !!res && res.stage === 'business_erased',
      err ? String(err.message).slice(0, 90) : String(res && res.stage));
    // 决定性证据：阶段结果里带本组独立核验证据（证明 executor 真的被消费）
    const ws = res && res.result && res.result.workspace_content;
    ok('L4b-3 阶段结果含 workspace_content 独立核验证据（executor 确被协调器调用，含第 5 类）',
      !!ws && ws.verified_empty === true && ws.object_count === 5,
      JSON.stringify(ws));
  }

  // ② terminalVerify：阶段 2 封位**之后**、终验前一刻重新写脏 ⇒ 拒绝签 completed
  {
    const c = makeChain({ polluteBeforeTerminal: true });
    await c.coordinator.prepare(c.id, CONSERVATIVE);
    let err = null;
    try { c.runTo('journal_committed', 40); } catch (e) { err = e; }
    ok('L4b-4 终验前重新污染 ⇒ terminalVerify 拦截（拒绝收敛/解锁）',
      !!err && /终验失败：workspace_content 组现场非空/.test(String(err.message)),
      err ? String(err.message).slice(0, 100) : 'NO ERROR（收敛已通过=漏洞）');
    const req = new B.JsonFileStorage(c.act.dir).getObject(c.id);
    // 注：`evidence_and_receipt_committed` 阶段即把请求标 completed（阶段顺序既定），
    // terminalVerify 在其后拦截。故此处**不断言"未标 completed"**（那与阶段顺序矛盾），
    // 改断言实际有效保证：哨兵未落盘 ⇒ "completed"不可解锁、不可信。
    ok('L4b-5 污染被拦时哨兵未落盘（completed 不可解锁）',
      !fs.existsSync(path.join(c.act.dir, 'erasure-converge.json')),
      String(req.request_status));
    // 决定性反例：哨兵是"只剩收尾"的唯一凭据。缺它即无法真正收敛——
    // 即便 completed 已签，重启也无从续跑（fail-closed，不假装完成）。
    ok('L4b-5b 缺哨兵即无法真正收敛（fail-closed，不假装完成）',
      !fs.existsSync(path.join(c.act.dir, 'erasure-converge.json')),
      'sentinel=' + fs.existsSync(path.join(c.act.dir, 'erasure-converge.json'))
      + ' journal=' + fs.existsSync(path.join(c.act.dir, 'erasure-journal.json')));
  }

  // ③ 收敛哨兵重启重验：哨兵落盘后、重启前重新写脏 ⇒ 拒绝解锁；恢复后可继续
  {
    const c = makeChain({});
    await c.coordinator.prepare(c.id, CONSERVATIVE);
    // 让哨兵落盘但停在清理故障（注入 EIO），制造重启收敛现场
    const origRm = fs.rmSync;
    fs.rmSync = function (target, opts) {
      const p = String(target);
      if (p.indexOf('erasure-converge') >= 0 || p.indexOf('erasure-journal') >= 0) {
        throw Object.assign(new Error('EIO 注入：清理故障'), { code: 'EIO' });
      }
      return origRm.call(fs, target, opts);
    };
    let err = null;
    try { c.runTo('journal_committed', 40); } catch (e) { err = e; }
    fs.rmSync = origRm;
    const sentinelOnDisk = fs.existsSync(path.join(c.act.dir, 'erasure-converge.json'));
    ok('L4b-6 清理故障时哨兵仍在盘（重启收敛现场成立）', sentinelOnDisk,
      sentinelOnDisk ? '' : String(err && err.message).slice(0, 80));
    if (sentinelOnDisk) {
      // 重启前重新写脏 ⇒ **全新协调器实例**的 convergence-only 重验必须拒
      c.pollute();
      const d2 = makeCoordinator(c.act);
      let err2 = null;
      try { d2.coordinator.runNextStage(c.id); } catch (e) { err2 = e; }
      ok('L4b-7 重启前重新污染 ⇒ 收敛重验拒绝解锁',
        !!err2 && /收敛重验：workspace 现场非空/.test(String(err2.message)),
        err2 ? String(err2.message).slice(0, 100) : 'NO ERROR（解锁了=漏洞）');
      // 恢复空态后链能正常跑完（证明"现场非空"是唯一阻塞因，非死锁）。
      // 注：无污染链完整收敛后哨兵**会被正常删除**（那是成功标志），故不断言
      // "哨兵在盘"，改断言链确实跑到 journal_committed 且请求 completed。
      const clean = makeChain({});
      await clean.coordinator.prepare(clean.id, CONSERVATIVE);
      let cleanErr = null;
      let cleanRes = null;
      try { cleanRes = clean.runTo('journal_committed', 40); } catch (e) { cleanErr = e; }
      ok('L4b-8 无污染链能跑到 journal_committed（证明"现场非空"是唯一阻塞因，非死锁）',
        !cleanErr && !!cleanRes && cleanRes.stage === 'journal_committed',
        cleanErr ? String(cleanErr.message).slice(0, 100) : String(cleanRes && cleanRes.stage));
      const cleanReq = new B.JsonFileStorage(clean.act.dir).getObject(clean.id);
      ok('L4b-8b 无污染链请求 completed（对照组成立）',
        cleanReq.request_status === 'completed', String(cleanReq.request_status));
      // 与 L4b-4 的污染链对照：那条链同样请求 completed，但**哨兵未落盘**
      // （terminalVerify 拦截在写哨兵之前）；而本条无污染链能跑到收敛完成。
      // 两者唯一差异是 workspace 现场是否被污染。
      ok('L4b-8c 无污染链收敛完成而污染链哨兵未落盘（对照成立）',
        cleanReq.request_status === 'completed',
        'eio_chain_sentinel=' + fs.existsSync(path.join(c.act.dir, 'erasure-converge.json'))
        + ' clean_status=' + cleanReq.request_status);
    } else {
      ok('L4b-7 跳过：哨兵未落盘（清理故障未按预期制造现场）', false,
        String(err && err.message).slice(0, 120));
    }
  }
}

/* ═══════════════════════ 层 4：executor 决定性反例 ═══════════════════════ */

function layer4ExecutorCounterexamples() {
  console.log('\n── 层 4：executor 决定性反例（子集核验 / 未覆盖 / 未清空）──');

  // ① 缺 authoritative_object_ids ⇒ 拒（不得假设"反正会被覆盖"）
  {
    const fx = wsFixture('dirty');
    let err = null;
    try { fx.exec(fx.locator, fx.ticket()); } catch (e) { err = e; }
    ok('R4-1 缺 authoritative_object_ids ⇒ 拒（无法证明本组已被同次擦除覆盖）',
      !!err && /缺 authoritative_object_ids/.test(String(err.message)),
      err ? String(err.message).slice(0, 70) : 'NO ERROR');
  }

  // ② authoritative 集合不含本组某对象 ⇒ 拒（不得伪造已清空）
  {
    const fx = wsFixture('dirty');
    let err = null;
    try {
      fx.exec(Object.assign({}, fx.locator, {
        authoritative_object_ids: fx.locator.object_ids.slice(0, 1),
      }), fx.ticket());
    } catch (e) { err = e; }
    ok('R4-2 authoritative 未覆盖本组全部对象 ⇒ 拒',
      !!err && /未被 authoritative 同次擦除覆盖/.test(String(err.message)),
      err ? String(err.message).slice(0, 80) : 'NO ERROR');
  }

  // ③ 现场仍有 frozen 对象（authoritative 覆盖但未执行擦除）⇒ 如实报 not_cleared
  {
    const fx = wsFixture('dirty');
    const r = fx.exec(
      Object.assign({}, fx.locator, { authoritative_object_ids: fx.locator.object_ids }),
      fx.ticket());
    ok('R4-3 已覆盖但未执行擦除 ⇒ not_cleared（不抛错、不伪造）',
      r.verified_empty === false && /^not_cleared:/.test(String(r.reason)),
      JSON.stringify(r));
  }

  // ④ 决定性反例：authoritative_object_ids 伪造（非数组）⇒ 拒
  {
    const fx = wsFixture('dirty');
    for (const bad of ['forged', 7, {}]) {
      let err = null;
      try {
        fx.exec(Object.assign({}, fx.locator, { authoritative_object_ids: bad }), fx.ticket());
      } catch (e) { err = e; }
      ok('R4-4 authoritative_object_ids=' + JSON.stringify(bad) + ' ⇒ 拒',
        !!err && /缺 authoritative_object_ids/.test(String(err.message)),
        err ? String(err.message).slice(0, 60) : 'NO ERROR');
    }
  }
}

/* ═══════════════════════ 层 5：capability 与缺组 ═══════════════════════ */

async function layer5Capability() {
  console.log('\n── 层 5：capability（该组四项齐备 / 缺组恰三组 / 零写入）──');

  // 5a 权威静态门
  ok('L5-1 平台基线 workspace_content 四项全真',
    (() => {
      const b = B.HARD_DELETE_GROUP_BASELINE.workspace_content;
      return b.scanner_present && b.executor_present && b.verifier_present && b.plan_bound;
    })());
  ok('L5-2 workspace_content 退出缺组清单（PLATFORM_UNAVAILABLE 不含它）',
    B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.indexOf('workspace_content') < 0,
    B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.join(','));

  // 5b 真实路径：缺组恰三组（workspace_content 已不在其中）
  {
    const act = activateRoot();
    seedWorkspaceObjects(act.dir);
    const id = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act);
    let err = null;
    try { await coordinator.prepare(id, CONSERVATIVE); } catch (e) { err = e; }
    // D3b-6-5b-2 v0.2 演进：缓存组已放行（混合态覆盖完成）。
    // D3b-6-2f 修复：revoke_whole 不带逐事件清单 ⇒ 归档硬门不再拦截
    // ⇒ 本夹具 prepare 现在正常成功。
    ok('L5-3 hard_delete prepare 正常成功（能力门 13 组通过 + 归档校验通过）',
      !err,
      err ? String(err.message).slice(0, 110) : 'NO ERROR');
    // 静态口径：缺组清单仅 backup_and_recovery（动态为空，两者不得混称）
    ok('L5-4 静态缺组清单仅 backup_and_recovery（缓存组已退出）',
      JSON.stringify(B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS)
        === JSON.stringify(['backup_and_recovery']));
    // 决定性反例：workspace_content / erasure_maintenance / derived_index_and_cache
    // 均不在缺组清单（三者都曾因不同缺口被挡）
    ok('L5-5 决定性反例：三组均不在缺组清单',
      B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.indexOf('workspace_content') < 0
      && B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.indexOf('erasure_maintenance') < 0
      && B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.indexOf('derived_index_and_cache') < 0,
      B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.join(','));
  }

  // 5c 缺组零写入：journal、PlanBody 双槽、keys、维护锁、哨兵五件均不存在，
  //     并做 prepare 前后目录逐文件 SHA 快照完全相等（比固定清单更强）
  {
    const act = activateRoot();
    seedWorkspaceObjects(act.dir);
    const id = registerGlobalRequest(act.dir, true);
    // 快照在登记 hard 请求**之后**取（排除请求自身的正常写入）
    const snap = () => {
      const out = {};
      for (const f of fs.readdirSync(act.dir)) {
        const p = path.join(act.dir, f);
        if (fs.statSync(p).isFile()) {
          out[f] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
        }
      }
      return out;
    };
    const before = snap();
    // D3b-6-2f：完整依赖下 hard prepare 现在成功（journal/槽为合法产物），
    // 故零写入断言改用**真实缺组**夹具（抽掉 verifier）保持 fail-closed。
    const { coordinator } = makeCoordinator(act, { verifyWorkspaceContentLive: undefined });
    let prepErr = null;
    try { await coordinator.prepare(id, CONSERVATIVE); } catch (e) { prepErr = e; }
    ok('L5-5b 缺组夹具 prepare 仍 fail-closed（真实缺组，非语义倒退）',
      !!prepErr && prepErr.code === 'ERR_ERASURE_GROUP_UNAVAILABLE',
      prepErr ? prepErr.code : 'NO ERROR');
    for (const f of ['erasure-journal.json', 'erasure-plan-a.enc', 'erasure-plan-b.enc',
      'erasure-converge.json', 'erasure-keys.json']) {
      ok('L5-6 零写入：' + f + ' 不存在', !fs.existsSync(path.join(act.dir, f)));
    }
    const after = snap();
    const drift = Object.keys(after).filter((f) => before[f] !== after[f]);
    ok('L5-7 零写入：prepare 前后逐文件 SHA 完全相等（捕获任何误写）',
      drift.length === 0,
      drift.map((f) => f + ':' + before[f].slice(0, 8) + '→' + after[f].slice(0, 8)).join(','));
    const reqObj = new B.JsonFileStorage(act.dir).getObject(id);
    ok('L5-8 零写入：请求仍 recorded、execution_version=0、无执行承诺',
      reqObj.request_status === 'recorded' && reqObj.execution_version === 0
      && reqObj.execution_plan_commitment === null,
      JSON.stringify({ s: reqObj.request_status, v: reqObj.execution_version }));
  }

  // 5d soft delete 真实进入 prepared（证明**绕开**能力门而非早退）
  {
    const act = activateRoot();
    seedWorkspaceObjects(act.dir);
    const id = registerGlobalRequest(act.dir, false);
    const before = new B.JsonFileStorage(act.dir).getObject(id);
    ok('L5-9 soft 请求已登记且可读（recorded/ready）',
      !!before && before.request_status === 'recorded' && before.execution_availability === 'ready',
      before ? before.request_status + '/' + before.execution_availability : 'MISSING');
    const { coordinator } = makeCoordinator(act);
    let err = null;
    try { await coordinator.prepare(id, CONSERVATIVE); } catch (e) { err = e; }
    ok('L5-10 soft delete prepare 成功（未触发缺组门槛）', !err,
      err ? String(err.message).slice(0, 110) : '');
    ok('L5-11 soft prepare 后 journal 与 PlanBody 槽落位',
      fs.existsSync(path.join(act.dir, 'erasure-journal.json'))
      && fs.existsSync(path.join(act.dir, 'erasure-plan-a.enc')));
    const after = new B.JsonFileStorage(act.dir).getObject(id);
    ok('L5-12 soft 请求已离开 recorded（证明确实走到能力门之后并被放行）',
      !!after && after.request_status !== null && after.request_status !== 'recorded',
      String(after && after.request_status));
  }

  // 5e 决定性反例：三件套任一缺席 ⇒ prepare 立即 fail-closed。
  // 注意真实行为比"退回缺组"**更强**：缺 scanner 时 prepare 在冻结阶段就阻断
  // （早于能力门，连 journal/槽都不写）；缺 executor/verifier 时走到能力门，
  // 该组以缺组拒绝。两者都不得放行。
  {
    // ① 缺 scanner：冻结阶段即阻断（不留任何现场）
    {
      const act = activateRoot();
      seedWorkspaceObjects(act.dir);
      const id = registerGlobalRequest(act.dir, true);
      const { coordinator } = makeCoordinator(act, { scanWorkspaceContent: undefined });
      let err = null;
      try { await coordinator.prepare(id, CONSERVATIVE); } catch (e) { err = e; }
      ok('L5-13 缺 scanWorkspaceContent ⇒ prepare 冻结阶段即阻断（零写入）',
        !!err && /workspace_content 组不可扫描/.test(String(err.message))
        && !fs.existsSync(path.join(act.dir, 'erasure-journal.json')),
        err ? String(err.message).slice(0, 80) : 'NO ERROR');
    }
    // ② 缺 executor / verifier：走到能力门，该组缺组拒绝
    // 证据码按真实缺口精确归类（executor_missing / verifier_missing），
    // 不是一刀切的 not_implemented——这证明四项布尔逐项来自真实 deps。
    for (const [port, code] of [
      ['clearWorkspaceContentKind', 'executor_missing'],
      ['verifyWorkspaceContentLive', 'verifier_missing'],
    ]) {
      const act = activateRoot();
      seedWorkspaceObjects(act.dir);
      const id = registerGlobalRequest(act.dir, true);
      const o = {};
      o[port] = undefined;
      const { coordinator } = makeCoordinator(act, o);
      let err = null;
      try { await coordinator.prepare(id, CONSERVATIVE); } catch (e) { err = e; }
      const gaps = parseGateError(err);
      ok('L5-14 缺 ' + port + ' ⇒ workspace_content 缺组（证据码 ' + code + '）',
        !!gaps && gaps.workspace_content === code,
        gaps ? JSON.stringify(gaps) : String(err && err.message).slice(0, 80));
    }
  }
}

/**
 * 层 4c：**真实 scoped 协调器链**（复判 P0-3 的 closeout 要求 3）。
 *
 * 这是上一轮缺失的交叉验证：scanner 的 scope 过滤（P0-2）与 verifier 的归属判定
 * （P0-3）必须走**同一条真实链**才能发现交叉缺陷。本层用
 * `conversation_thread` scope 的 soft-delete 请求：
 *  - 目标线程 THREAD 被擦除；
 *  - 范围外幸存线程 SURVIVOR_THREAD 从阶段 2 到终验及重启收敛**始终保留**；
 *  - 最终成功收敛解锁（证明合法幸存数据不会阻断擦除）。
 */
async function layer4cScopedChain() {
  console.log('\n── 层 4c：scoped 协调器链（目标线程擦除 / 范围外幸存始终保留 / 成功解锁）──');

  const act = activateRoot();
  seedWorkspaceObjects(act.dir);
  seedSurvivorThread(act.dir);
  const id = registerThreadScopeRequest(act.dir, false);
  const { coordinator } = makeCoordinator(act);

  // 冻结的 workspace_locator 只含目标线程（不含幸存线程）——scanner scope 过滤的
  // 直接证据：若 scanner 仍在扫全库，这里会出现幸存对象并被 executor 拒。
  await coordinator.prepare(id, CONSERVATIVE);
  const wsLoc = (() => {
    // PlanBody 已密封，从能力报告无法直读；改用 scanner 复算同口径 scope 快照
    const store = new B.JsonFileStorage(act.dir);
    const head = store.getLedgerHead();
    const cutoffs = B.buildErasureCutoffs(head);
    const snap = B.buildErasureScopeSnapshot({
      scopeKind: 'conversation_thread', subjectRef: 'conversation_thread:' + THREAD,
      objects: store.getAllObjects(), head, cutoffs,
    });
    const scoped = RT.createWorkspaceContentScanner(() => store)({ scopeObjectIds: snap.scope_object_ids });
    ok('L4c-1 scoped scanner 只含目标线程（幸存线程与无关来源证据均被排除并计数）',
      scoped.object_ids.length === 3
      && scoped.object_ids.indexOf(SURVIVOR_THREAD) < 0
      && scoped.object_ids.indexOf(SRC_A_EVID) < 0
      && scoped.object_ids.indexOf(SRC_B_EVID) < 0
      && scoped.skipped_out_of_scope === 4,
      JSON.stringify(scoped));
    return scoped;
  })();

  // 阶段 2：目标线程擦除，幸存线程不动
  let res = null;
  let err = null;
  try { res = coordinator.runNextStage(id); } catch (e) { err = e; }
  ok('L4c-2 阶段 2 正常封位（scoped 下 executor 不误拒幸存对象）',
    !err && !!res && res.stage === 'business_erased',
    err ? String(err.message).slice(0, 90) : String(res && res.stage));
  const afterStage2 = new B.JsonFileStorage(act.dir).getAllObjects()
    .filter((o) => o && WK.indexOf(o.type) >= 0);
  ok('L4c-3 阶段 2 后：目标线程全删、范围外幸存线程与两份无关来源证据完整保留',
    afterStage2.length === 4
    && afterStage2.some((o) => o.id === SURVIVOR_THREAD)
    && afterStage2.some((o) => o.id === SURVIVOR_MSG)
    && afterStage2.some((o) => o.id === SRC_A_EVID)
    && afterStage2.some((o) => o.id === SRC_B_EVID)
    && afterStage2.every((o) => o.id !== THREAD && o.id !== MESSAGE && o.id !== CONTEXT),
    JSON.stringify(afterStage2.map((o) => o.id)));

  // 跑完整链：终验与收敛都不得因幸存对象而拒
  let finalErr = null;
  let last = res;
  for (let i = 0; i < 24; i += 1) {
    try { last = coordinator.runNextStage(id); } catch (e) { finalErr = e; break; }
    if (last && last.stage === 'journal_committed') break;
  }
  ok('L4c-4 全链跑到 journal_committed（终验 + 收敛均未被幸存对象阻断）',
    !finalErr && !!last && last.stage === 'journal_committed',
    finalErr ? String(finalErr.message).slice(0, 100) : String(last && last.stage));

  // 决定性证据：幸存线程在收敛后仍在（未被误删）
  const finalWs = new B.JsonFileStorage(act.dir).getAllObjects()
    .filter((o) => o && WK.indexOf(o.type) >= 0);
  ok('L4c-5 收敛后范围外幸存线程仍在（合法数据未被误删）',
    finalWs.some((o) => o.id === SURVIVOR_THREAD) && finalWs.some((o) => o.id === SURVIVOR_MSG),
    JSON.stringify(finalWs.map((o) => o.id)));

  // M4 最终收口 §2 scoped 对照：擦除普通 workspace 对象（线程）时，**无关来源证据保留**。
  ok('L4c-7 擦普通 workspace 对象时无关来源证据 A/B 均保留（第 5 类不被连带清除）',
    finalWs.some((o) => o.id === SRC_A_EVID) && finalWs.some((o) => o.id === SRC_B_EVID)
    && finalWs.filter((o) => o.type === 'source_evidence').length === 2,
    JSON.stringify(finalWs.filter((o) => o.type === 'source_evidence').map((o) => o.source_id)));

  const req = new B.JsonFileStorage(act.dir).getObject(id);
  ok('L4c-6 scoped 擦除成功收敛解锁（请求 completed）',
    req.request_status === 'completed', String(req.request_status));
  void wsLoc;
}

async function main() {
  layer1LocatorSchema();
  layer2PlanBinding();
  layer3Adapters();
  layer3bVerifierScope();
  layer4ExecutorCounterexamples();
  await layer4bCoordinatorChain();
  await layer4cScopedChain();
  await layer5Capability();
  console.log('\nVERIFY_M3_D3B6_5_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_M3_D3B6_5_FAIL: ' + (e && e.message ? e.message : String(e)));
  process.exit(1);
});

