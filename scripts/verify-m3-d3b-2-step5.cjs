'use strict';
/**
 * M3·D3b-2 步骤 5 验收：启动擦除恢复分类（§6.2 六步优先级 / 九格 decision + sub_reason）、
 * journal/活动 PlanBody/ErasureRequest 三方一致、槽/keys 残留派生 GC、持久维护门接管。
 *
 * 全部在隔离 tmp 目录运行，node 侧直调 bundle/erasure CJS，不触网、不起 Electron、
 * 不触碰生产自用库；不创建 coordinator（步骤 6），不新增 IPC/UI/preload，
 * 不写激活/擦除运行时代码，hardDelete 保持 BLOCKED。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
const PBS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'plan-body-store.cjs'));
const JS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-journal-store.cjs'));
const MT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-maintenance.cjs'));
const BS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-bootstrap.cjs'));

const FIXED_NOW = '2026-09-22T08:00:00.000Z';
const LATER = '2026-09-22T08:05:00.000Z';
const H64 = 'a'.repeat(64);
const RID = '77777777-7777-4777-8777-777777777777';
const RID2 = '88888888-8888-4888-8888-888888888888';
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass++;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function expectThrow(fn, code) {
  try {
    fn();
  } catch (e) {
    if (code && e.code !== code) {
      throw new Error(`期望 ${code}，得到 ${e.code}: ${e.message}`);
    }
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b2-step5-'));
const sha64 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
function snapshotDir(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) continue;
    out[name] = sha64(fs.readFileSync(p));
  }
  return out;
}
function assertDirUnchanged(dir, before, label) {
  const after = snapshotDir(dir);
  ok(label + '（目录逐文件 SHA 不变）', JSON.stringify(after) === JSON.stringify(before),
    'before=' + JSON.stringify(before) + ' after=' + JSON.stringify(after));
}
function writeRaw(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

/* ------------------------------ 夹具构造 ------------------------------ */

const EXECUTION_PLAN_KEYS = [
  'erasure_request_id', 'execution_version', 'scope_descriptor', 'cutoff', 'coverage',
  'target_groups', 'candidate_backup_ids', 'archive_purposes', 'quarantine_locators',
  'governance_self_cleanup_event_ids', 'preallocated_events', 'drafts_plan',
  'unmapped_keys_policy', 'redaction_batch_size', 'redaction_batch_ids',
  'redaction_batch_changed_counts', 'redaction_changed_event_ids', 'redaction_target_dispositions',
  'business_plan_commitment',
];
function makePlanBody(version, overrides) {
  const basePlan = {
    erasure_request_id: RID,
    execution_version: version,
    scope_descriptor: { scope_kind: 'single_object', subject_ref: 'growth_object:' + U(101) },
    cutoff: { event_seq: 5, generation: 5 },
    coverage: {
      target_kinds: ['growth_object'],
      expanded_target_kinds: [],
      coverage_matrix_version: 'm-v1',
      target_policy_version: 'p-v1',
      hard_delete: false,
    },
    target_groups: [
      {
        group: 'authoritative_business_content', kinds: ['growth_object', 'content_body'], object_ids: [],
        expected_count: 0, event_ids: [], command_keys: [], draft_ids: [],
        unlink_instructions: [], proposal_ids: [], reminder_keys: [],
      },
      {
        group: 'event_content', kinds: ['event_content_bodies', 'event_derived_payloads'], object_ids: [],
        expected_count: 0, event_ids: [], command_keys: [], draft_ids: [],
        unlink_instructions: [], proposal_ids: [], reminder_keys: [],
      },
    ],
    candidate_backup_ids: [],
    archive_purposes: [],
    quarantine_locators: [],
    governance_self_cleanup_event_ids: [],
    preallocated_events: {
      existing_request_governance_event_ids: [],
      request_processing_event_id: U(1),
      request_completed_event_id: U(2),
      request_failed_event_id: U(3),
      abort_recorded_event_id: U(4),
      abort_withdrawn_event_id: U(5),
      business_audit_event_id: U(6),
      redaction_audit_event_ids: [],
    },
    drafts_plan: null,
    unmapped_keys_policy: 'blocking',
    redaction_batch_size: 200,
    redaction_batch_ids: [],
    redaction_batch_changed_counts: [],
    redaction_changed_event_ids: [],
    redaction_target_dispositions: [],
    business_plan_commitment: H64,
  };
  const merged = Object.assign({}, basePlan, overrides || {});
  const plan = {};
  for (const k of EXECUTION_PLAN_KEYS) plan[k] = merged[k];
  const body = {
    ...plan,
    schema: 'gp-erasure-plan-v1',
    execution_plan_commitment: B.computeErasurePlanExecutionCommitment(plan),
    expected_head: { generation: 5, next_event_seq: 5 },
    stage_bitmap: B.createInitialStageBitmap(),
    stage_results: B.createInitialStageResults(FIXED_NOW),
    hmac: { key_id: null, alg: null },
    created_at: FIXED_NOW,
    updated_at: FIXED_NOW,
  };
  const planKeySet = new Set(EXECUTION_PLAN_KEYS);
  for (const k of Object.keys(overrides || {})) {
    if (!planKeySet.has(k)) body[k] = overrides[k];
  }
  return body;
}

function buildRequest(over) {
  const built = B.buildRequestErasure({
    subject_ref: 'growth_object:' + U(101),
    scope_kind: 'single_object',
    target_kinds: ['growth_object'],
    cutoff_generation: 5,
    cutoff_event_seq: 5,
  });
  const obj = built.objects[0];
  obj.id = RID;
  obj.created_at = FIXED_NOW;
  obj.updated_at = FIXED_NOW;
  obj.requested_at = FIXED_NOW;
  Object.assign(obj, over || {});
  const parsed = B.AnyObjectSchema.safeParse(obj);
  if (!parsed.success) throw new Error('request 夹具非法: ' + parsed.error.message);
  return parsed.data;
}
function writeObjects(dir, requests, extraObjects) {
  const data = (extraObjects || []).concat(requests);
  writeRaw(dir, BS.OBJECTS_FILE, { version: 2, data });
}
function malformedRequest(id) {
  return { id: id || RID, type: 'erasure_request', broken_shape: true };
}
const businessObject = { id: U(201), type: 'action', created_at: FIXED_NOW, updated_at: FIXED_NOW };

function freshStore() {
  const dir = mkTmp();
  const protector = KP.createTestKeyProtector('step5-seed');
  const store = PBS.createPlanBodyStore(dir, protector);
  return { dir, protector, store };
}
/** 密封槽 a + 登记 keys（不建 journal） */
function sealArtifacts(ctx, version, bodyOver) {
  const body = makePlanBody(version, bodyOver);
  const dek = ctx.store.generateDek();
  const keyId = crypto.randomUUID();
  const sealed = ctx.store.sealToSlot({
    slot: 'a', body, dek, keyId, requestId: RID, executionVersion: version,
  });
  ctx.store.registerKeyEntry({ requestId: RID, dek, createdAt: FIXED_NOW, keyId });
  return { body, sealed, keyId, dek };
}
function addPreparedJournal(ctx, commitment, requestId, baseline) {
  JS.createPreparedJournal(ctx.dir, {
    requestId: requestId || RID, commitment,
    baseline: baseline === undefined ? 0 : baseline, // v0.2.3：journal 密封基线
    createdAt: FIXED_NOW,
  });
}
function flipJournalTo(ctx, fromCommitment, phase) {
  JS.rewriteJournalCAS(ctx.dir, {
    expected: { phase: phase === 'committed' ? 'committing' : 'prepared', plan_body_commitment: fromCommitment },
    patch: { phase, updated_at: LATER },
  });
}

