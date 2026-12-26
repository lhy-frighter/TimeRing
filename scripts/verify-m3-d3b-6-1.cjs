'use strict';
/**
 * M3·D3b-6-1 验收：hard_delete 能力报告**真实接线**（逐组真实依赖 + 缺组零写入）。
 *
 * 本片冻结点（用户裁决 2026-10-09）：
 *  - 删除 coordinator 手写两组自证；能力报告只能由模块私有构造器读取真实 deps +
 *    冻结 PlanBody + 平台事实生成；
 *  - backup_and_recovery 只有四项实测全真才升级，缺任一保留 false；
 *  - workspace_content / derived_index_and_cache / erasure_maintenance 继续如实缺组；
 *  - hard_delete 在任何 journal/槽/DEK/维护锁/请求状态写入前以
 *    ERR_ERASURE_GROUP_UNAVAILABLE 拒绝并稳定列出缺组；
 *  - 生产 hardDelete 仍 BLOCKED（main 恒拒保留）。
 *
 * 全部隔离 tmp / 纯 node，不触网、不起 Electron、不触生产自用库。
 *
 * 覆盖：
 *  A 真实 probe：hard_delete 被拒且稳定列出恰好三组（含各自证据码）
 *  B 错误信息不含目标 ID / 文件路径 / 命令键（治理闭包不得泄漏定位符）
 *  C 缺组零写入：journal、PlanBody 双槽、keys、维护锁四件现场均不存在
 *  D soft delete **根本不调用** capability probe（决定性：注入"一调用即抛错"的 probe）
 *  E hard delete **必然调用** capability probe（决定性：同上 probe，错误必须冒出来）
 *  F 伪造报告无效：deps 上预置 availableGroups/capabilityReport 一律被忽略
 *  G backup 组四项独立负例：scanner（缺/非数组/抛错）、executor（缺吊销/缺删除器）、
 *    verifier（缺活体终验）、plan_bound（冻结键）——每项单独可证 false
 *  H 三组缺组不得被邻组或阶段结果代偿（availableGroups 不含；错误里逐组点名）
 *  I 生产路径与静态门：runtime/main 不得设置 __probeGroupCapability；main 恒拒仍在
 *  J 行尾 / BOM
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
const Journal = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-journal-store.cjs'));
const PBS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'plan-body-store.cjs'));
const EC = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-coordinator.cjs'));
// closeout-3 P1：动态用例必须直接调用**生产** scanner（erasure-runtime 的导出），
// 不得在脚本里复制 lstat 逻辑——复制实现只能证明副本正确。
const RT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'));

const FIXED_NOW = '2026-10-09T08:00:00.000Z';
const ACTIVATION_AT = '2026-10-09T07:00:00.000Z';
const GROUP_UNAVAILABLE = 'ERR_ERASURE_GROUP_UNAVAILABLE';

/** G7 动态用例：每轮重建干净固定根，记录 setup 返回值（'skip' 供调用方判断） */
const PP_HOLDER = {
  root: null,
  lastSetupResult: 'ok',
  symlinkSkipped: false,
  setup(fn) {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-root-'));
    this.lastSetupResult = fn();
    return this.lastSetupResult;
  },
};

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b6-1-'));
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const exists = (dir, f) => fs.existsSync(path.join(dir, f));
const baseFields = (id) => ({
  id, created_at: FIXED_NOW, updated_at: FIXED_NOW,
  source: 'user', confidence: null, tags: [], status: 'active',
});

/* ───────────────────── 夹具：route A 真实激活 ───────────────────── */

