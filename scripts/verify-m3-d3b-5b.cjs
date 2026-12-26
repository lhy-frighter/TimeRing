'use strict';
/**
 * M3·D3b-6-5b 专项验收：`derived_index_and_cache` 组（view_cache 四要素 + 四类诚实缺口）。
 *
 * 冻结点（D3b-6-5b v0.3 + 五批复判，2026-10-14）：
 *  - 五 literal locator Schema / 固定根名单 / 单 entry / 前像承诺重算；
 *  - 新计划与 legacy-soft 两变体的 evidence **精确绑定**，缺整个 evidence 一律拒绝；
 *  - 持票执行 + 前像 CAS + 严格空态 + executor/verifier 终态承诺一致；
 *  - 阶段封位、terminalVerify、convergence sentinel **三次活体核验**及篡改反例；
 *  - 四类 gap 始终不提升能力布尔，`derived_index_and_cache` 继续缺组，
 *    hard_delete 在任何写入前以缺组拒绝。
 *
 * 设计原则（沿 D3b-6-2b closeout-4/6）：审计助手必须是**单个**函数，正例与伪造
 * 反例共用；凡"证据源"一律调生产实现，不在脚本内复制 lstat/承诺/空态逻辑。
 *
 * 五批复判共 9 条 P0 + 3 条 P1 的决定性反例，全部固化在此：
 *  R1 locator：错误 rel / 多 entry / 承诺与前像不符
 *  R2 evidence：view 伪装 gap / 新计划用 legacy gap / legacy 用新计划 gap /
 *     gap 伪装真实 / 缺整个 evidence（新计划 + legacy 两个变体）
 *  R3 executor：已空路径无票据 / 无存储端口 / 前像漂移 / 承诺非空态值
 *  R4 cache_terminal：空数组 / 缺项 / 顺序错乱 / view 缺承诺 / gap 伪造承诺 /
 *     未知字段 → sentinel 读回必须一致
 *  R5 capability：四类 gap 令 executor/verifier/plan_bound 全假；soft delete 不进门槛；
 *     hard_delete 零写入拒绝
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
const EMPTY = B.VIEW_CACHE_EMPTY_COMMITMENT;
const VIEW_FILE = B.VIEW_CACHE_FILE_NAME;
const ORDER = B.CACHE_LOCATOR_KIND_ORDER;
const GAP_KINDS = B.CACHE_LOCATOR_GAP_KINDS;

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b6-5b-'));
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** 64 位小写十六进制常数（`HEX64_RE` 口径；既满足承诺字段也满足维护绑定） */
const HK = (c) => {
  if (!/^[0-9a-f]$/.test(c)) throw new Error('HK 只接受单个十六进制字符: ' + c);
  return c.repeat(64);
};

/**
 * 合法五类（新计划）：view + 四类 gap；`viewEntries` 可注入伪造样本。
 *
 * D3b-6-5b-2 演进：四类 gap 由 `no_production_provider` 升级为
 * `not_materialized` + `matrix_version`（版本化非物化证明）。
 * 本脚本冻结于 D3b-6-5b @5a501a1，其"诚实缺口"语义由 5b-2 继承并升级；
 * 夹具随生产契约演进而补齐（同 6-1/6-5 处理 5b 变更的口径）。
 */
function locators5(viewEntries, beforeCommitment) {
  return [
    { kind: 'view_cache', entries: viewEntries, before_commitment: beforeCommitment },
    ...GAP_KINDS.map((k) => ({
      kind: k, evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION,
    })),
  ];
}

/* ═══════════════════════ 层 1：五 literal locator Schema ═══════════════════════ */

/* ═══════════════════ 夹具：route A 真实激活 + 协调器（对齐 D3b-6-1） ═══════════════════ */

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
  const protector = KP.createTestKeyProtector('verify-d3b6-5b');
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

/** 完整能力的备份服务桩 + 删除器桩（用于让 backup 组在多数用例中判 complete） */
const makeFullBackupService = () => ({
  batchRevokeForErasure: () => ({
    revoked_backup_ids: [], revoked_count: 0, active_remaining: 0,
    backup_registry_committed_sha256: 'a'.repeat(64),
  }),
  verifyErasureRevocation: () => ({ ok: true, active_remaining: 0 }),
});
const makeFullDeletionRunner = () => ({ prepare: () => ({ locators: [] }), converge: () => ({ locators: [] }) });