/** 运行一次 bootstrap（每次新建同种子 protector，模拟重启） */
function runBoot(dir, gate) {
  const protector = KP.createTestKeyProtector('step5-seed');
  gate = gate || MT.createErasureMaintenanceGate();
  const result = BS.erasureBootstrap(dir, { gate, protector });
  return { result, gate };
}
const isPersistent = (gate, id) => {
  const s = gate.snapshot();
  return s.state === 'persistent' && (id ? s.request_id === id : true);
};
const isIdle = (gate) => gate.snapshot().state === 'idle';

/**
 * 标准现场（v0.2.3 真实连续链）：按 baseline 密封槽 a + keys + prepared journal，
 * 请求版本/承诺按状态推导（recorded/withdrawn 未 begin → baseline/null；
 * processing/completed/failed begin 已发生 → baseline+1/body 承诺），
 * 可用 requestVersion/requestCommitment/baseline 显式覆盖。
 */
function preparedSite(opts) {
  const options = opts || {};
  const ctx = freshStore();
  const baseline = options.baseline === undefined
    ? (options.version === undefined ? 0 : options.version)
    : options.baseline;
  const art = sealArtifacts(ctx, baseline, options.bodyOver);
  const status = options.status || 'recorded';
  const terminal = status === 'recorded' || status === 'withdrawn';
  let requestVersion = options.requestVersion;
  if (requestVersion === undefined) requestVersion = terminal ? baseline : baseline + 1;
  let commitment = options.requestCommitment;
  if (commitment === undefined) {
    commitment = terminal ? null : art.body.execution_plan_commitment;
  }
  addPreparedJournal(ctx, art.sealed.commitment, undefined, baseline);
  const req = buildRequest(Object.assign({
    request_status: status,
    execution_version: requestVersion,
    execution_plan_commitment: commitment,
  }, options.requestOver || {}));
  writeObjects(ctx.dir, [req], options.withBusinessObject ? [businessObject] : []);
  return { ctx, art, req };
}

/** begin CAS 已发生后 abort 的现场：baseline n（默认1），请求版本 n+1、承诺 null */
function abortSite(over) {
  const options = over || {};
  const baseline = options.baseline === undefined ? 1 : options.baseline;
  return preparedSite(Object.assign({
    status: 'recorded', baseline,
    requestVersion: baseline + 1, requestCommitment: null,
  }, options));
}

/* ===================== A. 离线对象读取 + idle 基线 ===================== */

function sectionA() {
  // A1 空目录：idle、门空闲、零写入
  const d1 = mkTmp();
  const s1 = snapshotDir(d1);
  ok('A1 空目录 raw 读取为空', BS.readErasureRequestsRaw(d1).ok === true
    && BS.readErasureRequestsRaw(d1).requests.length === 0);
  const r1 = runBoot(d1);
  ok('A1 空目录 idle', r1.result.decision === 'idle' && r1.result.sub_reason === null
    && r1.result.mustPreserve === false);
  ok('A1 idle 不装门', isIdle(r1.gate) && r1.result.gate.adopted === false);
  assertDirUnchanged(d1, s1, 'A1 idle 零写入');

  // A2 recorded v0 请求、无任何 erasure 制品 → idle
  const d2 = mkTmp();
  writeObjects(d2, [buildRequest({ request_status: 'recorded' })]);
  const s2 = snapshotDir(d2);
  const r2 = runBoot(d2);
  ok('A2 recorded 无制品 idle', r2.result.decision === 'idle' && r2.result.request_id === RID);
  ok('A2 门空闲', isIdle(r2.gate));
  assertDirUnchanged(d2, s2, 'A2 idle 零写入');

  // A3 raw-materials 损坏 → preserve objects_unreadable；对象桶不可信，无 journal 时无可靠 id，不装门
  const d3 = mkTmp();
  writeObjects(d3, [buildRequest({ request_status: 'processing' })]);
  fs.writeFileSync(path.join(d3, BS.OBJECTS_FILE), '{broken json');
  const s3 = snapshotDir(d3);
  const r3 = runBoot(d3);
  ok('A3 对象桶不可读 → preserve/objects_unreadable',
    r3.result.decision === 'recovery_required_preserve'
    && r3.result.sub_reason === 'objects_unreadable' && r3.result.mustPreserve === true);
  ok('A3 桶不可信且无 journal → 门不装（接线方必须拒绝构造业务存储）',
    r3.result.gate.adopted === false && isIdle(r3.gate)
    && r3.result.diagnostics.includes('lock_without_request_id'));
  assertDirUnchanged(d3, s3, 'A3 对象桶逐字节不变');

  // A3b 对象桶损坏 + 合法 journal：journal 携带请求 id，可用其装门
  const d3b = mkTmp();
  fs.writeFileSync(path.join(d3b, BS.OBJECTS_FILE), '{broken json');
  writeRaw(d3b, JS.JOURNAL_FILE, {
    version: 1,
    data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, plan_body_baseline: 0, created_at: FIXED_NOW, updated_at: FIXED_NOW },
  });
  const s3b = snapshotDir(d3b);
  const r3b = runBoot(d3b);
  ok('A3b 桶不可读但 journal 有 id → preserve 且用 journal id 装门',
    r3b.result.decision === 'recovery_required_preserve'
    && r3b.result.sub_reason === 'objects_unreadable'
    && r3b.result.request_id === RID && isPersistent(r3b.gate, RID));
  assertDirUnchanged(d3b, s3b, 'A3b 零写入');

  // A3c 对象桶损坏、无 journal，但 keys 严格可读且声明 owner RID → 用 keys owner 装门
  const d3c = freshStore();
  sealArtifacts(d3c, 1); // 槽 a + keys（owner RID），无 journal
  fs.writeFileSync(path.join(d3c.dir, BS.OBJECTS_FILE), '{broken json');
  const s3c = snapshotDir(d3c.dir);
  const r3c = runBoot(d3c.dir);
  ok('A3c 桶不可读但 keys owner 可用 → preserve 且用 keys owner 装门',
    r3c.result.decision === 'recovery_required_preserve'
    && r3c.result.sub_reason === 'objects_unreadable'
    && r3c.result.request_id === RID && isPersistent(r3c.gate, RID));
  assertDirUnchanged(d3c.dir, s3c, 'A3c 零写入');

  // A3d 对象桶损坏，journal id 与 keys owner 冲突 → preserve 不装门，不按顺序任选
  const d3d = freshStore();
  sealArtifacts(d3d, 1); // keys owner RID
  writeRaw(d3d.dir, JS.JOURNAL_FILE, {
    version: 1,
    data: { phase: 'prepared', erasure_request_id: RID2, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, plan_body_baseline: 0, created_at: FIXED_NOW, updated_at: FIXED_NOW },
  });
  fs.writeFileSync(path.join(d3d.dir, BS.OBJECTS_FILE), '{broken json');
  const s3d = snapshotDir(d3d.dir);
  const r3d = runBoot(d3d.dir);
  ok('A3d journal/keys 身份冲突 → preserve、不装门、稳定冲突诊断',
    r3d.result.decision === 'recovery_required_preserve'
    && r3d.result.sub_reason === 'objects_unreadable'
    && r3d.result.request_id === null && r3d.result.gate.adopted === false && isIdle(r3d.gate)
    && r3d.result.diagnostics.includes('identity_conflict:journal_vs_keys')
    && r3d.result.diagnostics.includes('lock_without_request_id'));
  assertDirUnchanged(d3d.dir, s3d, 'A3d 零写入');

  // A4 非 erasure 对象被忽略；损坏的 erasure_request 但无制品 → 仍 idle（业务加载器自行报错）
  const d4 = mkTmp();
  writeRaw(d4, BS.OBJECTS_FILE, { version: 2, data: [businessObject, malformedRequest()] });
  const s4 = snapshotDir(d4);
  const read4 = BS.readErasureRequestsRaw(d4);
  ok('A4 非请求对象忽略、损坏请求标记', read4.ok && read4.requests.length === 0
    && read4.malformed_request === true);
  const r4 = runBoot(d4);
  ok('A4 无制品时损坏请求不阻断 idle', r4.result.decision === 'idle');
  assertDirUnchanged(d4, s4, 'A4 零写入');

  // A5 信封 version=1 同样接受
  const d5 = mkTmp();
  writeRaw(d5, BS.OBJECTS_FILE, { version: 1, data: [buildRequest()] });
  ok('A5 version=1 信封可读', BS.readErasureRequestsRaw(d5).requests.length === 1);
  // 信封非数组/缺 data/非正整数 version → unreadable
  for (const bad of ['x', { version: 0, data: [] }, { version: 2 }, [1], { version: '2', data: [] }]) {
    const d = mkTmp();
    writeRaw(d, BS.OBJECTS_FILE, bad);
    const rr = BS.readErasureRequestsRaw(d);
    ok('A5 坏信封[' + JSON.stringify(bad).slice(0, 12) + '] unreadable',
      rr.ok === false && rr.reason === 'objects_unreadable');
  }
}