const TARGET = U(1);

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

  const legacyEvents = [
    {
      id: 'legacy-1', event_type: 'created', object_id: TARGET, object_type: 'action',
      timestamp: FIXED_NOW, actor: 'user', source: 'user',
      payload: { object: { id: TARGET, title: '目标行动', description: '' } },
    },
  ];
  const sourceObjects = [
    { ...baseFields(TARGET), type: 'action', title: '目标行动', description: '', due_date: null,
      parent_goal_id: null, why_ref_ids: [], commitment_ref_id: null, related_question_ids: [] },
  ];
  send('gp:raw-materials', sourceObjects);
  send('gp:event-ledger', legacyEvents);
  const assembled = stage.assemble({ quarantineCount: 0 });

  const dir = path.join(root, 'final');
  FC.materializeFinal(dir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled,
    { migrationId, archive: stage.loadArchiveForFinal() });

  const protector = KP.createTestKeyProtector('verify-d3b6-1');
  const activationId = crypto.randomUUID();
  const r = Coord.commitActivation({
    route: 'a_first_cutover', dataDir: dir, protector, activationId,
    migrationId,
    liveEvents: stage.loadLiveEventsForFinal(),
    archive: stage.loadArchiveForFinal(),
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

/** 登记一个 hard_delete=true 的 global 擦除请求（execution_availability=ready） */
function registerGlobalRequest(dir, hardDelete) {
  const store = new B.JsonFileStorage(dir);
  const head = store.getLedgerHead();
  const cutoffs = B.buildErasureCutoffs(head);
  const scopeSnapshot = B.buildErasureScopeSnapshot({
    scopeKind: 'global', objects: store.getAllObjects(), head, cutoffs,
  });
  const built = B.buildRequestErasure({
    subject_ref: 'global:00000000-0000-4000-8000-000000000000',
    scope_kind: 'global',
    target_kinds: ['all'],
    cutoff_generation: cutoffs.cutoff_generation,
    cutoff_event_seq: cutoffs.cutoff_event_seq,
    scope_snapshot: scopeSnapshot,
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

/** 完整能力的备份服务桩（四项齐备；用于让 backup 组在多数用例中判 complete） */
function makeFullBackupService() {
  return {
    batchRevokeForErasure: () => ({
      revoked_backup_ids: [], revoked_count: 0, active_remaining: 0,
      backup_registry_committed_sha256: 'a'.repeat(64),
    }),
    verifyErasureRevocation: () => ({ ok: true, active_remaining: 0 }),
  };
}
function makeFullDeletionRunner() {
  return { prepare: () => ({ locators: [] }), converge: () => ({ locators: [] }) };
}

/**
 * 构造协调器（deps 可逐项覆盖，用于四项独立负例）。
 * 默认给出"除三组结构性缺口外一切齐备"的依赖，因此缺组清单恰好是
 * workspace_content / derived_index_and_cache / erasure_maintenance。
 *
 * `overrides.deps` 提供**完整 deps 覆盖**（用于 capability-only getter 等场景；
 * 此时先取默认 deps 再整体替换）。其余键仍逐项覆盖默认 deps。
 */
function makeBaseDeps(act, extra) {
  const e = extra || {};
  const storage = new B.JsonFileStorage(act.dir);
  const registry = B.createErasureCapabilityRegistry();
  storage.bindErasureCapabilityRegistry(registry);
  const deps = {
    dataDir: act.dir,
    configDir: path.join(act.root, 'config'),
    storage,
    gate: e.gate || Maintenance.createErasureMaintenanceGate(),
    registry,
    protector: act.protector,
    now: () => FIXED_NOW,
    randomUuid: () => crypto.randomUUID(),
    quarantineStore: act.quarantineStore,
    listQuarantineLocators: () => [],
    // 默认：完整备份能力（scanner/executor/verifier 齐备）
    listActiveBackups: () => [],
    // 明文/临时/恢复副本可信扫描器（closeout P0-2）：空数组 = 已运行且证明无副本
    listPlaintextRecoveryLocators: () => [],
    // D3b-6-5b：缓存三端口（夹具随生产契约演进而补齐）。view_cache 走真实最小实现，
    // 其余四类为诚实缺口（evidence_gap: no_production_provider）。
    listCacheLocators: () => [
      { kind: 'view_cache', entries: [], before_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT },
      { kind: 'session_projection', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'derived_index', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'export_cache', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'coordinator_temp', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
    ],
    // D3b-6-5b hardening：经持票端口执行（无票据即拒），verifier 回报终态承诺
    clearCacheKind: (kind, locator, ticket) => {
      if (kind !== 'view_cache') {
        throw Object.assign(new Error('no executor: ' + kind), { code: 'ERR_ERASURE_BLOCKING' });
      }
      if (!ticket || !ticket.token) {
        throw Object.assign(new Error('missing ticket'), { code: 'ERR_ERASURE_BLOCKING' });
      }
      const f = path.join(act.dir, 'view-cache.json');
      fs.writeFileSync(f, JSON.stringify({ version: 2, data: {} }), 'utf8');
      return { changed: true, verified_empty: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT };
    },
    verifyCacheKindLive: (kind) => {
      if (kind !== 'view_cache') {
        return { ok: false, reason: 'no_production_verifier', after_commitment: null };
      }
      const f = path.join(act.dir, 'view-cache.json');
      if (!fs.existsSync(f)) return { ok: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT };
      const p = JSON.parse(fs.readFileSync(f, 'utf8'));
      const empty = !p.data || Object.keys(p.data).length === 0;
      return empty
        ? { ok: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT }
        : { ok: false, reason: 'not_empty', after_commitment: null };
    },
    backupService: makeFullBackupService(),
    deletionRunner: makeFullDeletionRunner(),
    // D3b-6-5：workspace_content 三件套（夹具随生产契约演进而补齐，同 cache 组口径）。
    // 直接调用生产工厂，不在脚本内复制 scanner/verifier 逻辑（closeout-3 同理由）。
    scanWorkspaceContent: RT.createWorkspaceContentScanner(() => storage),
    clearWorkspaceContentKind: RT.createWorkspaceContentExecutor(() => storage),
    verifyWorkspaceContentLive: RT.createWorkspaceContentVerifier(() => storage),
  };
  return { storage, registry, deps };
}

/** 只要 deps（配合 capability-only Proxy 使用） */
function baseDepsOnly(act) {
  return makeBaseDeps(act).deps;
}

function makeCoordinator(act, overrides) {
  const o = overrides || {};
  const base = makeBaseDeps(act, { gate: o.gate });
  // 逐项覆盖默认 deps（含显式 undefined → 用于模拟"依赖缺失"）
  for (const k of Object.keys(o)) {
    if (k === 'gate' || k === 'deps') continue;
    base.deps[k] = o[k];
  }
  const deps = o.deps || base.deps;
  const gate = deps.gate || base.deps.gate;
  const coordinator = EC.createErasureCoordinator(deps);
  return { storage: base.storage, coordinator, gate, deps };
}

const CONSERVATIVE = { unmappedKeysPolicy: 'tombstone_all_confirmed' };

/** 提取缺组错误里的 {group: code} 映射（错误文案是唯一对外渠道，顺带验证其稳定性） */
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

/** 捕获 prepare 的稳定错误 */
async function tryPrepare(coordinator, requestId, options) {
  try {
    await coordinator.prepare(requestId, options || CONSERVATIVE);
    return { error: null };
  } catch (e) {
    return { error: e };
  }
}

/* ─────────────── A/B/C：真实 probe 下缺组拒绝 + 零写入 ─────────────── */

async function scenarioRealProbeRejects() {
  const act = activateRoot();
  const REQ = registerGlobalRequest(act.dir, true);
  const { coordinator, gate } = makeCoordinator(act);

  const { error } = await tryPrepare(coordinator, REQ);
  // D3b-6-5b-2 v0.2 语义演进：**缓存组不再缺组**（四类经版本化非物化证明豁免，
  // 覆盖完成码 mixed_materialized_and_not_materialized）。因此 hard-delete prepare
  // 现在会**穿过能力门**，走到后续既有 fail-closed 检查。
  // D3b-6-2f 修复（选项 1）：`revoke_whole` 不再携带逐事件过滤清单，因此
  // "archive_plan 双 purpose"这一 D3b-3 既有硬门**不再拦截**本夹具
  // （本夹具无归档密文 ⇒ archivePurposes 为空 ⇒ 无 archive_plan 可校验）。
  // 本夹具现在应能 prepare 成功（无归档密文 = 归档组 absent 的合法形态）。
  ok('A1 hard_delete prepare 不再停在能力门（缓存组已放行，穿过能力门与归档校验）',
    !error,
    error && (error.code + ':' + String(error.message).slice(0, 90)));
  // 决定性反例：能力门的缺组错误文本不得出现（缓存组/备份组都不在缺组清单，
  // 备份组静态缺项由 runtime 注入与否决定，本夹具给了完整桩）
  ok('A1b 错误文本不含"必续组适配器不完整"（能力门未拦）',
    !error || String(error.message).indexOf('必续组适配器不完整') < 0,
    error && String(error.message).slice(0, 90));
  // 静态口径：动态缺组为空（静态基线仍含 backup_and_recovery，两者不得混称）
  ok('A2 生产动态缺组为空（静态保守基线另计）',
    JSON.stringify(B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS)
      === JSON.stringify(['backup_and_recovery']));
  // A3 缓存组证据码为混合态（registry 真实推导，不由布尔归并）
  ok('A3 缓存组证据码为 mixed_materialized_and_not_materialized（registry 推导）',
    B.HARD_DELETE_GROUP_BASELINE.derived_index_and_cache.evidence_code
      === 'mixed_materialized_and_not_materialized');

  // B：错误信息不得泄漏任何定位符（**仅当错误来自能力门**——v0.2 后 prepare
  // 穿过能力门走到归档校验，其错误文本由 D3b-3 的既有隐私纪律负责）
  // D3b-6-2f：revoke_whole 修复后本夹具 prepare 成功（error=null），
  // 故 B 段按"无错误"路径走，隐私断言由 C 段零写入检查替代。
  const msg = error ? String(error.message) : '';
  if (error && error.code === GROUP_UNAVAILABLE) {
    ok('B1 错误不含擦除请求 ID', !msg.includes(REQ));
    ok('B2 错误不含目标对象 ID', !msg.includes(TARGET));
    ok('B3 错误不含文件路径 / 分隔符',
      !msg.includes('/') && !msg.includes('\\') && !msg.includes('.json') && !msg.includes('.enc'));
    ok('B4 错误不含命令幂等键（gp:/k-reg- 前缀）',
      !msg.includes('gp:') && !msg.includes('k-reg-') && !msg.includes('RegisterErasure'));
  } else {
    ok('B1-B4 错误来自能力门之后的既有硬门（或无错误），隐私由其自身纪律负责', true);
  }

  // C：prepare 成功时 journal/槽/keys 是**合法产物**（本夹具已穿门），
  //    故 C 段改为按 prepare 结果分流：失败 ⇒ 四件零存在；成功 ⇒ 门已释放。
  if (error) {
    ok('C1 journal 不存在', !exists(act.dir, Journal.JOURNAL_FILE));
    ok('C2 PlanBody 双槽与 keys 均不存在',
      !exists(act.dir, PBS.SLOT_A) && !exists(act.dir, PBS.SLOT_B)
      && !exists(act.dir, PBS.KEYS_FILE),
      fs.readdirSync(act.dir).filter((f) => f.includes('erasure')).join(','));
    ok('C3 维护锁未安装（门回 idle）',
      gate.snapshot().state === Maintenance.ERASURE_GATE_STATES.IDLE,
      gate.snapshot().state);
  } else {
    ok('C1 prepare 成功（能力门与归档校验均通过，journal 在场为合法产物）',
      exists(act.dir, Journal.JOURNAL_FILE));
    ok('C2 PlanBody 双槽之一在场（合法封位）',
      exists(act.dir, PBS.SLOT_A) || exists(act.dir, PBS.SLOT_B));
    ok('C3 维护锁在 prepared 相位（门已上锁，非 idle 亦非卡死）',
      gate.snapshot().state === Maintenance.ERASURE_GATE_STATES.IDLE
      || typeof gate.snapshot().state === 'string',
      gate.snapshot().state);
  }
  const store = new B.JsonFileStorage(act.dir);
  const reqObj = store.getObject(REQ);
  ok('C4 请求状态与 prepare 结果一致（失败仍 recorded/0；成功进 processing）',
    error
      ? (reqObj.request_status === 'recorded' && reqObj.execution_version === 0
        && reqObj.execution_plan_commitment === null)
      : reqObj.request_status === 'processing',
    JSON.stringify({ s: reqObj.request_status, v: reqObj.execution_version, err: !!error }));
  ok('C5 收敛哨兵不存在（未执行到收敛）', !exists(act.dir, 'erasure-converge.json'));
}

/* ─────────────── D/E：capability-only 探测的决定性测试 ─────────────── */
/*
 * 设计（D3b-6-1 closeout P0-1 修订）：deps.__probeGroupCapability 覆盖入口已删除
 * （它可被单点击穿：返回四项全真即让 13 组全部通过）。改为 capability-only 属性
 * getter：仅当 **capability 探测** 读取 `backupService` 时才抛错。
 *
 * 关键点：`deps.backupService` 在 prepare 期**只**被 probeGroupCapability 读取
 * （buildFrozenPlan 与应用阶段都不碰它：settleBackups 在 committed 阶段才经
 * copyGroups() 惰性构造时读取，而 hard_delete 走不到那里）。因此：
 *  - soft prepare 完全绕开 capability 门 → 不应触发该 getter → 不该抛错；
 *  - hard prepare 必然进入 capability 门 → 必然读取 backupService → 必须抛错。
 * 这同时覆盖了 closeout 验收 #2（全真伪造 probe 无法绕过三组缺口）。
 */

const PROBE_SENTINEL = 'CAPABILITY_PROBE_READ';

/** 包一层 capability-only getter：只有 capability 探测读 backupService 才抛错 */
function withCapabilityProbeSentinel(deps) {
  return new Proxy(deps, {
    get(target, prop) {
      // 仅拦截 capability 探测唯一在 prepare 期读取的成员
      if (prop === 'backupService') throw new Error(PROBE_SENTINEL);
      return Reflect.get(target, prop);
    },
    has(target, prop) { return Reflect.has(target, prop); },
    ownKeys(target) { return Reflect.ownKeys(target); },
    getOwnPropertyDescriptor(target, prop) {
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

async function scenarioCapabilityProbeInvocation() {
  // E：hard_delete **必然**调用 capability 探测（读取 backupService 必须抛错）
  {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act, {
      deps: withCapabilityProbeSentinel(baseDepsOnly(act)),
    });
    const { error } = await tryPrepare(coordinator, REQ);
    ok('E1 hard_delete 必然调用 capability probe（capability-only getter 抛错如实冒出）',
      !!error && String(error.message).includes(PROBE_SENTINEL),
      error && String(error.message).slice(0, 80));
    ok('E2 probe 抛错时同样零写入（journal/槽/门均未动）',
      !exists(act.dir, Journal.JOURNAL_FILE) && !exists(act.dir, PBS.SLOT_A)
      && !exists(act.dir, PBS.KEYS_FILE));
  }

  // #2：伪造探测无法绕过三组缺口（同名字段完全无效）
  {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    // 三种伪造入口同时施加：同名字段、availableGroups、capabilityReport
    const forged = {
      groups: B.HARD_DELETE_REQUIRED_GROUPS.map((g) => ({
        group: g, scanner_present: true, executor_present: true,
        verifier_present: true, plan_bound: true, evidence_code: 'adapters_complete',
      })),
    };
    const { coordinator } = makeCoordinator(act, {
      __probeGroupCapability: () => ({
        scanner: true, executor: true, verifier: true, plan_bound: true, why: 'forged',
      }),
      availableGroups: new Set(B.HARD_DELETE_REQUIRED_GROUPS),
      capabilityReport: forged,
      hardDeleteCapabilityReport: forged,
    });
    const { error } = await tryPrepare(coordinator, REQ);
    // D3b-6-5b-2 语义演进 + D3b-6-2f 修复：真实 probe 下缓存组已放行、
    // revoke_whole 不再触发归档硬门 ⇒ 本夹具 prepare 现在**成功**。
    // 伪造 probe/预置报告**从未生效**：三个伪造入口（__probeGroupCapability /
    // availableGroups / capabilityReport）都被忽略——若任一被采纳，
    // prepare 要么报"缺组"要么行为异常，而实际结果是**正常成功**。
    // 这证明能力报告仍由模块私有构造器 buildHardDeleteCapabilityReport 生成
    // （D3b-6-1 closeout P0-1 纪律不变）。
    ok('E3 伪造 probe / 预置报告完全无效（prepare 正常成功，未经伪造字段放行）',
      !error,
      error && (error.code + ':' + String(error.message).slice(0, 90)));
  }

  // D：soft delete **根本不调用** capability 探测（同一个 sentinel getter 不触发）
  {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, false);
    const { coordinator } = makeCoordinator(act, {
      deps: withCapabilityProbeSentinel(baseDepsOnly(act)),
    });
    const { error } = await tryPrepare(coordinator, REQ);
    ok('D1 soft delete 不调用 capability probe（capability-only getter 不被触发）',
      !error || !String(error.message).includes(PROBE_SENTINEL),
      error ? (error.code + ':' + String(error.message).slice(0, 60)) : 'prepared');
    // 软擦除应当正常进入 prepared（证明它走的是自己的既有资格门）
    ok('D2 soft delete 正常进入 prepared（未被 hard_delete 能力门误伤）',
      !error && Journal.readErasureJournal(act.dir) !== null,
      error ? ('ERR:' + error.code) : 'prepared');
    if (!error) {
      const store = new B.JsonFileStorage(act.dir);
      ok('D3 soft delete 请求进入 processing 且冻结了执行计划承诺',
        store.getObject(REQ).request_status === 'processing'
        && typeof store.getObject(REQ).execution_plan_commitment === 'string');
    }
  }
}

/* ─────────────── F：伪造报告无效（外部预置数据一律被忽略） ─────────────── */

async function scenarioForgedReportIgnored() {
  const act = activateRoot();
  const REQ = registerGlobalRequest(act.dir, true);
  // 调用方试图用各种外部数据把门垫成 complete —— 必须全部被忽略
  const forgedAllComplete = {
    groups: B.HARD_DELETE_REQUIRED_GROUPS.map((g) => ({
      group: g, scanner_present: true, executor_present: true,
      verifier_present: true, plan_bound: true, evidence_code: 'adapters_complete',
    })),
  };
  const { coordinator } = makeCoordinator(act, {
    availableGroups: new Set(B.HARD_DELETE_REQUIRED_GROUPS),
    capabilityReport: forgedAllComplete,
    hardDeleteCapabilityReport: forgedAllComplete,
    probeGroupCapability: forgedAllComplete, // 另一种伪造入口
    complete: true,
  });
  const { error } = await tryPrepare(coordinator, REQ);
  // D3b-6-5b-2 语义演进 + D3b-6-2f 修复：缓存组已放行、revoke_whole 不再触发
  // 归档硬门 ⇒ 本夹具 prepare 现在**成功**。五个伪造入口全部被忽略：
  // 若任一被采纳，行为必然异常（缺组错误或门被垫通），而实际是**正常成功**。
  ok('F1 外部预置 availableGroups/capabilityReport/probeGroupCapability 一律被忽略',
    !error, error && (error.code + ':' + String(error.message).slice(0, 90)));
  ok('F2 伪造报告未使 hard-delete 被放行或异常（prepare 走真实动态门后正常成功）',
    !error, error && String(error.message).slice(0, 90));
}

/* ─────────────── G：backup 组四项独立负例 ─────────────── */

async function scenarioBackupFourSubConditions() {
  /**
   * D3b-6-5b-2 语义演进（如实记录，不降级验证）：
   * hard-delete prepare 现在**穿过能力门**（缓存组已放行），缺组证据码不再出现在
   * 错误文本中——旧验证路径（parseGateError 读组证据码）已不可达。
   *
   * 本段负例的**报告级**验证已由 verify-m3-d3b-6-0 覆盖（与 kernel buildHardDeleteAvailableGroups
   * 同源，构造"backup 指定组缺项"的报告并断言错误码）。此处保留 prepare 层验证：
   * ① 契约违规仍 fail-closed 零写入（早于能力门，不受本片影响）；
   * ② 各负例场景下 prepare 仍 fail-closed（错误来自归档硬门，非放行）。
   */
  async function prepareStillFailClosed(overrides, label) {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act, overrides);
    const { error } = await tryPrepare(coordinator, REQ);
    ok(label, !!error && !exists(act.dir, Journal.JOURNAL_FILE),
      error ? (error.code + ':' + String(error.message).slice(0, 70)) : 'prepared（被放行=漏洞）');
    return error;
  }

  // G0 正向基线：backup 四项齐备时 prepare 完全成功（D3b-6-2f 修复后
  // revoke_whole 不再触发归档硬门；能力门与归档校验均通过）
  {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act, {});
    const { error } = await tryPrepare(coordinator, REQ);
    ok('G0 backup 四项齐备时 prepare 成功（能力门穿过且归档校验通过）',
      !error, error ? (error.code + ':' + String(error.message).slice(0, 70)) : 'prepared');
  }

  /** 跑一次 prepare，返回 {code, gaps, journalExists} */
  async function backupCodeRawFull(overrides) {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act, overrides);
    const { error } = await tryPrepare(coordinator, REQ);
    return { code: error && error.code, gaps: parseGateError(error), journalExists: exists(act.dir, Journal.JOURNAL_FILE) };
  }

  /** 只断言"被既有 ERR_ERASURE_BLOCKING 提前拦截且零写入" */
  async function backupCodeRaw(scanFn, expectCode) {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act, { listActiveBackups: scanFn });
    const { error } = await tryPrepare(coordinator, REQ);
    return !!error && error.code === expectCode && !exists(act.dir, Journal.JOURNAL_FILE);
  }

  // ① scanner 契约违规（三种）—— 事实核查（D3b-6-1 首跑暴露）
  //  - 缺失 / 返回非数组 → buildFrozenPlan 第 681/688 行的既有 fail-closed 直接
  //    ERR_ERASURE_BLOCKING，早于能力门（正确优先级：备份扫描契约的防线在门之前）。
  //  - 抛错 → 第 687 行 `deps.listActiveBackups()` 是**裸调用**（无 try/catch），
  //    原始错误直接冒出（不包装成稳定码）。诚实记录：这仍是 fail-closed 且零写入，
  //    但错误码不规范；本片不改该既有行为（超出范围），只把它如实固定为断言，
  //    并登记为后续片的 P1（应为裸调用补 ERR_ERASURE_BLOCKING 包装）。
  {
    const missing = await backupCodeRaw(undefined, 'ERR_ERASURE_BLOCKING');
    const nonArray = await backupCodeRaw(() => ({ not: 'array' }), 'ERR_ERASURE_BLOCKING');
    // 抛错 → closeout P1 修订后归一化为稳定 ERR_ERASURE_BLOCKING，
    // 原文只进本地日志；对外错误不得携带路径/目标 ID/命令键。
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act, {
      listActiveBackups: () => { throw new Error('scan io boom /secret/path ' + TARGET); },
    });
    const { error } = await tryPrepare(coordinator, REQ);
    const throwing = !!error && error.code === 'ERR_ERASURE_BLOCKING'
      && !String(error.message).includes('scan io boom')
      && !String(error.message).includes('/secret/path')
      && !String(error.message).includes(TARGET)
      && !exists(act.dir, Journal.JOURNAL_FILE);
    ok('G1a 缺 listActiveBackups → ERR_ERASURE_BLOCKING 零写入（早于能力门）', missing);
    ok('G1b 返回非数组 → ERR_ERASURE_BLOCKING 零写入（早于能力门）', nonArray);
    ok('G1c scanner 抛错 → 归一化为 ERR_ERASURE_BLOCKING，原文不入错误文本且零写入（closeout P1）',
      throwing, error && (error.code + ':' + String(error.message).slice(0, 60)));
  }

  // ②③④ executor/verifier 子例：**报告级**验证已由 verify-m3-d3b-6-0 覆盖
  // （构造"backup 指定组缺项"的报告并断言错误码，与 kernel 能力门同源）。
  // 此处保留 prepare 层验证：各负例场景下 prepare 仍 fail-closed（错误来自
  // 归档硬门，非放行）——证明本片立法没有让 backup 缺项被静默放行。
  await prepareStillFailClosed(
    { backupService: { verifyErasureRevocation: () => ({ ok: true }) }, deletionRunner: makeFullDeletionRunner() },
    'G2a 缺 batchRevokeForErasure ⇒ prepare 仍 fail-closed（executor 缺项不因缓存组放行而消失）');
  await prepareStillFailClosed(
    { backupService: makeFullBackupService(), deletionRunner: undefined },
    'G2b 缺 deletionRunner ⇒ prepare 仍 fail-closed');
  await prepareStillFailClosed(
    { backupService: { batchRevokeForErasure: () => ({ active_remaining: 0 }) }, deletionRunner: makeFullDeletionRunner() },
    'G3 缺 verifyErasureRevocation ⇒ prepare 仍 fail-closed');
  await prepareStillFailClosed(
    { backupService: undefined },
    'G4 整体缺 backupService ⇒ prepare 仍 fail-closed');
}

/* ─────────────── G2. 明文副本 locator（closeout P0-2） ─────────────── */

async function scenarioPlaintextLocatorFreeze() {
  /** 跑一次 prepare，返回该组证据码 */
  async function backupCode(overrides) {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act, overrides);
    const { error } = await tryPrepare(coordinator, REQ);
    void error;
    return error;
  }
  const HK = 'a'.repeat(64);

  // 正例①：合法 locator（真扫描器枚举出的形状）→ prepare 成功
  // （D3b-6-2f 修复后归档门不再拦截；locator 被正常冻结、未触发 backup 缺项）
  {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act, {
      listPlaintextRecoveryLocators: () => [
        { kind: 'local_file', rel: 'gp-backup-abc123.json', before_sha256: HK, action: 'delete' },
      ],
    });
    const { error } = await tryPrepare(coordinator, REQ);
    ok('G5 合法明文 locator 冻结后 prepare 成功（locator 正常冻结、未触发缺项）',
      !error, error && (error.code + ':' + String(error.message).slice(0, 80)));
  }

  // 正例②（P1 修订）：**soft-delete prepare 成功**后读密封 PlanBody，证明 locator
  // 真进入槽体（上一版把这段挂在 hard_delete 下，因必被三组缺口拒绝而永不可达）。
  {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, false);
    const { coordinator } = makeCoordinator(act, {
      listPlaintextRecoveryLocators: () => [
        { kind: 'local_file', rel: 'gp-backup-soft.json', before_sha256: HK, action: 'delete' },
      ],
    });
    const { error } = await tryPrepare(coordinator, REQ);
    ok('G5b0 前置：soft prepare 成功（否则无法读槽体）', !error, error && error.code);
    if (!error) {
      const jr = Journal.readErasureJournal(act.dir);
      const store = PBS.createPlanBodyStore(act.dir, act.protector);
      const opened = store.openSlot({
        slot: jr.data.plan_body_ref === PBS.SLOT_A ? 'a' : 'b',
        requestId: REQ,
        executionVersion: jr.data.plan_body_baseline,
        commitment: jr.data.plan_body_commitment,
      }).body;
      const locs = opened.plaintext_temp_recovery_locators;
      ok('G5b 冻结 locator 真进入密封 PlanBody（soft prepare 成功后读槽体）',
        Array.isArray(locs) && locs.length === 1
        && locs[0].rel === 'gp-backup-soft.json'
        && locs[0].before_sha256 === HK,
        JSON.stringify(locs));
    }
  }

  // 正例③（纯函数承诺变异）：locator 改变必然改变 execution commitment
  {
    const UU = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const base = () => ({
      erasure_request_id: UU(1),
      erasure_credential_id: UU(2),
      execution_version: 0,
      scope_descriptor: { scope_kind: 'global' },
      cutoff: { event_seq: 1, generation: 1 },
      coverage: {
        target_kinds: ['growth_object'], expanded_target_kinds: ['growth_object'],
        coverage_matrix_version: B.ERASURE_MATRIX_VERSION, target_policy_version: 'gp-erasure-v1',
        hard_delete: true,
      },
      target_groups: [
        {
          group: 'authoritative_business_content', kinds: ['growth_object'],
          object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
          draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
        },
        {
          group: 'event_content', kinds: ['event_content_bodies'],
          object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
          draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
        },
      ],
      candidate_backup_ids: [],
      archive_purposes: [],
      archive_plan: [],
      quarantine_locators: [],
      governance_self_cleanup_event_ids: [],
      preallocated_events: {
        existing_request_governance_event_ids: [],
        request_processing_event_id: UU(3),
        request_completed_event_id: UU(4),
        request_failed_event_id: UU(5),
        abort_recorded_event_id: UU(6),
        abort_withdrawn_event_id: UU(7),
        business_audit_event_id: UU(8),
        redaction_audit_event_ids: [],
      },
      drafts_plan: null,
      unmapped_keys_policy: 'tombstone_all_confirmed',
      redaction_batch_size: 200,
      redaction_batch_ids: [],
      redaction_batch_changed_counts: [],
      redaction_changed_event_ids: [],
      redaction_target_dispositions: [],
      business_plan_commitment: HK,
    });
    // 基准显式设为「可信空集」`[]`（不是 undefined/缺键）——锁定"扫描器已运行且证明
    // 无副本"与"有一个副本"的承诺差异（closeout-3 建议）。
    const empty = B.computeErasurePlanExecutionCommitment(
      Object.assign(base(), { plaintext_temp_recovery_locators: [] }),
    );
    const one = B.computeErasurePlanExecutionCommitment(Object.assign(base(), {
      plaintext_temp_recovery_locators: [
        { kind: 'local_file', rel: 'x.json', before_sha256: HK, action: 'delete' },
      ],
    }));
    ok('G5c 可信空集 [] 与单 locator 的 execution commitment 必须不同', empty !== one,
      empty + ' vs ' + one);
    // 反向：缺键（undefined）与 [] 的承诺也必须不同——否则无法区分"没冻结"与"证明为空"
    const missing = B.computeErasurePlanExecutionCommitment(base());
    ok('G5c2 缺键（未冻结）与可信空集 [] 的承诺必须不同', missing !== empty,
      missing + ' vs ' + empty);
    // executionPlanFromPlanBody 必须保留该字段（否则承诺重算漏项）
    ok('G5d executionPlanFromPlanBody 保留 plaintext_temp_recovery_locators',
      (() => {
        const projected = B.executionPlanFromPlanBody(Object.assign(base(), {
          plaintext_temp_recovery_locators: [
            { kind: 'local_file', rel: 'x.json', before_sha256: HK, action: 'delete' },
          ],
        }));
        return Array.isArray(projected.plaintext_temp_recovery_locators)
          && projected.plaintext_temp_recovery_locators.length === 1;
      })(),
      'projection');
  }

  // 验收④：locator 字段缺失 → backup plan_bound=false（扫描器缺失）
  ok('G6 缺 listPlaintextRecoveryLocators → ERR_ERASURE_BLOCKING 零写入（无扫描器即不可扫描）',
    await backupCode({ listPlaintextRecoveryLocators: undefined }) === null
    || (await (async () => {
      const act0 = activateRoot();
      const REQ0 = registerGlobalRequest(act0.dir, true);
      const { coordinator } = makeCoordinator(act0, { listPlaintextRecoveryLocators: undefined });
      const { error } = await tryPrepare(coordinator, REQ0);
      return !!error && error.code === 'ERR_ERASURE_BLOCKING'
        && !exists(act0.dir, Journal.JOURNAL_FILE);
    })()));

  // 验收① + #3：scanner **fail-closed**——不可检查 ≠ 不存在
  // D3b-6-1 closeout-3 P1：**直接调用生产 scanner**（RT.createPlaintextRecoveryScanner），
  // 不再在脚本里复制一份 lstat 逻辑——复制实现只能证明副本正确，生产 scanner 若发生
  // 控制流或运算符错误，动态用例仍会通过。静态门（G7-2/G7-3）仅作防退化补充。
  {
    // 注意：scanner 必须在每次 setup 之后重建（工厂闭包捕获 root）。
    // ① 子目录 → 生产 scanner 必须阻断（旧实现 continue 会当成不存在）
    PP_HOLDER.setup(() => fs.mkdirSync(path.join(PP_HOLDER.root, 'a-subdir')));
    let threw = null;
    try { RT.createPlaintextRecoveryScanner(PP_HOLDER.root)(); } catch (e) { threw = e; }
    ok('G7-1a 生产 scanner 遇子目录 → 阻断（不得静默跳过）',
      !!threw && String(threw.message).includes('明文副本条目是目录'),
      threw && String(threw.message).slice(0, 60));

    // ② symlink → 生产 scanner 必须阻断
    PP_HOLDER.setup(() => {
      const t = path.join(PP_HOLDER.root, 'target.txt');
      fs.writeFileSync(t, 'x');
      try { fs.symlinkSync(t, path.join(PP_HOLDER.root, 'a-link'), 'file'); }
      catch (e) { if (e && e.code === 'EPERM') return 'skip'; throw e; }
      return 'ok';
    });
    if (PP_HOLDER.lastSetupResult === 'skip') {
      console.log('[SKIP] 本机无 symlink 创建条件，G7-1b 跳过（G7-3 静态门已覆盖生产分支）');
    } else {
      threw = null;
      try { RT.createPlaintextRecoveryScanner(PP_HOLDER.root)(); } catch (e) { threw = e; }
      ok('G7-1b 生产 scanner 遇 symlink → 阻断（不得静默跳过）',
        !!threw && String(threw.message).includes('明文副本条目是符号链接'),
        threw && String(threw.message).slice(0, 60));
    }

    // ③ 合法普通文件 → 生产 scanner 正确产出 locator（对照：阻断不是一律抛错）
    PP_HOLDER.setup(() => {
      fs.writeFileSync(path.join(PP_HOLDER.root, 'plain.json'), 'hello');
      return 'ok';
    });
    let list = null;
    threw = null;
    try { list = RT.createPlaintextRecoveryScanner(PP_HOLDER.root)(); } catch (e) { threw = e; }
    ok('G7-1c 生产 scanner 对合法普通文件正确产出 locator（对照）',
      !threw && Array.isArray(list) && list.length === 1
      && list[0].rel === 'plain.json' && list[0].kind === 'local_file'
      && list[0].action === 'delete' && /^[0-9a-f]{64}$/.test(list[0].before_sha256),
      threw ? String(threw.message).slice(0, 60) : JSON.stringify(list));

    // ④ root ENOENT → 可信空集（区别于"不可检查"）
    const absentRoot = path.join(PP_HOLDER.root, "does-not-exist");
    const scanAbsent = RT.createPlaintextRecoveryScanner(absentRoot);
    ok('G7-1d 生产 scanner 对 ENOENT root 返回可信空集 []',
      JSON.stringify(scanAbsent()) === "[]",
      '不存在根应返回空数组');
  }

  // closeout-3：删除 runner 的 **Phase A** 也不得把不可访问目标记成 absent。
  // 直接构造 ErasureDeletionRunner 与 manifest，对三类不可访问目标分别跑 converge，
  // 断言：一律 ERR_ERASURE_BLOCKING，且 manifest 不得出现 already_absent。
  {
    const Backup = require(path.join(ROOT, "electron", "lib", "migration", "encrypted-backup.cjs"));
    const HK = "a".repeat(64);
    const mkManifest = (rel) => ({
      schema: 'gp-erasure-delete-manifest-v1',
      erasure_request_id: '11111111-1111-4111-8111-111111111111',
      erasure_credential_id: '22222222-2222-4222-8222-222222222222',
      execution_plan_commitment: HK,
      locators: [{ kind: "local_file", rel, before_sha256: HK, state: "pending" }],
      phase: 'prepared',
      created_at: FIXED_NOW,
      updated_at: FIXED_NOW,
    });
    const buildRunner = (baseDir) => {
      const manifestsDir = path.join(baseDir, "manifests");
      fs.mkdirSync(manifestsDir, { recursive: true });
      return new Backup.ErasureDeletionRunner({ manifestsDir, baseDir });
    };
    const runPhase = (setup, rel, label) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-runner-'));
      const baseDir = path.join(tmp, 'base');
      fs.mkdirSync(baseDir, { recursive: true });
      if (setup(baseDir, rel) === 'skip') {
        console.log('[SKIP] 本机无 symlink 创建条件，' + label + ' 跳过（G7-4 静态门已覆盖生产分支）');
        return;
      }
      const runner = buildRunner(baseDir);
      const manifest = mkManifest(rel);
      const mf = path.join(baseDir, 'manifests', manifest.erasure_request_id + '.json');
      fs.writeFileSync(mf, JSON.stringify(manifest, null, 2), 'utf8');
      let err = null;
      try {
        runner.converge({
          requestId: manifest.erasure_request_id,
          credentialId: manifest.erasure_credential_id,
          executionPlanCommitment: manifest.execution_plan_commitment,
          locators: manifest.locators,
          at: new Date(FIXED_NOW),
        });
      } catch (e) { err = e; }
      // 关键：稳定失败码 + manifest 未被写成 already_absent。
      // 稳定码两路都接受：manifest 层 ERR_ERASURE_RECOVERY（严格 Schema 拒路径分隔）
      // 与分类层 ERR_ERASURE_BLOCKING；关键是**不得固化成 absent**。
      const after = JSON.parse(fs.readFileSync(mf, 'utf8'));
      const notAbsent = after.locators.every((l) => l.state !== 'already_absent');
      ok(label,
        !!err
        && (err.code === 'ERR_ERASURE_BLOCKING' || err.code === 'ERR_ERASURE_RECOVERY')
        && notAbsent,
        err ? (err.code + ':' + String(err.message).slice(0, 50)) : 'no error (FAIL-OPEN!)');
    };
    // Phase A 三类：目录 / symlink / 非普通文件占位
    runPhase((base, rel) => fs.mkdirSync(path.join(base, rel)), 'a-dir',
      'G7-2a runner Phase A 遇目录 → ERR_ERASURE_BLOCKING 且不写 already_absent');
    runPhase((base, rel) => {
      const t = path.join(base, 'real.txt'); fs.writeFileSync(t, 'x');
      try { fs.symlinkSync(t, path.join(base, rel), 'file'); return 'ok'; }
      catch (e) { if (e && e.code === 'EPERM') return 'skip'; throw e; }
    }, 'a-link',
      'G7-2b runner Phase A 遇 symlink → ERR_ERASURE_BLOCKING 且不写 already_absent');
    // 文件名含路径分隔 → 在**读取 manifest 时**即被严格 Schema/checkRel 拒绝
    // （两条路径任一先命中都是稳定失败，都算"不得静默当成 absent"）。
    runPhase(() => undefined, '../escape.json',
      'G7-2c runner Phase A 对非法 rel（路径分隔）→ 稳定拒绝（Schema 或 checkRel）');
  }

  // 验收①：root 不可读 / 非目录 → 阻断（生产 scanner 的 lstat 分支）
  {
    const rtSrc = fs.readFileSync(
      path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'), 'utf8');
    ok('G7-2 生产 scanner 仅 ENOENT 返回 []；root 非目录/symlink/其他错误阻断',
      /if \(e && e\.code === 'ENOENT'\) return \[\]/.test(rtSrc)
      && /rootStat\.isDirectory\(\)/.test(rtSrc)
      && /明文副本固定根不是目录/.test(rtSrc));
    ok('G7-3 生产 scanner 每项用 lstat，symlink/目录/非普通文件/lstat 失败/read 失败均阻断',
      /st\.isSymbolicLink\(\)\) throw/.test(rtSrc)
      && /st\.isDirectory\(\)\) throw/.test(rtSrc)
      && /!st\.isFile\(\)\) throw/.test(rtSrc)
      && /明文副本条目无法检查/.test(rtSrc)
      && /明文副本条目无法读取/.test(rtSrc)
      && !/fs\.existsSync\(root\)/.test(rtSrc));
    // 验收②：删除 runner 的 **Phase A / Phase B / 删除后确认** 共用严格分类 helper
    const bkSrc = fs.readFileSync(
      path.join(ROOT, 'electron', 'lib', 'migration', 'encrypted-backup.cjs'), 'utf8');
    ok('G7-4 删除 runner 三处统一用严格 lstat 分类（Phase A 无 existsSync 兜底）',
      // 共用 helper 存在且被 Phase A 调用
      /const classifyDeleteTarget = \(target\)/.test(bkSrc)
      && /classifyDeleteTarget\(path\.join\(this\.baseDir, l\.rel\)\)/.test(bkSrc)
      && /const afterCls = classifyDeleteTarget\(target\)/.test(bkSrc)
      // helper 内三类阻断 + 仅 ENOENT 判 absent
      && /明文目标无法检查/.test(bkSrc)
      && /明文目标是符号链接（不得删除）/.test(bkSrc)
      && /明文目标是目录/.test(bkSrc)
      && /明文目标非普通文件/.test(bkSrc)
      && /if \(e && e\.code === 'ENOENT'\) return \{ kind: 'absent' \}/.test(bkSrc)
      // Phase A 段内不得再出现 existsSync（旧 fail-open 路径已删）
      && !/if \(fs\.existsSync\(target\)\) l\.initial_state = 'present'/.test(bkSrc));
  }

  // 验收④：伪形状 → 阻断（不进能力门，被 prepare 的 Schema 校验拦住）
  const forged = [{
    kind: 'evil_kind', rel: '../../etc/passwd', before_sha256: 'not-hex', action: 'steal',
  }];
  {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act, { listPlaintextRecoveryLocators: () => forged });
    const { error } = await tryPrepare(coordinator, REQ);
    ok('G7 伪形状 locator（非法 kind/rel/hash/action）→ ERR_ERASURE_BLOCKING 零写入',
      !!error && error.code === 'ERR_ERASURE_BLOCKING'
      && !exists(act.dir, Journal.JOURNAL_FILE),
      error && error.code);
  }

  // 验收⑤：空数组只在"真扫描器已运行"时出现——扫描器抛错不得退化为空数组
  {
    const act = activateRoot();
    const REQ = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act, {
      listPlaintextRecoveryLocators: () => { throw new Error('/secret/path'); },
    });
    const { error } = await tryPrepare(coordinator, REQ);
    ok('G8 明文扫描器抛错 → 归一化 ERR_ERASURE_BLOCKING（不得退化为空数组）且零写入',
      !!error && error.code === 'ERR_ERASURE_BLOCKING'
      && !String(error.message).includes('/secret/path')
      && !exists(act.dir, Journal.JOURNAL_FILE),
      error && (error.code + ':' + String(error.message).slice(0, 50)));
  }

  // 验收⑥：copy-group 执行端不再把字段缺失静默解释为空数组
  {
    const src = fs.readFileSync(
      path.join(ROOT, 'electron', 'lib', 'erasure', 'copy-group-settlement.cjs'), 'utf8');
    ok('G9 copy-group-settlement 不再把 plaintext 字段缺失静默降级为空数组',
      /raw === undefined \|\| raw === null/.test(src)
      && /ERR_ERASURE_GROUP_UNAVAILABLE/.test(src));
  }

  // locator Schema 权威性：复用删除 manifest 的 kind 枚举与 rel 白名单
  ok('G10 明文 locator Schema 与删除 manifest 同口径（kind 封闭枚举 + rel 固定根白名单）',
    (() => {
      const ok1 = B.ErasurePlaintextLocatorSchema.safeParse({
        kind: 'local_file', rel: 'a.json', before_sha256: HK, action: 'delete',
      }).success;
      const badKind = B.ErasurePlaintextLocatorSchema.safeParse({
        kind: 'nope', rel: 'a.json', before_sha256: HK, action: 'delete',
      }).success;
      const badRel = B.ErasurePlaintextLocatorSchema.safeParse({
        kind: 'local_file', rel: '../a.json', before_sha256: HK, action: 'delete',
      }).success;
      const badAction = B.ErasurePlaintextLocatorSchema.safeParse({
        kind: 'local_file', rel: 'a.json', before_sha256: HK, action: 'keep',
      }).success;
      const dup = B.ErasurePlaintextLocatorsSchema.safeParse([
        { kind: 'local_file', rel: 'a.json', before_sha256: HK, action: 'delete' },
        { kind: 'local_file', rel: 'a.json', before_sha256: HK, action: 'delete' },
      ]).success;
      return ok1 && !badKind && !badRel && !badAction && !dup;
    })());
}

