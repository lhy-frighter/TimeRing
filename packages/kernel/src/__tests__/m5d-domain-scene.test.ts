/**
 * M5D：场景行动草稿的原子晋升（纯 kernel 构造工厂）。
 * 覆盖开工卡 §4 持久化出处方案：
 * - citation document ID 确定性派生（同信号重放 → 同 ID）；
 * - 新建路径：最小引用 document（content 恒空、白名单 metadata）+ 真实 Action
 *   （why_ref_ids 精确指向 citation）+ content-free 事件；
 * - 复用路径：同 ID 已存在且逐字段一致 → 复用，不重复产出 document；
 * - 冲突路径：同 ID 任一字段不一致 → ERR_SCENE_CITATION_CONFLICT（禁止覆盖）；
 * - Schema 边界：strict 拒绝未知字段/坏 URL/空标题。
 */
import { describe, expect, it } from 'vitest';
import {
  WorldSignalCitationSchema,
  ConfirmSceneActionDraftInputSchema,
  worldSignalCitationDocumentId,
  buildConfirmSceneActionDraft,
  canonicalSceneConfirmInput,
} from '../schema/domain-scene';

const NOW = '2026-11-18T12:00:00.000Z';

function citation(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    signal_id: 'ws-abcdef0123456789',
    provider: 'arxiv',
    original_source_url: 'https://arxiv.org/abs/2601.00001',
    published_at: NOW,
    observed_at: NOW,
    source_kind: 'research',
    statement_kind: 'factual_report',
    freshness_basis: 'published_at',
    ...over,
  };
}

function draftInput(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    citation: citation(),
    citation_title: 'Scaling laws for agentic workflows',
    action: {
      title: '一周内复现论文中的消融实验',
      description: '按学习拆解执行：读方法节 → 搭最小复现 → 记录偏差。',
      due_date: '2026-11-25',
      action_kind: 'task',
      execution_mode: 'self',
    },
    action_id: '11111111-2222-4333-8444-555555555555',
    confirmed_at: NOW,
    ...over,
  };
}