/* ===================== B. malformed journal 六连 ===================== */

function sectionB() {
  const badJournals = [
    { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW },
    { version: 9, data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW } },
    { version: 1, data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW }, x: 1 },
    { version: 1, data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW, x: 1 } },
    { version: 1, data: { phase: 'nope', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW } },
    { version: 1, data: { phase: 'prepared', erasure_request_id: '', plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW } },
  ];
  for (const [i, bad] of badJournals.entries()) {
    const dir = mkTmp();
    writeObjects(dir, [buildRequest({ request_status: 'processing' })], [businessObject]);
    writeRaw(dir, JS.JOURNAL_FILE, bad);
    const before = snapshotDir(dir);
    const { result, gate } = runBoot(dir);
    ok('B' + (i + 1) + ' 坏 journal → preserve/journal_malformed',
      result.decision === 'recovery_required_preserve' && result.sub_reason === 'journal_malformed'
      && result.mustPreserve === true, 'idx=' + i);
    ok('B' + (i + 1) + ' 装门用 processing 请求 id', isPersistent(gate, RID));
    assertDirUnchanged(dir, before, 'B' + (i + 1) + ' 坏 journal 零写入（含业务对象桶）');
  }
  // 坏 journal 且无任何请求 → 不装门
  const d = mkTmp();
  writeRaw(d, JS.JOURNAL_FILE, badJournals[0]);
  const s = snapshotDir(d);
  const { result, gate } = runBoot(d);
  ok('B7 坏 journal 无请求 → preserve 不装门',
    result.decision === 'recovery_required_preserve' && result.gate.adopted === false
    && isIdle(gate) && result.diagnostics.includes('lock_without_request_id'));
  assertDirUnchanged(d, s, 'B7 零写入');

  // B8 坏 journal + keys owner RID + 活动请求 RID2（冲突）→ 不按数组顺序选 RID2，不装门
  const b8 = freshStore();
  sealArtifacts(b8, 1); // keys/槽 owner RID
  writeRaw(b8.dir, JS.JOURNAL_FILE, badJournals[0]); // 裸 data，无信封 → malformed
  writeObjects(b8.dir, [buildRequest({ id: RID2, request_status: 'processing' })]);
  const s8 = snapshotDir(b8.dir);
  const r8 = runBoot(b8.dir);
  ok('B8 keys owner 与活动请求冲突 → preserve、门不装、稳定冲突诊断',
    r8.result.decision === 'recovery_required_preserve'
    && r8.result.sub_reason === 'journal_malformed'
    && r8.result.request_id === null && r8.result.gate.adopted === false && isIdle(r8.gate)
    && r8.result.diagnostics.includes('identity_conflict:keys_vs_active')
    && r8.result.diagnostics.includes('lock_without_request_id'));
  assertDirUnchanged(b8.dir, s8, 'B8 零写入');

  // B9 坏 journal + keys owner RID + 活动请求也是 RID（一致）→ 用 RID 装门
  const b9 = freshStore();
  sealArtifacts(b9, 1);
  writeRaw(b9.dir, JS.JOURNAL_FILE, badJournals[0]);
  writeObjects(b9.dir, [buildRequest({ request_status: 'processing' })]);
  const s9 = snapshotDir(b9.dir);
  const r9 = runBoot(b9.dir);
  ok('B9 keys owner 与活动请求一致 → 用 RID 装门',
    r9.result.decision === 'recovery_required_preserve'
    && r9.result.sub_reason === 'journal_malformed'
    && r9.result.request_id === RID && isPersistent(r9.gate, RID)
    && !r9.result.diagnostics.some((x) => x.startsWith('identity_conflict')));
  assertDirUnchanged(b9.dir, s9, 'B9 零写入');
}

/* ===================== C. abort tuple（②优先于缺件/三方一致） ===================== */

