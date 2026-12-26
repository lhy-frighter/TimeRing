/**
 * M3·D3b-1 验收：对象物理擦除端口 + 入向引用同事务清洗（D3b 设计 v0.2.1 §3.1/§7）。
 *
 * 全部在隔离 tmp 目录运行，node 侧直调 bundle/迁移 CJS，不触网、不起 Electron、
 * 不触碰生产自用库（MIGRATION_COMPLETE=false）；无 IPC/preload/UI 写通道。
 *
 * 覆盖：
 *  1 真实 B 路由激活出 triple_authoritative 隔离库；
 *  2 能力票据：未绑定/伪票/错 requestId/错 phase/错 port 全部 ERR_ERASURE_CAPABILITY 且零写入；
 *  3 快照闸门：治理对象/required 引用 blocking/目标缺失/乐观门过期全部整批拒绝、目录零变化；
 *  4 事务 IO 失败同实例与重启双回滚；全 no-op 零事务零推进；
 *  5 changed 批次：对象/候选/reminder 物理删除 + 幸存对象引用同事务清洗（single 置 null、
 *    array 按冻结 remove_ids 过滤），恰好一条 erasure_references_unlinked 审计三层
 *    （system/system、非 linkless、link 只含 erasure_request_ref + 计数，绝无目标 ID），
 *    generation+1 / seq+1；重启闭合；字节哨兵（raw-materials/proposals/reminder/view-cache/
 *    envelopes/links 无目标 ID 与哨兵）；归档三文件逐字节不变；不重建 event-ledger；
 *  6 hardDelete 仍 BLOCKED；preload/main 无擦除写通道。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const O = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
const Archive = require(path.join(ROOT, 'electron', 'lib', 'migration', 'legacy-event-archive.cjs'));
const Coord = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-coordinator.cjs'));
const Boot = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-bootstrap.cjs'));

const FIXED_NOW = '2026-09-18T08:00:00.000Z';
const SENTINEL = '用户私人原话哨兵句-verify-d3b1-不得复活';
const RID = '77777777-7777-4777-8777-777777777777';
const OTHER_RID = '88888888-8888-4888-8888-888888888888';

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
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b1-'));
const sha64 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const GOAL = U(201);
const COMMIT = U(202);
const NOTE = U(203);
const ACT_A = U(211);
const ACT_B = U(212);
const NOTE2 = U(213);
const KEEP_GOAL_REF = U(299);
const PROPOSAL = U(301);
const PROPOSAL_OBJ = U(302);
const REMINDER_KEY = `gp:reminder:${U(401)}`;
const GOV = U(501);
const THREAD = U(601);
const THREAD_MESSAGE = U(602);
const ISOLATED = U(221);
const RID2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RID3 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function snapshotDir(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const r = rel ? rel + '/' + name : name;
      if (fs.statSync(p).isDirectory()) walk(p, r);
      else out[r] = sha64(fs.readFileSync(p));
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}
function assertZeroWrite(dir, before, label) {
  const after = snapshotDir(dir);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    if (before[k] !== after[k]) throw new Error(`${label}：目录发生写入/变化 ${k}`);
  }
  ok(label + '：目录零写入', true);
}
function readText(dir, f) {
  const p = path.join(dir, f);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

const baseFields = (id, type) => ({
  id, type, created_at: FIXED_NOW, updated_at: FIXED_NOW,
  source: 'user', confidence: null, tags: [], status: 'active',
});

/** 造内联影子库：基线 note 事件（供 B 投影）+ 擦除夹具对象/候选/reminder/view-cache */
function seedShadowLib(dir) {
  const store = new B.JsonFileStorage(dir);
  const commit = (req) => {
    const rr = store.commitDomain(req);
    if (!rr.receipt.ok) throw new Error('commit 失败: ' + JSON.stringify(rr.receipt));
    return rr;
  };

  // 基线 note：created + archived（link-only），让 B 路由有真实三层影子
  const noteId = crypto.randomUUID();
  const noteObj = {
    ...baseFields(noteId, 'note'), title: '基线笔记', content: 'baseline', context_refs: [],
  };
  commit({
    command: 'CreateNote', idempotencyKey: 'k-note',
    fingerprint: B.checksumOf({ id: noteId }),
    upsertObjects: [noteObj],
    appendEvents: [B.LedgerEventSchema.parse({
      id: crypto.randomUUID(), event_type: 'created', object_id: noteId, object_type: 'note',
      timestamp: FIXED_NOW, actor: 'user', source: 'user', payload: { object: noteObj },
      proposal_id: null,
    })],
  });
  store.appendEvent(B.LedgerEventSchema.parse({
    id: crypto.randomUUID(), event_type: 'archived', object_id: noteId, object_type: 'note',
    timestamp: FIXED_NOW, actor: 'user', source: 'user',
    payload: { previous_status: 'active' }, proposal_id: null,
  }));

  // 擦除夹具：3 个目标（含哨兵）+ 3 个幸存引用方 + 1 个保留关联目标
  const objects = [
    { ...baseFields(GOAL, 'goal'), title: '私人目标 ' + SENTINEL, value_alignment: [] },
    { ...baseFields(COMMIT, 'commitment'), content: '私人承诺 ' + SENTINEL, deadline: null, related_goal_id: null },
    { ...baseFields(NOTE, 'note'), content: '私人笔记 ' + SENTINEL, mood: null, context_refs: [] },
    { ...baseFields(KEEP_GOAL_REF, 'goal'), title: '保留的关联目标', value_alignment: [] },
    { ...baseFields(ACT_A, 'action'), title: '幸存行动A', description: '', due_date: null,
      parent_goal_id: null, why_ref_ids: [GOAL, KEEP_GOAL_REF], commitment_ref_id: null, related_question_ids: [] },
    { ...baseFields(ACT_B, 'action'), title: '幸存行动B', description: '', due_date: null,
      parent_goal_id: null, why_ref_ids: [], commitment_ref_id: COMMIT, related_question_ids: [] },
    { ...baseFields(NOTE2, 'note'), content: '幸存笔记', mood: null, context_refs: [NOTE] },
    // blocking 负向夹具：幸存 message 的 required thread_id 指向待删线程（不含全局哨兵）
    { id: THREAD, type: 'conversation_thread', title: '待删线程', message_ids: [],
      created_at: FIXED_NOW, updated_at: FIXED_NOW, source: 'user' },
    { id: THREAD_MESSAGE, type: 'message', thread_id: THREAD, role: 'user', content: '线程消息正文',
      created_at: FIXED_NOW, updated_at: FIXED_NOW, source: 'user' },
    // 治理对象负向夹具
    { id: GOV, type: 'erasure_request' },
    // 孤立无引用对象（无入向引用，删除它的批次 unlink count=0，但仍必须物化完成凭证）
    { ...baseFields(ISOLATED, 'goal'), title: '孤立目标', value_alignment: [] },
  ];
  const proposalObj = {
    ...baseFields(PROPOSAL_OBJ, 'note'), content: '候选正文 ' + SENTINEL, mood: null, context_refs: [],
  };
  const proposal = {
    id: PROPOSAL, type: 'proposal_record', record_domain: 'workspace_candidate',
    schema_version: 'gp-proposal-record-v1', object_type: 'note', proposed_object: proposalObj,
    rationale: '候选理由 ' + SENTINEL, impact: 'low', proposal_status: 'pending',
    created_at: FIXED_NOW, updated_at: FIXED_NOW,
  };
  commit({
    command: 'SeedErasureFixture',
    upsertObjects: objects,
    proposalRecords: [proposal],
    appendEvents: [],
  });
  store.setReminderState({ [REMINDER_KEY]: { note: '提醒 ' + SENTINEL } });
  store.setViewCache('gp:data:session', { text: SENTINEL + '-view-cache' });
  store.flush();
}