describe('M5D: world signal citation document identity', () => {
  it('derives a deterministic uuid per normalized signal identity', () => {
    const a = worldSignalCitationDocumentId('ws-abcdef0123456789');
    const b = worldSignalCitationDocumentId('ws-abcdef0123456789');
    const c = worldSignalCitationDocumentId('ws-ffffffffffffffff');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('M5D: buildConfirmSceneActionDraft', () => {
  it('creates citation document + action atomically (create path)', () => {
    const built = buildConfirmSceneActionDraft(null, draftInput());
    expect(built.reused_citation).toBe(false);
    expect(built.citation_document_id).toBe(worldSignalCitationDocumentId('ws-abcdef0123456789'));

    const document = built.objects.find((o) => o.type === 'document') as Record<string, any>;
    const action = built.objects.find((o) => o.type === 'action') as Record<string, any>;
    expect(document).toBeTruthy();
    expect(action).toBeTruthy();

    // 最小引用 document：content 恒为空；出处只存白名单 metadata。
    expect(document.id).toBe(built.citation_document_id);
    expect(document.content).toBe('');
    expect(document.title).toBe('Scaling laws for agentic workflows');
    expect(document.source_type).toBe('imported');
    expect(document.original_format).toBe('external-link');
    expect(document.privacy_level).toBe('public');
    expect(document.metadata.world_signal_citation).toEqual(citation());

    // 真实 Action：why_ref_ids 精确指向 citation document。
    expect(action.id).toBe('11111111-2222-4333-8444-555555555555');
    expect(action.action_status).toBe('pending');
    expect(action.source).toBe('user');
    expect(action.why_ref_ids).toEqual([built.citation_document_id]);
    expect(action.title).toBe('一周内复现论文中的消融实验');

    // content-free 事件：document_imported + action created。
    const kinds = built.events.map((e) => e.event_type ?? (e as Record<string, any>).type);
    expect(kinds).toContain('document_imported');
    expect(kinds).toContain('created');
  });

  it('reuses an identical existing citation without re-emitting the document', () => {
    const first = buildConfirmSceneActionDraft(null, draftInput());
    const existing = first.objects.find((o) => o.type === 'document');
    const second = buildConfirmSceneActionDraft(existing, draftInput());
    expect(second.reused_citation).toBe(true);
    expect(second.citation_document_id).toBe(first.citation_document_id);
    // 复用路径不再产出 document 与 document_imported 事件，只补 Action。
    expect(second.objects.some((o) => o.type === 'document')).toBe(false);
    expect(second.objects.some((o) => o.type === 'action')).toBe(true);
    expect(second.events.some((e) => (e as Record<string, any>).event_type === 'document_imported')).toBe(false);
  });

  it('fails closed when the same id exists with different citation content', () => {
    const first = buildConfirmSceneActionDraft(null, draftInput());
    const existing = first.objects.find((o) => o.type === 'document');
    // 同 ID、不同出处内容 → 禁止覆盖（provider 变化即冲突）。
    expect(() => buildConfirmSceneActionDraft(existing, draftInput({ citation: citation({ provider: 'github' }) }))).toThrowError(/拒绝覆盖/);
  });

  it('throws ERR_SCENE_CITATION_CONFLICT on any field mismatch', () => {
    const first = buildConfirmSceneActionDraft(null, draftInput());
    const existing = first.objects.find((o) => o.type === 'document');
    expect(() => buildConfirmSceneActionDraft(existing, draftInput({ citation: citation({ provider: 'github' }) }))).toThrowError(
      /拒绝覆盖/,
    );
    try {
      buildConfirmSceneActionDraft(existing, draftInput({ citation: citation({ original_source_url: 'https://evil.example.com/x' }) }));
      throw new Error('expected conflict');
    } catch (error) {
      expect((error as Error & { code?: string }).code).toBe('ERR_SCENE_CITATION_CONFLICT');
    }
    // 标题不一致同样冲突（title 属于 citation 一致性的一部分）。
    expect(() => buildConfirmSceneActionDraft(existing, draftInput({ citation_title: '另一个标题' }))).toThrowError(/拒绝覆盖/);
  });
});

describe('M5D: citation schema boundaries', () => {
  it('WorldSignalCitationSchema is strict and rejects bad urls', () => {
    expect(WorldSignalCitationSchema.parse(citation()).signal_id).toBe('ws-abcdef0123456789');
    expect(WorldSignalCitationSchema.safeParse(citation({ original_source_url: 'ftp://x' })).success).toBe(false);
    expect(WorldSignalCitationSchema.safeParse({ ...citation(), extra: 1 }).success).toBe(false);
    expect(WorldSignalCitationSchema.safeParse(citation({ source_kind: 'gossip' })).success).toBe(false);
  });

  it('ConfirmSceneActionDraftInputSchema rejects empty titles and unknown fields', () => {
    expect(ConfirmSceneActionDraftInputSchema.parse(draftInput()).action.title).toBe('一周内复现论文中的消融实验');
    const badTitle = draftInput({ action: { title: '   ' } });
    expect(ConfirmSceneActionDraftInputSchema.safeParse(badTitle).success).toBe(false);
    const unknownField = draftInput({ renderer_url: 'https://evil.example.com' });
    expect(ConfirmSceneActionDraftInputSchema.safeParse(unknownField).success).toBe(false);
  });

  // ===== M5D closeout P1：时间字段严格 ISO + 与 WorldSignal 同界跨字段约束 =====
  it('citation time fields must be strict ISO datetime', () => {
    expect(WorldSignalCitationSchema.safeParse(citation({ published_at: '2026-11-18' })).success).toBe(false);
    expect(WorldSignalCitationSchema.safeParse(citation({ observed_at: 'yesterday' })).success).toBe(false);
    // published_at 可空性由跨字段约束约束：仅 observed_at_aggregate + aggregator 允许 null（见下）。
  });

  it('freshness_basis=published_at requires a non-null published_at', () => {
    const result = WorldSignalCitationSchema.safeParse(citation({ published_at: null }));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(JSON.stringify(result.error.issues)).toContain('published_at');
    }
  });

  it('freshness_basis=observed_at_aggregate is only allowed for aggregator sources', () => {
    const broken = citation({ freshness_basis: 'observed_at_aggregate' });
    expect(WorldSignalCitationSchema.safeParse(broken).success).toBe(false);
    const ok = citation({ freshness_basis: 'observed_at_aggregate', source_kind: 'aggregator', published_at: null });
    expect(WorldSignalCitationSchema.safeParse(ok).success).toBe(true);
  });

  // ===== M5D closeout P1：content_hash 必须是真实空正文哈希，而非 signal_id 伪造 =====
  it('document_imported event carries the real empty-body sha256, not a signal-derived fake', () => {
    const built = buildConfirmSceneActionDraft(null, draftInput());
    const event = built.events.find((e) => (e as Record<string, any>).event_type === 'document_imported') as Record<string, any>;
    expect(event).toBeTruthy();
    const body = (event.payload ?? event.content ?? event) as Record<string, any>;
    const hash = body.content_hash ?? event.content_hash;
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(hash).not.toBe(`sha256:${citation().signal_id}`);
    // 空正文 SHA-256（e3b0c442...）已知常量前缀校验。
    expect(hash.startsWith('sha256:e3b0c442')).toBe(true);
  });
});

// ===== M5D closeout P0-8：确认输入先规范化，再参与幂等指纹 =====
describe('M5D: canonical scene confirm input (closeout P0-8)', () => {
  it('trims strings, applies explicit defaults and normalizes empty optionals', () => {
    const canonical = canonicalSceneConfirmInput({
      scene_draft_id: '  draft-1  ',
      title: '  跟进信号  ',
      description: '  推进实践  ',
      due_date: '   ',
      action_kind: '  task ',
      execution_mode: ' self ',
    });
    expect(canonical).toEqual({
      scene_draft_id: 'draft-1',
      title: '跟进信号',
      description: '推进实践',
      due_date: null,
      action_kind: 'task',
      execution_mode: 'self',
    });
  });

  it('syntactic churn (whitespace, omitted optionals) does not change the fingerprint input', () => {
    const a = canonicalSceneConfirmInput({ scene_draft_id: 'd1', title: '同一标题' });
    const b = canonicalSceneConfirmInput({ scene_draft_id: 'd1', title: '  同一标题  ', description: '', due_date: null, action_kind: 'task', execution_mode: 'self' });
    expect(a).toEqual(b);
  });

  it('rejects empty titles and unknown fields (strict)', () => {
    expect(() => canonicalSceneConfirmInput({ scene_draft_id: 'd1', title: '   ' })).toThrow();
    expect(() => canonicalSceneConfirmInput({ scene_draft_id: 'd1', title: 'ok', evil: 'x' })).toThrow();
    expect(() => canonicalSceneConfirmInput({ title: 'ok' })).toThrow();
  });
});
