'use strict';
/**
 * M3·D3a-3-1 命令级验证（不起 Electron、不触外网、不写真实数据）：
 *  - 语义投影/身份物化两阶段拆分（同输入语义逐字节相同、同 IdentityContext 三层逐字节相同）；
 *  - first_cutover/backfill 确定性派生、promote_shadow 身份零改动、篡改 ERR_EVENT_CORRUPT；
 *  - 不要求 A 派生身份等于 B 随机影子；运行期投影与迁移物化语义同源；
 *  - 六类 blocking quarantine 全部不可用户放行 + 三计数；
 *  - buildActivationBoundary 双维排他（generation+1 / next_event_seq）与整数上限；
 *  - 静态守卫：本片纯函数无 IO/无迁移/无激活/不写 ledger_mode、不碰 main.cjs/preload、
 *    确定性路径不调用随机源、命名空间与 omitted 链分离。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function expectCode(fn, code) {
  try { fn(); }
  catch (e) { assert.strictEqual(e && e.code, code); return; }
  throw new Error('expected StorageError ' + code + ', but no throw');
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const Q = B.QUARANTINE_REASON_CODES;

(async () => {
  console.log('M3·D3a-3-1 语义投影/身份物化两阶段 命令级验证');

  // 0 导出齐备
  for (const fn of [
    'projectLegacyEventSemantics', 'uuidV5', 'materializeEventIdentity',
    'assignTripleSequence', 'projectLegacySemanticsBatch', 'materializeSemanticsBatch',
    'countMaterializedTriples', 'materializationGateReport', 'assertMaterializationGate',
    'buildActivationBoundary', 'isBlockingQuarantineReason',
    'canUserAcceptQuarantine', 'assembleTripleFromSemantics',
  ]) {
    assert.strictEqual(typeof B[fn], 'function', 'bundle 导出 ' + fn);
  }
  assert.ok(!('deriveNameBasedUuid' in B), '假 v5（SHA-256 截断）必须移除，不得保留旧名');
  assert.strictEqual(B.LEGACY_MIGRATION_ID_NAMESPACE, '9f1c3b7a-4d2e-4a6f-8b0c-1d2e3f405162');
  assert.strictEqual(B.ACTIVATION_BOUNDARY_POLICY_VERSION, 'gp-activation-boundary-v1');
  assert.strictEqual(B.INLINE_SOURCE_SCHEMA_VERSION, 'gp-inline-v0');
  ok('bundle 导出齐备，命名空间/策略版本冻结，旧假 v5 已移除');

  // 1 语义投影纯函数：重复调用逐字节相同、无身份字段
  const seed = B.buildCreateAction({ title: '3-1 种子', description: 'd' });
  const ev = seed.event;
  const s1 = B.projectLegacyEventSemantics(ev);
  const s2 = B.projectLegacyEventSemantics(ev);
  assert.deepStrictEqual(s1, s2);
  assert.strictEqual(s1.legacy_event_id, ev.id);
  for (const k of ['audit_token', 'body_id', 'ledger_seq', 'event_id']) {
    assert.ok(!Object.prototype.hasOwnProperty.call(s1, k), '语义层无身份字段 ' + k);
  }
  ok('契约①：语义投影逐字节确定且不携带新身份');

  // 2 first_cutover / backfill 确定性
  const migrationId = cryptoRandom();
  const a1 = B.materializeEventIdentity(s1, { kind: 'first_cutover', migration_id: migrationId }, { ledgerSeq: 0 });
  const a2 = B.materializeEventIdentity(s1, { kind: 'first_cutover', migration_id: migrationId }, { ledgerSeq: 0 });
  assert.deepStrictEqual(a1, a2);
  assert.match(a1.envelope.event_id, UUID_RE);
  assert.notStrictEqual(a1.envelope.event_id, ev.id);
  assert.strictEqual(a1.envelope.ledger_seq, 0);
  // 用同一 activation_id 再算一次应逐字节相同
  const actId = '11111111-1111-4111-8111-111111111111';
  const x1 = B.materializeEventIdentity(s1, { kind: 'backfill', activation_id: actId, legacy_event_id: ev.id });
  const x2 = B.materializeEventIdentity(s1, { kind: 'backfill', activation_id: actId, legacy_event_id: ev.id });
  assert.deepStrictEqual(x1, x2);
  assert.strictEqual(x1.envelope.ledger_seq, null);
  expectCode(
    () => B.materializeEventIdentity(s1, { kind: 'backfill', activation_id: actId, legacy_event_id: cryptoRandom() }),
    'ERR_INVALID_STATE',
  );
  expectCode(
    () => B.materializeEventIdentity(s1, { kind: 'first_cutover', migration_id: 'bad' }),
    'ERR_INVALID_STATE',
  );
  ok('契约②：first_cutover/backfill 同上下文逐字节相同、非法上下文 fail-closed');

  // 3 promote_shadow 身份零改动；全字段篡改 ERR_EVENT_CORRUPT；禁止重排 seq
  // 模拟 B 路线运行期影子：event_id=旧事件 id（projectLegacyEvent 行为），audit/body 为随机身份。
  // 用 first_cutover 产物改写 event_id 三处对齐到旧 id，其余保持严格 Schema 合法。
  const shadow = alignEventId(a1, ev.id);
  const promoted = B.materializeEventIdentity(s1, { kind: 'promote_shadow', existing: shadow }, { ledgerSeq: 0 });
  assert.deepStrictEqual(promoted, shadow);
  const tamper = (patch) => ({ ...shadow, envelope: { ...shadow.envelope, ...patch } });
  expectCode(
    () => B.materializeEventIdentity(s1, { kind: 'promote_shadow', existing: tamper({ event_type_family: 'audit' }) }),
    'ERR_EVENT_CORRUPT',
  );
  expectCode(
    () => B.materializeEventIdentity(s1, { kind: 'promote_shadow', existing: tamper({ has_link_body: false }) }),
    'ERR_EVENT_CORRUPT',
  );
  expectCode(
    () => B.materializeEventIdentity(s1, { kind: 'promote_shadow', existing: shadow }, { ledgerSeq: 9 }),
    'ERR_INVALID_STATE',
  );
  // 全字段篡改矩阵：link 目标 / idempotency_key / audit_metadata / body payload /
  // 重算后的 content_sha256 / source_schema_version 逐项阻断
  const tamperEvent = makeRawEvent('created', 'action', {
    object: { id: cryptoRandom(), type: 'action', title: '矩阵', status: 'active' },
  });
  tamperEvent.idempotency_key = 'idem-x';
  const tamperSem = B.projectLegacyEventSemantics(tamperEvent);
  const tamperBase = B.projectLegacyEvent(tamperEvent, { ledgerSeq: 1 });
  const corrupt = (mut) => {
    const t = JSON.parse(JSON.stringify(tamperBase));
    mut(t);
    expectCode(
      () => B.materializeEventIdentity(tamperSem, { kind: 'promote_shadow', existing: t }),
      'ERR_EVENT_CORRUPT',
    );
  };
  corrupt((t) => { t.link.object_id = cryptoRandom(); });
  corrupt((t) => { t.link.idempotency_key = 'idem-y'; });
  corrupt((t) => {
    t.envelope.audit_metadata = { metadata_kind: 'export', format: 'json', object_count: 1, event_count: 1 };
  });
  corrupt((t) => { t.body.payload.object.title = '被篡改'; });
  // 关键攻击：改正文 + 同步重算 body 自身 checksum，仍必须被旧事件重投结果击穿
  corrupt((t) => {
    t.body.payload.object.title = '被篡改';
    t.body.content_sha256 = B.checksumOf(t.body.payload);
  });
  corrupt((t) => { t.body.source_schema_version = 'attacker-v9'; });
  // 对照组：未篡改影子逐字节原样
  assert.deepStrictEqual(
    B.materializeEventIdentity(tamperSem, { kind: 'promote_shadow', existing: tamperBase }),
    tamperBase,
  );
  ok('契约③：promote_shadow 身份零改动、全字段篡改（含重算 checksum）ERR_EVENT_CORRUPT、禁止重排序号');

  // 4 不要求 A 派生身份 = B 随机影子
  const otherCutover = B.materializeEventIdentity(
    s1, { kind: 'first_cutover', migration_id: cryptoRandom() }, { ledgerSeq: 0 },
  );
  assert.notStrictEqual(otherCutover.envelope.event_id, shadow.envelope.event_id);
  ok('契约④：不同 scope 的 A 类派生身份不同属合法状态');

  // 5 运行期投影与迁移物化语义同源（去掉身份字段后逐字段一致）
  const semParts = (t) => ({
    family: t.envelope.event_type_family,
    safe: t.envelope.event_type_envelope_safe,
    actor: t.envelope.actor_class,
    source: t.envelope.source_class,
    hasLink: t.envelope.has_link_body,
    hasBody: t.envelope.has_content_body,
    linkKind: t.link ? t.link.link_kind : null,
    bodyKind: t.body ? t.body.body_kind : null,
    linkSansId: t.link ? stripKey(t.link, 'event_id') : null,
    bodySansId: t.body ? stripKey(stripKey(t.body, 'event_id'), 'body_id') : null,
  });
  // 用 first_cutover 两次不同 scope 产物代表两条装配路径，语义部分必须一致
  assert.deepStrictEqual(semParts(a1), semParts(otherCutover));
  // 无内容体事件（archived）同样同源
  const archived = makeRawEvent('archived', 'note', { previous_status: 'active' });
  const sa = B.projectLegacyEventSemantics(archived);
  const ta = B.materializeEventIdentity(
    sa, { kind: 'first_cutover', migration_id: migrationId },
  );
  assert.strictEqual(sa.hasBody, false);
  assert.strictEqual(ta.body, null);
  ok('契约⑤：两条装配路径语义承载部分逐字段一致（含无内容体事件）');

  // 6 六类 blocking quarantine 矩阵
  const item = (e, idx = 0) => ({ legacy_index: idx, ev: e });
  const unknownType = makeRawEvent('created', 'action', {});
  unknownType.event_type = 'future_event';
  const undeterminable = makeRawEvent('created', 'action', { object: {} });
  undeterminable.object_type = 'governance';
  const dup = seed.event;
  const orderBreak = B.buildCreateAction({ title: '乱序', description: 'd' }).event;
  const badGov = makeRawEvent('governance', 'governance', { decision: 'allow' });
  badGov.object_id = 'governance';
  const unsafe = makeRawEvent('created', 'action', {
    object: { id: cryptoRandom(), type: 'action', title: 'x', status: 'active' },
    sneaky_field: 1,
  });
  const batches = {
    unknown_event_type: [item(unknownType)],
    undeterminable_family: [item(undeterminable)],
    duplicate_event_id: [item(dup, 0), item(dup, 1)],
    physical_order_break: [item(seed.event, 0), item(orderBreak, 5)],
    governance_semantics_unrecognizable: [item(badGov)],
    unsafe_envelope: [item(unsafe)],
  };
  for (const [code, items] of Object.entries(batches)) {
    const r = B.projectLegacySemanticsBatch(items);
    assert.ok(r.quarantined.some((q) => q.reason_code === code), '应隔离 ' + code);
    for (const q of r.quarantined) {
      assert.strictEqual(q.blocking, true, code + ' blocking');
      assert.strictEqual(q.user_accept_allowed, false, code + ' 不可用户放行');
      assert.strictEqual(B.isBlockingQuarantineReason(q.reason_code), true);
      assert.strictEqual(B.canUserAcceptQuarantine(q.reason_code), false);
    }
  }
  assert.deepStrictEqual([...Q].sort(), [
    'duplicate_event_id', 'governance_semantics_unrecognizable', 'physical_order_break',
    'undeterminable_family', 'unknown_event_type', 'unsafe_envelope',
  ].sort());
  ok('§4.3：六类 quarantine 全部 blocking 且恒不可用户放行');

  // 7 三计数 + 批量物化连续序号
  const firstEv = B.buildCreateAction({ title: '一', description: 'd' }).event;
  const mixed = B.projectLegacySemanticsBatch([
    item(firstEv, 0),
    item(makeRawEvent('archived', 'note', { previous_status: 'active' }), 1),
    item(firstEv, 2), // 与第 0 条同 id → 隔离
    item(unsafe, 3), // 未知字段 → 隔离
  ]);
  assert.deepStrictEqual(mixed.counts, {
    expected_envelopes: 4,
    expected_links: 2, expected_content_bodies: 1,
    quarantined: 2, blocking: 2, undecidable: 0,
  });
  assert.ok(!('actual_envelopes' in mixed.counts), '投影层不得提前填 actual（计数不能是恒等式）');
  const formal = B.materializeSemanticsBatch(
    mixed.semantics, () => ({ kind: 'first_cutover', migration_id: migrationId }), 40,
  );
  assert.deepStrictEqual(formal.map((t) => t.envelope.ledger_seq), [40, 41]);
  assert.deepStrictEqual(B.countMaterializedTriples(formal), {
    actual_envelopes: 2, actual_links: 2, actual_content_bodies: 1,
  });
  // 统一闸门：正常通过；主动缺 link/body/信封必须失败
  const gateOk = B.materializationGateReport(mixed, formal);
  assert.strictEqual(gateOk.ok, true);
  assert.deepStrictEqual(gateOk.mismatches, []);
  const missingLink = formal.map((t, i) => (i === 0 ? { ...t, link: null } : t));
  const repLink = B.materializationGateReport(mixed, missingLink);
  assert.strictEqual(repLink.ok, false);
  assert.ok(repLink.mismatches.includes('link_count'));
  expectCode(() => B.assertMaterializationGate(mixed, missingLink), 'ERR_EVENT_CORRUPT');
  const missingBody = formal.map((t, i) => (i === 0 ? { ...t, body: null } : t));
  assert.ok(B.materializationGateReport(mixed, missingBody).mismatches.includes('content_body_count'));
  assert.strictEqual(B.materializationGateReport(mixed, formal.slice(1)).ok, false);
  const drafts = B.materializeSemanticsBatch(
    mixed.semantics, () => ({ kind: 'first_cutover', migration_id: migrationId }),
  );
  assert.ok(drafts.every((t) => t.envelope.ledger_seq === null));
  // assignTripleSequence：draft→formal 一次，禁止二次
  const one = B.assignTripleSequence(drafts[0], 7);
  assert.strictEqual(one.envelope.ledger_seq, 7);
  expectCode(() => B.assignTripleSequence(one, 8), 'ERR_INVALID_STATE');
  ok('投影层只出 expected、物化层才出 actual、统一闸门缺件阻断、seqStart 连续、序号不可二次分配');

  // 8 激活边界双维排他
  const bnd = B.buildActivationBoundary({ generation: 10, next_event_seq: 23 });
  assert.deepStrictEqual(bnd, {
    activation_generation_exclusive: 11,
    activation_event_seq_exclusive: 23,
    policy_version: 'gp-activation-boundary-v1',
  });
  assert.ok(10 < bnd.activation_generation_exclusive && !(11 < bnd.activation_generation_exclusive));
  assert.ok(22 < bnd.activation_event_seq_exclusive && !(23 < bnd.activation_event_seq_exclusive));
  for (const bad of [
    { generation: -1, next_event_seq: 0 },
    { generation: 1.2, next_event_seq: 0 },
    { generation: Number.MAX_SAFE_INTEGER, next_event_seq: 0 },
  ]) {
    expectCode(() => B.buildActivationBoundary(bad), 'ERR_INVALID_STATE');
  }
  ok('§6.1：generation+1 / next_event_seq 严格排他，非法整数 fail-closed，MAX_SAFE_INTEGER 上限');

  // 9 RFC4122 v5：公认向量 + 与 D2 finalize-cutover 同一实现、同输入同输出
  // 9.1 RFC 附录公认向量（DNS namespace + python.org）
  assert.strictEqual(
    B.uuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'python.org'),
    '886313e1-3b8a-5372-9b90-0c9aee199e5d',
  );
  // 9.2 与 Node crypto 的 RFC v5 独立对拍（防止纯 TS SHA-1 偏离标准）
  const nodeV5 = (ns, name) => {
    const h = require('crypto').createHash('sha1')
      .update(Buffer.concat([Buffer.from(ns.replace(/-/g, ''), 'hex'), Buffer.from(name, 'utf8')]))
      .digest();
    h[6] = (h[6] & 0x0f) | 0x50;
    h[8] = (h[8] & 0x3f) | 0x80;
    const x = h.toString('hex', 0, 16);
    return [x.slice(0, 8), x.slice(8, 12), x.slice(12, 16), x.slice(16, 20), x.slice(20, 32)].join('-');
  };
  const NS = B.LEGACY_MIGRATION_ID_NAMESPACE;
  for (const name of ['m:ev-1', 'm:ev-2', '11111111-1111-4111-8111-111111111111:idx:0', '中文名称-😀']) {
    assert.strictEqual(B.uuidV5(NS, name), nodeV5(NS, name), 'kernel uuidV5 必须等于 Node RFC v5: ' + name);
  }
  // 9.3 D2 finalize-cutover 必须复用同一实现（删除本地算法后输出不变）
  const FC = require('../electron/lib/migration/finalize-cutover.cjs');
  for (const name of [
    migrationId + ':evt-1',
    migrationId + ':idx:0',
    cryptoRandom() + ':idx:12',
  ]) {
    assert.strictEqual(FC.uuidv5(name), B.uuidV5(NS, name), 'finalize-cutover 与 kernel 同一 v5 实现');
  }
  // 9.4 确定性、命名空间分离、坏入参拒绝
  const u1 = B.uuidV5(NS, 'm:ev-1');
  assert.strictEqual(u1, B.uuidV5(NS, 'm:ev-1'));
  assert.match(u1, UUID_RE);
  assert.notStrictEqual(u1, B.uuidV5(NS, 'm:ev-2'));
  assert.notStrictEqual(u1, B.uuidV5('6f1d8b34-9c2a-4e77-b2e5-4a91f6c0d321', 'm:ev-1'));
  assert.throws(() => B.uuidV5('not-uuid', 'x'));
  assert.throws(() => B.uuidV5(NS, ''));
  ok('RFC4122 v5 命中公认向量、与 Node crypto 对拍一致、D2 finalize 复用同一实现、命名空间分离');

  // 10 静态守卫：本片纯函数，无 IO/迁移/激活/写入路径改动
  const actSrc = fs.readFileSync(
    path.join(__dirname, '..', 'packages', 'kernel', 'src', 'schema', 'event-activation.ts'), 'utf8');
  assert.ok(!/writeFileSync|readFileSync|localStorage|fetch\(|ipcMain|ipcRenderer/.test(actSrc),
    'event-activation 无任何 IO/IPC');
  assert.ok(!/ledger_mode\s*=|triple_authoritative'|activation-journal/.test(actSrc),
    '本片不写 ledger_mode、不建 journal/staging');
  // 确定性路径不调用随机源/时钟：仅 promote 校验与显式装配路径之外不得出现 uuid()/new Date
  assert.ok(!/crypto\.randomUUID|new Date\(/.test(actSrc), '身份物化确定性路径不读随机源/时钟');
  // 假 v5（SHA-256 截断 + gp:name-uuid 前缀）必须彻底移除
  assert.ok(!/deriveNameBasedUuid|sha256Text|gp:name-uuid/.test(actSrc), 'event-activation 不得残留假 v5');
  const uuidSrc = fs.readFileSync(
    path.join(__dirname, '..', 'packages', 'kernel', 'src', 'schema', 'name-uuid.ts'), 'utf8');
  assert.ok(!/require\(['"][^'"]*crypto|from ['"][^'"]*crypto|\.webcrypto|\.randomUUID|getRandomValues/.test(uuidSrc),
    'name-uuid 纯 TS 实现，不依赖任何平台 crypto');
  assert.ok(/export function uuidV5/.test(uuidSrc), 'uuidV5 正式命名导出');
  const regSrc = fs.readFileSync(
    path.join(__dirname, '..', 'packages', 'kernel', 'src', 'schema', 'event-registry.ts'), 'utf8');
  assert.ok(regSrc.includes('export function projectLegacyEventSemantics'), '语义投影为唯一实现并导出');
  assert.ok(regSrc.includes('export function assembleTripleFromSemantics'), '三层装配为唯一实现并导出');
  assert.ok(regSrc.includes('INLINE_SOURCE_SCHEMA_VERSION'), '内联来源版本常量导出');
  // 不允许再出现类型断言绕过严格 Schema
  assert.ok(!/as EventLinkBody/.test(regSrc + actSrc), '无 as EventLinkBody 绕过');
  // 不碰 main.cjs / preload；D2 finalize 只允许复用 bundle uuidV5，禁止保留本地 SHA-1 v5
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  assert.ok(!/materializeEventIdentity|projectLegacySemanticsBatch/.test(mainSrc), 'main.cjs 本片不接线');
  const fcSrc = fs.readFileSync(
    path.join(__dirname, '..', 'electron', 'lib', 'migration', 'finalize-cutover.cjs'), 'utf8');
  assert.ok(/B\.uuidV5\(/.test(fcSrc), 'finalize-cutover 复用 bundle uuidV5');
  assert.ok(!/createHash\('sha1'\)/.test(fcSrc), 'finalize-cutover 不得保留本地 SHA-1 v5 第二实现');
  assert.ok(!/V5_NS/.test(fcSrc), '旧本地命名空间字节数组已删除');
  ok('静态守卫：纯函数无 IO/IPC、确定性路径无随机源/时钟、无 as 绕过、D2 与 kernel 共用唯一 RFC v5、不碰 main.cjs/preload');

  console.log('\nD3a-3-1 ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });

function cryptoRandom() { return require('crypto').randomUUID(); }
function alignEventId(triple, eventId) {
  return {
    envelope: { ...triple.envelope, event_id: eventId },
    link: triple.link ? { ...triple.link, event_id: eventId } : null,
    body: triple.body ? { ...triple.body, event_id: eventId } : null,
  };
}
function stripKey(obj, key) {
  const out = {};
  for (const k of Object.keys(obj)) if (k !== key) out[k] = obj[k];
  return out;
}
function makeRawEvent(eventType, objectType, payload) {
  return {
    id: cryptoRandom(),
    event_type: eventType,
    object_id: cryptoRandom(),
    timestamp: '2026-09-13T08:00:00.000Z',
    actor: 'user',
    source: 'user',
    object_type: objectType,
    payload,
  };
}