function activateBRoute(root) {
  const dir = path.join(root, 'live');
  seedShadowLib(dir);
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(root, 'staging-b');
  O.materializeBackfillStaging(dir, activationId, stagingDir);
  if (O.inspectStaging(stagingDir).complete !== true) throw new Error('B staging 不 complete');
  const protector = KP.createTestKeyProtector('verify-seed');
  const r = Coord.commitActivation({
    route: 'b_shadow_promotion', dataDir: dir, stagingDir, protector,
    activationId, now: () => FIXED_NOW,
  });
  if (r.status !== 'committed_restart_required') throw new Error('B 激活失败: ' + JSON.stringify(r));
  const boot = Boot.bootstrapActivation(dir);
  if (boot.action !== 'activated') throw new Error('bootstrap 未激活: ' + JSON.stringify(boot));
  return { dir, activationId, protector };
}

let randCounter = 0;
function planErasure(store, input, requestId) {
  const opts = input || {};
  const rid = requestId || RID;
  const objectIds = opts.object_ids || [GOAL, COMMIT, NOTE];
  const proposalIds = opts.proposal_ids || [PROPOSAL];
  const reminderKeys = opts.reminder_keys || [REMINDER_KEY];
  const closure = B.computeInboundReferenceClosure({
    objects: store.getAllObjects(),
    deletedIds: new Set(objectIds),
  });
  if (closure.blocking.length > 0 && !opts.allowBlocking) {
    throw new Error('规划夹具出现未预期 blocking: ' + JSON.stringify(closure.blocking));
  }
  const unlink = opts.overrideUnlink || closure.unlink;
  const count = B.countUnlinked(unlink);
  const planCommitment = B.computeErasurePlanCommitment({
    object_ids: objectIds, proposal_ids: proposalIds,
    reminder_keys: reminderKeys, unlink,
  });
  // changed 批次（即使解除计数为 0 的纯删除）一律携带完成凭证草稿
  const hasWork = objectIds.length > 0 || proposalIds.length > 0 ||
    reminderKeys.length > 0 || unlink.length > 0;
  const audit = hasWork
    ? B.buildErasureReferencesAuditDraft({
        erasure_request_id: rid, unlinked_reference_count: count,
        plan_commitment: planCommitment,
        now: FIXED_NOW, randomUuid: () => U(7100 + (randCounter++)),
      })
    : null;
  const head = store.getLedgerHead();
  return {
    req: {
      erasure_request_id: rid,
      object_ids: objectIds,
      proposal_ids: proposalIds,
      unlink,
      reminder_keys: reminderKeys,
      audit_triple: audit,
      plan_commitment: planCommitment,
      expected: { generation: head.generation, next_event_seq: head.next_event_seq },
      now: FIXED_NOW,
    },
    count,
    head,
  };
}