function sectionC() {
  // C1 baseline1 + begin 后 abort（请求 recorded v2、commitment=null）+ 完整制品 → status_done
  const c1 = abortSite({ withBusinessObject: true });
  const s1 = snapshotDir(c1.ctx.dir);
  const r1 = runBoot(c1.ctx.dir);
  ok('C1 abort tuple status_done',
    r1.result.decision === 'abort_or_resume' && r1.result.sub_reason === 'abort_status_done'
    && r1.result.canAbort === true && r1.result.canResume === false
    && r1.result.mustPreserve === false && r1.result.journal_phase === 'prepared');
  ok('C1 装门', isPersistent(r1.gate, RID));
  assertDirUnchanged(c1.ctx.dir, s1, 'C1 abort tuple 零写入（含业务桶）');

  // C2 withdrawn abort tuple 同样成立
  const c2 = abortSite({ status: 'withdrawn' });
  const r2 = runBoot(c2.ctx.dir);
  ok('C2 withdrawn abort tuple status_done',
    r2.result.decision === 'abort_or_resume' && r2.result.sub_reason === 'abort_status_done');

  // C3 DEK 已吊销（keys 删除）、槽 a 尚在 → abort_dek_revoked
  const c3 = abortSite();
  fs.unlinkSync(path.join(c3.ctx.dir, PBS.KEYS_FILE));
  const s3 = snapshotDir(c3.ctx.dir);
  const r3 = runBoot(c3.ctx.dir);
  ok('C3 abort_dek_revoked',
    r3.result.decision === 'abort_or_resume' && r3.result.sub_reason === 'abort_dek_revoked'
    && r3.result.canResume === false);
  assertDirUnchanged(c3.ctx.dir, s3, 'C3 零写入');

  // C4 DEK 吊销且槽也删净 → abort_cleanup
  const c4 = abortSite();
  fs.unlinkSync(path.join(c4.ctx.dir, PBS.KEYS_FILE));
  fs.unlinkSync(path.join(c4.ctx.dir, PBS.SLOT_A));
  const s4 = snapshotDir(c4.ctx.dir);
  const r4 = runBoot(c4.ctx.dir);
  ok('C4 abort_cleanup（keys/槽全删）',
    r4.result.decision === 'abort_or_resume' && r4.result.sub_reason === 'abort_cleanup');
  assertDirUnchanged(c4.ctx.dir, s4, 'C4 零写入');

  // C5 abort tuple 路径绝不 GC 未命名残留槽
  const c5 = abortSite();
  fs.writeFileSync(path.join(c5.ctx.dir, PBS.SLOT_B), Buffer.from('residue-b'));
  const s5 = snapshotDir(c5.ctx.dir);
  const r5 = runBoot(c5.ctx.dir);
  ok('C5 abort tuple 不 GC 残留槽 b', r5.result.sub_reason === 'abort_status_done'
    && r5.result.gc.inactive_slot_removed === null);
  assertDirUnchanged(c5.ctx.dir, s5, 'C5 残留槽逐字节不变');

  // C6 同磁盘形态（制品完整）但请求 processing v1 null → 恒 preserve，不允许走 abort tuple
  const c6 = preparedSite({ status: 'processing', requestCommitment: null });
  const s6 = snapshotDir(c6.ctx.dir);
  const r6 = runBoot(c6.ctx.dir);
  ok('C6 processing 同形态不走 abort（commitment null）',
    r6.result.decision === 'recovery_required_preserve'
    && r6.result.sub_reason === 'three_way_commitment_mismatch');
  assertDirUnchanged(c6.ctx.dir, s6, 'C6 零写入');

  // C7 processing 且命名槽缺失 → preserve slot_missing（abort tuple 不适用）
  const c7 = preparedSite({ status: 'processing' });
  fs.unlinkSync(path.join(c7.ctx.dir, PBS.SLOT_A));
  const s7 = snapshotDir(c7.ctx.dir);
  const r7 = runBoot(c7.ctx.dir);
  ok('C7 processing 槽缺失 preserve/slot_missing',
    r7.result.decision === 'recovery_required_preserve' && r7.result.sub_reason === 'slot_missing');
  assertDirUnchanged(c7.ctx.dir, s7, 'C7 零写入');

  // C8 abort tuple 但 keys malformed → preserve keys_malformed
  const c8 = abortSite();
  writeRaw(c8.ctx.dir, PBS.KEYS_FILE, { version: 1, data: { keys: [] } });
  const s8 = snapshotDir(c8.ctx.dir);
  const r8 = runBoot(c8.ctx.dir);
  ok('C8 abort tuple keys malformed → preserve',
    r8.result.decision === 'recovery_required_preserve' && r8.result.sub_reason === 'keys_malformed');
  assertDirUnchanged(c8.ctx.dir, s8, 'C8 零写入');

  // C9 abort tuple 但 keys entry 异主 → preserve keys_identity_conflict
  const c9 = abortSite();
  writeRaw(c9.ctx.dir, PBS.KEYS_FILE, {
    version: 1,
    data: { keys: [{ key_id: U(2), erasure_request_id: RID2, alg: 'test-memory-kek-aes-256-gcm-not-for-production', wrapped_dek: Buffer.from('x').toString('base64'), created_at: FIXED_NOW }] },
  });
  const s9 = snapshotDir(c9.ctx.dir);
  const r9 = runBoot(c9.ctx.dir);
  ok('C9 keys 异主 → preserve keys_identity_conflict',
    r9.result.decision === 'recovery_required_preserve' && r9.result.sub_reason === 'keys_identity_conflict');
  assertDirUnchanged(c9.ctx.dir, s9, 'C9 零写入');
}

/* ===================== D. precommit tuple（④） ===================== */

function sectionD() {
  // D1 recorded v0 null + baseline0 完整制品 → awaiting_begin
  const d1Ctx = freshStore();
  const art1 = sealArtifacts(d1Ctx, 0);
  addPreparedJournal(d1Ctx, art1.sealed.commitment, undefined, 0);
  writeObjects(d1Ctx.dir, [buildRequest({ request_status: 'recorded', execution_version: 0, execution_plan_commitment: null })]);
  const s1 = snapshotDir(d1Ctx.dir);
  const r1 = runBoot(d1Ctx.dir);
  ok('D1 awaiting_begin',
    r1.result.decision === 'precommit_crash_abort_or_reconfirm'
    && r1.result.sub_reason === 'awaiting_begin'
    && r1.result.canAbort === true && r1.result.canResume === true
    && r1.result.mustPreserve === false);
  ok('D1 装门', isPersistent(r1.gate, RID));
  assertDirUnchanged(d1Ctx.dir, s1, 'D1 无残留槽时零写入');

  // D2 precommit 派生 GC 残留槽 b（a/keys/journal 不变，b 删除）
  const d2Ctx = freshStore();
  const art2 = sealArtifacts(d2Ctx, 0);
  addPreparedJournal(d2Ctx, art2.sealed.commitment);
  writeObjects(d2Ctx.dir, [buildRequest({ request_status: 'recorded', execution_version: 0, execution_plan_commitment: null })]);
  fs.writeFileSync(path.join(d2Ctx.dir, PBS.SLOT_B), Buffer.from('residue-b'));
  const before = snapshotDir(d2Ctx.dir);
  const r2 = runBoot(d2Ctx.dir);
  ok('D2 precommit GC 残留槽 b',
    r2.result.gc.inactive_slot_removed && r2.result.gc.inactive_slot_removed.ref === PBS.SLOT_B
    && !fs.existsSync(path.join(d2Ctx.dir, PBS.SLOT_B)));
  const after = snapshotDir(d2Ctx.dir);
  ok('D2 仅 b 被删，其余逐字节不变',
    after[PBS.SLOT_A] === before[PBS.SLOT_A] && after[PBS.KEYS_FILE] === before[PBS.KEYS_FILE]
    && after[JS.JOURNAL_FILE] === before[JS.JOURNAL_FILE]
    && after[BS.OBJECTS_FILE] === before[BS.OBJECTS_FILE]
    && after[PBS.SLOT_B] === undefined);

  // D3 precommit 命名槽缺失 → preserve slot_missing
  const d3 = preparedSite({ status: 'recorded', version: 0, requestCommitment: null });
  fs.unlinkSync(path.join(d3.ctx.dir, PBS.SLOT_A));
  const s3 = snapshotDir(d3.ctx.dir);
  const r3 = runBoot(d3.ctx.dir);
  ok('D3 precommit 槽缺失 preserve',
    r3.result.decision === 'recovery_required_preserve' && r3.result.sub_reason === 'slot_missing');
  assertDirUnchanged(d3.ctx.dir, s3, 'D3 零写入');

  // D4 baseline1 但请求 recorded v0（版本关系不可能）→ 守卫更早判 baseline_relationship_mismatch
  const d4 = preparedSite({ status: 'recorded', version: 1, requestOver: { execution_version: 0, execution_plan_commitment: null } });
  const s4 = snapshotDir(d4.ctx.dir);
  const r4 = runBoot(d4.ctx.dir);
  ok('D4 版本关系矛盾 → preserve baseline_relationship_mismatch',
    r4.result.decision === 'recovery_required_preserve' && r4.result.sub_reason === 'baseline_relationship_mismatch');
  assertDirUnchanged(d4.ctx.dir, s4, 'D4 零写入');
}

/* ===================== E. 三方一致 + 九格分类（⑥） ===================== */