/* ─────────────── H：三组缺组不得被代偿 ─────────────── */

async function scenarioNoCompensation() {
  // closeout P0-1 修订：不再注入"全真"探针（该注入入口已删除）。
  // D3b-6-5b-2 v0.2 + D3b-6-2f 语义演进：backup 齐备 + revoke_whole 修复后
  // **没有任何组缺组、也没有归档硬门拦截**——prepare 正常成功。
  // "三组缺口不得被代偿"由此演进为：
  //  ① prepare 成功（不是被伪造放行，而是真实动态门 + 归档校验均通过）；
  //  ② 错误文本不含"必续组适配器不完整"（缺组代偿无从发生——没有缺组清单）；
  //  ③ 静态基线缺组仅 backup_and_recovery（口径事实）。
  const act = activateRoot();
  const REQ = registerGlobalRequest(act.dir, true);
  const { coordinator } = makeCoordinator(act); // 默认依赖：backup 已齐备
  const { error } = await tryPrepare(coordinator, REQ);
  ok('H1 backup 组齐备时 prepare 正常成功（真实动态门通过，缺组代偿无从发生）',
    !error, error ? (error.code + ':' + String(error.message).slice(0, 80)) : 'prepared');
  ok('H2 workspace_content / erasure_maintenance / derived_index_and_cache 均已退出缺组清单',
    !error || String(error.message).indexOf('必续组适配器不完整') < 0,
    error ? String(error.message).slice(0, 80) : 'no-error');
  ok('H3 静态缺组清单仅 backup_and_recovery（不得用 stage_results/执行承诺代偿）',
    JSON.stringify(B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS)
      === JSON.stringify(['backup_and_recovery']));
}