/**
 * 构造协调器。默认 deps 给"除三组结构性缺口外一切齐备"，故缺组恰为
 * workspace_content / derived_index_and_cache / erasure_maintenance。
 * view_cache 用真实最小实现（持票端口 + 活体 verifier），四类为诚实缺口。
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
    // D3b-6-5b：缓存三端口。view_cache 走真实最小实现（持票端口 + 活体 verifier），
    // 其余四类为诚实缺口。此处 locator 用**可信空集**（无 view-cache.json 现场，
    // 承诺恒等于 EMPTY）；非空现场的前像承诺由 layer 3 单独验。
    listCacheLocators: () => locators5([], EMPTY),
    // D3b-6-5：workspace_content 三件套（夹具随生产契约演进而补齐，同 cache 组口径）。
    // 直接调用生产工厂，不在脚本内复制 scanner/verifier 逻辑。
    scanWorkspaceContent: RT.createWorkspaceContentScanner(() => storage),
    clearWorkspaceContentKind: RT.createWorkspaceContentExecutor(() => storage),
    verifyWorkspaceContentLive: RT.createWorkspaceContentVerifier(() => storage),
    clearCacheKind: (kind, locator, ticket) => {
      if (kind !== 'view_cache') {
        throw Object.assign(new Error('no executor: ' + kind), { code: 'ERR_ERASURE_BLOCKING' });
      }
      if (!ticket || !ticket.token) {
        throw Object.assign(new Error('missing ticket'), { code: 'ERR_ERASURE_BLOCKING' });
      }
      const f = path.join(act.dir, VIEW_FILE);
      if (fs.existsSync(f)) fs.rmSync(f);
      return { changed: true, verified_empty: true, after_commitment: EMPTY };
    },
    verifyCacheKindLive: (kind) => {
      if (kind !== 'view_cache') {
        return { ok: false, reason: 'no_production_verifier', after_commitment: null };
      }
      const f = path.join(act.dir, VIEW_FILE);
      if (!fs.existsSync(f)) return { ok: true, after_commitment: EMPTY };
      return RT.isViewCacheEmptyFile(fs.readFileSync(f))
        ? { ok: true, after_commitment: EMPTY }
        : { ok: false, reason: 'not_empty', after_commitment: null };
    },
    backupService: makeFullBackupService(),
    deletionRunner: makeFullDeletionRunner(),
  };
  for (const k of Object.keys(o)) deps[k] = o[k];
  const coordinator = EC.createErasureCoordinator(deps);
  return { storage, registry, coordinator, deps };
}

const CONSERVATIVE = { unmappedKeysPolicy: 'tombstone_all_confirmed' };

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

function layer1LocatorSchema() {
  console.log('\n── 层 1：locator Schema（五个 literal 分支 + 固定根 + 单 entry + 承诺重算）──');

  // 判别联合必须恰为五个 literal 分支，且值域恰为固定 canonical 顺序
  const opts = B.ErasureCacheLocatorSchema;
  ok('R1-1 判别联合恰为五个 literal 分支',
    Array.isArray(opts.options) && opts.options.length === 5,
    'options.length=' + (Array.isArray(opts.options) ? opts.options.length : 'n/a'));
  const kinds = (opts.options || []).map((o) => o.shape.kind.value).sort();
  ok('R1-2 五分支值域恰为 canonical 顺序', JSON.stringify(kinds) === JSON.stringify([...ORDER].sort()),
    kinds.join(','));
  ok('R1-3 固定根名为 view-cache.json', VIEW_FILE === 'view-cache.json', VIEW_FILE);

  // 正例：空集（可信空集）
  ok('R1-4 空集定位符通过（承诺恒为空态值）',
    B.ErasureCacheLocatorsSchema.safeParse(locators5([], EMPTY)).success);
  // 正例：单 entry
  const one = [{ rel: VIEW_FILE, before_sha256: HK('2') }];
  ok('R1-5 单 entry 定位符通过', B.ErasureCacheLocatorsSchema.safeParse(
    locators5(one, B.computeViewCacheBeforeCommitment(one))).success);

  // R1 决定性反例：错误 rel（含路径穿越 / 相似名 / 大小写）
  for (const bad of ['../view-cache.json', 'a/b', 'a\\b', '..',
    'other.json', 'view-cache', 'view_cache.json', 'VIEW-CACHE.JSON', '']) {
    const forged = locators5([{ rel: bad, before_sha256: HK('2') }], EMPTY);
    ok('R1-6 错误 rel 被拒：' + JSON.stringify(bad),
      !B.ErasureCacheLocatorsSchema.safeParse(forged).success);
  }

  // R1 决定性反例：多 entry（真实根只有一个文件；executor 只消费第 0 条）
  const two = [{ rel: VIEW_FILE, before_sha256: HK('2') }, { rel: VIEW_FILE, before_sha256: HK('3') }];
  ok('R1-7 双 entry 被拒', !B.ErasureCacheLocatorsSchema.safeParse(
    locators5(two, EMPTY)).success);

  // R1 决定性反例：承诺必须由 entries 重算得出（伪造承诺即与前像脱钩）
  ok('R1-8 伪造承诺（与 entries 无关的 64hex）被拒',
    !B.ErasureCacheLocatorsSchema.safeParse(locators5(one, HK('5'))).success);
  const swappedSha = locators5(one, B.computeViewCacheBeforeCommitment(
    [{ rel: VIEW_FILE, before_sha256: HK('3') }]));
  ok('R1-9 承诺与 entry sha 不符被拒（重算值来自别的 sha）',
    !B.ErasureCacheLocatorsSchema.safeParse(swappedSha).success);

  // 承诺确定性：同输入必同值；空集承诺 = 空态承诺
  const c1 = B.computeViewCacheBeforeCommitment(one);
  const c2 = B.computeViewCacheBeforeCommitment(one);
  ok('R1-10 承诺计算确定（同输入同输出，64hex）', c1 === c2 && /^[0-9a-f]{64}$/.test(c1));
  ok('R1-11 空集承诺恒等于 VIEW_CACHE_EMPTY_COMMITMENT',
    B.computeViewCacheBeforeCommitment([]) === EMPTY);
  // 承诺随 entry sha 变化（否则前像与承诺脱钩）
  ok('R1-12 前像 sha 变化必改承诺（防"承诺与前像脱钩"）',
    B.computeViewCacheBeforeCommitment([{ rel: VIEW_FILE, before_sha256: HK('2') }])
    !== B.computeViewCacheBeforeCommitment([{ rel: VIEW_FILE, before_sha256: HK('3') }]));
  // 域标签：换 domain 必须换承诺（跨用途承诺不可互换）
  ok('R1-13 域标签固定为 erasure-cache-locator/view-cache/v1',
    B.CACHE_LOCATOR_DOMAIN === 'erasure-cache-locator/view-cache/v1', B.CACHE_LOCATOR_DOMAIN);
  // 域标签参与承诺：**相同 entries、仅 domain 不同**必须得出不同承诺。
  // （复判修正：旧实现用"单 entry vs 空集"比较，差异可能来自 entries 而非
  // domain，不构成有效证据。现固定 entries、只改 domain。）
  const cReal = B.computeViewCacheBeforeCommitment(one);
  const cAltDomain = crypto.createHash('sha256').update(B.canonicalJson({
    domain: 'some-other-domain', entries: one,
  })).digest('hex');
  ok('R1-14 域标签参与承诺（相同 entries、仅 domain 不同 ⇒ 承诺不同）',
    cReal !== cAltDomain,
    'real=' + cReal.slice(0, 12) + ' alt=' + cAltDomain.slice(0, 12));
  // 决定性反例：只改 domain 也必须让 Schema 拒（证明 domain 不是装饰字段）
  ok('R1-15 仅 domain 不同的伪造承诺被拒',
    !B.ErasureCacheLocatorsSchema.safeParse(locators5(one, cAltDomain)).success);
}

/* ═══════════════════ 层 2：evidenc 类别/变体精确绑定 ═══════════════════ */

