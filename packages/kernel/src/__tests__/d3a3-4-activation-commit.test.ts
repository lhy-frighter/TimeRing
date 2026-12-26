/**
 * D3a-3-4（3-4-0）契约测试：唯一激活提交器的 kernel 纯函数/Schema（设计 v0.2.2）。
 * 探针覆盖：
 *  - source_snapshot 按 route 严格联合（恰好六键、驼峰透传/缺键/多键 fail-closed）与 digest 稳定；
 *  - 世代接续 g+1/n、首业务事务 g+2；
 *  - Receipt 无自引用 digest、封套验签、receipt_ref 冻结编码、篡改即失败；
 *  - ProvenanceBody 仅密文形状、激活点 quarantine 必须为 0；
 *  - assembleFinalLayers 闭合（seq 物理序、孤儿、A 不得带存根）；
 *  - B 类身份零改动对账（promoted 逐字节相等、backfilled 必须新增、live 不得丢失）；
 *  - buildActivationPayload A 类端到端归一；
 *  - verifyActivationTriple 三证校验（journal 可选、内联必须迁出、header=2、计数/边界接续）。
 */
import { describe, it, expect } from 'vitest';
import {
  buildFirstCutoverShadow,
  type LegacyLiveEvent,
  type LegacyArchiveEntry,
} from '../schema/first-cutover-shadow';
import {
  ACTIVATION_WRITE_TARGETS,
  ACTIVATION_DELETE_TARGETS,
  A_ROUTE_SOURCE_FILES,
  B_ROUTE_SOURCE_FILES,
  ACTIVATION_RECEIPT_FILE,
  TRIPLE_LEDGER_FORMAT_VERSION,
  activationTxid,
  SourceSnapshotSchema,
  sourceSnapshotDigest,
  sourceFilesForRoute,
  buildPostActivationHead,
  assembleFinalLayers,
  assertBIdentityUnchanged,
  deriveReceiptId,
  buildActivationReceipt,
  sealActivationReceipt,
  verifyReceiptEnvelope,
  encodeReceiptRef,
  parseReceiptRef,
  buildMigrationProvenanceBody,
  MigrationProvenanceBodySchema,
  buildActivationPayload,
  verifyActivationTriple,
  verifyArchiveIntegrity,
  ACTIVATION_VERIFY_MISMATCHES,
  ACTIVATION_CIPHER_ALG,
  ARCHIVE_KEYS_VERSION,
  type SourceSnapshot,
  type LiveShadowSnapshot,
  type ActivationMetaEvidence,
  type ActivationReceipt,
  type ArchiveFileTexts,
} from '../schema/activation-commit';
import { LEGACY_MIGRATION_ID_NAMESPACE, ACTIVATION_BOUNDARY_POLICY_VERSION } from '../schema/event-activation';
import { uuidV5 } from '../schema/name-uuid';
import { checksumOf, sha256Bytes } from '../storage/receipt';
import { randomBytes } from 'crypto';
import { isStorageError } from '../storage/errors';

const MID = '7c1e9d2a-3b4c-4e5f-8a9b-0c1d2e3f4051';
const ACT = '8b2a1c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d';
const OID = '550e8400-e29b-41d4-a716-446655440000';
const TS = '2026-09-01T00:00:00.000Z';
const HEX = 'a'.repeat(64);

function expectStorageCode(fn: () => unknown, code?: string) {
  try {
    fn();
  } catch (e) {
    if (!isStorageError(e)) throw new Error('expected StorageError');
    if (code && (e as { code: string }).code !== code) {
      throw new Error(`expected ${code}, got ${(e as { code: string }).code}`);
    }
    return;
  }
  throw new Error(`expected throw${code ? ` ${code}` : ''}, got none`);
}

function hexSet(n: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < n; i++) out[`f${i}`] = 'b'.repeat(63) + i.toString(16).slice(-1);
  return out;
}

function snapshot(route: 'a_first_cutover' | 'b_shadow_promotion', overrides: Record<string, unknown> = {}): SourceSnapshot {
  const files = sourceFilesForRoute(route);
  const hashes: Record<string, string> = {};
  files.forEach((f, i) => { hashes[f] = 'c'.repeat(63) + i.toString(16).slice(-1); });
  return SourceSnapshotSchema.parse({ route, generation: 10, next_event_seq: 2, hashes, ...overrides });
}