function sectionE() {
  // E1 prepared + processing → abort_or_resume（kernel 九格），残留槽 b 被 GC
  const e1 = preparedSite({ status: 'processing' });
  fs.writeFileSync(path.join(e1.ctx.dir, PBS.SLOT_B), Buffer.from('residue-b'));
  const before1 = snapshotDir(e1.ctx.dir);
  const r1 = runBoot(e1.ctx.dir);
  ok('E1 prepared+processing 三方一致 → abort_or_resume',
    r1.result.decision === 'abort_or_resume' && r1.result.sub_reason === 'three_way_verified'
    && r1.result.canAbort === true && r1.result.canResume === true);
  ok('E1 装门且 GC b', isPersistent(r1.gate, RID)
    && r1.result.gc.inactive_slot_removed && r1.result.gc.inactive_slot_removed.ref === PBS.SLOT_B);
  const after1 = snapshotDir(e1.ctx.dir);
  ok('E1 除 b 外逐字节不变',
    after1[PBS.SLOT_A] === before1[PBS.SLOT_A] && after1[PBS.KEYS_FILE] === before1[PBS.KEYS_FILE]
    && after1[JS.JOURNAL_FILE] === before1[JS.JOURNAL_FILE] && after1[PBS.SLOT_B] === undefined);

  // E1b execution_state=recovery_required 进入 diagnostics
  const e1b = preparedSite({ status: 'processing', requestOver: { execution_state: 'recovery_required' } });
  const r1b = runBoot(e1b.ctx.dir);
  ok('E1b recovery_required 诊断',
    r1b.result.diagnostics.includes('request_execution_state_recovery_required'));

  // E2 committing + processing → resume_or_repair_only，禁 abort，mustPreserve
  const e2 = preparedSite({ status: 'processing' });
  flipJournalTo(e2.ctx, e2.art.sealed.commitment, 'committing');
  const s2 = snapshotDir(e2.ctx.dir);
  const r2 = runBoot(e2.ctx.dir);
  ok('E2 committing+processing → resume_or_repair_only',
    r2.result.decision === 'resume_or_repair_only' && r2.result.canAbort === false
    && r2.result.canResume === true && r2.result.mustPreserve === true
    && r2.result.journal_phase === 'committing');
  assertDirUnchanged(e2.ctx.dir, s2, 'E2 零写入');

  // E3 committed + completed 但 Receipt 缺失（D3b-4 前恒缺）→ preserve，canResume
  const e3 = preparedSite({ status: 'completed' });
  flipJournalTo(e3.ctx, e3.art.sealed.commitment, 'committing');
  flipJournalTo(e3.ctx, e3.art.sealed.commitment, 'committed');
  const s3 = snapshotDir(e3.ctx.dir);
  const r3 = runBoot(e3.ctx.dir);
  ok('E3 committed+completed 无 Receipt → preserve',
    r3.result.decision === 'recovery_required_preserve' && r3.result.canResume === true
    && r3.result.journal_phase === 'committed');
  assertDirUnchanged(e3.ctx.dir, s3, 'E3 零写入');

  // E4 prepared + failed → terminal_failed_no_resume
  const e4 = preparedSite({ status: 'failed' });
  const s4 = snapshotDir(e4.ctx.dir);
  const r4 = runBoot(e4.ctx.dir);
  ok('E4 prepared+failed → terminal_failed_no_resume',
    r4.result.decision === 'terminal_failed_no_resume' && r4.result.canResume === false
    && r4.result.canAbort === false);
  assertDirUnchanged(e4.ctx.dir, s4, 'E4 零写入');

  // E5 命名槽缺失 → slot_missing
  const e5 = preparedSite({ status: 'processing' });
  fs.unlinkSync(path.join(e5.ctx.dir, PBS.SLOT_A));
  const s5 = snapshotDir(e5.ctx.dir);
  const r5 = runBoot(e5.ctx.dir);
  ok('E5 slot_missing', r5.result.decision === 'recovery_required_preserve'
    && r5.result.sub_reason === 'slot_missing');
  assertDirUnchanged(e5.ctx.dir, s5, 'E5 零写入');

  // E6 journal 承诺与槽字节不符 → slot_commitment_mismatch（journal 信封本身合法）
  const e6 = preparedSite({ status: 'processing' });
  writeRaw(e6.ctx.dir, JS.JOURNAL_FILE, {
    version: 1,
    data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, plan_body_baseline: 0, created_at: FIXED_NOW, updated_at: FIXED_NOW },
  });
  const s6 = snapshotDir(e6.ctx.dir);
  const r6 = runBoot(e6.ctx.dir);
  ok('E6 slot_commitment_mismatch',
    r6.result.decision === 'recovery_required_preserve' && r6.result.sub_reason === 'slot_commitment_mismatch');
  assertDirUnchanged(e6.ctx.dir, s6, 'E6 零写入');

  // E7 keys 删除 → dek_missing
  const e7 = preparedSite({ status: 'processing' });
  fs.unlinkSync(path.join(e7.ctx.dir, PBS.KEYS_FILE));
  const s7 = snapshotDir(e7.ctx.dir);
  const r7 = runBoot(e7.ctx.dir);
  ok('E7 dek_missing', r7.result.decision === 'recovery_required_preserve'
    && r7.result.sub_reason === 'dek_missing');
  assertDirUnchanged(e7.ctx.dir, s7, 'E7 零写入');

  // E8 baseline2 但请求 processing v1（应 v3）→ processing 关系校验判 baseline_relationship_mismatch
  const e8Ctx = freshStore();
  const art8 = sealArtifacts(e8Ctx, 2);
  addPreparedJournal(e8Ctx, art8.sealed.commitment, undefined, 2);
  writeObjects(e8Ctx.dir, [buildRequest({
    request_status: 'processing', execution_version: 1,
    execution_plan_commitment: art8.body.execution_plan_commitment,
  })]);
  const s8 = snapshotDir(e8Ctx.dir);
  const r8 = runBoot(e8Ctx.dir);
  ok('E8 processing 版本关系矛盾 baseline_relationship_mismatch',
    r8.result.decision === 'recovery_required_preserve' && r8.result.sub_reason === 'baseline_relationship_mismatch');
  assertDirUnchanged(e8Ctx.dir, s8, 'E8 零写入');

  // E9 篡改 GCM ct 中部并把 journal 承诺重算为篡改后字节 → 仍须 plan_decrypt_failed
  const e9 = preparedSite({ status: 'processing' });
  const slotPath = path.join(e9.ctx.dir, PBS.SLOT_A);
  const env = JSON.parse(fs.readFileSync(slotPath, 'utf8'));
  const ct = env.ct;
  const mid = Math.floor(ct.length / 2);
  env.ct = ct.slice(0, mid) + (ct[mid] === 'A' ? 'B' : 'A') + ct.slice(mid + 1);
  const tampered = Buffer.from(JSON.stringify(env, null, 2), 'utf8');
  fs.writeFileSync(slotPath, tampered);
  writeRaw(e9.ctx.dir, JS.JOURNAL_FILE, {
    version: 1,
    data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: sha64(tampered), plan_body_baseline: 0, created_at: FIXED_NOW, updated_at: FIXED_NOW },
  });
  const s9 = snapshotDir(e9.ctx.dir);
  const r9 = runBoot(e9.ctx.dir);
  ok('E9 GCM 篡改（承诺同步伪造）→ plan_decrypt_failed',
    r9.result.decision === 'recovery_required_preserve' && r9.result.sub_reason === 'plan_decrypt_failed');
  assertDirUnchanged(e9.ctx.dir, s9, 'E9 零写入');

  // E10 请求承诺 ≠ PlanBody 承诺 → three_way_commitment_mismatch
  const e10 = preparedSite({ status: 'processing', requestCommitment: 'b'.repeat(64) });
  const s10 = snapshotDir(e10.ctx.dir);
  const r10 = runBoot(e10.ctx.dir);
  ok('E10 承诺不一致 preserve',
    r10.result.decision === 'recovery_required_preserve'
    && r10.result.sub_reason === 'three_way_commitment_mismatch');
  assertDirUnchanged(e10.ctx.dir, s10, 'E10 零写入');

  // E11 journal 指向的请求不存在 → request_missing
  const e11Ctx = freshStore();
  const art11 = sealArtifacts(e11Ctx, 1);
  addPreparedJournal(e11Ctx, art11.sealed.commitment, RID2, 1);
  writeObjects(e11Ctx.dir, [buildRequest({ request_status: 'processing' })]);
  const s11 = snapshotDir(e11Ctx.dir);
  const r11 = runBoot(e11Ctx.dir);
  ok('E11 request_missing',
    r11.result.decision === 'recovery_required_preserve' && r11.result.sub_reason === 'request_missing'
    && r11.result.request_id === RID2);
  assertDirUnchanged(e11Ctx.dir, s11, 'E11 零写入');

  // E12 committing + partially_completed → preserve（非可恢复执行态）
  const e12 = preparedSite({ status: 'partially_completed' });
  flipJournalTo(e12.ctx, e12.art.sealed.commitment, 'committing');
  const s12 = snapshotDir(e12.ctx.dir);
  const r12 = runBoot(e12.ctx.dir);
  ok('E12 partially_completed committing → preserve',
    r12.result.decision === 'recovery_required_preserve');
  assertDirUnchanged(e12.ctx.dir, s12, 'E12 零写入');
}