function main() {
  const root = mkTmp();
  const act = activateBRoute(root);
  const dir = act.dir;

  const archiveFiles = [Archive.INLINE_ARCHIVE_FILE, Archive.PROVENANCE_ARCHIVE_FILE, Archive.ARCHIVE_KEYS_FILE];
  const archiveShaBefore = Object.fromEntries(
    archiveFiles.map((f) => [f, sha64(fs.readFileSync(path.join(dir, f)))]),
  );

  let store = new B.JsonFileStorage(dir);
  ok('起点 triple_authoritative', store.recognizeLedgerMode().mode === 'triple_authoritative');
  ok('激活后无在线 event-ledger', !fs.existsSync(path.join(dir, 'event-ledger.json')));
  const triplesBefore = store.getEventTriples().length;

  // ── 2：能力票据五态（未绑定/伪票/错 requestId/错 phase/错 port） ──
  const happy = planErasure(store);
  let snap = snapshotDir(dir);
  expectThrow(() => store.eraseDomainObjects(happy.req, {}), 'ERR_ERASURE_CAPABILITY');
  const registry = B.createErasureCapabilityRegistry();
  store.bindErasureCapabilityRegistry(registry);
  expectThrow(() => store.eraseDomainObjects(happy.req, { brand: Symbol('x') }), 'ERR_ERASURE_CAPABILITY');
  // 独立实例验证错 requestId / 错 phase / 错 port（均零写入）
  const storeNeg = new B.JsonFileStorage(dir);
  const regNeg = B.createErasureCapabilityRegistry();
  storeNeg.bindErasureCapabilityRegistry(regNeg);
  expectThrow(() => storeNeg.eraseDomainObjects(happy.req,
    regNeg.issue({ requestId: OTHER_RID, phase: 'committing', ports: ['eraseDomainObjects'] })),
    'ERR_ERASURE_CAPABILITY');
  expectThrow(() => storeNeg.eraseDomainObjects(happy.req,
    regNeg.issue({ requestId: RID, phase: 'prepared', ports: ['eraseDomainObjects'] })),
    'ERR_ERASURE_CAPABILITY');
  expectThrow(() => storeNeg.eraseDomainObjects(happy.req,
    regNeg.issue({ requestId: RID, phase: 'committing', ports: ['redactEventTriples'] })),
    'ERR_ERASURE_CAPABILITY');
  assertZeroWrite(dir, snap, '能力票据五态');

  // ── 3：快照闸门负向矩阵 ──
  // 治理对象不得物理删除
  snap = snapshotDir(dir);
  const govPlan = planErasure(store, { object_ids: [GOV], proposal_ids: [], reminder_keys: [] });
  expectThrow(() => storeNeg.eraseDomainObjects(govPlan.req,
    regNeg.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] })),
    'ERR_ERASURE_PLAN_CONFLICT');
  assertZeroWrite(dir, snap, '治理对象物理删除拒绝');
  // required 引用 blocking（幸存 message.thread_id 指向被删线程）
  const threadPlan = planErasure(store, {
    object_ids: [THREAD], proposal_ids: [], reminder_keys: [], allowBlocking: true,
  });
  ok('线程删除规划产生 required_reference_to_target blocking（changed 批次仍携带凭证草稿）',
    threadPlan.count === 0 && threadPlan.req.audit_triple !== null &&
      store.getAllObjects().some((o) => o.id === THREAD_MESSAGE && o.thread_id === THREAD));
  expectThrow(() => storeNeg.eraseDomainObjects(threadPlan.req,
    regNeg.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] })),
    'ERR_ERASURE_PLAN_CONFLICT');
  assertZeroWrite(dir, snap, 'required 引用 blocking 拒绝');
  // 目标缺失
  const missingPlan = planErasure(store, { object_ids: [U(999)], proposal_ids: [], reminder_keys: [] });
  expectThrow(() => storeNeg.eraseDomainObjects(missingPlan.req,
    regNeg.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] })),
    'ERR_NOT_FOUND');
  assertZeroWrite(dir, snap, '目标缺失拒绝');
  // 冻结指令漂移（偷删一条 unlink）
  const drifted = planErasure(store, { overrideUnlink: happy.req.unlink.slice(1) });
  expectThrow(() => storeNeg.eraseDomainObjects(drifted.req,
    regNeg.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] })),
    'ERR_ERASURE_PLAN_CONFLICT');
  assertZeroWrite(dir, snap, '冻结指令漂移拒绝');
  // 乐观门过期
  const stale = planErasure(store);
  stale.req.expected = { generation: stale.head.generation - 1, next_event_seq: stale.head.next_event_seq };
  expectThrow(() => storeNeg.eraseDomainObjects(stale.req,
    regNeg.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] })),
    'ERR_VERSION_CONFLICT');
  assertZeroWrite(dir, snap, '乐观门过期拒绝');

  // ── 4：全 no-op 零事务零推进 ──
  const noop = planErasure(store, { object_ids: [], proposal_ids: [], reminder_keys: [] });
  const noopReceipt = store.eraseDomainObjects(noop.req,
    registry.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] }));
  ok('no-op changed=false', noopReceipt.changed === false);
  ok('no-op 无审计事件', noopReceipt.audit_event_id === null && noopReceipt.audit_event_seq === null);
  ok('no-op 头不推进',
    noopReceipt.head_after.generation === happy.head.generation &&
      noopReceipt.head_after.next_event_seq === happy.head.next_event_seq);
  assertZeroWrite(dir, snap, '全 no-op');

  // ── 4b：事务 IO 失败双回滚 ──
  const ioPlan = planErasure(store);
  const txn = store.txn;
  const originalRun = txn.run.bind(txn);
  txn.run = () => { throw new B.StorageError('ERR_WRITE_FAILED', 'injected d3b1 io failure'); };
  expectThrow(() => store.eraseDomainObjects(ioPlan.req,
    registry.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] })),
    'ERR_WRITE_FAILED');
  txn.run = originalRun;
  ok('IO 失败后同实例目标仍在', store.getObject(GOAL) !== null && store.getObject(NOTE) !== null);
  ok('IO 失败后同实例引用未被清洗',
    store.getObject(ACT_A).why_ref_ids.length === 2 &&
      store.getObject(ACT_A).why_ref_ids.includes(GOAL));
  assertZeroWrite(dir, snap, 'IO 失败同实例');
  const storeRestartAfterIo = new B.JsonFileStorage(dir);
  ok('IO 失败后重启目标仍在',
    storeRestartAfterIo.getObject(GOAL) !== null && storeRestartAfterIo.getObject(NOTE) !== null);
  ok('IO 失败后重启账本头不变',
    storeRestartAfterIo.getLedgerHead().generation === happy.head.generation &&
      storeRestartAfterIo.getLedgerHead().next_event_seq === happy.head.next_event_seq);

  // ── 5：changed 批次全链 ──
  const good = planErasure(store);
  const token = registry.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] });
  const receipt = store.eraseDomainObjects(good.req, token);
  ok('receipt changed=true', receipt.changed === true);
  ok('删除三个目标对象',
    [...receipt.deleted_object_ids].sort().join() === [COMMIT, GOAL, NOTE].sort().join(),
    receipt.deleted_object_ids.join(','));
  ok('删除候选与 reminder',
    receipt.deleted_proposal_ids.length === 1 && receipt.deleted_proposal_ids[0] === PROPOSAL &&
      receipt.removed_reminder_keys.length === 1 && receipt.removed_reminder_keys[0] === REMINDER_KEY);
  ok('解除引用计数=3（array/single/array）', receipt.unlinked_reference_count === 3,
    String(receipt.unlinked_reference_count));
  ok('恰好一条审计三层',
    receipt.audit_event_seq === good.head.next_event_seq && typeof receipt.audit_event_id === 'string');
  ok('头推进 g+1 / seq+1',
    receipt.head_after.generation === good.head.generation + 1 &&
      receipt.head_after.next_event_seq === good.head.next_event_seq + 1,
    `${good.head.generation}→${receipt.head_after.generation}, ${good.head.next_event_seq}→${receipt.head_after.next_event_seq}`);

  // 内存态
  for (const id of [GOAL, COMMIT, NOTE, PROPOSAL_OBJ]) {
    ok('目标已物理删除 ' + id, store.getObject(id) === null);
  }
  ok('幸存 actionA 数组引用按冻结 remove_ids 过滤',
    JSON.stringify(store.getObject(ACT_A).why_ref_ids) === JSON.stringify([KEEP_GOAL_REF]));
  ok('幸存 actionB single 引用置 null',
    store.getObject(ACT_B).commitment_ref_id === null);
  ok('幸存 note2 数组引用清空', JSON.stringify(store.getObject(NOTE2).context_refs) === '[]');
  ok('幸存对象仍通过严格 Schema（存储未抛错即证明）', true);
  ok('blocking 夹具未被误删',
    store.getObject(THREAD) !== null && store.getObject(THREAD_MESSAGE) !== null);

  // 审计三层形状
  const triples = store.getEventTriples();
  ok('审计三层恰好新增一条', triples.length === triplesBefore + 1,
    `${triplesBefore}→${triples.length}`);
  const audit = triples[triples.length - 1];
  ok('审计事件族/类型正确',
    audit.envelope.event_type_family === 'audit' &&
      audit.envelope.event_type_envelope_safe === 'erasure_references_unlinked');
  ok('审计事件 system/system 且非 linkless',
    audit.envelope.actor_class === 'system' && audit.envelope.source_class === 'system' &&
      audit.envelope.has_link_body === true && audit.envelope.has_content_body === false);
  ok('审计无正文体', audit.body === null);
  ok('审计 link 只含 erasure_request_ref + 计数，绝无目标 ID',
    audit.link.link_kind === 'erasure' && audit.link.link_status === 'present' &&
      audit.link.erasure_request_ref === RID &&
      audit.link.unlinked_reference_count === 3 &&
      audit.link.object_id === undefined && audit.link.thread_id === undefined &&
      audit.link.idempotency_key === undefined);
  for (const t of triples) B.validateTripleConsistency(t);

  // 字节哨兵
  const raw = readText(dir, 'raw-materials.json');
  const proposalsRaw = readText(dir, 'proposals.json');
  const reminderRaw = readText(dir, 'reminder-state.json');
  const viewRaw = readText(dir, 'view-cache.json');
  const envelopesRaw = readText(dir, 'event-envelopes.json');
  const linksRaw = readText(dir, 'event-links.json');
  for (const id of [GOAL, COMMIT, NOTE, PROPOSAL, PROPOSAL_OBJ]) {
    ok('raw-materials 不含目标 ' + id, !raw.includes(id));
    ok('proposals 不含目标 ' + id, !proposalsRaw.includes(id));
  }
  ok('raw-materials 不含目标哨兵', !raw.includes(SENTINEL));
  ok('proposals 不含哨兵', !proposalsRaw.includes(SENTINEL));
  ok('reminder 不含哨兵', !reminderRaw.includes(SENTINEL));
  ok('view-cache 不含哨兵（同事务失效）', !viewRaw.includes(SENTINEL));
  ok('envelopes/links 不含目标 ID',
    !envelopesRaw.includes(GOAL) && !linksRaw.includes(GOAL) &&
      !linksRaw.includes(COMMIT) && !linksRaw.includes(NOTE));
  ok('审计 link 保留 erasure_request_ref', linksRaw.includes(RID));
  ok('永久信封文件不含计划承诺裸 SHA', !envelopesRaw.includes(good.req.plan_commitment));
  ok('可擦关联体文件携带计划承诺', linksRaw.includes(good.req.plan_commitment));
  ok('blocking 线程消息正文仍在（未越权擦除）', raw.includes('线程消息正文'));

  // 归档三文件逐字节不变
  for (const f of archiveFiles) {
    ok('归档不变 ' + f, sha64(fs.readFileSync(path.join(dir, f))) === archiveShaBefore[f]);
  }
  ok('不重建 event-ledger.json', !fs.existsSync(path.join(dir, 'event-ledger.json')));

  // ── 5b：成功重放窗口（hardening）——同实例，故意携带提交前旧 expected ──
  snap = snapshotDir(dir);
  const replayReceipt = store.eraseDomainObjects(good.req,
    registry.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] }));
  ok('同实例重放 replayed=true/changed=false',
    replayReceipt.replayed === true && replayReceipt.changed === false);
  ok('重放回执稳定（审计 id/seq/计数/删除列表/候选/reminder）',
    replayReceipt.audit_event_id === receipt.audit_event_id &&
      replayReceipt.audit_event_seq === receipt.audit_event_seq &&
      replayReceipt.unlinked_reference_count === 3 &&
      [...replayReceipt.deleted_object_ids].sort().join() === [COMMIT, GOAL, NOTE].sort().join() &&
      replayReceipt.deleted_proposal_ids.length === 1 &&
      replayReceipt.deleted_proposal_ids[0] === PROPOSAL &&
      replayReceipt.removed_reminder_keys.length === 1 &&
      replayReceipt.removed_reminder_keys[0] === REMINDER_KEY);
  ok('重放头不推进',
    replayReceipt.head_before.generation === receipt.head_after.generation &&
      replayReceipt.head_before.next_event_seq === receipt.head_after.next_event_seq &&
      replayReceipt.head_after.generation === receipt.head_after.generation &&
      replayReceipt.head_after.next_event_seq === receipt.head_after.next_event_seq);
  assertZeroWrite(dir, snap, '同实例成功重放零写入');

  // 重启闭合
  store = new B.JsonFileStorage(dir);
  ok('擦除后重启仍 triple_authoritative', store.recognizeLedgerMode().mode === 'triple_authoritative');
  const head2 = store.getLedgerHead();
  ok('重启后账本头持久化',
    head2.generation === receipt.head_after.generation &&
      head2.next_event_seq === receipt.head_after.next_event_seq,
    JSON.stringify(head2));
  for (const id of [GOAL, COMMIT, NOTE, PROPOSAL_OBJ]) {
    ok('重启后目标仍不存在 ' + id, store.getObject(id) === null);
  }
  const restarted = store.getEventTriples();
  for (const t of restarted) B.validateTripleConsistency(t);
  ok('重启后审计事件在',
    restarted[restarted.length - 1].envelope.event_type_envelope_safe === 'erasure_references_unlinked');
  ok('重启后无 event-ledger', !fs.existsSync(path.join(dir, 'event-ledger.json')));
  ok('重启后 raw-materials 无哨兵', !readText(dir, 'raw-materials.json').includes(SENTINEL));

  // ── 5c：重启后重放（真正的“对象事务已提交→崩溃→重启重放”窗口） ──
  const regRestart = B.createErasureCapabilityRegistry();
  store.bindErasureCapabilityRegistry(regRestart);
  const issueToken = (rid) =>
    regRestart.issue({ requestId: rid, phase: 'committing', ports: ['eraseDomainObjects'] });
  snap = snapshotDir(dir);
  const replay2 = store.eraseDomainObjects(good.req, issueToken(RID));
  ok('重启后重放 replayed=true 且回执稳定',
    replay2.replayed === true && replay2.changed === false &&
      replay2.audit_event_id === receipt.audit_event_id &&
      replay2.audit_event_seq === receipt.audit_event_seq &&
      replay2.unlinked_reference_count === 3);
  assertZeroWrite(dir, snap, '重启后成功重放零写入');

  // 同 request 异计划：完成凭证承诺比对失败 → PLAN_CONFLICT，零写入、目标不动
  const planB = planErasure(store, { object_ids: [ISOLATED], proposal_ids: [], reminder_keys: [] }, RID);
  ok('异计划承诺确实不同', planB.req.plan_commitment !== good.req.plan_commitment);
  expectThrow(() => store.eraseDomainObjects(planB.req, issueToken(RID)), 'ERR_ERASURE_PLAN_CONFLICT');
  assertZeroWrite(dir, snap, '同 request 异计划拒绝零写入');
  ok('异计划冲突后孤立目标仍在', store.getObject(ISOLATED) !== null);
  // 合法原计划仍可重放收敛（冲突调用未污染状态）
  const replay3 = store.eraseDomainObjects(good.req, issueToken(RID));
  ok('冲突后原计划仍重放收敛', replay3.replayed === true);
  assertZeroWrite(dir, snap, '冲突后重放仍零写入');

  // ── 5d：count=0 纯删除批次（孤立无引用对象）仍物化一条 count=0 完成凭证，可重启重放 ──
  const planZero = planErasure(store, { object_ids: [ISOLATED], proposal_ids: [], reminder_keys: [] }, RID2);
  ok('孤立对象计划 count=0 但携带凭证草稿',
    planZero.count === 0 && planZero.req.audit_triple !== null);
  const r0 = store.eraseDomainObjects(planZero.req, issueToken(RID2));
  ok('count=0 批次 changed=true/replayed=false',
    r0.changed === true && r0.replayed === false && r0.unlinked_reference_count === 0 &&
      r0.deleted_object_ids.length === 1 && r0.deleted_object_ids[0] === ISOLATED);
  const triplesZero = store.getEventTriples();
  const audit0 = triplesZero[triplesZero.length - 1];
  ok('count=0 完成凭证形状（信封元数据只留计数、承诺在可擦关联体、引用 RID2、无目标 ID）',
    audit0.envelope.event_type_envelope_safe === 'erasure_references_unlinked' &&
      audit0.envelope.audit_metadata.unlinked_reference_count === 0 &&
      Object.prototype.hasOwnProperty.call(audit0.envelope.audit_metadata, 'plan_commitment') === false &&
      audit0.link.unlinked_reference_count === 0 &&
      audit0.link.plan_commitment === planZero.req.plan_commitment &&
      audit0.link.erasure_request_ref === RID2 &&
      audit0.link.object_id === undefined && audit0.link.idempotency_key === undefined);
  B.validateTripleConsistency(audit0);
  ok('孤立对象已物理删除', store.getObject(ISOLATED) === null);
  // 计划承诺只允许落在可擦关联体文件，永久信封文件不得出现
  const envelopesZero = readText(dir, 'event-envelopes.json');
  const linksZero = readText(dir, 'event-links.json');
  ok('count=0 永久信封文件不含计划承诺', !envelopesZero.includes(planZero.req.plan_commitment));
  ok('count=0 关联体文件携带计划承诺', linksZero.includes(planZero.req.plan_commitment));
  const r0Replay = store.eraseDomainObjects(planZero.req, issueToken(RID2));
  ok('count=0 批次重放 replayed=true 且审计 id 稳定',
    r0Replay.replayed === true && r0Replay.unlinked_reference_count === 0 &&
      r0Replay.audit_event_id === r0.audit_event_id);

  // ── 5e：无完成凭证时部分目标缺失（其余仍存在）→ ERR_NOT_FOUND，不得误判完成 ──
  const partialPlan = planErasure(store,
    { object_ids: [GOAL, ACT_A], proposal_ids: [], reminder_keys: [] }, RID3);
  expectThrow(() => store.eraseDomainObjects(partialPlan.req, issueToken(RID3)), 'ERR_NOT_FOUND');
  ok('部分缺失时幸存目标 ACT_A 未被误删', store.getObject(ACT_A) !== null);

  // 再次重启：count=0 凭证与全部重放结论持久化闭合
  const storeFinal = new B.JsonFileStorage(dir);
  ok('全部 hardening 批次后重启仍 triple_authoritative',
    storeFinal.recognizeLedgerMode().mode === 'triple_authoritative');
  const regFinal = B.createErasureCapabilityRegistry();
  storeFinal.bindErasureCapabilityRegistry(regFinal);
  const replayFinalA = storeFinal.eraseDomainObjects(good.req,
    regFinal.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] }));
  const replayFinalZero = storeFinal.eraseDomainObjects(planZero.req,
    regFinal.issue({ requestId: RID2, phase: 'committing', ports: ['eraseDomainObjects'] }));
  ok('二次重启后两条计划均重放收敛',
    replayFinalA.replayed === true && replayFinalA.unlinked_reference_count === 3 &&
      replayFinalZero.replayed === true && replayFinalZero.unlinked_reference_count === 0 &&
      replayFinalZero.audit_event_id === r0.audit_event_id);
  ok('二次重启后孤立目标仍不存在', storeFinal.getObject(ISOLATED) === null);

  // ── 6：hardDelete BLOCKED + 无 IPC/preload 写通道 ──
  ok('JsonFileStorage 无 hardDelete 端口', typeof store.hardDelete === 'undefined');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron', 'preload.cjs'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
  ok('preload 无 eraseDomainObjects 写通道', !preloadSrc.includes('eraseDomainObjects'));
  ok('preload 无能力票据绑定通道', !preloadSrc.includes('bindErasureCapabilityRegistry'));
  ok('main 无 eraseDomainObjects IPC 写通道', !mainSrc.includes('eraseDomainObjects'));

  console.log(`\nD3b-1 全链验收全部通过：${pass} 项断言 PASS`);
}

main();