/* ---- A 类 shadow 夹具（复用唯一 first-cutover 规划器，保证三层合法） ---- */
interface RawLike {
  id: string;
  event_type: string;
  object_id: string;
  object_type: string;
  timestamp: string;
  payload: Record<string, unknown> | null;
}
function prepare(raw: RawLike[]): { live: LegacyLiveEvent[]; archive: LegacyArchiveEntry[] } {
  const live: LegacyLiveEvent[] = [];
  const archive: LegacyArchiveEntry[] = [];
  raw.forEach((ev, i) => {
    const hasPayload = ev.payload != null;
    live.push({
      legacy_event_id: ev.id, legacy_index: i, event_type: ev.event_type,
      object_id: ev.object_id, object_type: ev.object_type, timestamp: ev.timestamp,
      actor: 'user', source: 'user', has_payload: hasPayload, body_ref: hasPayload ? ev.id : null,
    });
    if (hasPayload) {
      archive.push({
        legacy_event_id: ev.id, legacy_index: i,
        body_sha256: checksumOf(ev.payload as Record<string, unknown>),
        payload: ev.payload as Record<string, unknown>, captured_at: TS,
      });
    }
  });
  return { live, archive };
}
function buildShadow() {
  const { live, archive } = prepare([
    { id: 'old-1', event_type: 'created', object_id: OID, object_type: 'note', timestamp: TS,
      payload: { object: { id: OID, type: 'note', status: 'active', content: '甲' } } },
    { id: 'old-2', event_type: 'updated', object_id: OID, object_type: 'note', timestamp: TS,
      payload: { before: { content: '甲' }, after: { content: '乙' }, changed_fields: ['content'] } },
  ]);
  const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
  if (!r.ok) throw new Error('shadow fixture failed');
  return { r, archive };
}

describe('固定目标集与确定性 txid', () => {
  it('精确 10 写 + 1 删；A/B 各六源', () => {
    expect(ACTIVATION_WRITE_TARGETS).toHaveLength(10);
    expect(ACTIVATION_DELETE_TARGETS).toEqual(['event-ledger.json']);
    expect(A_ROUTE_SOURCE_FILES).toHaveLength(6);
    expect(B_ROUTE_SOURCE_FILES).toHaveLength(6);
    expect(new Set(ACTIVATION_WRITE_TARGETS).size).toBe(10);
    // A 有 raw-materials 无 stubs；B 反之
    expect(A_ROUTE_SOURCE_FILES).toContain('raw-materials.json');
    expect(A_ROUTE_SOURCE_FILES).not.toContain('event-alignment-stubs.json');
    expect(B_ROUTE_SOURCE_FILES).toContain('event-alignment-stubs.json');
    expect(B_ROUTE_SOURCE_FILES).not.toContain('raw-materials.json');
  });
  it('txid = activation-<uuid>，非法 id 拒绝', () => {
    expect(activationTxid(ACT)).toBe(`activation-${ACT}`);
    expectStorageCode(() => activationTxid('not-a-uuid'));
  });
});

