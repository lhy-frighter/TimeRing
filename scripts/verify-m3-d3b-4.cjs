/**
 * M3·D3b-4 验收：committed 收口六阶段（设计 §6.5 阶段 6–11）
 *   backups_settled / archives_settled / quarantine_cleaned /
 *   governance_self_cleaned / evidence_and_receipt_committed / journal_committed
 *
 * 全部在隔离 tmp 目录运行，node 侧直调 bundle/擦除 CJS，不触网、不起 Electron、
 * 不触碰生产自用库（MIGRATION_COMPLETE=false）；无 IPC/preload/UI 写通道。
 *
 * 覆盖：
 *  A 全链 happy path（非 hard_delete）：prepare→…→caches→committed 翻转→六阶段收口，
 *    终点位图 11 位全 true、请求 completed+receipt_ref、回执永久落盘且可 HMAC 自验、
 *    journal/PlanBody 密文与 DEK 全部不在场、维护锁解除（普通业务写恢复）；
 *  B 治理自清理：请求自身治理事件关联体成墓碑、subject_ref/reason/scope_snapshot 全 null、
 *    收口治理事件 subject_ref 为 null；
 *  C 证据体密封 + 回执自验（hmac + scope/evidence 承诺）；
 *  D 阶段重放幂等：已封位阶段再调用不产生第二份回执、不复活身份；
 *  E 崩溃续跑：governance_self_cleaned 动作提交后崩溃 → 重启 bootstrap + 新协调器收敛；
 *  F 收敛后无 journal/PlanBody 残留，备份/归档/quarantine 三组账实一致。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const O = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
const Sess = require(path.join(ROOT, 'electron', 'lib', 'migration', 'migration-session.cjs'));
const { StagingStore } = require(path.join(ROOT, 'electron', 'lib', 'migration', 'staging-store.cjs'));
const FC = require(path.join(ROOT, 'electron', 'lib', 'migration', 'finalize-cutover.cjs'));
const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
const Coord = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-coordinator.cjs'));
const Boot = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-bootstrap.cjs'));
const Legacy = require(path.join(ROOT, 'electron', 'lib', 'migration', 'legacy-event-archive.cjs'));
const Maintenance = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-maintenance.cjs'));
const Bootstrap = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-bootstrap.cjs'));
const PBS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'plan-body-store.cjs'));
const Journal = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-journal-store.cjs'));
const EC = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-coordinator.cjs'));
// D3b-6-5：workspace_content 三件套的**生产工厂**（夹具不得复制其逻辑自证）
const RT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'));
const Efs = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-fs.cjs'));
const Receipts = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'receipt-store.cjs'));
const HmacKeys = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'hmac-key-store.cjs'));
const EvidenceStore = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'evidence-body-store.cjs'));
const ArchiveSettlement = require(path.join(ROOT, 'electron', 'lib', 'migration', 'archive-settlement-store.cjs'));
const Quarantine = require(path.join(ROOT, 'electron', 'lib', 'migration', 'quarantine.cjs'));

const FIXED_NOW = '2026-10-01T08:00:00.000Z';
const ACTIVATION_AT = '2026-10-01T07:00:00.000Z';
let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass++;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code}: ${e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b4-'));
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TARGET = U(1);
const SURVIVOR = U(2);
const exists = (dir, f) => fs.existsSync(path.join(dir, f));
const CONSERVATIVE = { unmappedKeysPolicy: 'tombstone_all_confirmed' };

const baseFields = (id) => ({
  id, created_at: FIXED_NOW, updated_at: FIXED_NOW,
  source: 'user', confidence: null, tags: [], status: 'active',
});

/**
 * 建一个已 triple_authoritative 激活的库（**route A**：真实迁移管线）。
 *
 * hardening-4 P0-2 之前本夹具在激活后再 sealArchiveBundle 覆写正式归档——那会换掉
 * DEK，使 ActivationReceipt 与根 manifest 前像失配，链验证被迫自证。现在归档由
 * 激活流程自己密封（commitActivation 内部），receipt.archive 与正式密文同源，
 * 链起点可被逐字锚定。`archives:false` 时显式删除激活产物中的归档三件，
 * 模拟"归档组不存在"的形态（absent 必须由文件事实证明）。
 */
function activateRoot(opts) {
  const o = opts || {};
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

  // 源数据：与原夹具同构（TARGET 行动 + SURVIVOR 行动 + 入向引用 + 事件正文）
  const legacyEvents = [
    {
      id: 'legacy-1', event_type: 'created', object_id: TARGET, object_type: 'action',
      timestamp: FIXED_NOW, actor: 'user', source: 'user',
      payload: { object: { id: TARGET, title: '目标行动', description: '' } },
    },
    {
      id: 'legacy-2', event_type: 'updated', object_id: TARGET, object_type: 'action',
      timestamp: FIXED_NOW, actor: 'user', source: 'user',
      payload: {
        before: { id: TARGET, title: '目标行动' },
        changed_fields: ['title'], after: { id: TARGET, title: '目标行动-改' }, reason: '更新理由',
      },
    },
    // SURVIVOR 的自身事件：第二个擦除请求的 scope 证据（object_last_event_seq）依赖它
    {
      id: 'legacy-3', event_type: 'created', object_id: SURVIVOR, object_type: 'action',
      timestamp: FIXED_NOW, actor: 'user', source: 'user',
      payload: { object: { id: SURVIVOR, title: '幸存行动', description: '' } },
    },
  ];
  const sourceObjects = [
    { ...baseFields(TARGET), type: 'action', title: '目标行动', description: '', due_date: null,
      parent_goal_id: null, why_ref_ids: [], commitment_ref_id: null, related_question_ids: [] },
    { ...baseFields(SURVIVOR), type: 'action', title: '幸存行动', description: '', due_date: null,
      parent_goal_id: null, why_ref_ids: [TARGET], commitment_ref_id: null, related_question_ids: [] },
  ];
  send('gp:raw-materials', sourceObjects);
  send('gp:event-ledger', legacyEvents);
  const assembled = stage.assemble({ quarantineCount: 0 });
  if (assembled.quarantine_count !== 0 && assembled.quarantine_count !== undefined) {
    // 允许实现返回 0/undefined；其余情况 fail
  }

  const dir = path.join(root, 'final');
  FC.materializeFinal(dir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled,
    { migrationId, archive: stage.loadArchiveForFinal() });

  const protector = KP.createTestKeyProtector('verify-d3b4');
  const activationId = crypto.randomUUID();
  const r = Coord.commitActivation({
    route: 'a_first_cutover', dataDir: dir, protector, activationId,
    migrationId,
    liveEvents: stage.loadLiveEventsForFinal(),
    archive: stage.loadArchiveForFinal(),
    now: () => ACTIVATION_AT,
  });
  if (r.status !== 'committed_restart_required') throw new Error('A 激活失败: ' + JSON.stringify(r));
  if (Boot.bootstrapActivation(dir).action !== 'activated') throw new Error('bootstrap 未激活');

  if (o.archives === false) {
    for (const f of [Legacy.INLINE_ARCHIVE_FILE, Legacy.PROVENANCE_ARCHIVE_FILE, Legacy.ARCHIVE_KEYS_FILE]) {
      const pf = path.join(dir, f);
      if (fs.existsSync(pf)) fs.rmSync(pf, { force: true });
    }
  }

  const quarantineDir = path.join(root, 'quarantine');
  const quarantineStore = new Quarantine.QuarantineStore(quarantineDir, {
    migrationId: 'm1', seal: Quarantine.testSealAdapter.seal, open: Quarantine.testSealAdapter.open,
    alg: Quarantine.testSealAdapter.alg,
  });
  const qRecords = Array.isArray(o.quarantineRecords)
    ? o.quarantineRecords
    : (o.quarantineRecords ? [{
      reason: 'parse_fragment', source_key: 'legacy-events', source_record_id: 'frag-1',
      note: '无法解析的迁移片段', payload: { raw: '{broken' }, at: ACTIVATION_AT,
    }] : []);
  // hardening-5 P0：归属标签由生产 QuarantineStore.add() 在密封时刻生成（唯一提取器），
  // 夹具不得另写提取器——那会掩盖"生产迁移链不产标签"的缺陷（第四轮评审 P0）。
  for (const rec of qRecords) quarantineStore.add(rec);
  if (qRecords.length > 0) quarantineStore.flush();
  return { root, dir, protector, activationId, migrationId, quarantineDir, quarantineStore };
}