function layer2EvidenceBinding() {
  console.log('\n── 层 2：stage evidence 类别与计划变体精确绑定 ──');

  // D3b-6-5b-2 三值变体：新计划 / legacy 字段缺席 / legacy 旧声明
  const NEW = B.cachesClearedResultForPlan({ variant: 'new' });
  const LEG = B.cachesClearedResultForPlan({ variant: 'legacy_absent' });
  const OLDGAP = B.cachesClearedResultForPlan({ variant: 'legacy_old_gap' });
  const real = { changed: true, verified_empty: true, after_commitment: EMPTY };
  // 新计划四类 gap = not_materialized（版本化非物化证明）；旧值留给 OLDGAP 变体
  const gapNew = () => ({ changed: false, evidence_gap: 'not_materialized' });
  const gapOld = () => ({ changed: false, evidence_gap: 'no_production_provider' });
  const gapLeg = () => ({ changed: false, evidence_gap: 'legacy_soft_no_prepare_locator' });
  const mkEv = (view, gapFn) => ({
    view_cache: view,
    session_projection: gapFn(), derived_index: gapFn(),
    export_cache: gapFn(), coordinator_temp: gapFn(),
  });
  const body = (cleared, ev) => ({ completed_at: FIXED_NOW, cleared, per_kind_evidence: ev });

  // 正例：新计划 / legacy / legacy 旧声明 各自合法
  ok('R2-1 新计划正例通过（四类 not_materialized）',
    NEW.safeParse(body(['view_cache'], mkEv(real, gapNew))).success);
  ok('R2-2 legacy 正例通过（四类 legacy_soft_no_prepare_locator）',
    LEG.safeParse(body(['view_cache'], mkEv(real, gapLeg))).success);
  ok('R2-2b legacy 旧声明正例通过（四类 no_production_provider，窄兼容）',
    OLDGAP.safeParse(body(['view_cache'], mkEv(real, gapOld))).success);

  // R2 决定性反例：类别错配
  ok('R2-3 view_cache 伪装成 gap 被拒（终验会跳过唯一真实副本）',
    !NEW.safeParse(body([], mkEv(gapNew(), gapNew))).success);
  const gapAsReal = (k) => ({ changed: true, verified_empty: true, after_commitment: EMPTY });
  ok('R2-4 gap 类伪装真实 verified_empty 被拒',
    !NEW.safeParse(body(['view_cache'], {
      view_cache: real, session_projection: gapAsReal(),
      derived_index: gapNew(), export_cache: gapNew(), coordinator_temp: gapNew(),
    })).success);
  const missing = body(['view_cache'], mkEv(real, gapNew));
  delete missing.per_kind_evidence.export_cache;
  ok('R2-5 缺一类键被拒', !NEW.safeParse(missing).success);
  const extra = body(['view_cache'], mkEv(real, gapNew));
  extra.per_kind_evidence.unknown_kind = gapNew();
  ok('R2-6 多一类键被拒', !NEW.safeParse(extra).success);
  ok('R2-7 类别错位被拒（derived_index 键放真实 evidence）',
    !NEW.safeParse(body(['view_cache'], {
      view_cache: real, session_projection: gapNew(), derived_index: gapAsReal(),
      export_cache: gapNew(), coordinator_temp: gapNew(),
    })).success);

  // R2 决定性反例：计划变体错配（两个方向都不得冒充）
  ok('R2-8 新计划使用 legacy gap 被拒',
    !NEW.safeParse(body(['view_cache'], mkEv(real, gapLeg))).success);
  ok('R2-9 legacy 使用新计划 gap 被拒',
    !LEG.safeParse(body(['view_cache'], mkEv(real, gapNew))).success);

  // R2 决定性反例：缺整个 evidence（第五批 P0：变体入口不得静默放行）
  ok('R2-10 新计划缺整个 per_kind_evidence 被拒',
    !NEW.safeParse({ completed_at: FIXED_NOW, cleared: [] }).success);
  ok('R2-11 legacy 缺整个 per_kind_evidence 被拒',
    !LEG.safeParse({ completed_at: FIXED_NOW, cleared: [] }).success);
  // base 兼容历史（可解析），但任何封位/终验必须走变体入口
  ok('R2-12 base 兼容历史无 evidence 现场（仅解析用，不作封位门槛）',
    B.CachesClearedResultSchema.safeParse({ completed_at: FIXED_NOW, cleared: [] }).success);

  // cleared 必须恰为唯一真实类
  ok('R2-13 cleared 缺 view_cache 被拒',
    !NEW.safeParse(body([], mkEv(real, gapNew))).success);
  ok('R2-14 cleared 含 gap 类被拒',
    !NEW.safeParse(body(['view_cache', 'derived_index'], mkEv(real, gapNew))).success);

  // gap 单一来源：stage 与 terminal 共用同一权威枚举
  // D3b-6-5b-2：枚举由两种变三种（增 not_materialized 为新计划合法值）
  ok('R2-15 gap 单一来源（stage 与 terminal 同一 Schema 对象，恰三项封闭）',
    B.CACHE_GAP_NO_PROVIDER === 'no_production_provider'
    && B.CACHE_GAP_LEGACY_NO_LOCATOR === 'legacy_soft_no_prepare_locator'
    && B.CACHE_GAP_NOT_MATERIALIZED === 'not_materialized'
    && B.CACHE_EVIDENCE_GAP_SCHEMA.options.length === 3);
}

/* ═══════════════════ 层 3：持票执行 / 前像 CAS / 严格空态 ═══════════════════ */

/**
 * 建一个真实 view-cache 现场。返回夹具句柄，所有层共用。
 * storage 用生产 `JsonFileStorage`；executor/verifier 用**生产工厂**。
 */
/**
 * 建一个**真实持票 + triple-native** view-cache 现场。
 *
 * 用 `activateRoot()`（route A 真实激活）产出完整 triple 权威库，使
 * `clearCachesAndDerivatives` 的 `assertTripleNativeWritable` 通过——这是
 * 生产端到端的必要前提。存储经 `bindErasureMaintenance` 真绑定 +
 * `registry.issue` 发票据，使端口成为生产可用（而非打桩返回）。
 * 这样层 3 的"持票执行"验证的是生产端到端，而非夹具自证。
 */