/* ===================== F. 无 journal（⑤）：孤儿清理 / fail-closed ===================== */

function sectionF() {
  // F1 recorded + 槽 a + keys（journal 已不在）→ orphan 吊销清理 → idle；二次 bootstrap 仍 idle
  const f1 = preparedSite({ status: 'recorded', requestOver: { execution_version: 0, execution_plan_commitment: null } });
  JS.removeErasureJournal(f1.ctx.dir);
  const before1 = snapshotDir(f1.ctx.dir);
  ok('F1 前置：journal 已删、槽与 keys 在', before1[JS.JOURNAL_FILE] === undefined
    && before1[PBS.SLOT_A] && before1[PBS.KEYS_FILE]);
  const r1 = runBoot(f1.ctx.dir);
  ok('F1 orphan 清理完成',
    r1.result.decision === 'orphan_plan_delete' && r1.result.sub_reason === 'orphan_cleaned_idle'
    && r1.result.gc.orphan.cleaned === true && r1.result.gc.orphan.revoked === true
    && r1.result.gc.orphan.keys_file_deleted === true);
  ok('F1 三文件全部删除、门空闲',
    !fs.existsSync(path.join(f1.ctx.dir, PBS.SLOT_A))
    && !fs.existsSync(path.join(f1.ctx.dir, PBS.SLOT_B))
    && !fs.existsSync(path.join(f1.ctx.dir, PBS.KEYS_FILE))
    && isIdle(r1.gate) && r1.result.gate.adopted === false);
  const r1b = runBoot(f1.ctx.dir);
  ok('F1 二次 bootstrap 收敛 idle', r1b.result.decision === 'idle');

  // F2 recorded + 双槽残留但 keys 已不在（恰一个 recorded 请求）→ 同样清理
  const f2 = preparedSite({ status: 'recorded', requestOver: { execution_version: 0, execution_plan_commitment: null } });
  JS.removeErasureJournal(f2.ctx.dir);
  fs.unlinkSync(path.join(f2.ctx.dir, PBS.KEYS_FILE));
  fs.writeFileSync(path.join(f2.ctx.dir, PBS.SLOT_B), Buffer.from('residue-b'));
  const r2 = runBoot(f2.ctx.dir);
  ok('F2 无 keys 孤槽按唯一 recorded 归属清理',
    r2.result.decision === 'orphan_plan_delete' && r2.result.gc.orphan.cleaned === true
    && !fs.existsSync(path.join(f2.ctx.dir, PBS.SLOT_A))
    && !fs.existsSync(path.join(f2.ctx.dir, PBS.SLOT_B)));

  // F3 processing + 制品、无 journal → fail_closed，制品逐字节不动
  const f3 = preparedSite({ status: 'processing' });
  JS.removeErasureJournal(f3.ctx.dir);
  const s3 = snapshotDir(f3.ctx.dir);
  const r3 = runBoot(f3.ctx.dir);
  ok('F3 processing 无 journal → fail_closed',
    r3.result.decision === 'recovery_required_fail_closed' && r3.result.mustPreserve === true
    && r3.result.sub_reason === 'no_journal_active_request');
  ok('F3 装门', isPersistent(r3.gate, RID));
  assertDirUnchanged(f3.ctx.dir, s3, 'F3 制品零写入');

  // F4 failed + 制品、无 journal → preserve，制品不动
  const f4 = preparedSite({ status: 'failed' });
  JS.removeErasureJournal(f4.ctx.dir);
  const s4 = snapshotDir(f4.ctx.dir);
  const r4 = runBoot(f4.ctx.dir);
  ok('F4 failed 无 journal → preserve',
    r4.result.decision === 'recovery_required_preserve' && r4.result.mustPreserve === true);
  assertDirUnchanged(f4.ctx.dir, s4, 'F4 制品零写入');

  // F5 制品存在但无任何请求 → preserve orphan_without_request；keys 声称的 owner id 仍用于装门
  const f5Ctx = freshStore();
  sealArtifacts(f5Ctx, 1);
  const s5 = snapshotDir(f5Ctx.dir);
  const r5 = runBoot(f5Ctx.dir);
  ok('F5 无主制品 → orphan_without_request',
    r5.result.decision === 'recovery_required_preserve'
    && r5.result.sub_reason === 'orphan_without_request'
    && r5.result.request_id === RID && isPersistent(r5.gate, RID));
  assertDirUnchanged(f5Ctx.dir, s5, 'F5 制品零写入');

  // F6 keys entry 异主（owner 非 recorded/withdrawn）→ orphan_foreign_keys，装门用 owner id
  const f6Ctx = freshStore();
  sealArtifacts(f6Ctx, 1);
  writeRaw(f6Ctx.dir, PBS.KEYS_FILE, {
    version: 1,
    data: { keys: [{ key_id: U(2), erasure_request_id: RID2, alg: 'test-memory-kek-aes-256-gcm-not-for-production', wrapped_dek: Buffer.from('x').toString('base64'), created_at: FIXED_NOW }] },
  });
  writeObjects(f6Ctx.dir, [buildRequest({ request_status: 'recorded', execution_version: 0, execution_plan_commitment: null })]);
  const s6 = snapshotDir(f6Ctx.dir);
  const r6 = runBoot(f6Ctx.dir);
  ok('F6 keys 异主 → orphan_foreign_keys',
    r6.result.decision === 'recovery_required_preserve' && r6.result.sub_reason === 'orphan_foreign_keys'
    && r6.result.request_id === RID2 && isPersistent(r6.gate, RID2));
  assertDirUnchanged(f6Ctx.dir, s6, 'F6 制品零写入');

  // F7 两个 recorded/withdrawn 请求 + 孤槽无 keys → owner 歧义 preserve，门不装
  const f7 = preparedSite({ status: 'recorded', requestOver: { execution_version: 0, execution_plan_commitment: null } });
  JS.removeErasureJournal(f7.ctx.dir);
  fs.unlinkSync(path.join(f7.ctx.dir, PBS.KEYS_FILE));
  const req2 = buildRequest({});
  req2.id = RID2;
  const p2 = B.AnyObjectSchema.safeParse(req2);
  if (!p2.success) throw new Error('F7 第二请求夹具非法');
  writeObjects(f7.ctx.dir, [f7.req, p2.data]);
  const s7 = snapshotDir(f7.ctx.dir);
  const r7 = runBoot(f7.ctx.dir);
  ok('F7 owner 歧义 → orphan_owner_ambiguous，门不装',
    r7.result.decision === 'recovery_required_preserve' && r7.result.sub_reason === 'orphan_owner_ambiguous'
    && r7.result.gate.adopted === false && isIdle(r7.gate)
    && r7.result.diagnostics.includes('lock_without_request_id'));
  assertDirUnchanged(f7.ctx.dir, s7, 'F7 制品零写入');

  // F8 keys malformed + 制品、无 journal → preserve keys_malformed
  const f8 = preparedSite({ status: 'recorded', requestOver: { execution_version: 0, execution_plan_commitment: null } });
  JS.removeErasureJournal(f8.ctx.dir);
  writeRaw(f8.ctx.dir, PBS.KEYS_FILE, { version: 1, data: { keys: [] } });
  const s8 = snapshotDir(f8.ctx.dir);
  const r8 = runBoot(f8.ctx.dir);
  ok('F8 无 journal keys malformed → preserve',
    r8.result.decision === 'recovery_required_preserve' && r8.result.sub_reason === 'keys_malformed');
  assertDirUnchanged(f8.ctx.dir, s8, 'F8 零写入');

  // F9 completed + 制品、无 journal、无 Receipt → fail_closed
  // hardening-9：无 journal completed 分支改为 Receipt 严格自证，sub_reason 细化为
  // no_journal_completed_receipt_unverified:<reason>（完整分类反例见 verify-m3-d3b-5.cjs H9 段）；
  // fail-closed 决策与零写入保证不变。
  const f9 = preparedSite({ status: 'completed' });
  JS.removeErasureJournal(f9.ctx.dir);
  const s9 = snapshotDir(f9.ctx.dir);
  const r9 = runBoot(f9.ctx.dir);
  ok('F9 completed 无 Receipt 无 journal → fail_closed',
    r9.result.decision === 'recovery_required_fail_closed'
    && r9.result.sub_reason === 'no_journal_completed_receipt_unverified:receipt_ref_missing');
  assertDirUnchanged(f9.ctx.dir, s9, 'F9 零写入');

  // F10 损坏的 erasure_request + 制品、无合法请求 → orphan_with_malformed_request（keys 声称 id 仍装门）
  const f10Ctx = freshStore();
  sealArtifacts(f10Ctx, 1);
  writeRaw(f10Ctx.dir, BS.OBJECTS_FILE, { version: 2, data: [malformedRequest()] });
  const s10 = snapshotDir(f10Ctx.dir);
  const r10 = runBoot(f10Ctx.dir);
  ok('F10 损坏请求 + 制品 → orphan_with_malformed_request',
    r10.result.decision === 'recovery_required_preserve'
    && r10.result.sub_reason === 'orphan_with_malformed_request'
    && isPersistent(r10.gate, RID));
  assertDirUnchanged(f10Ctx.dir, s10, 'F10 零写入');
}