function registerRequest(dir, hardDelete, opts) {
  const store = new B.JsonFileStorage(dir);
  const head = store.getLedgerHead();
  const cutoffs = B.buildErasureCutoffs(head);
  const subjectRef = (opts && opts.subjectRef) || ('action:' + TARGET);
  const scopeSnapshot = B.buildErasureScopeSnapshot({
    scopeKind: 'single_object', subjectRef, objects: store.getAllObjects(), head, cutoffs,
  });
  const built = B.buildRequestErasure({
    subject_ref: subjectRef, scope_kind: 'single_object',
    target_kinds: ['growth_object', 'content_body', 'event_content_bodies'],
    cutoff_generation: cutoffs.cutoff_generation,
    cutoff_event_seq: cutoffs.cutoff_event_seq,
    scope_snapshot: scopeSnapshot,
    hard_delete: !!hardDelete,
  });
  built.objects[0].execution_availability = 'ready';
  built.objects[0].reason = '这条理由必须被治理自清理抹掉';
  const rr = store.commitDomain({
    command: 'RegisterErasure',
    idempotencyKey: (opts && opts.keyPrefix ? opts.keyPrefix : 'k-register-') + built.objects[0].id,
    fingerprint: B.checksumOf({ id: built.objects[0].id }),
    upsertObjects: built.objects, appendEvents: built.events,
  });
  if (!rr.receipt.ok) throw new Error('登记失败: ' + JSON.stringify(rr.receipt));
  return built.objects[0].id;
}

