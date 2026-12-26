/**
 * D3a-1 专项：文件端事件三层同事务、ProposalRecord 权威桶、治理投影、erased-command 墓碑。
 * 对应 docs/M3-D3A-EVENT-DUAL-BODY-DESIGN.md v0.2.1 §6/§7/§4.2。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { Kernel } from '../kernel';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { isStorageError } from '../storage/errors';
import { RedactedEventLinkSchema } from '../schema/event-layers';
import { authorizeCloudSendFromTriples } from '../services/governance-projection';
import type { StorageAdapter } from '../storage/adapter';
import type { AnyObject } from '../schema/objects';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d3a1-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (e) {
    expect(isStorageError(e) && e.code === code).toBe(true);
    return;
  }
  throw new Error('expected StorageError ' + code);
}

function note(id: string): AnyObject {
  return {
    id,
    type: 'note',
    title: 't-' + id,
    content: 'c',
    status: 'active',
    tags: [],
    confidence: null,
    context_refs: [],
    created_at: '2026-09-10T00:00:00.000Z',
    updated_at: '2026-09-10T00:00:00.000Z',
    source: 'user',
  } as unknown as AnyObject;
}

describe('D3a-1 文件端事件三层（envelope/link/body 同事务）', () => {
  it('一次提交后四个新桶落盘，重载后三层存活且与内联事件按序对齐', () => {
    const dir = newDir();
    const s1 = new JsonFileStorage(dir);
    const n = note(randomUUID());
    s1.commitDomain({ command: 'CreateNote', upsertObjects: [n], appendEvents: [] });
    const evt = LedgerEventSchema.parse(
      createEvent('updated', n.id, 'note', 'user', 'user', {
        before: { ...n }, after: { ...n, title: 't2' }, changed_fields: ['title'],
      }),
    );
    s1.appendEvent(evt);
    s1.flush();

    for (const f of ['event-envelopes.json', 'event-links.json', 'event-bodies.json']) {
      expect(existsSync(join(dir, f))).toBe(true);
    }

    const s2 = new JsonFileStorage(dir);
    const triples = s2.getEventTriples!();
    // created(note 由 commitDomain 无事件；这里只有 1 条 updated）
    expect(triples).toHaveLength(1);
    const t = triples[0];
    expect(t.envelope.event_id).toBe(evt.id);
    expect(t.envelope.ledger_seq).toBe(0);
    expect(t.link?.link_status).toBe('present');
    expect(t.link && (t.link as { object_id?: string }).object_id).toBe(n.id);
    expect(t.body?.body_status).toBe('present');
    // changed_fields 按 hardening P0-4 进可擦关联体；内容体只留 before/after 快照
    expect(t.body?.payload).toMatchObject({ after: { title: 't2' } });
    expect(t.link && (t.link as Record<string, unknown>).changed_fields).toEqual(['title']);
    expect(t.body?.content_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    // 永久信封不含正文/字段名
    const envJson = JSON.stringify(t.envelope);
    expect(envJson).not.toContain('changed_fields');
    expect(envJson).not.toContain('title');

    expect(s2.getEventTriplesByObject!(n.id)).toHaveLength(1);
  });

  it('关联体桶文件缺失（三桶不同生共死）→ 构造即 ERR_STORAGE_CORRUPT，不半载', () => {
    const dir = newDir();
    const s1 = new JsonFileStorage(dir);
    const n = note(randomUUID());
    s1.commitDomain({ command: 'CreateNote', upsertObjects: [n], appendEvents: [] });
    s1.appendEvent(LedgerEventSchema.parse(createEvent('archived', n.id, 'note', 'user', 'user', {})));
    s1.flush();
    rmSync(join(dir, 'event-links.json'));
    expectCode(() => new JsonFileStorage(dir), 'ERR_STORAGE_CORRUPT');
  });

  it('关联体被 redacted 后，getEventTriplesByObject 不再把事件归属该对象', () => {    const dir = newDir();
    const s1 = new JsonFileStorage(dir);
    const n = note(randomUUID());
    s1.commitDomain({ command: 'CreateNote', upsertObjects: [n], appendEvents: [] });
    const evt = LedgerEventSchema.parse(createEvent('archived', n.id, 'note', 'user', 'user', {}));
    s1.appendEvent(evt);
    s1.flush();

    // 模拟 D3a-4 的 redaction 结果：把该事件关联体替换为 RedactedEventLink
    const links = JSON.parse(readFileSync(join(dir, 'event-links.json'), 'utf-8'));
    links.data[evt.id] = RedactedEventLinkSchema.parse({
      link_kind: 'lifecycle',
      link_status: 'redacted',
      event_id: evt.id,
      event_type: 'archived',
      redacted_at: '2026-09-10T01:00:00.000Z',
      tombstone_token: randomUUID(),
    });
    writeFileSync(join(dir, 'event-links.json'), JSON.stringify(links, null, 2), 'utf-8');

    const s2 = new JsonFileStorage(dir); // 三层一致性仍通过（redacted 是合法形态）
    expect(s2.getEventTriples()).toHaveLength(1);
    expect(s2.getEventTriplesByObject!(n.id)).toHaveLength(0);
    const t0 = s2.getEventTriples()[0];
    expect(t0.link?.link_status).toBe('redacted');
  });

  it('D2 迁移标记事件（migrated_from_legacy）识别为仅关联、无内容体；夹带额外字段仍 fail-closed', () => {
    const dir = newDir();
    const s1 = new JsonFileStorage(dir);
    const oid = randomUUID();
    const marker = LedgerEventSchema.parse(createEvent('created', oid, 'commitment', 'user', 'user', {
      migrated_from_legacy: true, legacy_event_id: 'le-1', legacy_index: 0,
    }));
    s1.appendEvent(marker);
    s1.flush();
    const s2 = new JsonFileStorage(dir);
    const t = s2.getEventTriples()[0];
    expect(t.link?.link_kind).toBe('lifecycle');
    expect(t.body).toBeNull(); // 历史正文在 D2 archive，D3a-3 才转内容体
    expect(t.envelope.has_content_body).toBe(false);
    expect(s2.getEventTriplesByObject(oid)).toHaveLength(1);

    // 夹带未登记字段不享受 marker 分支
    const sneaky = LedgerEventSchema.parse(createEvent('created', randomUUID(), 'commitment', 'user', 'user', {
      migrated_from_legacy: true, legacy_event_id: 'le-2', legacy_index: 1, old_body: '夹带正文',
    }));
    expectCode(() => s2.appendEvent(sneaky), 'ERR_EVENT_UNKNOWN_FIELD');
  });
});

describe('D3a-1 ProposalRecord 权威桶', () => {
  function makeKernel(kind: 'memory' | 'file'): { kernel: Kernel; storage: StorageAdapter; reopen?: () => Kernel } {
    if (kind === 'memory') {
      const storage = new MemoryStorage();
      return { kernel: new Kernel({ storage }), storage };
    }
    const dir = newDir();
    const storage = new JsonFileStorage(dir);
    return {
      kernel: new Kernel({ storage }),
      storage,
      reopen: () => new Kernel({ storage: new JsonFileStorage(dir) }),
    };
  }

  for (const kind of ['memory', 'file'] as const) {
    it(`[${kind}] propose→confirm 与事件同事务落权威桶，重启后当前态来自 proposals 记录`, () => {
      const ctx = makeKernel(kind);
      const p = ctx.kernel.proposeChange({
        object_type: 'insight',
        proposed_object: { content: '压力下倾向拖延', confidence: 0.7 },
        rationale: '近三次复盘',
        impact: 'medium',
      });
      ctx.kernel.confirmProposal(p.id);
      ctx.kernel.flush();

      const records = ctx.storage.getProposalRecords!();
      expect(records).toHaveLength(1);
      expect(records[0].proposal_status).toBe('confirmed');
      expect(records[0].record_domain).toBe('workspace_candidate');

      if (ctx.reopen) {
        const k2 = ctx.reopen();
        // 权威桶重建：confirmed 不复活为 pending
        expect(k2.getPendingProposals()).toHaveLength(0);
        const reopenedStorage = (k2 as unknown as { storage: StorageAdapter }).storage;
        const rec = reopenedStorage.getProposalRecords!();
        expect(rec).toHaveLength(1);
        expect(rec[0].proposal_status).toBe('confirmed');
      }
    });

    it(`[${kind}] AI 不得经候选创建工作空间/治理对象（12 类成长白名单）`, () => {
      const ctx = makeKernel(kind);
      expectCode(
        () =>
          ctx.kernel.proposeChange({
            object_type: 'message' as never,
            proposed_object: { content: 'x' },
          }),
        'ERR_PROPOSAL_INVALID_TARGET',
      );
      expectCode(
        () =>
          ctx.kernel.proposeChange({
            object_type: 'erasure_request' as never,
            proposed_object: { scope_kind: 'all' },
          }),
        'ERR_PROPOSAL_INVALID_TARGET',
      );
    });
  }
});

describe('D3a-1 erased-command 墓碑（旧幂等键不得复活已擦命令）', () => {
  for (const Backend of [MemoryStorage, JsonFileStorage] as const) {
    it(Backend.name + '：markCommandErased 后同键重放抛 ERR_CONTENT_ERASED', () => {
      const storage: StorageAdapter =
        Backend === MemoryStorage ? new MemoryStorage() : new JsonFileStorage(newDir());
      const n = note(randomUUID());
      storage.commitDomain({ command: 'CreateNote', upsertObjects: [n], appendEvents: [] });
      const evt = LedgerEventSchema.parse(createEvent('archived', n.id, 'note', 'user', 'user', {}));
      evt.idempotency_key = 'erase-me-key';
      storage.appendEvent(evt, { command: 'ArchiveNote', fingerprint: 'sha256:abc' });
      // 模拟 D3b 真实擦除：登记墓碑
      storage.markCommandErased!('erase-me-key', 'ArchiveNote');

      const replay = LedgerEventSchema.parse(createEvent('archived', n.id, 'note', 'user', 'user', {}));
      replay.idempotency_key = 'erase-me-key';
      expectCode(() => storage.appendEvent(replay), 'ERR_CONTENT_ERASED');
    });
  }
});

describe('D3a-1 治理当前态投影（只依赖关联体，不读正文）', () => {
  function consent(overrides: Record<string, unknown>) {
    // 直接构造原始 governance 事件（绕过 createGovernanceDecisionEvent 的上游工厂约束，
    // 以便构造 policy_version:'' 等只可能出现在投影侧的边界输入）
    const base = {
      governance_kind: 'data_consent',
      subject_ref: 'model:deepseek',
      scope_ref: 'this-thread',
      decision: 'allow',
      effective_at: '2026-09-01T00:00:00.000Z',
      policy_version: 'gp-consent-v1',
      provider: 'deepseek',
      data_categories: ['dialogue_raw', 'context'],
    };
    return LedgerEventSchema.parse(
      createEvent('governance', randomUUID(), 'governance' as never, 'user', 'user', { ...base, ...overrides }),
    );
  }

  function triplesOf(...events: ReturnType<typeof consent>[]) {
    const s = new MemoryStorage();
    for (const e of events) s.appendEvent(LedgerEventSchema.parse(e));
    return s.getEventTriples!();
  }

  it('有效 allow：授权通过并回 consent_ref（=信封 event_id）', () => {
    const e = consent({});
    const v = authorizeCloudSendFromTriples(triplesOf(e), { provider: 'deepseek', now: Date.parse('2026-09-05T00:00:00Z') });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.consent_ref).toBe(e.id);
  });

  it('过期 / 已撤销 / 供应商不符 / 无策略版本 → 一律拒绝', () => {
    const now = Date.parse('2026-09-05T00:00:00Z');
    expect(authorizeCloudSendFromTriples(
      triplesOf(consent({ expires_at: '2026-09-04T00:00:00.000Z' })), { now }).ok,
    ).toBe(false);
    expect(authorizeCloudSendFromTriples(
      triplesOf(consent({ revoked_at: '2026-09-02T00:00:00.000Z' })), { now }).ok,
    ).toBe(false);
    expect(authorizeCloudSendFromTriples(
      triplesOf(consent({ provider: 'openai' })), { provider: 'deepseek', now }).ok,
    ).toBe(false);
    expect(authorizeCloudSendFromTriples(
      triplesOf(consent({ policy_version: '' })), { now }).ok,
    ).toBe(false);
  });

  it('后发 deny 覆盖先发 allow；contextSensitive 要求类别覆盖情境', () => {
    const now = Date.parse('2026-09-05T00:00:00Z');
    const allow = consent({});
    const deny = consent({ decision: 'deny' });
    expect(authorizeCloudSendFromTriples(triplesOf(allow, deny), { provider: 'deepseek', now }).ok).toBe(false);
    // 只有对话类、没有情境类 → 携带敏感情境时拒绝
    const chatOnly = consent({ data_categories: ['chat'] });
    expect(authorizeCloudSendFromTriples(
      triplesOf(chatOnly), { provider: 'deepseek', contextSensitive: true, now }).ok,
    ).toBe(false);
  });
});