/* ===================== G. 维护门接管语义 ===================== */

function sectionG() {
  // G1 门已被其他请求占用，现场却 idle → 拒绝放行业务构造
  const d1 = mkTmp();
  writeObjects(d1, [buildRequest()]);
  const gate = MT.createErasureMaintenanceGate();
  gate.adoptPersistent(RID2);
  expectThrow(() => BS.erasureBootstrap(d1, { gate, protector: KP.createTestKeyProtector('step5-seed') }),
    'ERR_ERASURE_GATE_INVALID_STATE');

  // G2 同一 processing 现场连续两次 bootstrap（模拟协调器重入）：幂等，不抛错
  const e2 = preparedSite({ status: 'processing' });
  const gate2 = MT.createErasureMaintenanceGate();
  const first = BS.erasureBootstrap(e2.ctx.dir, { gate: gate2, protector: KP.createTestKeyProtector('step5-seed') });
  const second = BS.erasureBootstrap(e2.ctx.dir, { gate: gate2, protector: KP.createTestKeyProtector('step5-seed') });
  ok('G2 同请求重复 bootstrap 幂等',
    first.decision === second.decision && second.gate.adopted === true && second.gate.already === true
    && isPersistent(gate2, RID));
  // 门被同请求占用但现场是另一请求的 preserve → 抛错
  const e2b = preparedSite({ status: 'processing' });
  const gate2b = MT.createErasureMaintenanceGate();
  gate2b.adoptPersistent(RID2);
  expectThrow(() => BS.erasureBootstrap(e2b.ctx.dir,
    { gate: gate2b, protector: KP.createTestKeyProtector('step5-seed') }),
  'ERR_ERASURE_GATE_INVALID_STATE');

  // G3 缺 gate / 缺 protector 稳定拒绝
  const d3 = mkTmp();
  expectThrow(() => BS.erasureBootstrap(d3, { protector: KP.createTestKeyProtector('step5-seed') }),
    'ERR_ERASURE_GATE_INVALID_STATE');
  expectThrow(() => BS.erasureBootstrap(d3, { gate: MT.createErasureMaintenanceGate() }),
    'ERR_ERASURE_KEY_PROTECTOR');
  expectThrow(() => BS.erasureBootstrap('', { gate: MT.createErasureMaintenanceGate(), protector: KP.createTestKeyProtector('x') }),
    'ERR_ERASURE_INVALID_PATH');

  // G4 orphan 清理收敛要求门空闲：门被他请求占用时抛错，不做清理
  const f4 = preparedSite({ status: 'recorded', requestOver: { execution_version: 0, execution_plan_commitment: null } });
  JS.removeErasureJournal(f4.ctx.dir);
  const s4 = snapshotDir(f4.ctx.dir);
  const gate4 = MT.createErasureMaintenanceGate();
  gate4.adoptPersistent(RID2);
  expectThrow(() => BS.erasureBootstrap(f4.ctx.dir,
    { gate: gate4, protector: KP.createTestKeyProtector('step5-seed') }),
  'ERR_ERASURE_GATE_INVALID_STATE');
  assertDirUnchanged(f4.ctx.dir, s4, 'G4 门占用时孤儿制品零写入');

  // G5 precommit 现场 + 残留槽 b：门被他请求占用时，GC 前必须抛错且目录零修改
  const g5 = preparedSite({ status: 'recorded', version: 0, requestCommitment: null });
  fs.writeFileSync(path.join(g5.ctx.dir, PBS.SLOT_B), Buffer.from('residue-b'));
  const s5 = snapshotDir(g5.ctx.dir);
  const gate5 = MT.createErasureMaintenanceGate();
  gate5.adoptPersistent(RID2);
  expectThrow(() => BS.erasureBootstrap(g5.ctx.dir,
    { gate: gate5, protector: KP.createTestKeyProtector('step5-seed') }),
  'ERR_ERASURE_GATE_INVALID_STATE');
  assertDirUnchanged(g5.ctx.dir, s5, 'G5 precommit 门冲突时残留槽 b 零修改');
  ok('G5 门冲突后槽 b 仍在', fs.existsSync(path.join(g5.ctx.dir, PBS.SLOT_B)));
  // 同请求预装门：GC 正常执行（复用路径）
  const g5b = preparedSite({ status: 'recorded', version: 0, requestCommitment: null });
  fs.writeFileSync(path.join(g5b.ctx.dir, PBS.SLOT_B), Buffer.from('residue-b'));
  const gate5b = MT.createErasureMaintenanceGate();
  gate5b.adoptPersistent(RID);
  const r5b = BS.erasureBootstrap(g5b.ctx.dir,
    { gate: gate5b, protector: KP.createTestKeyProtector('step5-seed') });
  ok('G5 同请求预装门 precommit 仍 GC 槽 b',
    r5b.decision === 'precommit_crash_abort_or_reconfirm'
    && r5b.gc.inactive_slot_removed && r5b.gc.inactive_slot_removed.ref === PBS.SLOT_B
    && !fs.existsSync(path.join(g5b.ctx.dir, PBS.SLOT_B))
    && gate5b.snapshot().request_id === RID);

  // G6 三方一致现场 + 残留槽 b：门被他请求占用时，GC 前必须抛错且目录零修改
  const g6 = preparedSite({ status: 'processing' });
  fs.writeFileSync(path.join(g6.ctx.dir, PBS.SLOT_B), Buffer.from('residue-b'));
  const s6 = snapshotDir(g6.ctx.dir);
  const gate6 = MT.createErasureMaintenanceGate();
  gate6.adoptPersistent(RID2);
  expectThrow(() => BS.erasureBootstrap(g6.ctx.dir,
    { gate: gate6, protector: KP.createTestKeyProtector('step5-seed') }),
  'ERR_ERASURE_GATE_INVALID_STATE');
  assertDirUnchanged(g6.ctx.dir, s6, 'G6 三方一致门冲突时残留槽 b 零修改');
  ok('G6 门冲突后槽 b 仍在', fs.existsSync(path.join(g6.ctx.dir, PBS.SLOT_B)));
  // 同请求预装门：GC 正常执行
  const g6b = preparedSite({ status: 'processing' });
  fs.writeFileSync(path.join(g6b.ctx.dir, PBS.SLOT_B), Buffer.from('residue-b'));
  const gate6b = MT.createErasureMaintenanceGate();
  gate6b.adoptPersistent(RID);
  const r6b = BS.erasureBootstrap(g6b.ctx.dir,
    { gate: gate6b, protector: KP.createTestKeyProtector('step5-seed') });
  ok('G6 同请求预装门三方一致仍 GC 槽 b',
    r6b.decision === 'abort_or_resume' && r6b.sub_reason === 'three_way_verified'
    && r6b.gc.inactive_slot_removed && r6b.gc.inactive_slot_removed.ref === PBS.SLOT_B
    && !fs.existsSync(path.join(g6b.ctx.dir, PBS.SLOT_B)));
}