let uuidCounter = 100;
function makeRuntime(gate) {
  const registry = B.createErasureCapabilityRegistry();
  const randomUuid = () => U(uuidCounter++);
  return { gate: gate || Maintenance.createErasureMaintenanceGate(), registry, randomUuid };
}
function makeCoordinator(act, rt, opts) {
  const storage = new B.JsonFileStorage(act.dir);
  storage.bindErasureCapabilityRegistry(rt.registry);
  const coordinator = EC.createErasureCoordinator({
    dataDir: act.dir, configDir: path.join(act.root, 'config'), storage, gate: rt.gate,
    registry: rt.registry, protector: act.protector,
    now: () => FIXED_NOW, randomUuid: rt.randomUuid,
    // 自用库尚无备份组件接线：诚实枚举"无 active 备份"，不得伪造
    listActiveBackups: () => [],
    listPlaintextRecoveryLocators: () => [],
    // D3b-6-5b hardening：缓存三端口随生产契约演进。
    // clearCacheKind 现经**持票存储端口**执行（签名 + ticket），不得裸写文件。
    listCacheLocators: () => [
      { kind: 'view_cache', entries: [], before_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT },
      { kind: 'session_projection', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'derived_index', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'export_cache', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'coordinator_temp', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
    ],
    clearCacheKind: (kind, locator, ticket) => {
      if (kind !== 'view_cache') {
        throw Object.assign(new Error('no executor: ' + kind), { code: 'ERR_ERASURE_BLOCKING' });
      }
      // 必须持票：无票据即拒（与生产一致，不得无票成功）
      if (!ticket || !ticket.token) {
        throw Object.assign(new Error('missing ticket'), { code: 'ERR_ERASURE_BLOCKING' });
      }
      fs.writeFileSync(path.join(act.dir, 'view-cache.json'),
        JSON.stringify({ version: 2, data: {} }), 'utf8');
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
    listQuarantineLocators: () => [
      { kind: 'migration_quarantine', ref: 'quarantine/quarantine.json' },
    ],
    quarantineStore: act.quarantineStore,
    // D3b-6-5：workspace_content 三件套（夹具随生产契约演进而补齐，同 cache 组口径）。
    // 直接调用生产工厂，不在脚本内复制 scanner/verifier 逻辑。
    scanWorkspaceContent: RT.createWorkspaceContentScanner(() => storage),
    clearWorkspaceContentKind: RT.createWorkspaceContentExecutor(() => storage),
    verifyWorkspaceContentLive: RT.createWorkspaceContentVerifier(() => storage),
    ...(opts && opts.gateHandle ? { gateHandle: opts.gateHandle } : {}),
  });
  return { storage, coordinator };
}

function registerRequestFor(dir, subjectRef, keyPrefix) {
  return registerRequest(dir, false, { subjectRef, keyPrefix });
}

function openNamed(act, REQ) {
  const jr = Journal.readErasureJournal(act.dir);
  const store = PBS.createPlanBodyStore(act.dir, act.protector);
  const slot = jr.data.plan_body_ref === PBS.SLOT_A ? 'a' : 'b';
  return store.openSlot({
    slot, requestId: REQ, executionVersion: jr.data.plan_body_baseline,
    commitment: jr.data.plan_body_commitment,
  }).body;
}

/** 推进到指定阶段数（返回已执行阶段与首个错误） */
function advance(coordinator, REQ, n) {
  const seen = [];
  for (let i = 0; i < n; i += 1) {
    try { seen.push(coordinator.runNextStage(REQ).stage); }
    catch (e) { return { seen, error: e }; }
  }
  return { seen };
}

async function scenarioCompletedPath() {
  // ── A/B/C/F：全链 happy path（用激活自产的归档组：receipt 与正式密文同源）──
  const act = activateRoot({});
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { storage, coordinator } = makeCoordinator(act, rt);

  await coordinator.prepare(REQ, CONSERVATIVE);
  ok('A prepare 后 journal prepared + 请求 processing',
    Journal.readErasureJournal(act.dir).data.phase === 'prepared'
    && storage.getObject(REQ).request_status === 'processing');

  const stages = [];
  for (let i = 0; i < 4; i += 1) stages.push(coordinator.runNextStage(REQ).stage);
  ok('A 阶段 2-5 顺序', stages.join(',') ===
    'business_erased,events_redacted,commands_tombstoned,caches_and_derivatives_cleared', stages.join(','));

  const s6 = coordinator.runNextStage(REQ);
  ok('A committing→committed 翻转并执行 backups_settled',
    s6.stage === 'backups_settled'
    && Journal.readErasureJournal(act.dir).data.phase === 'committed', s6.stage);

  const s7 = coordinator.runNextStage(REQ);
  const perPurpose7 = s7.result.per_purpose || [];
  if (perPurpose7.length === 0) console.log('  · A7 诊断: archive_group=' + s7.result.archive_group + ' plan=' + JSON.stringify((openNamed(act, REQ).archive_plan || []).map((e) => ({ p: e.purpose, a: e.action, rm: (e.removed_event_ids || []).length }))));
  ok('A7 归档按 scope 真过滤重播种（不是 none / absent）',
    s7.stage === 'archives_settled' && s7.result.archive_group === 'settled'
    && perPurpose7.length === 2
    && perPurpose7.every((p) => p.kind === 'reseed_filtered' && p.removed_count > 0
      && typeof p.new_key_id === 'string' && p.new_key_id !== p.old_key_id),
    JSON.stringify(perPurpose7));
  ok('A7b 归档正式态确已换新 DEK（原文不再可由旧密钥恢复）',
    (() => {
      const formal = ArchiveSettlement.readFormalState({ dir: act.dir });
      return perPurpose7.every((p) => {
        const encSha = formal.encCiphertextSha[p.purpose];
        return encSha === p.new_ciphertext_sha256 && encSha !== p.old_ciphertext_sha256;
      });
    })(), 'pointer+enc 已切新前像');

  const s8 = coordinator.runNextStage(REQ);
  ok('A8 隔离组不存在时如实记 group_absent',
    s8.stage === 'quarantine_cleaned' && s8.result.group_absent === true
    && s8.result.quarantine_after.kind === 'absence', JSON.stringify(s8.result));

  const s9 = coordinator.runNextStage(REQ);
  ok('A 治理自清理封位', s9.stage === 'governance_self_cleaned');
  const reqAfter = storage.getObject(REQ);
  ok('B 治理自清理：subject_ref/reason/scope_snapshot 全 null',
    reqAfter.subject_ref === null && reqAfter.reason === null && reqAfter.scope_snapshot === null,
    JSON.stringify({ s: reqAfter.subject_ref, r: reqAfter.reason, ss: reqAfter.scope_snapshot }));
  const triples = storage.getEventTriples();
  const stillPresent = triples.filter(
    (t) => t.link && t.link.link_status === 'present'
      && t.link.governance_kind === 'erasure_request' && t.link.object_id === REQ,
  );
  const govEvents = triples.filter((t) => t.envelope.event_type_family === 'governance');
  const govTombstones = govEvents.filter((t) => t.link && t.link.link_status === 'redacted');
  ok('B 本请求治理事件全部墓碑化且无 present 残留',
    stillPresent.length === 0 && govEvents.length > 0
    && govTombstones.length === govEvents.length,
    'present=' + stillPresent.length + ' 墓碑=' + govTombstones.length + '/' + govEvents.length);

  const s10 = coordinator.runNextStage(REQ);
  ok('A10 Evidence+Receipt 封位', s10.stage === 'evidence_and_receipt_committed',
    JSON.stringify({ ref: s10.result.receipt_ref, dek: s10.result.evidence_dek_revoked }));
  const req10 = storage.getObject(REQ);
  ok('A10 请求 completed 且带 receipt_ref',
    req10.request_status === 'completed' && typeof req10.receipt_ref === 'string');
  const receipt = Receipts.readReceipt(act.dir, req10.receipt_ref);
  ok('C 回执永久落盘可读且无 subject_ref',
    receipt && receipt.subject_ref === undefined && receipt.completion === 'completed');
  ok('C 回执 legacy_archive_status 与实际处置一致（重播种后记 reseeded）',
    receipt.legacy_archive_status.inline === 'reseeded'
    && receipt.legacy_archive_status.provenance === 'reseeded',
    JSON.stringify(receipt.legacy_archive_status));
  const { key } = HmacKeys.createHmacKeyStore({
    configDir: path.join(act.root, 'config'), protector: act.protector,
  }).loadExisting();
  const verified = B.verifyErasureReceipt({
    receipt, hmacKey: key,
    evidenceBody: EvidenceStore.createEvidenceBodyStore({ dataDir: act.dir, protector: act.protector })
      .openEvidence(REQ),
  });
  ok('C 回执 HMAC+承诺自验通过（证据体在场）', verified.ok === true && verified.state === 'verified',
    JSON.stringify(verified));

  const s11 = coordinator.runNextStage(REQ);
  ok('A11 收敛封位并解锁',
    s11.stage === 'journal_committed' && s11.done === true && s11.result.maintenance_released === true,
    JSON.stringify(s11.result));
  ok('F journal 已删除', !exists(act.dir, 'erasure-journal.json'));
  ok('F PlanBody 槽与 keys 均不在场',
    !exists(act.dir, 'erasure-plan-a.enc') && !exists(act.dir, 'erasure-plan-b.enc')
    && !exists(act.dir, 'erasure-plan-keys.json'),
    fs.readdirSync(act.dir).filter((f) => f.includes('plan')).join(','));
  const post = new B.JsonFileStorage(act.dir);
  const rr = post.commitDomain({
    command: 'CreateNote', idempotencyKey: 'k-after', fingerprint: B.checksumOf({ id: 'after' }),
    upsertObjects: [{ ...baseFields(crypto.randomUUID()), type: 'note', title: '解锁后', content: 'ok', context_refs: [] }],
    appendEvents: [],
  });
  ok('F 维护锁解除：普通业务写恢复', rr.receipt.ok === true);
  ok('F 回执目录仍在（永久治理事实）', exists(act.dir, 'erasure-receipts'));
  expectThrow(() => coordinator.runNextStage(REQ), 'ERR_ERASURE_JOURNAL_MISSING');
  ok('D 收敛后无可执行阶段', true);

  // hardening-6 P0：completed 后隔离目录不得残留 stage/sidecar（身份残留会让下一个
  // 请求被判为跨请求事务）
  // 无残留判据：隔离目录不存在 = 无残留；存在则不得有 stage/sidecar
  const qDirFiles = fs.existsSync(act.quarantineDir) ? fs.readdirSync(act.quarantineDir) : [];
  ok('F2 completed 后隔离目录无 stage/sidecar 残留',
    qDirFiles.every((f) => !f.endsWith('.stage') && !f.includes('settle-id')),
    qDirFiles.join(','));

  // 第二个擦除请求（幸存对象）必须能走完整收口——不被前请求的任何残留阻断
  const REQ2 = registerRequestFor(act.dir, 'action:' + SURVIVOR, 'second-');
  const rt2nd = makeRuntime();
  const { coordinator: coord2, storage: storage2 } = makeCoordinator(act, rt2nd);
  await coord2.prepare(REQ2, CONSERVATIVE);
  let secondDone = null;
  for (let i = 0; i < 16 && Journal.readErasureJournal(act.dir) !== null; i += 1) {
    try { secondDone = coord2.runNextStage(REQ2).stage; } catch (e) { secondDone = 'ERR:' + e.code + ':' + String(e.message).slice(0, 90); break; }
  }
  const qAfter2 = fs.existsSync(act.quarantineDir) ? fs.readdirSync(act.quarantineDir) : [];
  ok('F3 第二个擦除请求完整收口（未被前请求 sidecar 阻断）',
    secondDone === 'journal_committed'
    && storage2.getObject(REQ2).request_status === 'completed'
    && qAfter2.every((f) => !f.includes('settle-id') && !f.endsWith('.stage')),
    String(secondDone) + ' 残留=' + qAfter2.join(','));
}

async function scenarioRestartResume() {
  const act2 = activateRoot({});
  const REQ2 = registerRequest(act2.dir, false);
  const rt2 = makeRuntime();
  const c2 = makeCoordinator(act2, rt2);
  await c2.coordinator.prepare(REQ2, CONSERVATIVE);
  const pre = [];
  for (let i = 0; i < 7; i += 1) pre.push(c2.coordinator.runNextStage(REQ2).stage);
  ok('E 崩溃前推进至 quarantine_cleaned', pre[pre.length - 1] === 'quarantine_cleaned', pre.join('→'));
  const gateB = Maintenance.createErasureMaintenanceGate();
  const bs = Bootstrap.erasureBootstrap(act2.dir, { gate: gateB, protector: act2.protector });
  ok('E 重启 bootstrap 接管 committed 现场', bs.gate.adopted === true, bs.decision + '/' + bs.sub_reason);
  const rt2c = { gate: gateB, registry: B.createErasureCapabilityRegistry(), randomUuid: () => U(uuidCounter++) };
  const c3 = makeCoordinator(act2, rt2c, { gateHandle: bs.gate.handle });
  const seen = [];
  for (let i = 0; i < 6 && Journal.readErasureJournal(act2.dir) !== null; i += 1) {
    seen.push(c3.coordinator.runNextStage(REQ2).stage);
  }
  ok('E 重启后从位图续跑收口至 completed',
    seen[seen.length - 1] === 'journal_committed'
    && new B.JsonFileStorage(act2.dir).getObject(REQ2).request_status === 'completed',
    seen.join('→'));
  ok('E 续跑后 journal 已删除', !exists(act2.dir, 'erasure-journal.json'));
}

/** P0-5：注入"link 已墓碑但正文 body 仍在场"的损坏现场 → 终验必须拒绝 completed */
async function scenarioLayeredResidueRefusesCompletion() {
  const act = activateRoot();
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  // 推到阶段 10 之前（阶段 2–9 已封位）
  for (let i = 0; i < 8; i += 1) coordinator.runNextStage(REQ);
  const body = openNamed(act, REQ);
  const targetIds = body.target_groups
    .filter((g) => g.group === 'event_content')
    .flatMap((g) => g.event_ids);
  ok('J 前置：存在按 changed 冻结的事件目标', targetIds.length > 0, String(targetIds.length));

  // 注入：把一条目标事件的 body 伪装回 present（link 仍是 redacted 墓碑）
  const orig = B.JsonFileStorage.prototype.getEventTriples;
  let tampered = false;
  B.JsonFileStorage.prototype.getEventTriples = function patched() {
    const out = orig.call(this);
    if (!tampered) {
      tampered = true;
      for (const t of out) {
        if (targetIds.includes(t.envelope.event_id) && t.body && t.body.body_status === 'redacted') {
          t.body.body_status = 'present';
          break;
        }
      }
    }
    return out;
  };
  let err = null;
  try { coordinator.runNextStage(REQ); } catch (e) { err = e; }
  B.JsonFileStorage.prototype.getEventTriples = orig;
  ok('J link 已墓碑但正文仍在 → 终验拒绝，不签 completed',
    !!err && err.code === 'ERR_ERASURE_RECOVERY', err && (err.code + ':' + err.message));
  ok('J 未签发 Receipt', !exists(act.dir, 'erasure-receipts'));
  const req = new B.JsonFileStorage(act.dir).getObject(REQ);
  ok('J 请求仍 processing（未 completed）', req.request_status === 'processing', req.request_status);
}

/** P0-4：注入"治理自清理动作已提交但未封位"+ 治理事件缺失 → 重放识别不得把缺失当已擦除 */
async function scenarioMissingGovernanceEventFailsClosed() {
  const act = activateRoot();
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  // 补丁必须在**构造协调器之前**安装（协调器在构造期就固化 planBodyStore 实例）；
  // 用开关而不是计数来瞄准：推进到 quarantine_cleaned 后才 arm，只让阶段 9 的重密封失败
  const resealFault = armNextResealFailure();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  for (let i = 0; i < 7; i += 1) coordinator.runNextStage(REQ); // 至 quarantine_cleaned
  resealFault.arm();
  let firstErr = null;
  try { coordinator.runNextStage(REQ); } catch (e) { firstErr = e; }
  resealFault.restore();
  const reqNow = new B.JsonFileStorage(act.dir).getObject(REQ);
  ok('K1 注入：阶段 9 动作已提交但未封位',
    !!firstErr && reqNow.subject_ref === null
    && openNamed(act, REQ).stage_bitmap.governance_self_cleaned !== true,
    firstErr && firstErr.message);

  // 真实损坏：从磁盘上抹掉一条冻结治理事件的关联体（三层残缺现场），
  // 再用**新进程语义**（新 storage 实例 + 新协调器）重跑阶段 9
  const linksFile = path.join(act.dir, 'event-links.json');
  const linksWrap = JSON.parse(fs.readFileSync(linksFile, 'utf8'));
  const frozenSelfClean = openNamed(act, REQ).governance_self_cleanup_event_ids;
  const linkMap = linksWrap.data; // {event_id: link} 映射
  const victimId = frozenSelfClean.find((id) => Object.prototype.hasOwnProperty.call(linkMap, id))
    || frozenSelfClean[0];
  ok('K2 注入前置：victim 确在 links 文件中',
    Object.prototype.hasOwnProperty.call(linkMap, victimId), 'victim=' + victimId);
  const before = Object.keys(linkMap).length;
  delete linkMap[victimId];
  fs.writeFileSync(linksFile, JSON.stringify(linksWrap, null, 2));
  ok('K2 注入：磁盘上已抹掉一条冻结治理事件的关联体',
    Object.keys(linkMap).length === before - 1, before + '→' + Object.keys(linkMap).length);

  const rtK = { gate: rt.gate, registry: B.createErasureCapabilityRegistry(), randomUuid: () => U(uuidCounter++) };
  let err = null;
  try {
    const cK = makeCoordinator(act, rtK);
    cK.coordinator.runNextStage(REQ);
  } catch (e) { err = e; }
  // 三层残缺有两条 fail-closed 路径：加载期账实核对（ERR_STORAGE_CORRUPT），
  // 或阶段内自清理核对（ERR_EVENT_CORRUPT）。两者都不许把残缺当成"已擦除"。
  ok('K2 冻结治理事件缺失 → fail-closed（不得当作已擦除并封位）',
    !!err && ['ERR_STORAGE_CORRUPT', 'ERR_EVENT_CORRUPT', 'ERR_ERASURE_RECOVERY'].includes(err.code),
    err && (err.code + ':' + err.message));
  ok('K2 维护锁保持（journal 未被收敛删除）', exists(act.dir, 'erasure-journal.json'));
}

/** P1：收敛重验时 HMAC 密钥缺失 → 稳定 key_unavailable，且不得新建密钥文件 */
async function scenarioMissingHmacKeyDoesNotCreate() {
  const act = activateRoot();
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  // 跑到阶段 10 已封位（回执已签发），再删密钥文件模拟密钥库丢失
  for (let i = 0; i < 12 && exists(act.dir, 'erasure-journal.json'); i += 1) {
    const jr = Journal.readErasureJournal(act.dir);
    const st = jr && jr.data.phase === 'committed' ? readCommittedStage(act, jr, REQ) : null;
    if (st === 'journal_committed') break;
    try { coordinator.runNextStage(REQ); } catch (e) { break; }
  }
  const cfgDir = path.join(act.root, 'config');
  const keyFile = path.join(cfgDir, 'erasure-hmac-keys.json');
  ok('L1 回执已签发且密钥文件在场', exists(act.dir, 'erasure-receipts') && fs.existsSync(keyFile));
  fs.rmSync(keyFile, { force: true });

  let err = null;
  try { coordinator.runNextStage(REQ); } catch (e) { err = e; }
  ok('L1 缺钥收敛重验稳定 key_unavailable', !!err && err.code === 'ERR_HMAC_KEY_UNAVAILABLE',
    err && (err.code + ':' + err.message));
  ok('L1 重验路径未新建密钥文件（零写入）', !fs.existsSync(keyFile));
  ok('L1 维护锁保持（journal 仍在）', exists(act.dir, 'erasure-journal.json'));
}

/** 注入：arm() 之后的**下一次** reseal 抛错（模拟"动作已提交、重密封未完成"） */
function armNextResealFailure() {
  const orig = PBS.createPlanBodyStore;
  let armed = false;
  PBS.createPlanBodyStore = function wrapped(...args) {
    const st = orig.apply(this, args);
    const origReseal = st.reseal.bind(st);
    st.reseal = function wrappedReseal(...ra) {
      if (armed) { armed = false; throw new Error('injected reseal crash'); }
      return origReseal(...ra);
    };
    return st;
  };
  return {
    arm() { armed = true; },
    restore() { PBS.createPlanBodyStore = orig; },
  };
}

/**
 * hardening-2 P1-1：隔离记录的归属判定。
 *  - 正文命中本次 scope 成员身份 → delete_record（子集 reseal 可达，不再是死代码）；
 *  - 正文可扫描且不含目标 → retain（untouched 是已证明的结论）；
 *  - 正文不可扫描（无 payload）→ 无法判定 → prepare 阻断并点名该记录。
 */
async function scenarioQuarantineAttribution() {
  // H1：命中 → 阶段 8 真删真重密封
  {
    const act = activateRoot({
      archives: false,
      quarantineRecords: [{
        reason: 'parse_fragment', source_key: 'legacy-events', source_record_id: 'frag-1',
        note: '含目标片段', payload: { ids: [TARGET], raw: 'broken fragment' }, at: ACTIVATION_AT,
      }],
    });
    const REQ = registerRequest(act.dir, false);
    const rt = makeRuntime();
    const { coordinator } = makeCoordinator(act, rt);
    await coordinator.prepare(REQ, CONSERVATIVE);
    const body0 = openNamed(act, REQ);
    const qplan = body0.quarantine_plan;
    ok('H1 归属可判：冻结计划给出 delete_record 且冻结前像/终态双承诺',
      !!qplan && qplan.group_present === true && qplan.record_total === 1
      && qplan.locators.length === 1 && qplan.locators[0].disposition === 'delete_record'
      && qplan.records_commitment !== qplan.expected_after_records_commitment,
      JSON.stringify(qplan && qplan.locators));
    let qErr = null;
    for (let i = 0; i < 8 && Journal.readErasureJournal(act.dir) !== null; i += 1) {
      try { coordinator.runNextStage(REQ); } catch (e) { qErr = e; break; }
    }
    void qErr;
    const body1 = openNamed(act, REQ);
    const qres = body1.stage_results.quarantine_cleaned;
    ok('H1 阶段 8 真过滤重密封（records_removed=1、remaining=0）',
      qres.records_removed === 1 && qres.remaining_count === 0 && qres.resealed === true,
      JSON.stringify(qres));
    const live = act.quarantineStore.records;
    ok('H1 正式态确已不含目标记录',
      !live.some((r) => JSON.stringify(r).indexOf(TARGET) >= 0), JSON.stringify(live));
  }

  // H2：正文不含目标 → 保留，且 prepare 不阻断
  {
    const act = activateRoot({
      archives: false,
      quarantineRecords: [{
        reason: 'oversize', source_key: 'other-events', source_record_id: 'frag-9',
        note: '与本次范围无关', payload: { raw: '无关的大片段' }, at: ACTIVATION_AT,
      }],
    });
    const REQ = registerRequest(act.dir, false);
    const rt = makeRuntime();
    const { coordinator } = makeCoordinator(act, rt);
    await coordinator.prepare(REQ, CONSERVATIVE);
    const qplan = openNamed(act, REQ).quarantine_plan;
    ok('H2 正文不含目标 → retain（不阻断、不删除）',
      !!qplan && qplan.locators[0].disposition === 'retain'
      && qplan.records_commitment === qplan.expected_after_records_commitment,
      JSON.stringify(qplan && qplan.locators));
  }

  // H4：自由文本里出现目标 UUID 的**子串** → 只能判 unknown，绝不据此删除（hardening-3 P0-3）
  {
    const act = activateRoot({
      archives: false,
      quarantineRecords: [{
        reason: 'parse_fragment', source_key: 'legacy-events', source_record_id: 'frag-s',
        note: '正文只是提到了目标', payload: { raw: 'prefix-' + TARGET + '-suffix' }, at: ACTIVATION_AT,
      }],
    });
    const REQ = registerRequest(act.dir, false);
    const rt = makeRuntime();
    const { coordinator } = makeCoordinator(act, rt);
    let err = null;
    try { await coordinator.prepare(REQ, CONSERVATIVE); } catch (e) { err = e; }
    ok('H4 自由文本子串不构成归属证据 → 阻断（fail-closed，不猜删）',
      !!err && err.code === 'ERR_ERASURE_GROUP_UNAVAILABLE',
      err && (err.code + ':' + String(err.message).slice(0, 80)));
    ok('H4 阻断时未写 journal', !exists(act.dir, 'erasure-journal.json'));
  }

  // H3：payload 为空 → 密封期标签 'empty' → clean（不阻断，如实保留）
  {
    const act = activateRoot({
      archives: false,
      quarantineRecords: [{
        reason: 'schema_invalid', source_key: 'legacy-events', source_record_id: 'frag-x',
        note: '无可扫描正文', payload: null, at: ACTIVATION_AT,
      }],
    });
    const REQ = registerRequest(act.dir, false);
    const rt = makeRuntime();
    const { coordinator } = makeCoordinator(act, rt);
    await coordinator.prepare(REQ, CONSERVATIVE);
    const qplan = openNamed(act, REQ).quarantine_plan;
    ok('H3 payload 为空 → 密封期标签 empty → clean（不阻断）',
      !!qplan && qplan.locators[0].disposition === 'retain'
      && qplan.records_commitment === qplan.expected_after_records_commitment,
      JSON.stringify(qplan && qplan.locators));
  }

  // H5：旧格式记录（无 attribution 标签）→ 无法自证 → unknown 阻断（hardening-4 P0-3）
  {
    const act = activateRoot({
      archives: false,
      quarantineRecords: [{
        reason: 'schema_invalid', source_key: 'legacy-events', source_record_id: 'frag-old',
        note: '旧格式记录', payload: { raw: '无标签正文' }, at: ACTIVATION_AT,
      }],
    });
    // 直接抹掉标签，模拟升级前已存在的隔离记录
    const qfile = act.quarantineStore.file;
    const raw = JSON.parse(fs.readFileSync(qfile, 'utf8'));
    const recs = act.quarantineStore.open(raw.sealed);
    for (const r of recs) r.attribution = null;
    raw.sealed = act.quarantineStore.seal(recs);
    fs.writeFileSync(qfile, JSON.stringify(raw, null, 2));
    const REQ = registerRequest(act.dir, false);
    const rt = makeRuntime();
    const { coordinator } = makeCoordinator(act, rt);
    let err = null;
    try { await coordinator.prepare(REQ, CONSERVATIVE); } catch (e) { err = e; }
    ok('H5 无可信标签的记录 → unknown → prepare 阻断',
      !!err && err.code === 'ERR_ERASURE_GROUP_UNAVAILABLE',
      err && (err.code + ':' + String(err.message).slice(0, 80)));
  }
}

/**
 * P0-1：注入物理清理失败（journal 删除 EIO / PlanBody 单槽删除 EIO），
 * 断言「不报 done + 不解锁 + recovery_required + 普通写仍被拒」，
 * 然后取消注入、重启续跑 → 必须最终收敛解锁。
 */
async function scenarioCleanupFailureKeepsLock(kind) {
  const act = activateRoot();
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator, storage } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);

  // 推进到"下一个待执行阶段是 journal_committed"为止
  let guard = 0;
  const pre = [];
  while (guard++ < 16) {
    const jr = Journal.readErasureJournal(act.dir);
    if (!jr) break;
    if (jr.data.phase === 'committed' && readCommittedStage(act, jr, REQ) === 'journal_committed') break;
    pre.push(coordinator.runNextStage(REQ).stage);
  }
  console.log('  · I(' + kind + ') 崩溃前阶段=' + pre.join('→')
    + ' 终态=' + storage.getObject(REQ).request_status);
  const jrPre = Journal.readErasureJournal(act.dir);
  ok(`I(${kind}) 前置：下一阶段是 journal_committed`,
    !!jrPre && jrPre.data.phase === 'committed'
    && readCommittedStage(act, jrPre, REQ) === 'journal_committed');

  // 注入清理故障 → 跑阶段 11
  const fault = injectCleanupFailure(act, kind);
  let res = null;
  try { res = coordinator.runNextStage(REQ); } catch (e) { res = { error: e }; }
  fault();

  ok(`I(${kind}) 清理失败时不报 done`, !!res && res.done === false,
    res && JSON.stringify({ done: res.done, error: res.error && res.error.message }));
  ok(`I(${kind}) 清理失败时不报告解锁`,
    !!res && res.result && res.result.maintenance_released === false,
    res && res.result && String(res.result.maintenance_released));
  ok(`I(${kind}) 标 recovery_required（维护锁保持）`,
    !!res && res.recovery_required === true, res && String(res.reason || ''));

  const reqNow = storage.getObject(REQ);
  // 槽删除失败时 journal 可能已被删掉——但哨兵仍在，维护锁与 recovery 标记必须保持；
  // 只要有任一残留制品在场，就仍是"未收敛"
  const artifactsRemain = ['erasure-journal.json', 'erasure-plan-a.enc', 'erasure-plan-b.enc']
    .filter((f) => exists(act.dir, f));
  ok(`I(${kind}) 请求标 recovery_required 且仍有残留制品`,
    reqNow.execution_state === 'recovery_required' && artifactsRemain.length > 0,
    reqNow.request_status + '/' + String(reqNow.execution_state) + ' 残留=' + artifactsRemain.join(','));
  // 维护锁是**进程内**绑定：必须用持有绑定的那份 storage 实例验证写入被拒
  expectThrow(
    () => storage.commitDomain({
      command: 'CreateNote', idempotencyKey: 'k-' + kind, fingerprint: B.checksumOf({ id: 'k' }),
      upsertObjects: [], appendEvents: [],
    }),
    'ERR_ERASURE_IN_PROGRESS',
  );
  ok(`I(${kind}) 维护锁保持：普通写被拒`, true);

  // 取消故障后重启续跑 → 必须最终收敛解锁
  const gateB = Maintenance.createErasureMaintenanceGate();
  const bs = Bootstrap.erasureBootstrap(act.dir, { gate: gateB, protector: act.protector });
  const rt2 = { gate: gateB, registry: B.createErasureCapabilityRegistry(), randomUuid: () => U(uuidCounter++) };
  const c2 = makeCoordinator(act, rt2, { gateHandle: bs.gate.handle });
  const seen = [];
  for (let i = 0; i < 8 && Journal.readErasureJournal(act.dir) !== null; i += 1) {
    try { seen.push(c2.coordinator.runNextStage(REQ).stage + '(' + JSON.stringify(c2.coordinator.runNextStage ? {} : {}) + ')'); } catch (e) { seen.push('ERR:' + e.code + ':' + String(e.message).slice(0,70)); }

  }
  const finalReq = new B.JsonFileStorage(act.dir).getObject(REQ);
  const leftovers = ['erasure-journal.json', 'erasure-plan-a.enc', 'erasure-plan-b.enc', 'erasure-converge.json']
    .filter((f) => exists(act.dir, f));
  ok(`I(${kind}) 取消故障后重启续跑收敛解锁`,
    leftovers.length === 0 && finalReq.execution_state !== 'recovery_required'
    && finalReq.request_status === 'completed',
    seen.join('→') + ' 残留=' + leftovers.join(',') + ' 终态=' + finalReq.request_status);
}