describe('source_snapshot 严格联合', () => {
  it('A/B 合法快照解析，digest 稳定且随内容变化', () => {
    const a = snapshot('a_first_cutover');
    const b = snapshot('b_shadow_promotion');
    expect(sourceSnapshotDigest(a)).toBe(sourceSnapshotDigest(snapshot('a_first_cutover')));
    expect(sourceSnapshotDigest(a)).not.toBe(sourceSnapshotDigest(b));
    const changed = snapshot('b_shadow_promotion', { generation: 11 });
    expect(sourceSnapshotDigest(b)).not.toBe(sourceSnapshotDigest(changed));
  });
  it('缺键/驼峰透传/多键 fail-closed', () => {
    const b = snapshot('b_shadow_promotion') as unknown as Record<string, unknown>;
    // 缺 stubs
    const hashes = { ...(b.hashes as Record<string, string>) };
    delete hashes['event-alignment-stubs.json'];
    expect(() => SourceSnapshotSchema.parse({ ...b, hashes })).toThrow();
    // 驼峰 nextEventSeq 透传
    expect(() => SourceSnapshotSchema.parse({
      route: 'b_shadow_promotion', generation: 1, nextEventSeq: 2, hashes: b.hashes,
    })).toThrow();
    // A 带 stubs（route 与键集不符）
    const a = snapshot('a_first_cutover') as unknown as Record<string, unknown>;
    expect(() => SourceSnapshotSchema.parse({
      route: 'a_first_cutover', generation: 1, next_event_seq: 2,
      hashes: { ...(a.hashes as Record<string, string>), 'event-alignment-stubs.json': HEX },
    })).toThrow();
    // 非 64hex
    expect(() => SourceSnapshotSchema.parse({
      route: 'a_first_cutover', generation: 1, next_event_seq: 2,
      hashes: { ...hexSet(0), ...Object.fromEntries(A_ROUTE_SOURCE_FILES.map((f) => [f, 'sha256:' + HEX])) },
    })).toThrow();
    // 未知顶层字段
    expect(() => SourceSnapshotSchema.parse({ ...snapshot('a_first_cutover'), extra: 1 })).toThrow();
  });
  it('B 路由仅允许 stubs 哈希为 null（空包装由激活事务生成）；其余 null/非法仍拒绝', () => {
    const b = snapshot('b_shadow_promotion') as unknown as Record<string, unknown>;
    // stubs 缺失（null）合法
    const nullStubs = SourceSnapshotSchema.parse({
      ...b,
      hashes: { ...(b.hashes as Record<string, string>), 'event-alignment-stubs.json': null },
    });
    expect(nullStubs.hashes['event-alignment-stubs.json']).toBeNull();
    // 其余五源不允许 null
    for (const f of B_ROUTE_SOURCE_FILES) {
      if (f === 'event-alignment-stubs.json') continue;
      expect(() => SourceSnapshotSchema.parse({
        ...b,
        hashes: { ...(b.hashes as Record<string, string>), [f]: null },
      })).toThrow();
    }
    // A 路由任何 null 都拒绝（A 六源不含 stubs）
    const a = snapshot('a_first_cutover') as unknown as Record<string, unknown>;
    expect(() => SourceSnapshotSchema.parse({
      ...a,
      hashes: { ...(a.hashes as Record<string, string>), 'raw-materials.json': null },
    })).toThrow();
    // stubs 非 hex/非 null 拒绝
    expect(() => SourceSnapshotSchema.parse({
      ...b,
      hashes: { ...(b.hashes as Record<string, string>), 'event-alignment-stubs.json': 'not-a-hash' },
    })).toThrow();
  });
});

describe('世代接续', () => {
  it('头 {g,n} → 提交后 g+1/n，首业务事务 g+2', () => {
    const h = buildPostActivationHead({ generation: 10, next_event_seq: 3 });
    expect(h.generation).toBe(11);
    expect(h.next_event_seq).toBe(3);
    expect(h.first_business_generation).toBe(12);
    expect(h.boundary.activation_generation_exclusive).toBe(11);
    expect(h.boundary.activation_event_seq_exclusive).toBe(3);
  });
  it('非法头拒绝', () => {
    expectStorageCode(() => buildPostActivationHead({ generation: -1, next_event_seq: 0 }));
  });
});

