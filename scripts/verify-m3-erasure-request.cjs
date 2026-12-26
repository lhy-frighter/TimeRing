'use strict';
/**
 * M3·D1 擦除请求命令级验证（语义收口版；不起 Electron、不触外网、不删任何真实数据）：
 *  - 请求状态 recorded 与执行能力分离：非 time_range 恒 requires_migration_and_activation（未三层激活只登记），
 *    time_range 恒 time_range_policy_v2_unavailable（policy v2 前只登记）；
 *  - 登记请求不删改任何既有对象，generation 只推进一次；幂等重放不产生第二个请求；
 *  - cutoff_generation/cutoff_event_seq 冻结；'all' 创建时按当前矩阵展开固定 expanded_target_kinds；
 *  - reason 只在对象、标记 erasable_body、不进事件；
 *  - erasure_request 属治理域（非成长、非普通工作空间）；
 *  - 白名单：RequestErasure renderer 可达；EraseContent/成功擦除回执 D1 无任何通道，bundle 不导出回执工厂；
 *  - 矩阵不含笼统 event_envelope，只含 event_content_bodies/event_derived_payloads；覆盖全域关键目标。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');
const dc = require('../electron/lib/domain-commands.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-erase-'));
  return { dir, store: new B.JsonFileStorage(dir) };
}

function seedContext(store) {
  const built = B.buildCreateUserContextInput(null, {
    scope_ref: 'global_workspace',
    content: '既有情境，擦除请求登记后必须原样保留',
    origin: 'user_statement',
  });
  store.commitDomain({
    command: 'CreateUserContextInput', fingerprint: B.checksumOf({ seed: 1 }),
    upsertObjects: built.objects, appendEvents: built.events,
  });
  return built.objects[0];
}

function commitRequest(store, input, idemKey) {
  const built = B.buildRequestErasure(input);
  built.events.forEach((ev, i) => { ev.idempotency_key = idemKey ? idemKey + ':' + i : undefined; });
  const res = store.commitDomain({
    command: 'RequestErasure',
    idempotencyKey: idemKey,
    fingerprint: B.checksumOf(input),
    upsertObjects: built.objects,
    appendEvents: built.events,
  });
  return { built, res };
}

(async () => {
  console.log('M3·D1 RequestErasure（只登记 recorded；非 time_range=requires_migration_and_activation）命令级验证');

  // 1 登记请求：recorded + 需三层激活；对象+事件落盘，只推进一次，种子数据不被删改
  const s1 = tmpStore();
  const seed = seedContext(s1.store);
  const genBefore = s1.store.getGeneration();
  // final-invariant-fix 封板：两切点统一排他上界——event=next_event_seq、generation=generation+1
  const cutoffs = B.buildErasureCutoffs(s1.store.getLedgerHead());
  assert.strictEqual(cutoffs.cutoff_generation, genBefore + 1, '世代排他切点必须 = 当前 generation+1');
  assert.strictEqual(cutoffs.cutoff_event_seq, s1.store.getLedgerHead().next_event_seq);
  assert.ok(genBefore < cutoffs.cutoff_generation, '请求前最后世代必须在范围内');
  assert.ok(!(genBefore + 1 < cutoffs.cutoff_generation), '请求自身提交后的世代必须排除');
  const input1 = {
    subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['all'],
    cutoff_generation: cutoffs.cutoff_generation, cutoff_event_seq: cutoffs.cutoff_event_seq,
  };
  const { built, res } = commitRequest(s1.store, input1, 'erase-1');
  const genAfter = s1.store.getGeneration();
  assert.ok(res.receipt, '应有持久化回执');
  assert.strictEqual(genAfter, genBefore + 1, '一次提交 generation 只推进一次');
  const req = built.objects[0];
  assert.strictEqual(req.type, 'erasure_request');
  assert.strictEqual(req.request_status, 'recorded');
  assert.strictEqual(req.execution_availability, 'requires_migration_and_activation');
  assert.ok(typeof req.execution_note === 'string' && req.execution_note.includes('已登记'));
  assert.ok(!('erasure_status' in req), '不得再用 erasure_status=blocked 描述请求');
  assert.strictEqual(req.receipt_ref, null);
  assert.strictEqual(req.completed_at, null);
  // D3b-6-3：全量展开 = v1 矩阵 + v0.2.1 扩展位置；vendor 包未导出 EXTENDED_* 常量，
  // 这里按 kernel 单测口径显式列出扩展位置，保证集合等价而非仅包含。
  const EXTENDED_KINDS = ['proposal_records', 'reminders', 'alignment_stubs',
    'erasure_plan_evidence', 'activation_archives', 'quarantine', 'view_cache'];
  for (const k of B.ERASURE_ALL_COVERAGE) {
    assert.ok(req.expanded_target_kinds.includes(k), '全量展开必须覆盖 v1 矩阵目标: ' + k);
  }
  for (const k of EXTENDED_KINDS) {
    assert.ok(req.expanded_target_kinds.includes(k), '全量展开必须覆盖扩展位置: ' + k);
  }
  assert.strictEqual(new Set(req.expanded_target_kinds).size, req.expanded_target_kinds.length, '展开结果不得重复');
  assert.strictEqual(req.expanded_target_kinds.length, B.ERASURE_ALL_COVERAGE.length + EXTENDED_KINDS.length);
  assert.strictEqual(req.coverage_matrix_version, B.ERASURE_MATRIX_VERSION);
  const still = s1.store.getObject(seed.id);
  assert.ok(still && still.content === seed.content, '登记擦除请求不得删除/改动既有对象');
  const reqs = s1.store.getAllObjects().filter((o) => o.type === 'erasure_request');
  assert.strictEqual(reqs.length, 1);
  ok('RequestErasure 登记 recorded+requires_migration_and_activation 请求与事件，generation 推进一次，不删改既有数据');

  // 1b time_range：只登记，执行能力恒 time_range_policy_v2_unavailable（policy v2 前不执行，Q3）
  const st = tmpStore();
  const trBuilt = B.buildRequestErasure({
    subject_ref: 'time-range', scope_kind: 'time_range', target_kinds: ['message'],
  });
  const trReq = trBuilt.objects[0];
  assert.strictEqual(trReq.request_status, 'recorded');
  assert.strictEqual(trReq.execution_availability, 'time_range_policy_v2_unavailable');
  assert.ok(trReq.execution_note.includes('已登记'));
  ok('time_range 请求只登记：availability=time_range_policy_v2_unavailable，不进 processing');

  // 2 reason 只在对象、标记可擦除、不进事件
  const s2 = tmpStore();
  const { built: b2 } = commitRequest(s2.store, {
    subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['message'], reason: '私密理由 SECRET',
  }, 'erase-2');
  assert.strictEqual(b2.objects[0].reason, '私密理由 SECRET');
  assert.strictEqual(b2.objects[0].reason_storage, 'erasable_body');
  assert.ok(!JSON.stringify(b2.events[0].payload).includes('SECRET'), 'reason 不得进入事件 payload');
  ok('reason 可空、标记 erasable_body，事件 payload 不含自由文本');

  // 3 幂等重放：同键同内容返回已有，不新增对象/事件，generation 不变
  const g3a = s2.store.getGeneration();
  const replay = commitRequest(s2.store, {
    subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['message'], reason: '私密理由 SECRET',
  }, 'erase-2');
  assert.strictEqual(s2.store.getGeneration(), g3a, '重放不推进 generation');
  assert.ok(replay.res.receipt.existing, '重放应命中幂等返回已有回执');
  assert.strictEqual(s2.store.getAllObjects().filter((o) => o.type === 'erasure_request').length, 1);
  ok('同键同内容重放幂等：不产生第二个请求，generation 不变');

  // 4 三数据域：erasure_request 属治理域
  assert.strictEqual(B.isGrowthDomainType('erasure_request'), false);
  assert.strictEqual(B.isWorkspaceRecordType('erasure_request'), false);
  assert.strictEqual(B.isGovernanceRecordType('erasure_request'), true);
  ok('erasure_request 属治理域：非成长、非普通工作空间（清对话工作空间不带走）');

  // 5 白名单分层：请求可达，执行/成功回执不可达
  assert.ok(dc.isRendererDomainCommand('RequestErasure'), 'RequestErasure 应对 renderer 开放');
  for (const forbidden of ['EraseContent', 'SystemEmitErasureReceipt', 'RecordErasureReceipt', 'EmitErasureReceipt']) {
    assert.ok(!dc.isRendererDomainCommand(forbidden), forbidden + ' 不得对 renderer 开放');
    assert.ok(!dc.isInternalOnlyDomainCommand(forbidden), forbidden + ' D1 阶段连内部命令都不应存在');
  }
  ok('白名单：RequestErasure 可达；EraseContent/擦除回执签发 D1 不存在任何通道');

  // 6 bundle 不导出"成功擦除回执"事件工厂；策略/矩阵常量保留
  assert.strictEqual(typeof B.createErasureReceiptEvent, 'undefined', '主进程 bundle 不得导出擦除回执事件工厂');
  assert.strictEqual(B.ERASURE_POLICY_VERSION, 'gp-erasure-v1');
  assert.ok(B.ERASURE_MATRIX_VERSION.startsWith('gp-erasure-matrix'));
  ok('bundle 不提供成功擦除回执签发能力，策略/矩阵版本常量保留');

  // 7 覆盖矩阵：无 event_envelope，只有内容体；全域关键目标齐备
  assert.ok(!B.ERASURE_ALL_COVERAGE.includes('event_envelope'), '事件审计信封不是普通擦除目标');
  assert.ok(B.ERASURE_ALL_COVERAGE.includes('event_content_bodies'));
  assert.ok(B.ERASURE_ALL_COVERAGE.includes('event_derived_payloads'));
  for (const k of ['growth_object', 'content_body', 'message', 'conversation_thread', 'conversation_turn',
    'context_input', 'backup', 'derived_index', 'idempotency_ledger', 'governance_record',
    'draft', 'export_cache', 'external_residue']) {
    assert.ok(B.ERASURE_ALL_COVERAGE.includes(k), '全域覆盖缺失：' + k);
  }
  ok('覆盖矩阵：信封顺序保留、只擦事件内容体；全域关键目标齐备');

  // 8 非法输入被工厂拒绝
  assert.throws(() => B.buildRequestErasure({ subject_ref: 'x', scope_kind: 'single_object', target_kinds: ['message'] }));
  assert.throws(() => B.buildRequestErasure({ subject_ref: 'all-growth', scope_kind: 'global', target_kinds: [] }));
  assert.throws(() => B.buildRequestErasure({ subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['all'], erase_now: true }));
  ok('非法 subject_ref/空 target/未知字段一律拒绝');

  // 9 静态守卫：main.cjs 只登记 recorded，不含物理删除执行
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  assert.ok(mainSrc.includes("cmd.command === 'RequestErasure'"), 'main.cjs 需注册 RequestErasure');
  const startIdx = mainSrc.indexOf("cmd.command === 'RequestErasure'");
  const endMarker = 'EraseContent / 成功擦除回执刻意不在 gp:data:command';
  const endIdx = mainSrc.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, '需能界定 RequestErasure 块');
  const block = mainSrc.slice(startIdx, endIdx);
  assert.ok(block.includes("request_state: 'recorded'"), '返回须明示请求已登记');
  assert.ok(
    block.includes('built.objects[0].execution_availability'),
    '返回须回显构造结果的 execution_availability（按 scope 分流），不得硬编码',
  );
  assert.ok(!block.includes("'unavailable_until_d3b'"), '不得再硬编码旧 availability');
  assert.ok(block.includes('cutoff_generation') && block.includes('cutoff_event_seq'), '主进程须冻结时间切点');
  assert.ok(!/\.deleteObject\(|removeObject\(|hardDeleteNow|performHardDelete/.test(block), 'D1 请求块不得执行物理删除');
  assert.ok(!mainSrc.includes("'EraseContent'"), 'main.cjs D1 不得注册 EraseContent 执行命令');
  ok('静态守卫：main.cjs 只登记 recorded、冻结 cutoff，无物理删除、无 EraseContent 执行通道');

  console.log('\nRequestErasure ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