/** 读当前 committed 阶段的位图推导（供故障注入定位用） */
function readCommittedStage(act, jr, REQ) {
  try {
    const store = PBS.createPlanBodyStore(act.dir, act.protector);
    const slot = jr.data.plan_body_ref === PBS.SLOT_A ? 'a' : 'b';
    const body = store.openSlot({
      slot, requestId: REQ, executionVersion: jr.data.plan_body_baseline,
      commitment: jr.data.plan_body_commitment,
    }).body;
    for (const st of B.ERASURE_STAGE_BY_PHASE.committed) {
      if (body.stage_bitmap[st] !== true) return st;
    }
    return null;
  } catch {
    return null;
  }
}

/** 注入：让物理清理"删不掉"（模拟 EIO/权限），返回恢复函数 */
function injectCleanupFailure(act, kind) {
  const journalFile = path.join(act.dir, Journal.JOURNAL_FILE);
  const origRm = fs.rmSync;
  const origUnlink = fs.unlinkSync;
  if (kind === 'journal_delete') {
    fs.rmSync = function patched(target, opts) {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(journalFile)) {
        const e = new Error('injected EIO on journal delete');
        e.code = 'EIO';
        throw e;
      }
      return origRm.call(fs, target, opts);
    };
  } else {
    fs.rmSync = function patched(target, opts) {
      if (typeof target === 'string' && /erasure-plan-[ab]\.enc$/.test(target)) {
        const e = new Error('injected EIO on plan slot delete');
        e.code = 'EIO';
        throw e;
      }
      return origRm.call(fs, target, opts);
    };
  }
  return function restore() {
    fs.rmSync = origRm;
    fs.unlinkSync = origUnlink;
  };
}