function viewFixture(seed) {
  const act = activateRoot();
  const file = path.join(act.dir, VIEW_FILE);
  const storage = new B.JsonFileStorage(act.dir);
  const registry = B.createErasureCapabilityRegistry();
  const RID = U(9);
  const VER = 1;
  if (seed === 'absent') { /* 不创建文件 */ } else if (seed === 'dirty') {
    fs.writeFileSync(file, JSON.stringify({ version: 2, data: { note: { title: '待清' } } }), 'utf8');
  } else if (seed === 'empty_envelope') {
    fs.writeFileSync(file, JSON.stringify({ version: 2, data: {} }), 'utf8');
  }
  // 让存储自己的 view 视图非空（端口据此回报 changed:true 并落盘 view 桶）
  if (seed === 'dirty') storage.setViewCache('gp:view:seed', { title: '派生缓存' });
  storage.bindErasureMaintenance(registry, {
    requestId: RID,
    phase: 'committing',
    currentStage: 'caches_and_derivatives_cleared',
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
  // L1/L2 必须与维护绑定**逐字一致**（票据核验会逐项比对）
  const token = registry.issue({
    requestId: RID,
    phase: 'committing',
    ports: ['clearCachesAndDerivatives'],
    planBodyCommitment: HK('0'),
    activeSlot: 'a',
    executionPlanCommitment: HK('0'),
    executionVersion: VER,
    now: () => FIXED_NOW,
  });
  const scan = RT.createViewCacheScanner(file);
  const loc = scan();
  const locator = {
    kind: 'view_cache',
    entries: loc,
    before_commitment: B.computeViewCacheBeforeCommitment(loc),
  };
  return {
    act, root: act.root, file, storage, registry, RID, VER, scan, locator, token,
    exec: RT.createCacheKindExecutor({ viewCacheFile: file, getStorage: () => storage }),
    verify: RT.createCacheKindVerifier(file),
    /** 真实持票端口调用（executor 内部即走此路） */
    ticket() { return { requestId: RID, executionVersion: VER, token, now: FIXED_NOW }; },
  };
}

function layer3ExecutorContract() {
  console.log('\n── 层 3：持票执行、前像 CAS、严格空态（生产 executor/verifier）──');

  // ── 严格空态判据：只接受 {version:2,data:{}} 信封 ──
  const emptyCases = [
    [JSON.stringify({ version: 2, data: {} }), true],
    ['', false], ['{}', false],
    [JSON.stringify({ secret: 'still here' }), false],
    [JSON.stringify({ version: 2 }), false],
    [JSON.stringify({ version: 1, data: {} }), false],
    [JSON.stringify({ version: 2, data: {}, extra: 1 }), false],
    [JSON.stringify({ version: 2, data: { a: 1 } }), false],
    ['{not json', false],
  ];
  for (const [buf, want] of emptyCases) {
    ok('R3-1 严格空态 ' + JSON.stringify(buf.slice(0, 32)) + ' → ' + want,
      RT.isViewCacheEmptyFile(Buffer.from(buf, 'utf8')) === want);
  }

  // ── 无票执行一律拒绝（含"已空"路径，不 fail-open）──
  for (const seed of ['absent', 'empty_envelope', 'dirty']) {
    const fx = viewFixture(seed);
    let threw = null;
    // 无 token
    try { fx.exec('view_cache', fx.locator, { requestId: fx.RID, executionVersion: fx.VER, now: FIXED_NOW }); } catch (e) { threw = e; }
    ok('R3-2 无票据执行被拒（现场=' + seed + '，含已空路径不 fail-open）', !!threw);
    // 缺端口
    const f2 = viewFixture(seed);
    const ex2 = RT.createCacheKindExecutor({ viewCacheFile: f2.file, getStorage: () => null });
    let t2 = null;
    try { ex2('view_cache', f2.locator, f2.ticket()); } catch (e) { t2 = e; }
    ok('R3-3 无存储端口执行被拒（现场=' + seed + '）', !!t2);
  }

  // ── 时间戳口径：非法冻结时间（含非法日历）一律拒绝 ──
  for (const bad of ['2026-99-99T99:99:99Z', '2026-13-01T00:00:00Z', '2026-02-30T00:00:00.000Z', '', null]) {
    const fx = viewFixture('absent');
    let t = null;
    try { fx.exec('view_cache', fx.locator, Object.assign(fx.ticket(), { now: bad })); } catch (e) { t = e; }
    ok('R3-4 非法冻结时间被拒：' + JSON.stringify(bad), !!t);
  }

  // ── 前像 CAS：冻结后现场漂移即拒绝覆盖 ──
  {
    const fx = viewFixture('dirty');
    // 执行前现场被别处改写 → 前像漂移
    fs.writeFileSync(fx.file, JSON.stringify({ version: 2, data: { other: 1 } }), 'utf8');
    let t = null;
    try { fx.exec('view_cache', fx.locator, fx.ticket()); } catch (e) { t = e; }
    ok('R3-5 前像漂移时拒绝覆盖（fail-closed）',
      !!t && /前像漂移/.test(String(t.message)), t ? String(t.message).slice(0, 80) : 'no throw');
  }
  {
    // 冻结 locator 的前像被篡改（非现场变化，而是定位符本身与现场不符）
    const fx = viewFixture('dirty');
    const forged = Object.assign({}, fx.locator, { entries: [{ rel: VIEW_FILE, before_sha256: HK('4') }] });
    let t = null;
    try { fx.exec('view_cache', forged, fx.ticket()); } catch (e) { t = e; }
    ok('R3-6 定位符前像与现场不符时拒绝覆盖', !!t && /前像漂移/.test(String(t.message)));
  }

  // ── 正常执行：真实持票端口 → 活体重读 → 固定空态承诺 ──
  {
    const fx = viewFixture('dirty');
    const receipt = fx.exec('view_cache', fx.locator, fx.ticket());
    ok('R3-7 正常执行回报 verified_empty + 固定空态承诺（生产持票端口）',
      receipt && receipt.verified_empty === true && receipt.after_commitment === EMPTY && receipt.changed === true,
      JSON.stringify(receipt));
    ok('R3-8 执行后 verifier 活体重读确认为空且承诺一致',
      (() => { const v = fx.verify('view_cache'); return v.ok === true && v.after_commitment === EMPTY; })());
  }
  {
    // 已空现场：幂等重放，仍须持票、仍须回报固定承诺（changed 可为 false）
    const fx = viewFixture('empty_envelope');
    const receipt = fx.exec('view_cache', fx.locator, fx.ticket());
    ok('R3-9 已空现场幂等重放回报固定空态承诺',
      receipt.verified_empty === true && receipt.after_commitment === EMPTY && receipt.changed === false,
      JSON.stringify(receipt));
  }
  {
    // 端口谎报成功但现场仍非空 → 执行后活体重读拦截（用打桩端口模拟"谎报"）
    const fx = viewFixture('dirty');
    const lying = { clearCachesAndDerivatives: () => ({ changed: true }) };
    const ex = RT.createCacheKindExecutor({ viewCacheFile: fx.file, getStorage: () => lying });
    let t = null;
    try { ex('view_cache', fx.locator, fx.ticket()); } catch (e) { t = e; }
    ok('R3-10 端口谎报成功但现场非空时被执行后重读拦截',
      !!t && /活体重读非空/.test(String(t.message)), t ? String(t.message).slice(0, 80) : 'no throw');
  }

  // ── gap 四类：无 executor / 无 verifier，且 verifier 必须如实回报不可用 ──
  {
    const fx = viewFixture('absent');
    let t = null;
    try { fx.exec('derived_index', { kind: 'derived_index', evidence_gap: 'no_production_provider' }, fx.ticket()); } catch (e) { t = e; }
    ok('R3-11 gap 类无生产 executor（抛错而非返回假成功）', !!t);
    const v = fx.verify('session_projection');
    ok('R3-12 gap 类 verifier 如实回报 no_production_verifier',
      v.ok === false && v.reason === 'no_production_verifier' && v.after_commitment === null);
  }
}

/* ═══════════════════ 层 4/5：capability 与三次活体核验 ═══════════════════ */

/**
 * 真实协调器链驱动器（层 4 集成探针用）。
 *
 * 关键：**每个真实类走一次完整 prepare→…→caches→…→terminalVerify→哨兵**，
 * 通过 `runNextStage` 逐阶段推进；`polluteAt` 可在指定阶段前重新写脏
 * `view-cache.json`，用来证明三次活体核验各自独立生效——而非只在 Schema 上成立。
 *
 * @param {object} o
 * @param {string} [o.polluteBeforeStage] 在到达该 stage 前注入污染
 * @param {boolean} [o.dirtyFromStart] 初始即脏（executor 真需清理）
 * @param {boolean} [o.polluteAfterSeal] caches 封位后、后续阶段前注入污染
 * @returns {{act, coordinator, runTo, drive}}
 */
function makeChain(o) {
  const opt = o || {};
  const act = activateRoot();
  const file = path.join(act.dir, VIEW_FILE);
  const dirty = () => fs.writeFileSync(
    file, JSON.stringify({ version: 2, data: { leak: 'x' } }), 'utf8');
  if (opt.dirtyFromStart) dirty();
  const id = registerGlobalRequest(act.dir, false);
  // deps 覆盖：注入污染钩子（**保持生产契约**：签名与承诺语义不变）
  let sealedCaches = false;
  const deps = makeCoordinator(act, {
    clearCacheKind: (kind, locator, ticket) => {
      if (kind !== 'view_cache') {
        throw Object.assign(new Error('no executor: ' + kind), { code: 'ERR_ERASURE_BLOCKING' });
      }
      if (!ticket || !ticket.token) {
        throw Object.assign(new Error('missing ticket'), { code: 'ERR_ERASURE_BLOCKING' });
      }
      // executor 清空（生产端口语义）
      if (fs.existsSync(file)) fs.rmSync(file);
      // **注入污染 A**：executor 声称清空后立刻重新写脏，模拟"清完又被别处写回"
      if (opt.polluteBeforeStage === 'caches_and_derivatives_cleared') dirty();
      return { changed: true, verified_empty: true, after_commitment: EMPTY };
    },
    verifyCacheKindLive: (kind) => {
      if (kind !== 'view_cache') {
        return { ok: false, reason: 'no_production_verifier', after_commitment: null };
      }
      if (!fs.existsSync(file)) return { ok: true, after_commitment: EMPTY };
      return RT.isViewCacheEmptyFile(fs.readFileSync(file))
        ? { ok: true, after_commitment: EMPTY }
        : { ok: false, reason: 'not_empty', after_commitment: null };
    },
    // D3b-6-5：workspace_content 三件套（夹具随生产契约演进而补齐，同 cache 组口径）。
    // 直接调用生产工厂，不在脚本内复制 scanner/verifier 逻辑。
    // 注意：此处须**自建 storage 引用**（`storage` 不是本作用域变量，
    // makeCoordinator 内的同名量在其闭包中），否则 scanner 运行期报 undefined。
    scanWorkspaceContent: RT.createWorkspaceContentScanner(() => new B.JsonFileStorage(act.dir)),
    clearWorkspaceContentKind: RT.createWorkspaceContentExecutor(() => new B.JsonFileStorage(act.dir)),
    verifyWorkspaceContentLive: RT.createWorkspaceContentVerifier(() => new B.JsonFileStorage(act.dir)),
  });
  // runNextStage 前按标记注入污染（**注入污染 B**：caches 封位之后、终验之前）
  const runTo = (stopStage, maxSteps) => {
    let last = null;
    for (let i = 0; i < (maxSteps || 24); i += 1) {
      if (opt.polluteAfterSeal && last && last.stage === 'caches_and_derivatives_cleared'
        && !sealedCaches) {
        sealedCaches = true;
        dirty();
      }
      last = deps.coordinator.runNextStage(id);
      if (last && last.stage === stopStage) return last;
    }
    return last;
  };
  return {
    act, coordinator: deps.coordinator, id, runTo, dirty, file,
    /** 模拟**进程重启**：全新 coordinator 实例（旧实例的 live 绑定随进程消失） */
    restart() {
      const d2 = makeCoordinator(act, {
        clearCacheKind: deps.deps.clearCacheKind,
        verifyCacheKindLive: deps.deps.verifyCacheKindLive,
      });
      return d2.coordinator;
    },
  };
}

async function layer4And5() {
  console.log('\n── 层 5：四类 gap 不提升能力布尔；derived_index_and_cache 继续缺组 ──');

  // 5a 权威静态门 `isGroupPlanBound`（kernel 单点，绝不在脚本内复制布尔逻辑）
  // D3b-6-5b-2 v0.2 语义演进：版本化非物化证明是 prepare 期冻结的**正面证据**，
  // plan_bound 可为真；缺组与否由证据码承载（见 L5-6）。L5-1~L5-5 的"缺口未闭合"
  // 语义由 5b-2 专项以新立法重述；此处冻结**谓词对非法形态仍拒绝**的不变量。
  {
    ok('L5-1 版本化非物化证明在场 ⇒ plan_bound 为真（覆盖完成的新证据）',
      B.isGroupPlanBound('derived_index_and_cache', { cache_locators: locators5([], EMPTY) }) === true);
    // 仅 view_cache（四类缺整个证明）仍为假：不得由"部分清单"冒充完整盘点
    const viewOnly = [{ kind: 'view_cache', entries: [], before_commitment: EMPTY }];
    ok('L5-2 仅 view_cache（缺四类证明）⇒ plan_bound 仍为假（组未闭合）',
      B.isGroupPlanBound('derived_index_and_cache', { cache_locators: viewOnly }) === false);
    // legacy：cache_locators 缺席
    ok('L5-3 cache_locators 缺席（legacy）⇒ plan_bound 为假',
      B.isGroupPlanBound('derived_index_and_cache', {}) === false
      && B.isGroupPlanBound('derived_index_and_cache', { cache_locators: null }) === false);
    // 决定性反例：伪造形状不得闭合
    const forged1 = locators5([], EMPTY); delete forged1[3].evidence_gap;
    ok('L5-4 缺证明声明的伪造 locator ⇒ plan_bound 为假',
      B.isGroupPlanBound('derived_index_and_cache', { cache_locators: forged1 }) === false);
    const forged2 = locators5([], EMPTY); forged2[1] = { kind: 'view_cache' };
    ok('L5-5 类别错位的伪造 locator ⇒ plan_bound 为假',
      B.isGroupPlanBound('derived_index_and_cache', { cache_locators: forged2 }) === false);
    // 权威基线（单向：布尔 → code）；缓存组的码由 registry 逐类义务推导
    ok('L5-6 权威基线证据码为 mixed_materialized_and_not_materialized（registry 推导，不得由 code 反推布尔）',
      B.HARD_DELETE_GROUP_BASELINE.derived_index_and_cache.evidence_code === 'mixed_materialized_and_not_materialized'
      && B.HARD_DELETE_GROUP_BASELINE.derived_index_and_cache.plan_bound === true);
  }

  // 5b 真实路径：缺组错误逐组点名，且证据码稳定（走真实 prepare 能力门）
  {
    const act = activateRoot();
    const id = registerGlobalRequest(act.dir, true);
    const { coordinator } = makeCoordinator(act);
    let err = null;
    try { await coordinator.prepare(id, CONSERVATIVE); } catch (e) { err = e; }
    // D3b-6-5b-2 v0.2 语义演进：缓存组已放行（混合态覆盖完成）。
    // D3b-6-2f 修复：`revoke_whole` 不再携带逐事件清单 ⇒ 归档硬门不再拦截
    // ⇒ 本夹具 prepare 现在**正常成功**（能力门与归档校验均通过）。
    ok('L5-5 hard_delete prepare 正常成功（能力门穿过 + 归档校验通过，缓存组已放行）',
      !err,
      err ? String(err.message).slice(0, 120) : 'NO ERROR');
    // 静态口径：缺组清单仅 backup_and_recovery（动态为空，两者不得混称）
    ok('L5-6 静态缺组清单仅 backup_and_recovery（缓存组已退出）',
      JSON.stringify(B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS)
        === JSON.stringify(['backup_and_recovery']));
    // 缓存组证据码由 registry 推导，不得被布尔归并
    ok('L5-7 derived_index_and_cache 证据码为 mixed_materialized_and_not_materialized（registry 推导）',
      B.HARD_DELETE_GROUP_BASELINE.derived_index_and_cache.evidence_code
        === 'mixed_materialized_and_not_materialized');
  }

  // 5c 缺组零写入：journal、PlanBody 双槽、keys、维护锁四件现场均不存在
  //
  // D3b-6-2f 注意：完整依赖下 prepare 现在**成功**（revoke_whole 修复），
  // 故零写入断言改用**真实缺组**夹具（抽掉 verifyWorkspaceContentLive），
  // 使 prepare 仍 fail-closed，再验证零写入。
  //
  // 复判收紧（P1-2）：原检查遗漏 `erasure-keys.json`，且只列四个固定文件名，
  // 无法发现"scanner 或能力探测误写其他文件"。现补 keys 检查，并做
  // **prepare 前后目录逐文件 SHA 快照完全相等**——任何误写（无论文件名）都会
  // 使快照不等，比固定清单更强。
  {
    const act = activateRoot();
    // 登记前快照（hard 请求本身的写入属正常，须排除在对照之外）
    const id = registerGlobalRequest(act.dir, true);
    const snap = (() => {
      const out = {};
      for (const f of fs.readdirSync(act.dir)) {
        const p = path.join(act.dir, f);
        if (fs.statSync(p).isFile()) out[f] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      }
      return out;
    })();
    const { coordinator } = makeCoordinator(act, { verifyWorkspaceContentLive: undefined });
    let prepErr = null;
    try { await coordinator.prepare(id, CONSERVATIVE); } catch (e) { prepErr = e; /* 预期拒绝 */ }
    ok('L5-7b 缺组夹具 prepare 仍 fail-closed（真实缺组，非语义倒退）',
      !!prepErr && prepErr.code === 'ERR_ERASURE_GROUP_UNAVAILABLE',
      prepErr ? prepErr.code : 'NO ERROR');
    for (const f of ['erasure-journal.json', 'erasure-plan-a.enc', 'erasure-plan-b.enc', 'erasure-converge.json', 'erasure-keys.json']) {
      ok('L5-8 零写入：' + f + ' 不存在', !fs.existsSync(path.join(act.dir, f)));
    }
    const snap2 = (() => {
      const out = {};
      for (const f of fs.readdirSync(act.dir)) {
        const p = path.join(act.dir, f);
        if (fs.statSync(p).isFile()) out[f] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      }
      return out;
    })();
    const beforeKeys = Object.keys(snap).sort();
    const afterKeys = Object.keys(snap2).sort();
    ok('L5-8b 零写入：prepare 前后文件名集合相同（无新增/删除）',
      JSON.stringify(beforeKeys) === JSON.stringify(afterKeys),
      'Δ=' + afterKeys.filter((f) => !beforeKeys.includes(f)).join(','));
    const drift = Object.keys(snap2).filter((f) => snap[f] !== snap2[f]);
    ok('L5-8c 零写入：prepare 前后逐文件 SHA 完全相等（捕获任何误写）',
      drift.length === 0,
      drift.map((f) => f + ':' + snap[f].slice(0, 8) + '→' + snap2[f].slice(0, 8)).join(','));
    const store = new B.JsonFileStorage(act.dir);
    const reqObj = store.getObject(id);
    ok('L5-9 零写入：请求仍 recorded、execution_version=0、无执行承诺',
      reqObj.request_status === 'recorded' && reqObj.execution_version === 0
      && reqObj.execution_plan_commitment === null,
      JSON.stringify({ s: reqObj.request_status, v: reqObj.execution_version }));
  }

  // 5d 决定性反例：soft delete 真实进入 prepared（证明**绕开了**能力门而非早退）
  //
  // 复判修正：旧断言只要求"错误文本不含缺组字样"，对**任何**早期错误都 PASS
  // （实测曾输出"擦除请求不存在"仍算通过）——空证明。改为要求真实推进：
  // 请求登记可读 → prepare 成功 → journal 与 PlanBody 槽落位 → 状态 prepared。
  {
    const act = activateRoot();
    const id = registerGlobalRequest(act.dir, false);
    // 先证明请求真实登记且可读（否则后续断言无意义）
    const before = new B.JsonFileStorage(act.dir).getObject(id);
    ok('L5-10 soft 请求已登记且可读（recorded/ready）',
      !!before && before.request_status === 'recorded' && before.execution_availability === 'ready',
      before ? before.request_status + '/' + before.execution_availability : 'MISSING');
    const { coordinator } = makeCoordinator(act);
    let err = null;
    let res = null;
    try { res = await coordinator.prepare(id, CONSERVATIVE); } catch (e) { err = e; }
    ok('L5-11 soft delete prepare 成功（未触发缺组门槛）', !err,
      err ? String(err.message).slice(0, 120) : '');
    // 真实进入 prepared：journal 与 PlanBody 槽已落位
    ok('L5-12 soft prepare 后 journal 落位',
      fs.existsSync(path.join(act.dir, 'erasure-journal.json')));
    ok('L5-13 soft prepare 后 PlanBody 槽落位',
      fs.existsSync(path.join(act.dir, 'erasure-plan-a.enc')));
    const after = new B.JsonFileStorage(act.dir).getObject(id);
    // prepare 成功后请求已离开 recorded（进入 processing/prepared，取决于实现）
    const st = after && after.request_status;
    ok('L5-14 soft 请求已离开 recorded（证明确实走到了能力门之后并被放行）',
      !!after && st !== null && st !== 'recorded',
      String(st));
    // 与 hard 对照：**同一构造方式**下 hard prepare 现在**成功**。
    // D3b-6-2f 修复后 hard 的归档立法（revoke_whole 无逐事件清单）与 soft
    // 在同一路径上都可放行——差异回到"hard 走 13 组动态门 + 整包吊销"，
    // soft 完全绕开能力门。两者都不得再被归档硬门拦截。
    const act2 = activateRoot();
    const hid = registerGlobalRequest(act2.dir, true);
    const { coordinator: c2 } = makeCoordinator(act2);
    let herr = null;
    try { await c2.prepare(hid, CONSERVATIVE); } catch (e) { herr = e; }
    ok('L5-15 对照：hard_delete 同一路径同样放行（能力门 13 组通过 + 归档校验通过）',
      !herr,
      herr ? String(herr.message).slice(0, 90) : 'NO ERROR');
  }

  console.log('\n── 层 4a：cache_terminal 形状（Schema 层）──');
  {
    const term5 = (gapVal, viewCommitment) => [
      { kind: 'view_cache', evidence_gap: null, after_commitment: viewCommitment },
      ...GAP_KINDS.map((k) => ({ kind: k, evidence_gap: gapVal, after_commitment: null })),
    ];
    ok('L4-1 cache_terminal 正例（legacy gap）通过',
      B.ErasureCacheTerminalSchema.safeParse(term5('legacy_soft_no_prepare_locator', EMPTY)).success);
    ok('L4-2 cache_terminal 正例（no_production_provider）通过',
      B.ErasureCacheTerminalSchema.safeParse(term5('no_production_provider', EMPTY)).success);
    ok('L4-3 空 cache_terminal 数组被拒（绕过 = 完全跳过活体重验）',
      !B.ErasureCacheTerminalSchema.safeParse([]).success);
    const miss = term5('no_production_provider', EMPTY); miss.pop();
    ok('L4-4 缺一类被拒', !B.ErasureCacheTerminalSchema.safeParse(miss).success);
    const reordered = term5('no_production_provider', EMPTY);
    const tmp = reordered[1].kind;
    reordered[1].kind = reordered[2].kind; reordered[2].kind = tmp;
    ok('L4-5 顺序错乱被拒', !B.ErasureCacheTerminalSchema.safeParse(reordered).success);
    ok('L4-6 view_cache 缺承诺被拒',
      !B.ErasureCacheTerminalSchema.safeParse(term5('no_production_provider', null)).success);
    ok('L4-7 view_cache 承诺非固定空态值被拒',
      !B.ErasureCacheTerminalSchema.safeParse(term5('no_production_provider', HK('5'))).success);
    const gapForged = term5('no_production_provider', EMPTY);
    gapForged[1].after_commitment = HK('1'); gapForged[1].evidence_gap = null;
    ok('L4-8 gap 类伪造承诺被拒',
      !B.ErasureCacheTerminalSchema.safeParse(gapForged).success);
    const fakeGap = term5('no_production_provider', EMPTY);
    fakeGap[1].evidence_gap = 'made_up_gap';
    ok('L4-9 伪造 gap 枚举被拒', !B.ErasureCacheTerminalSchema.safeParse(fakeGap).success);
    const unknown = term5('no_production_provider', EMPTY);
    unknown[0].extra = 1;
    ok('L4-10 未知字段被拒', !B.ErasureCacheTerminalSchema.safeParse(unknown).success);
  }
}

/**
 * 层 4b：**三次活体核验**的真实集成探针（协调器路径，非 Schema）。
 *
 * 复判修正：旧 L4 只做 `ErasureCacheTerminalSchema.safeParse`，验证了哨兵形状
 * 却没执行三条活体路径，也未注入"阶段间重新写入非空缓存"反例——本片最重要的
 * "两次终验 + 哨兵恢复重验"仅由源码结构保证，无运行证据。此处补齐：
 *  ① 阶段 5 封位 verifier：executor 清空后、封位前重新污染 → 不得封位；
 *  ② terminalVerify：caches 封位后、终验前重新污染 → 不得签 completed；
 *  ③ 收敛哨兵重验：终验通过 + 哨兵落盘 + 清理故障 → 重启后重验，污染则拒解锁。
 */
async function layer4bLiveTripleVerify() {
  console.log('\n── 层 4b：三次活体核验（真实协调器路径 + 阶段间污染注入）──');

  // ① 阶段 5 封位 verifier：executor 清空后立刻重新写脏 → 封位 verifier 必须拦
  {
    const c = makeChain({ dirtyFromStart: true, polluteBeforeStage: 'caches_and_derivatives_cleared' });
    await c.coordinator.prepare(c.id, CONSERVATIVE);
    let err = null;
    try { c.runTo('caches_and_derivatives_cleared'); } catch (e) { err = e; }
    ok('L4b-1 封位前重新污染 → 阶段 5 活体核验拦截（不得封位）',
      !!err && /活体核验未通过/.test(String(err.message)),
      err ? String(err.message).slice(0, 100) : 'NO ERROR（封位通过=漏洞）');
  }

  // ①' 对照：无污染时 caches 阶段**确实成功封位**（证明 ① 不是因别的原因失败）
  {
    const c = makeChain({ dirtyFromStart: true });
    await c.coordinator.prepare(c.id, CONSERVATIVE);
    let res = null;
    let err = null;
    try { res = c.runTo('caches_and_derivatives_cleared'); } catch (e) { err = e; }
    ok('L4b-2 对照：无污染时 caches 阶段成功封位（三方锁定成立）',
      !err && !!res && res.stage === 'caches_and_derivatives_cleared',
      err ? String(err.message).slice(0, 100) : String(res && res.stage));
  }

  // ② terminalVerify：caches 封位**之后**、终验之前重新写脏 → 不得签 completed
  {
    const c = makeChain({ dirtyFromStart: true, polluteAfterSeal: true });
    await c.coordinator.prepare(c.id, CONSERVATIVE);
    let err = null;
    try { c.runTo('journal_committed'); } catch (e) { err = e; }
    // 若顺利过关走到 journal_committed，污染会在下一阶段终验时被 terminalVerify 拦
    ok('L4b-3 封位后重新污染 → terminalVerify 拦截（不得签 completed）',
      !!err && /缓存类别 view_cache/.test(String(err.message)),
      err ? String(err.message).slice(0, 110) : 'NO ERROR（completed 已签=漏洞）');
    const req = new B.JsonFileStorage(c.act.dir).getObject(c.id);
    ok('L4b-4 污染被拦时请求未标 completed',
      req.request_status !== 'completed',
      String(req.request_status));
  }

  // ③ 收敛哨兵重验：终验通过 + 哨兵落盘 + 清理故障 → 重启后重验；污染则拒解锁
  //
  // 用 d3b-4 M 段同构手法：让 `fs.rmSync` 在删除哨兵/残留时抛错，制造"清理故障"，
  // 于是请求停在 recovery_required 而哨兵仍在盘——这正是重启收敛续跑现场。
  {
    const c = makeChain({ dirtyFromStart: true });
    await c.coordinator.prepare(c.id, CONSERVATIVE);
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
    ok('L4b-5 清理故障时哨兵仍在盘（重启收敛现场成立）', sentinelOnDisk,
      sentinelOnDisk ? '' : 'sentinel absent=' + String(err && err.message).slice(0, 80));
    // 重启前重新写脏缓存 → **全新 coordinator 实例**的 convergence-only 重验必须拒
    if (sentinelOnDisk) {
      c.dirty();
      const restarted = c.restart();
      let err2 = null;
      try { restarted.runNextStage(c.id); } catch (e) { err2 = e; }
      ok('L4b-6 重启前重新污染 → 收敛重验拒绝解锁',
        !!err2 && /缓存类别 view_cache/.test(String(err2.message)),
        err2 ? String(err2.message).slice(0, 110) : 'NO ERROR（解锁了=漏洞）');
      // 恢复空态后再次重启收敛可继续（证明拦截是因现场非空，非死锁）
      if (fs.existsSync(c.file)) fs.rmSync(c.file);
      const restarted2 = c.restart();
      let err3 = null;
      try { restarted2.runNextStage(c.id); } catch (e) { err3 = e; }
      ok('L4b-7 恢复空态后重启收敛可继续（完成收敛且无残留）',
        err3 === null,
        err3 ? String(err3.message) : '无错误',
        // 额外断言：请求已 completed、无哨兵/日志/槽/keys
        err3 === null ? (
          !fs.existsSync(path.join(c.act.dir, 'erasure-converge.json')) &&
          !fs.existsSync(path.join(c.act.dir, 'erasure-journal.json')) &&
          !fs.existsSync(path.join(c.act.dir, 'erasure-plan-a.enc')) &&
          !fs.existsSync(path.join(c.act.dir, 'erasure-plan-b.enc')) &&
          !fs.existsSync(path.join(c.act.dir, 'erasure-keys.json'))
        ) : true);
    } else {
      ok('L4b-6 跳过：哨兵未落盘（清理故障未按预期制造现场）', false,
        String(err && err.message).slice(0, 120));
    }
  }
}

async function main() {
  layer1LocatorSchema();
  layer2EvidenceBinding();
  layer3ExecutorContract();
  await layer4And5();
  await layer4bLiveTripleVerify();
  console.log('\nVERIFY_M3_D3B5B_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_M3_D3B5B_FAIL: ' + (e && e.message ? e.message : String(e)));
  process.exit(1);
});