describe('Receipt 封套（无自引用）与 receipt_ref', () => {
  const { r } = buildShadow();
  const head = buildPostActivationHead({ generation: 10, next_event_seq: r.envelopes.length });
  const counts = {
    expected_envelopes: r.envelopes.length, expected_links: r.counts.expected_links,
    expected_content_bodies: r.counts.expected_content_bodies,
    actual_envelopes: r.envelopes.length, actual_links: r.counts.expected_links,
    actual_content_bodies: r.counts.expected_content_bodies, quarantined: 0, blocking: 0,
  };
  const archive = {
    legacy_inline: { ciphertext_sha256: HEX, alg: ACTIVATION_CIPHER_ALG, key_id: 'k-archive' },
    provenance: { ciphertext_sha256: 'd'.repeat(64), alg: ACTIVATION_CIPHER_ALG, key_id: 'k-prov' },
  };
  function receipt() {
    return buildActivationReceipt({
      activation_id: ACT, activated_at: TS, route: 'a_first_cutover',
      boundary: head.boundary, counts, archive,
    });
  }
  it('receipt_id 确定性 = uuidV5(NAMESPACE, activation-receipt:<id>)', () => {
    const id = deriveReceiptId(ACT);
    expect(id).toBe(uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, `activation-receipt:${ACT}`));
    expect(receipt().receipt_id).toBe(id);
  });
  it('封套验签往返；篡改 receipt/digest 即失败', () => {
    const env = sealActivationReceipt(receipt());
    expect(verifyReceiptEnvelope(env).ok).toBe(true);
    const tampered = JSON.parse(JSON.stringify(env));
    tampered.receipt.activated_at = '2026-09-02T00:00:00.000Z';
    expect(verifyReceiptEnvelope(tampered).ok).toBe(false);
    const badDigest = JSON.parse(JSON.stringify(env));
    badDigest.digest = 'sha256:' + 'e'.repeat(64);
    expect(verifyReceiptEnvelope(badDigest).ok).toBe(false);
    expect(() => sealActivationReceipt({ ...receipt(), digest: 'x' } as never)).toThrow();
  });
  it('receipt_ref 冻结编码往返，非法格式拒绝', () => {
    const env = sealActivationReceipt(receipt());
    const ref = encodeReceiptRef(env.digest);
    expect(ref).toBe(`${ACTIVATION_RECEIPT_FILE}#sha256=${env.digest.slice('sha256:'.length)}`);
    expect(parseReceiptRef(ref).digest).toBe(env.digest);
    expectStorageCode(() => parseReceiptRef('other.json#sha256=' + HEX));
    expectStorageCode(() => parseReceiptRef(`${ACTIVATION_RECEIPT_FILE}#sha256=zzzz`));
  });
});

describe('ProvenanceBody', () => {
  it('合法条目；非空 quarantined 拒绝（激活点必须零隔离）', () => {
    const body = buildMigrationProvenanceBody({
      activation_id: ACT,
      entries: [{ legacy_event_id: 'old-1', target_event_id: uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, 'x'), legacy_index: 0, source_checksum: 'sha256:' + HEX }],
    });
    expect(body.entries).toHaveLength(1);
    expect(() => MigrationProvenanceBodySchema.parse({
      schema: 'gp-migration-provenance-body-v1',
      activation_id: ACT,
      transform_version: 'gp-activation-transform-v1',
      entries: [],
      quarantined: [{ reason: 'x' }],
    })).toThrow();
    void body;
  });
});

describe('assembleFinalLayers 闭合', () => {
  it('A shadow 组装闭合、计数正确、seq 物理序', () => {
    const { r } = buildShadow();
    const { layers, counts } = assembleFinalLayers('a_first_cutover', r.triples);
    expect(counts.actual_envelopes).toBe(2);
    expect(layers.envelopes.map((e) => e.ledger_seq)).toEqual([0, 1]);
    expect(counts.actual_content_bodies).toBe(r.counts.expected_content_bodies);
  });
  it('A 携带存根拒绝；乱序/孤儿拒绝', () => {
    const { r } = buildShadow();
    const first = r.triples[0].envelope;
    expectStorageCode(() => assembleFinalLayers('a_first_cutover', r.triples, { [first.event_id]: {
      event_id: first.event_id, ledger_seq: 0, source_ledger_seq: 0,
      event_type_family: first.event_type_family, event_type_envelope_safe: first.event_type_envelope_safe,
      occurred_at: first.occurred_at, actor_class: first.actor_class, source_class: first.source_class, origin: 'v4_import',
    } }));
    const reordered = [r.triples[1], r.triples[0]];
    expectStorageCode(() => assembleFinalLayers('a_first_cutover', reordered));
  });
});