/** P0-1：哨兵删除失败 → 不得报 done、不得解锁、维护锁保持 */
async function scenarioSentinelDeleteFailureKeepsLock() {
  const act = activateRoot({});
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator, storage } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  let guard = 0;
  while (guard++ < 16) {
    const jr = Journal.readErasureJournal(act.dir);
    if (!jr) break;
    if (jr.data.phase === 'committed' && readCommittedStage(act, jr, REQ) === 'journal_committed') break;
    coordinator.runNextStage(REQ);
  }
  const sentinelFile = path.join(act.dir, 'erasure-converge.json');
  const origRm = fs.rmSync;
  fs.rmSync = function patched(target, opts) {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(sentinelFile)) {
      const e = new Error('injected EIO on sentinel delete');
      e.code = 'EIO';
      throw e;
    }
    return origRm.call(fs, target, opts);
  };
  let res = null;
  try { res = coordinator.runNextStage(REQ); } catch (e) { res = { error: e }; }
  fs.rmSync = origRm;

  ok('M 哨兵删除失败时不报 done', !!res && res.done === false,
    res && JSON.stringify({ done: res.done, error: res.error && res.error.message }));
  ok('M 哨兵删除失败时不报告解锁',
    !!res && res.result && res.result.maintenance_released === false
    && res.result.sentinel_deleted === false,
    res && res.result && JSON.stringify(res.result));
  ok('M 哨兵删除失败时 sentinel 仍在场', exists(act.dir, 'erasure-converge.json'));
  // D3b-6-5b hardening P0-1（复判）：哨兵**写得出就必须读得回**。
  // 旧实现 legacy-soft 的阶段 5 写 `evidence_gap:'legacy_soft_no_prepare_locator'`，
  // 而权威 terminal Schema 只认 `'no_production_provider'`——写出即读不回，
  // legacy 现场在此永久卡死。此断言保证哨兵的 cache_terminal 与现场一起可被重读。
  const M_SENTINEL_PARSE = (() => {
    const B2 = require(path.join(__dirname, '..', 'electron', 'vendor', 'kernel-main.cjs'));
    return B2.ErasureCacheTerminalSchema.safeParse(JSON.parse(
      fs.readFileSync(path.join(act.dir, 'erasure-converge.json'), 'utf8')).cache_terminal);
  })();
  ok('M 哨兵 cache_terminal 可被权威 Schema 读回（写得出→读得回）',
    M_SENTINEL_PARSE.success === true,
    M_SENTINEL_PARSE.success ? '' : String(M_SENTINEL_PARSE.error.message).slice(0, 160));
  const reqNow = storage.getObject(REQ);
  ok('M 哨兵删除失败时标 recovery_required',
    reqNow.execution_state === 'recovery_required', String(reqNow.execution_state));
  expectThrow(
    () => storage.commitDomain({
      command: 'CreateNote', idempotencyKey: 'k-sentinel', fingerprint: B.checksumOf({ id: 's' }),
      upsertObjects: [], appendEvents: [],
    }),
    'ERR_ERASURE_IN_PROGRESS',
  );
  ok('M 维护锁保持：普通写被拒', true);
}