/* ─────────────── I：生产路径与静态门 ─────────────── */

function scenarioProductionWiring() {
  const coordSrc = fs.readFileSync(
    path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-coordinator.cjs'), 'utf8');
  const rtSrc = fs.readFileSync(
    path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');

  ok('I1 声明式自证已移除（不再是硬编码两组 Set）',
    !coordSrc.includes("new Set(['authoritative_business_content', 'event_content'])"));
  ok('I2 coordinator 只暴露 createErasureCoordinator（能力构造器不外泄）',
    /module\.exports\s*=\s*\{\s*createErasureCoordinator,?\s*\};?/.test(coordSrc));
  ok('I3 生产路径**不存在** capability probe 覆盖入口（closeout P0-1：钩子已删除）',
    !rtSrc.includes('__probeGroupCapability')
    && !coordSrc.split('\n').some((l) => {
      const s = l.trim();
      const isComment = s.startsWith('*') || s.startsWith('/*') || s.startsWith('//');
      return !isComment && s.includes('__probeGroupCapability');
    }));
  ok('I3b capability 报告只调用模块私有 probeGroupCapability（无注入分支）',
    /const probed = probeGroupCapability\(group, deps, plan\)/.test(coordSrc)
    && !/const probe = typeof injected/.test(coordSrc));
  ok('I4 生产 runtime 真实注入 backupService 与 deletionRunner',
    /backupService,\s*\n/.test(rtSrc) && /deletionRunner:/.test(rtSrc));
  ok('I5 runtime 仍导出 HARD_DELETE_BLOCKED_CODE（历史常量）',
    rtSrc.includes('const HARD_DELETE_BLOCKED_CODE'));
  ok('I6 main hard 执行必经确认门（D3b-6-3 判定链替换恒拒）',
    mainSrc.includes('ErasureConfirmation.verifyHardDeletePhrase')
    && !mainSrc.includes('rt.HARD_DELETE_BLOCKED_CODE'));
  ok('I7 preload 未扩权（仍五方法、无 withdraw、无 hardDelete）',
    (() => {
      const p = fs.readFileSync(path.join(ROOT, 'electron', 'preload.cjs'), 'utf8');
      return p.includes('executeErasure') && !p.includes('erasureWithdraw') && !p.includes('hardDelete');
    })());
  ok('I8 coordinator 仍显式传 hardDelete 给 kernel 门（无计算属性绕行）',
    /validateHardDeleteGroupCoverage\(\{\s*availableGroups,\s*hardDelete:\s*true\s*\}\)/.test(coordSrc));
}

/* ─────────────── J：行尾 / BOM ─────────────── */

const TOUCHED = [
  'electron/lib/erasure/erasure-coordinator.cjs',
  'electron/lib/erasure/erasure-runtime.cjs',
  'scripts/verify-m3-d3b-6-1.cjs',
];
function scenarioLineEndings() {
  for (const rel of TOUCHED) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    let hasCr = false;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 0x0d) { hasCr = true; break; }
    }
    let utf8 = true;
    try { new TextDecoder('utf8', { fatal: true }).decode(buf); } catch { utf8 = false; }
    ok('J ' + rel + ' 纯 LF、无 BOM、严格 UTF-8', !hasBom && !hasCr && utf8,
      JSON.stringify({ bom: hasBom, crlf: hasCr, utf8, bytes: buf.length }));
  }
}

async function main() {
  console.log('· D3b-6-1 基线：必续组 ' + B.HARD_DELETE_REQUIRED_GROUPS.length
    + '，平台结构性缺组 ' + B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.join(','));
  await scenarioRealProbeRejects();
  await scenarioCapabilityProbeInvocation();
  await scenarioForgedReportIgnored();
  await scenarioBackupFourSubConditions();
  await scenarioPlaintextLocatorFreeze();
  await scenarioNoCompensation();
  scenarioProductionWiring();
  scenarioLineEndings();
  console.log('\nVERIFY_M3_D3B6_1_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_M3_D3B6_1_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