describe('B 类身份零改动对账', () => {
  function liveFromTriples(triples: ReturnType<typeof buildShadow>['r']['triples']): LiveShadowSnapshot {
    const { layers } = assembleFinalLayers('b_shadow_promotion', triples);
    return layers;
  }
  it('全部 promoted 且逐字节相同 → 通过；篡改/丢失/backfilled 撞 live → 拒绝', () => {
    const { r } = buildShadow();
    const live = liveFromTriples(r.triples);
    const final = liveFromTriples(r.triples);
    const dispositions: Record<string, 'promoted' | 'backfilled' | 'carried_stub'> = {};
    final.envelopes.forEach((e) => { dispositions[e.event_id] = 'promoted'; });
    expect(() => assertBIdentityUnchanged(live, final, dispositions)).not.toThrow();

    // 篡改最终信封
    const tampered = JSON.parse(JSON.stringify(final));
    tampered.envelopes[0].audit_token = tampered.envelopes[1].audit_token;
    expectStorageCode(() => assertBIdentityUnchanged(live, tampered, dispositions));

    // 丢失一个 live 信封
    const dropped = JSON.parse(JSON.stringify(final));
    const droppedId = dropped.envelopes[1].event_id;
    dropped.envelopes.splice(1, 1);
    dropped.envelopes.forEach((e: { ledger_seq: number }, i: number) => { e.ledger_seq = i; });
    const dispDrop = { ...dispositions };
    delete dispDrop[droppedId];
    expectStorageCode(() => assertBIdentityUnchanged(live, dropped, dispDrop));

    // backfilled 标记撞 live → 拒绝
    const collision = { ...dispositions };
    collision[final.envelopes[0].event_id] = 'backfilled';
    expectStorageCode(() => assertBIdentityUnchanged(live, final, collision));
  });
});