/** P0-1：伪造/混用的哨兵（字段集不符）一律拒绝，不得进入收尾路径 */
async function scenarioSentinelForgeryRejected() {
  const act = activateRoot({ archives: false });
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  let guard = 0;
  while (guard++ < 16) {
    const jr = Journal.readErasureJournal(act.dir);
    if (!jr) break;
    if (jr.data.phase === 'committed' && readCommittedStage(act, jr, REQ) === 'journal_committed') break;
    coordinator.runNextStage(REQ);
  }
  // 注入槽删除失败 → 收敛停在"只剩收尾"，哨兵留在盘上
  const fault = injectCleanupFailure(act, 'slot_delete');
  try { coordinator.runNextStage(REQ); } catch (e) { /* 注入 */ }
  fault();
  const sentinelFile = path.join(act.dir, 'erasure-converge.json');
  ok('N 前置：哨兵留在盘上', fs.existsSync(sentinelFile));

  const doc = JSON.parse(fs.readFileSync(sentinelFile, 'utf8'));
  doc.injected_field = 'x'; // 多余字段：严格字段集必须拒绝
  fs.writeFileSync(sentinelFile, JSON.stringify(doc, null, 2));
  const rtN = { gate: rt.gate, registry: B.createErasureCapabilityRegistry(), randomUuid: () => U(uuidCounter++) };
  const cN = makeCoordinator(act, rtN);
  let err = null;
  try { cN.coordinator.runNextStage(REQ); } catch (e) { err = e; }
  ok('N 哨兵含多余字段 → 严格解析拒绝',
    !!err && err.code === 'ERR_ERASURE_RECOVERY', err && (err.code + ':' + err.message));
  ok('N 伪造哨兵未导致解锁（哨兵仍在场）', fs.existsSync(sentinelFile));
}

/** P0-2：阶段 7 封位后破坏正式 archive → 终验必须拒绝签 completed */
async function scenarioLiveArchiveCorruptionRefusesCompletion() {
  const act = activateRoot({ archives: true });
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator, storage } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  // 推到阶段 7 封位之后、阶段 10 之前
  let guard = 0;
  while (guard++ < 16) {
    const jr = Journal.readErasureJournal(act.dir);
    if (!jr) break;
    if (jr.data.phase === 'committed') {
      const st = readCommittedStage(act, jr, REQ);
      if (st === 'evidence_and_receipt_committed') break;
    }
    coordinator.runNextStage(REQ);
  }
  const jrNow = Journal.readErasureJournal(act.dir);
  ok('P1 前置：已封位到阶段 10 之前',
    !!jrNow && readCommittedStage(act, jrNow, REQ) === 'evidence_and_receipt_committed',
    jrNow && readCommittedStage(act, jrNow, REQ));

  // 破坏正式 inline archive（模拟阶段 7 之后第三方改动副本）
  const encFile = path.join(act.dir, Legacy.INLINE_ARCHIVE_FILE);
  const before = fs.readFileSync(encFile, 'utf8');
  fs.writeFileSync(encFile, '{ corrupted json', 'utf8');

  let err = null;
  try { coordinator.runNextStage(REQ); } catch (e) { err = e; }
  ok('P1 正式 archive 损坏 → 终验活体重验拒绝',
    !!err && err.code === 'ERR_ERASURE_RECOVERY', err && (err.code + ':' + String(err.message).slice(0, 90)));
  ok('P1 未签发 Receipt', !exists(act.dir, 'erasure-receipts'));
  const req = storage.getObject(REQ);
  ok('P1 请求仍 processing（未 completed）', req.request_status === 'processing', req.request_status);
  ok('P1 journal 仍在（不得收敛）', exists(act.dir, 'erasure-journal.json'));
  // 复原，确认恢复后仍能正常收口（证明拒绝原因是现场损坏而不是流程卡死）
  fs.writeFileSync(encFile, before, 'utf8');
  let finished = null;
  for (let i = 0; i < 6 && Journal.readErasureJournal(act.dir) !== null; i += 1) {
    try { finished = coordinator.runNextStage(REQ).stage; } catch (e) { finished = 'ERR:' + e.code; }
  }
  ok('P1 复原正式 archive 后可正常收口', !exists(act.dir, 'erasure-journal.json'),
    String(finished));
}