/* ===================== H. 静态/范围/编码门 ===================== */

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      const i = line.indexOf('//');
      return i >= 0 ? line.slice(0, i) : line;
    })
    .join('\n');
}

function sectionH() {
  const erasureDir = path.join(ROOT, 'electron', 'lib', 'erasure');
  const files = fs.readdirSync(erasureDir).sort();
  // D3b-5 起 erasure 目录为十三文件（+erasure-runtime.cjs 接线、+erasure-background.cjs 后台执行器）；
  // D3b-6-5b-2 closeout 起 +persistence-write-classifier.cjs 分类器、
  // hardening-2 起 +persistence-gate.cjs 写点自声明门；
  // W4 收口（2026-11-24）起 +erasure-workbench-sessions.cjs 工作台会话闭包；
  // P2-2（2026-11-25）起 +erasure-scene-instances.cjs 长期场景实例与运行摘要闭包（共十八）
  // P5（2026-12-02）起 +erasure-capability-evidence.cjs 能力证据集闭包（共十九）
  // P8（2026-12-04）起 +erasure-scene-synthesis.cjs 跨场景多视角汇总闭包（共二十）
  const expected = ['erasure-capability-evidence.cjs', 'erasure-confirmation.cjs', 'copy-group-settlement.cjs', 'erasure-background.cjs', 'erasure-bootstrap.cjs',
    'erasure-coordinator.cjs', 'erasure-drafts.cjs', 'erasure-fs.cjs', 'erasure-journal-store.cjs',
    'erasure-maintenance.cjs', 'erasure-runtime.cjs', 'erasure-scene-instances.cjs', 'erasure-scene-synthesis.cjs', 'erasure-workbench-sessions.cjs',
    'evidence-body-store.cjs', 'hmac-key-store.cjs',
    'persistence-gate.cjs', 'persistence-write-classifier.cjs', 'plan-body-store.cjs', 'receipt-store.cjs'].sort();
  ok('H1 erasure 目录步骤 6 后（P8 起二十文件）', files.join(',') === expected.join(','), files.join(','));

  const src = fs.readFileSync(path.join(erasureDir, 'erasure-bootstrap.cjs'), 'utf8');
  const codeOnly = stripComments(src);
  ok('H2 bootstrap 不引 electron / IPC',
    !/require\(['"]electron['"]\)/.test(codeOnly) && !/gp:data|ipcMain|ipcRenderer/.test(codeOnly));
  ok('H2 bootstrap 不实例化通用 FileTransaction',
    !/new FileTransaction/.test(codeOnly) && !/require\([^)]*transaction[^)]*\)/i.test(codeOnly));
  ok('H2 bootstrap 不调 loadDrafts/writeDrafts', !/\b(loadDrafts|writeDrafts)\s*\(/.test(codeOnly));
  ok('H4 无 hardDelete 路径', !/hardDelete|hard_delete/.test(codeOnly));
  // 只允许经严格模块触碰固定根文件：bootstrap 自身不得直接写 journal/槽/keys
  ok('H4 bootstrap 无直接 fs 写/删（写只能经 PBS/JS 严格模块的 GC）',
    !/fs\.(writeFileSync|unlinkSync|rmSync|renameSync|mkdirSync|appendFileSync)/.test(codeOnly));
  // 复用 kernel bundle 纯函数，不复制 Schema/分类器
  ok('H5 bootstrap 复用 kernel classifyErasureRecovery/AnyObjectSchema',
    /classifyErasureRecovery/.test(codeOnly) && /AnyObjectSchema/.test(codeOnly));

  // Web / BrowserStorage 不接 erasure journal/槽/bootstrap
  const webSrc = ['apps/web/src'].flatMap(function walk(d) {
    const abs = path.join(ROOT, d);
    if (!fs.existsSync(abs)) return [];
    const out = [];
    for (const name of fs.readdirSync(abs)) {
      const p = path.join(abs, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) out.push(...walk(path.relative(ROOT, p).split(path.sep).join('/')));
      else if (/\.(ts|tsx|js|cjs|mjs)$/.test(name)) out.push(fs.readFileSync(p, 'utf8'));
    }
    return out;
  }).join('\n');
  ok('H6 apps/web 不引用 erasure-bootstrap / 固定根文件',
    !/erasure-bootstrap/.test(webSrc) && !/erasure-journal\.json|erasure-plan-[ab]\.enc|erasure-keys\.json/.test(webSrc));
  // kernel 通用存储白名单不含 erasure 固定根文件
  const jfs = fs.readFileSync(path.join(ROOT, 'packages', 'kernel', 'src', 'storage', 'json-file-storage.ts'), 'utf8');
  ok('H6 通用 FileTransaction 白名单不含 erasure 固定根文件',
    !/erasure-journal\.json|erasure-plan-[ab]\.enc|erasure-keys\.json/.test(jfs));

  // 纯 LF 无 BOM
  for (const f of ['erasure-bootstrap.cjs']) {
    const b = fs.readFileSync(path.join(erasureDir, f));
    ok('H7 ' + f + ' 纯 LF 无 BOM',
      !b.toString('utf8').includes('\r\n') && b[0] !== 0xef && b[1] !== 0xbb);
  }
  const self = fs.readFileSync(__filename);
  ok('H7 verify 脚本纯 LF 无 BOM',
    !self.toString('utf8').includes('\r\n') && self[0] !== 0xef && self[1] !== 0xbb);
}

try {
  sectionA();
  sectionB();
  sectionC();
  sectionD();
  sectionE();
  sectionF();
  sectionG();
  sectionH();
  console.log(`\nALL PASS: ${pass} checks (D3b-2 step5 bootstrap recovery classification / gate adoption)`);
} catch (e) {
  console.error('\n[FAIL]', e.stack || e.message);
  process.exit(1);
}