describe('buildActivationPayload A 类端到端', () => {
  it('合法 payload 归一：计数、世代头、溯源、零隔离', () => {
    const { r, archive } = buildShadow();
    const n = r.envelopes.length;
    const snap = snapshot('a_first_cutover', { generation: 10, next_event_seq: n });
    const entries = r.triples.map((t, i) => ({
      legacy_event_id: archive[i].legacy_event_id,
      target_event_id: t.envelope.event_id,
      legacy_index: i,
      source_checksum: archive[i].body_sha256,
    }));
    const payload = buildActivationPayload({
      route: 'a_first_cutover', activation_id: ACT, source_snapshot: snap,
      ledger_head: { generation: 10, next_event_seq: n },
      triples: r.triples,
      counts: {
        expected_envelopes: n, expected_links: r.counts.expected_links,
        expected_content_bodies: r.counts.expected_content_bodies,
        quarantined: 0, blocking: 0,
      },
      provenance_entries: entries,
    });
    expect(payload.post_head.generation).toBe(11);
    expect(payload.post_head.next_event_seq).toBe(n);
    expect(payload.final.envelopes).toHaveLength(n);
    expect(payload.receipt_counts.actual_envelopes).toBe(n);
    expect(payload.provenance.entries).toHaveLength(2);
    expect(payload.source_snapshot_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
  it('quarantined 非零 / 头 n 不符 / route 不一致 / 溯源 target 不存在 → 拒绝', () => {
    const { r } = buildShadow();
    const n = r.envelopes.length;
    const base = {
      route: 'a_first_cutover' as const, activation_id: ACT,
      source_snapshot: snapshot('a_first_cutover', { generation: 10, next_event_seq: n }),
      ledger_head: { generation: 10, next_event_seq: n },
      triples: r.triples,
      counts: {
        expected_envelopes: n, expected_links: r.counts.expected_links,
        expected_content_bodies: r.counts.expected_content_bodies,
        quarantined: 0, blocking: 0,
      },
      provenance_entries: [] as never[],
    };
    expectStorageCode(() => buildActivationPayload({
      ...base, counts: { ...base.counts, quarantined: 1 },
    }));
    expectStorageCode(() => buildActivationPayload({
      ...base, ledger_head: { generation: 10, next_event_seq: n + 1 },
      source_snapshot: snapshot('a_first_cutover', { generation: 10, next_event_seq: n + 1 }),
    }));
    expectStorageCode(() => buildActivationPayload({
      ...base,
      source_snapshot: snapshot('b_shadow_promotion', { generation: 10, next_event_seq: n }) as never,
    }));
    expectStorageCode(() => buildActivationPayload({
      ...base,
      provenance_entries: [{
        legacy_event_id: 'x', target_event_id: uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, 'ghost'),
        legacy_index: 0, source_checksum: null,
      }],
    }));
  });
});

describe('verifyActivationTriple 三证校验', () => {
  function happyEvidence() {
    const { r } = buildShadow();
    const n = r.envelopes.length;
    const snap = snapshot('a_first_cutover', { generation: 10, next_event_seq: n });
    const payload = buildActivationPayload({
      route: 'a_first_cutover', activation_id: ACT, source_snapshot: snap,
      ledger_head: { generation: 10, next_event_seq: n }, triples: r.triples,
      counts: {
        expected_envelopes: n, expected_links: r.counts.expected_links,
        expected_content_bodies: r.counts.expected_content_bodies, quarantined: 0, blocking: 0,
      },
      provenance_entries: [],
    });
    const receipt = buildActivationReceipt({
      activation_id: ACT, activated_at: TS, route: 'a_first_cutover',
      boundary: payload.post_head.boundary, counts: payload.receipt_counts,
      archive: {
        legacy_inline: { ciphertext_sha256: HEX, alg: ACTIVATION_CIPHER_ALG, key_id: 'k1' },
        provenance: { ciphertext_sha256: 'd'.repeat(64), alg: ACTIVATION_CIPHER_ALG, key_id: 'k2' },
      },
    });
    const envelope = sealActivationReceipt(receipt);
    const meta: ActivationMetaEvidence = {
      ledger_mode: 'triple_authoritative', activation_id: ACT, activated_at: TS,
      activation_generation_exclusive: payload.post_head.boundary.activation_generation_exclusive,
      activation_event_seq_exclusive: payload.post_head.boundary.activation_event_seq_exclusive,
      receipt_ref: encodeReceiptRef(envelope.digest),
      ledger_format_version: TRIPLE_LEDGER_FORMAT_VERSION,
      generation: payload.post_head.generation, nextEventSeq: payload.post_head.next_event_seq,
    };
    return { payload, envelope, meta };
  }
  function verify(overrides: Record<string, unknown> = {}) {
    const { payload, envelope, meta } = happyEvidence();
    return verifyActivationTriple({
      meta, receiptEnvelope: envelope, triple_header_version: TRIPLE_LEDGER_FORMAT_VERSION,
      layers: payload.final, inline_online: false, journal: null,
      archives_present: { legacy: true, provenance: true, keys: true },
      ...overrides,
    });
  }

  it('完整三证 + 无 journal（journal 可选）→ ok', () => {
    expect(verify().ok).toBe(true);
  });
  it('committed journal 同 id → ok；prepared / 异 id → 对应 mismatch', () => {
    expect(verify({ journal: { phase: 'committed', activation_id: ACT } }).ok).toBe(true);
    const prepared = verify({ journal: { phase: 'prepared', activation_id: ACT } });
    expect(prepared.mismatches).toContain(ACTIVATION_VERIFY_MISMATCHES.JOURNAL_NOT_COMMITTED);
    const other = verify({ journal: { phase: 'committed', activation_id: '11111111-2222-4333-8444-555555555555' } });
    expect(other.mismatches).toContain(ACTIVATION_VERIFY_MISMATCHES.JOURNAL_ID_MISMATCH);
  });
  it('内联仍在线 / header 非 2 / 缺密文 / 元组不全 / 世代头错 / Receipt 篡改 → mismatch', () => {
    expect(verify({ inline_online: true }).mismatches).toContain(ACTIVATION_VERIFY_MISMATCHES.INLINE_STILL_ONLINE);
    expect(verify({ triple_header_version: 1 }).mismatches).toContain(ACTIVATION_VERIFY_MISMATCHES.TRIPLE_HEADER_NOT_V2);
    expect(verify({ archives_present: { legacy: false, provenance: true, keys: true } }).mismatches)
      .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_MISSING);
    const noTuple = verify({ meta: { ...happyEvidence().meta, receipt_ref: null } });
    expect(noTuple.mismatches).toContain(ACTIVATION_VERIFY_MISMATCHES.META_TUPLE_INCOMPLETE);
    const badHead = verify({ meta: { ...happyEvidence().meta, generation: 10 } });
    expect(badHead.mismatches).toContain(ACTIVATION_VERIFY_MISMATCHES.META_HEAD_MISMATCH);
    const tampered = JSON.parse(JSON.stringify(happyEvidence().envelope));
    tampered.receipt.counts.actual_envelopes += 1;
    const badReceipt = verify({ receiptEnvelope: tampered });
    expect(badReceipt.mismatches).toContain(ACTIVATION_VERIFY_MISMATCHES.RECEIPT_DIGEST);
  });
  it('激活后业务单调增长（generation/seq 前进、计数不少于 Receipt）仍验证通过；回退才 mismatch', () => {
    const grown = verify({
      meta: { ...happyEvidence().meta, generation: happyEvidence().meta.generation + 2, nextEventSeq: happyEvidence().meta.nextEventSeq + 1 },
    });
    expect(grown.ok).toBe(true);
    const regressed = verify({
      meta: { ...happyEvidence().meta, nextEventSeq: happyEvidence().meta.activation_event_seq_exclusive! - 1 },
    });
    expect(regressed.mismatches).toContain(ACTIVATION_VERIFY_MISMATCHES.META_HEAD_MISMATCH);
  });
});

describe('归档密文完整性核对（verifyArchiveIntegrity，启动路径不解密）', () => {
  const b64 = (n: number) => Buffer.from(randomBytes(n)).toString('base64');
  function makeBundle() {
    const legacyBytes = randomBytes(40);
    const provBytes = randomBytes(40);
    const legacyEnc = {
      alg: ACTIVATION_CIPHER_ALG, key_id: 'k-legacy-1',
      iv: b64(12), tag: b64(16), ciphertext: Buffer.from(legacyBytes).toString('base64'),
    };
    const provEnc = {
      alg: ACTIVATION_CIPHER_ALG, key_id: 'k-prov-1',
      iv: b64(12), tag: b64(16), ciphertext: Buffer.from(provBytes).toString('base64'),
    };
    const keyEntry = (keyId: string, purpose: string, activationId: string) => ({
      key_id: keyId, purpose, activation_id: activationId,
      alg: 'test-memory-kek-aes-256-gcm-not-for-production',
      wrapped_dek: 'w-' + keyId, kek_ref: 'kek', created_at: TS, status: 'active' as const,
    });
    const keysDoc = {
      version: ARCHIVE_KEYS_VERSION,
      entries: [keyEntry('k-legacy-1', 'gp-legacy-inline-archive', ACT), keyEntry('k-prov-1', 'gp-migration-provenance', ACT)],
    };
    const files: ArchiveFileTexts = {
      legacy: JSON.stringify(legacyEnc), provenance: JSON.stringify(provEnc), keys: JSON.stringify(keysDoc),
    };
    const receipt: ActivationReceipt = buildActivationReceipt({
      activation_id: ACT, activated_at: TS, route: 'a_first_cutover',
      boundary: {
        activation_generation_exclusive: 1, activation_event_seq_exclusive: 0,
        policy_version: ACTIVATION_BOUNDARY_POLICY_VERSION,
      },
      counts: {
        expected_envelopes: 0, expected_links: 0, expected_content_bodies: 0,
        actual_envelopes: 0, actual_links: 0, actual_content_bodies: 0, quarantined: 0, blocking: 0,
      },
      archive: {
        legacy_inline: { ciphertext_sha256: sha256Bytes(legacyBytes), alg: ACTIVATION_CIPHER_ALG, key_id: 'k-legacy-1' },
        provenance: { ciphertext_sha256: sha256Bytes(provBytes), alg: ACTIVATION_CIPHER_ALG, key_id: 'k-prov-1' },
      },
    });
    return { files, receipt, legacyEnc, provEnc, keysDoc };
  }

  it('合法双密文 + 双 entry 绑定 → 无 mismatch', () => {
    const { files, receipt } = makeBundle();
    expect(verifyArchiveIntegrity(receipt, files)).toEqual([]);
  });

  it('密文字节损坏 / key_id 替换 / 非 AES-256-GCM / 未知字段 / 非法 JSON → archives_integrity', () => {
    const mutateCiphertext = (text: string) => {
      const enc = JSON.parse(text);
      const head = enc.ciphertext.slice(0, -3);
      const tail = enc.ciphertext.slice(-3);
      enc.ciphertext = head + (head.endsWith('A') ? 'B' : 'A') + tail;
      return JSON.stringify(enc);
    };
    {
      const { files, receipt } = makeBundle();
      expect(verifyArchiveIntegrity(receipt, { ...files, legacy: mutateCiphertext(files.legacy) }))
        .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    }
    {
      const { files, receipt, legacyEnc } = makeBundle();
      const tampered = { ...legacyEnc, key_id: 'k-foreign' };
      expect(verifyArchiveIntegrity(receipt, { ...files, legacy: JSON.stringify(tampered) }))
        .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    }
    {
      const { files, receipt, legacyEnc } = makeBundle();
      const tampered = { ...legacyEnc, alg: 'AES-128-GCM' };
      expect(verifyArchiveIntegrity(receipt, { ...files, legacy: JSON.stringify(tampered) }))
        .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    }
    {
      const { files, receipt, legacyEnc } = makeBundle();
      const tampered = { ...legacyEnc, extra: 'x' };
      expect(verifyArchiveIntegrity(receipt, { ...files, legacy: JSON.stringify(tampered) }))
        .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    }
    {
      const { files, receipt } = makeBundle();
      expect(verifyArchiveIntegrity(receipt, { ...files, provenance: '{not json' }))
        .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    }
  });

  it('keys activation_id/purpose 错配、重复 purpose、版本/条数错误 → archives_integrity', () => {
    const FOREIGN = '11111111-2222-4333-8444-555555555555';
    {
      const { files, receipt, keysDoc } = makeBundle();
      const tampered = { ...keysDoc, entries: [{ ...keysDoc.entries[0], activation_id: FOREIGN }, keysDoc.entries[1]] };
      expect(verifyArchiveIntegrity(receipt, { ...files, keys: JSON.stringify(tampered) }))
        .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    }
    {
      const { files, receipt, keysDoc } = makeBundle();
      const tampered = {
        ...keysDoc,
        entries: [keysDoc.entries[0], { ...keysDoc.entries[1], purpose: 'gp-legacy-inline-archive' }],
      };
      expect(verifyArchiveIntegrity(receipt, { ...files, keys: JSON.stringify(tampered) }))
        .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    }
    {
      const { files, receipt, keysDoc } = makeBundle();
      const tampered = { ...keysDoc, version: 9 };
      expect(verifyArchiveIntegrity(receipt, { ...files, keys: JSON.stringify(tampered) }))
        .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    }
    {
      const { files, receipt, keysDoc } = makeBundle();
      const tampered = { ...keysDoc, entries: [...keysDoc.entries, { ...keysDoc.entries[0], key_id: 'k-x' }] };
      expect(verifyArchiveIntegrity(receipt, { ...files, keys: JSON.stringify(tampered) }))
        .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    }
    {
      const { files, receipt, keysDoc } = makeBundle();
      const tampered = { ...keysDoc, extra: 1 };
      expect(verifyArchiveIntegrity(receipt, { ...files, keys: JSON.stringify(tampered) }))
        .toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    }
  });

  it('接入 verifyActivationTriple：合法归档三证通过；篡改 → archives_integrity 且不删 journal', () => {
    const { files, receipt } = makeBundle();
    const envelope = sealActivationReceipt(receipt);
    const meta: ActivationMetaEvidence = {
      ledger_mode: 'triple_authoritative', activation_id: ACT, activated_at: TS,
      activation_generation_exclusive: 1, activation_event_seq_exclusive: 0,
      receipt_ref: encodeReceiptRef(envelope.digest),
      ledger_format_version: TRIPLE_LEDGER_FORMAT_VERSION,
      generation: 1, nextEventSeq: 0,
    };
    const base = {
      meta, receiptEnvelope: envelope, triple_header_version: TRIPLE_LEDGER_FORMAT_VERSION,
      layers: { envelopes: [], links: {}, bodies: {}, stubs: {} },
      inline_online: false, journal: null,
      archives_present: { legacy: true, provenance: true, keys: true },
    };
    const ok = verifyActivationTriple({ ...base, archive_files: files });
    expect(ok.ok).toBe(true);
    const bad = verifyActivationTriple({ ...base, archive_files: { ...files, keys: '{broken' } });
    expect(bad.ok).toBe(false);
    expect(bad.mismatches).toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_INTEGRITY);
    // 不传 archive_files 时只核存在性（兼容旧调用方），存在性为假仍是 archives_missing
    const legacyCall = verifyActivationTriple({
      ...base, archives_present: { legacy: false, provenance: true, keys: true },
    });
    expect(legacyCall.mismatches).toContain(ACTIVATION_VERIFY_MISMATCHES.ARCHIVES_MISSING);
  });
});