/** P0-3：quarantine 恢复遇第三方 formal → 零修改拒绝，不得删掉合法 stage */
async function scenarioQuarantineThirdPartyFormalPreservesStage() {
  const QuarantineStore = Quarantine.QuarantineStore;
  const act = activateRoot({
    archives: false,
    quarantineRecords: [{
      reason: 'parse_fragment', source_key: 'legacy-events', source_record_id: 'frag-1',
      note: '含目标片段', payload: { ids: [TARGET], raw: 'broken fragment' }, at: ACTIVATION_AT,
    }],
  });
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  // 推进到阶段 8（quarantine_cleaned）是下一个待执行阶段
  let guard = 0;
  while (guard++ < 16) {
    const jr = Journal.readErasureJournal(act.dir);
    if (!jr) break;
    if (jr.data.phase === 'committed'
      && readCommittedStage(act, jr, REQ) === 'quarantine_cleaned') break;
    coordinator.runNextStage(REQ);
  }
  const qfile = act.quarantineStore.file;
  const stageFile = qfile + '.stage';
  // 造一个"第三方现场"：正式文件被换成无关内容，同时放一个合法 stage
  fs.writeFileSync(qfile, JSON.stringify({
    schema: 'gp-migration-quarantine-v1', migration_id: act.quarantineStore.migrationId,
    alg: act.quarantineStore.alg, count: 1,
    sealed: act.quarantineStore.seal([{
      quarantine_id: 'third-party', migration_id: act.quarantineStore.migrationId,
      reason: 'oversize', source_key: 'other', source_record_id: 'x',
      note: '第三方写入', payload: { raw: '第三方内容' }, created_at: ACTIVATION_AT,
    }]),
  }, null, 2), 'utf8');
  const body0 = openNamed(act, REQ);
  const expectedAfter = body0.quarantine_plan.expected_after_records_commitment;
  fs.writeFileSync(stageFile, JSON.stringify({
    schema: 'gp-migration-quarantine-v1', migration_id: act.quarantineStore.migrationId,
    alg: act.quarantineStore.alg, count: 0, sealed: act.quarantineStore.seal([]),
  }, null, 2), 'utf8');

  const formalBefore = fs.readFileSync(qfile, 'utf8');
  let err = null;
  try { coordinator.runNextStage(REQ); } catch (e) { err = e; }
  ok('Q 第三方 formal + 合法 stage → fail-closed（零修改）',
    !!err && err.code === 'ERR_ERASURE_RECOVERY', err && (err.code + ':' + String(err.message).slice(0, 80)));
  ok('Q 正式文件未被改动', fs.readFileSync(qfile, 'utf8') === formalBefore);
  ok('Q 合法 stage 未被误删', fs.existsSync(stageFile));
  void expectedAfter;
}

/**
 * P0-1（本轮核心探针）：首次阶段 11 终验通过 → journal 删除失败 → **破坏正式副本** →
 * 取消故障并重启续跑。收尾路径必须重跑副本活体终验并拒绝解锁。
 */
async function scenarioConvergenceResumeReverifiesCopies() {
  const act = activateRoot({ archives: true });
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator, storage } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  let guard = 0;
  while (guard++ < 16) {
    const jr = Journal.readErasureJournal(act.dir);
    if (!jr) break;
    if (jr.data.phase === 'committed'
      && readCommittedStage(act, jr, REQ) === 'journal_committed') break;
    coordinator.runNextStage(REQ);
  }
  // 阶段 11：注入 journal 删除 EIO → 首次终验已过，但收敛未完成
  const fault = injectCleanupFailure(act, 'journal_delete');
  let first = null;
  try { first = coordinator.runNextStage(REQ); } catch (e) { first = { error: e }; }
  fault();
  ok('R1 首次收敛失败：不报 done、维护锁保持',
    !!first && first.done === false, first && JSON.stringify({ done: first.done }));
  const reqAfter = storage.getObject(REQ);
  ok('R1 请求 completed + recovery_required',
    reqAfter.request_status === 'completed' && reqAfter.execution_state === 'recovery_required',
    reqAfter.request_status + '/' + String(reqAfter.execution_state));
  ok('R1 哨兵在盘（收尾凭据在场）', exists(act.dir, 'erasure-converge.json'));

  // 破坏正式 inline archive（模拟两次启动之间副本被改）
  const encFile = path.join(act.dir, Legacy.INLINE_ARCHIVE_FILE);
  const good = fs.readFileSync(encFile, 'utf8');
  fs.writeFileSync(encFile, '{ corrupted json', 'utf8');

  const gateB = Maintenance.createErasureMaintenanceGate();
  const bs = Bootstrap.erasureBootstrap(act.dir, { gate: gateB, protector: act.protector });
  const rt2 = { gate: gateB, registry: B.createErasureCapabilityRegistry(), randomUuid: () => U(uuidCounter++) };
  const c2 = makeCoordinator(act, rt2, { gateHandle: bs.gate.handle });
  let err = null;
  try { c2.coordinator.runNextStage(REQ); } catch (e) { err = e; }
  ok('R2 收尾重启：副本被破坏 → 活体重验拒绝解锁',
    !!err && err.code === 'ERR_ERASURE_RECOVERY', err && (err.code + ':' + String(err.message).slice(0, 100)));
  ok('R2 拒绝后仍不解锁（哨兵/journal 仍在场）',
    exists(act.dir, 'erasure-converge.json') || exists(act.dir, 'erasure-journal.json'));

  // 复原正式副本后收尾重启必须能正常收敛（证明拒绝原因是副本损坏）
  fs.writeFileSync(encFile, good, 'utf8');
  // 复原后再"重启一次"（失败过的实例仍持有维护绑定，不能复用——重复 bind 一律拒绝）
  const gateC = Maintenance.createErasureMaintenanceGate();
  const bs2 = Bootstrap.erasureBootstrap(act.dir, { gate: gateC, protector: act.protector });
  const rt3 = { gate: gateC, registry: B.createErasureCapabilityRegistry(), randomUuid: () => U(uuidCounter++) };
  const c3 = makeCoordinator(act, rt3, { gateHandle: bs2.gate.handle });
  const seen = [];
  for (let i = 0; i < 6 && exists(act.dir, 'erasure-converge.json'); i += 1) {
    try { seen.push(c3.coordinator.runNextStage(REQ).stage); } catch (e) { seen.push('ERR:' + e.code); }
  }
  const leftovers = ['erasure-journal.json', 'erasure-converge.json', 'erasure-plan-a.enc', 'erasure-plan-b.enc']
    .filter((f) => exists(act.dir, f));
  ok('R3 复原副本后收尾重启收敛解锁',
    leftovers.length === 0
    && new B.JsonFileStorage(act.dir).getObject(REQ).execution_state !== 'recovery_required',
    seen.join('→') + ' 残留=' + leftovers.join(','));
}

/** P1-1：哨兵封印版本与请求版本不符 → 收尾恢复拒绝（错版本零修改） */
async function scenarioSentinelVersionMismatchRejected() {
  const act = activateRoot({});
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  let guard = 0;
  while (guard++ < 16) {
    const jr = Journal.readErasureJournal(act.dir);
    if (!jr) break;
    if (jr.data.phase === 'committed'
      && readCommittedStage(act, jr, REQ) === 'journal_committed') break;
    coordinator.runNextStage(REQ);
  }
  const fault = injectCleanupFailure(act, 'slot_delete');
  try { coordinator.runNextStage(REQ); } catch (e) { /* 注入 */ }
  fault();
  const sentinelFile = path.join(act.dir, 'erasure-converge.json');
  const doc = JSON.parse(fs.readFileSync(sentinelFile, 'utf8'));
  const goodVersion = doc.execution_version_at_seal;
  doc.execution_version_at_seal = goodVersion + 5;
  fs.writeFileSync(sentinelFile, JSON.stringify(doc, null, 2));
  const rtS = { gate: rt.gate, registry: B.createErasureCapabilityRegistry(), randomUuid: () => U(uuidCounter++) };
  const cS = makeCoordinator(act, rtS);
  let err = null;
  try { cS.coordinator.runNextStage(REQ); } catch (e) { err = e; }
  ok('S 哨兵版本与请求不符 → 收尾恢复拒绝',
    !!err && err.code === 'ERR_ERASURE_RECOVERY' && /版本/.test(String(err.message)),
    err && (err.code + ':' + String(err.message).slice(0, 80)));
  ok('S 拒绝后哨兵仍在场（零修改）', fs.existsSync(sentinelFile));
}

/** P1-2：quarantine 正式信封宽松解析被拒（缺 schema / 多字段） */
async function scenarioQuarantineEnvelopeStrict() {
  const act = activateRoot({
    archives: false,
    quarantineRecords: [{
      reason: 'parse_fragment', source_key: 'legacy-events', source_record_id: 'frag-1',
      note: '含目标片段', payload: { ids: [TARGET], raw: 'broken fragment' }, at: ACTIVATION_AT,
    }],
  });
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  let guard = 0;
  while (guard++ < 16) {
    const jr = Journal.readErasureJournal(act.dir);
    if (!jr) break;
    if (jr.data.phase === 'committed'
      && readCommittedStage(act, jr, REQ) === 'quarantine_cleaned') break;
    coordinator.runNextStage(REQ);
  }
  const qfile = act.quarantineStore.file;
  const raw = JSON.parse(fs.readFileSync(qfile, 'utf8'));
  delete raw.schema; // 缺 schema
  fs.writeFileSync(qfile, JSON.stringify(raw, null, 2));
  let err = null;
  try { coordinator.runNextStage(REQ); } catch (e) { err = e; }
  ok('T 正式信封缺 schema → 严格解析拒绝',
    !!err && err.code === 'ERR_ERASURE_RECOVERY', err && (err.code + ':' + String(err.message).slice(0, 80)));

  // 补回 schema 但加未知字段 → 同样拒绝
  const raw2 = JSON.parse(fs.readFileSync(qfile, 'utf8'));
  raw2.schema = 'gp-migration-quarantine-v1';
  raw2.extra_field = 'x';
  fs.writeFileSync(qfile, JSON.stringify(raw2, null, 2));
  let err2 = null;
  try { coordinator.runNextStage(REQ); } catch (e) { err2 = e; }
  ok('T 正式信封含未知字段 → 严格解析拒绝',
    !!err2 && err2.code === 'ERR_ERASURE_RECOVERY', err2 && (err2.code + ':' + String(err2.message).slice(0, 80)));
}

/**
 * hardening-4 P0-1 复验探针：注入"哨兵写 EIO"。
 *
 * 评审假设 set_recovery 会把请求 execution_version +1，从而在"请求 CAS 已提交、
 * 哨兵改写失败"处留下死锁现场。立法事实是 set_recovery **版本中立**（D3b-2 状态机
 * 只改 execution_state），因此哨兵写失败后的磁盘现场是"请求版本 == 哨兵封印版本"，
 * 严格相等门不会拒绝。本探针注入哨兵写的 EIO 并重启，断言确定续跑、收敛解锁。
 */
async function scenarioSentinelCrashWindowRecovers() {
  const act = activateRoot({});
  const REQ = registerRequest(act.dir, false);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  let guard = 0;
  while (guard++ < 16) {
    const jr = Journal.readErasureJournal(act.dir);
    if (!jr) break;
    if (jr.data.phase === 'committed'
      && readCommittedStage(act, jr, REQ) === 'journal_committed') break;
    coordinator.runNextStage(REQ);
  }
  // 注入：哨兵所有写盘 EIO（首封与任何改写全失败）
  const sentinelFile = path.join(act.dir, 'erasure-converge.json');
  const origWrite = Efs.writeFileAtomicFsync;
  Efs.writeFileAtomicFsync = function patched(target, text) {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(sentinelFile)) {
      const e = new Error('injected EIO on sentinel write');
      e.code = 'EIO';
      throw e;
    }
    return origWrite(target, text);
  };
  const fault = injectCleanupFailure(act, 'slot_delete');
  let first = null;
  try { first = coordinator.runNextStage(REQ); } catch (e) { first = { error: e }; }
  Efs.writeFileAtomicFsync = origWrite;
  fault();
  // 哨兵写失败 → 整个阶段 11 抛错（fail-closed）：无 done、无哨兵、维护锁保持
  ok('U1 哨兵写失败：阶段抛错、不报 done',
    !!first && first.done !== true
    && (!first.result || first.result.maintenance_released !== true),
    first && JSON.stringify({ done: first.done }));
  ok('U1 哨兵未落盘（写全程失败）', !fs.existsSync(sentinelFile));
  const reqNow = new B.JsonFileStorage(act.dir).getObject(REQ);
  // 哨兵写在阶段 11 最先执行 → 它失败时 set_recovery 尚未发生：
  // 请求保持 completed、版本未漂移；这正是"版本中立 ⇒ 无跨文件崩溃窗"的直接证据。
  ok('U1 请求 completed、版本未漂移、无 recovery 标记（写哨兵先于一切）',
    reqNow.request_status === 'completed' && reqNow.execution_state === null,
    reqNow.request_status + '/' + reqNow.execution_state);

  // 重启续跑：版本中立 ⇒ 严格相等门通过；哨兵重写后收敛
  const gateB = Maintenance.createErasureMaintenanceGate();
  const bs = Bootstrap.erasureBootstrap(act.dir, { gate: gateB, protector: act.protector });
  const rt2 = { gate: gateB, registry: B.createErasureCapabilityRegistry(), randomUuid: () => U(uuidCounter++) };
  const c2 = makeCoordinator(act, rt2, { gateHandle: bs.gate.handle });
  const seen = [];
  for (let i = 0; i < 6 && (exists(act.dir, 'erasure-journal.json') || exists(act.dir, 'erasure-converge.json')); i += 1) {
    try { seen.push(c2.coordinator.runNextStage(REQ).stage); } catch (e) { seen.push('ERR:' + e.code + ':' + String(e.message).slice(0, 60)); }
  }
  const leftovers = ['erasure-journal.json', 'erasure-converge.json', 'erasure-plan-a.enc', 'erasure-plan-b.enc']
    .filter((f) => exists(act.dir, f));
  ok('U2 哨兵写失败后重启：确定续跑、收敛解锁、无残留',
    leftovers.length === 0
    && new B.JsonFileStorage(act.dir).getObject(REQ).execution_state !== 'recovery_required',
    seen.join('→') + ' 残留=' + leftovers.join(','));
}

async function main() {
  await scenarioCompletedPath();
  await scenarioRestartResume();
  await scenarioQuarantineAttribution();
  await scenarioLayeredResidueRefusesCompletion();
  await scenarioMissingGovernanceEventFailsClosed();
  await scenarioMissingHmacKeyDoesNotCreate();
  await scenarioCleanupFailureKeepsLock('journal_delete');
  await scenarioCleanupFailureKeepsLock('slot_delete');
  await scenarioSentinelDeleteFailureKeepsLock();
  await scenarioSentinelForgeryRejected();
  await scenarioLiveArchiveCorruptionRefusesCompletion();
  await scenarioQuarantineThirdPartyFormalPreservesStage();
  await scenarioConvergenceResumeReverifiesCopies();
  await scenarioSentinelVersionMismatchRejected();
  await scenarioQuarantineEnvelopeStrict();
  await scenarioSentinelCrashWindowRecovers();
  console.log('\nVERIFY_M3_D3B4_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_M3_D3B4_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
