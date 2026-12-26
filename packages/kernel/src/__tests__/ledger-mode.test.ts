/**
 * D3a-3-0（boundary hardening）：resolveLedgerMode 五态识别纯函数全矩阵。
 * 依据 docs/M3-D3A-3-ACTIVATION-MIGRATION-DESIGN.md v0.2.1 §3/§6/§9 与签认护栏：
 * - 稳态 meta 权威、journal 只是在途证据、文件头只是交叉校验副本，不一致即 recovery_required；
 * - recovery 不自动续跑（只给 hint）；Web/memory 永不 triple_authoritative；
 * - 完整激活元组全有或全无（activation_id/activated_at/双维边界/receipt_ref/format=2）；
 * - reason_codes 为封闭枚举，动态细节只进 diagnostics。
 */
import { describe, it, expect } from 'vitest';
import {
  resolveLedgerMode,
  isSteadyLedgerMode,
  parseActivationJournalEvidence,
  ACTIVATION_JOURNAL_ENVELOPE_VERSION,
  LedgerModeResolutionSchema,
  LEDGER_MODE_REASONS as R,
  type LedgerModeEvidence,
} from '../schema/ledger-mode';

function baseEvidence(over: Partial<LedgerModeEvidence> = {}): LedgerModeEvidence {
  return {
    platform: 'electron',
    meta: { dual_body_activation_generation: null },
    header: { ledger_format_version: null },
    triples: {
      envelopeCount: 0,
      linkCount: 0,
      bodyCount: 0,
      stubCount: 0,
      closed: false,
      persisted: false,
      importStubOnly: false,
    },
    inline: { eventCount: 0, onlinePresent: true },
    journal: null,
    ...over,
  };
}

function shadowEvidence(over: Partial<LedgerModeEvidence> = {}): LedgerModeEvidence {
  return baseEvidence({
    triples: {
      envelopeCount: 2,
      linkCount: 2,
      bodyCount: 1,
      stubCount: 0,
      closed: true,
      persisted: true,
      importStubOnly: false,
    },
    inline: { eventCount: 2, onlinePresent: true },
    ...over,
  });
}

/** 完整激活元组（v0.2.1 §6，全有或全无的"全有"基线） */
function fullTupleMeta(over: Record<string, unknown> = {}) {
  return {
    ledger_mode: 'triple_authoritative' as const,
    dual_body_activation_generation: null,
    activation_id: 'act-1',
    activated_at: '2026-09-12T00:00:00.000Z',
    activation_generation_exclusive: 11,
    activation_event_seq_exclusive: 8,
    receipt_ref: 'receipt-1',
    ledger_format_version: 2 as const,
    ...over,
  };
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v as Record<string, unknown>)) {
      deepFreeze((v as Record<string, unknown>)[k]);
    }
    Object.freeze(v);
  }
  return v;
}

describe('D3a-3-0 ledger_mode 稳态识别', () => {
  it('空新库（无内联事件、无三层）→ inline_only', () => {
    const r = resolveLedgerMode(baseEvidence());
    expect(r.mode).toBe('inline_only');
    expect(r.reason_codes).toEqual([R.PURE_INLINE_NO_SHADOW]);
    expect(r.recovery_hint).toBeNull();
    expect(r.journal_phase).toBeNull();
  });

  it('纯旧内联库（有内联事件但无三层持久）→ inline_only', () => {
    const r = resolveLedgerMode(
      baseEvidence({ inline: { eventCount: 5, onlinePresent: true } }),
    );
    expect(r.mode).toBe('inline_only');
  });

  it('内联 + 已闭合三层影子并行 → inline_with_validated_shadow（D3a-2 当前正常态）', () => {
    const r = resolveLedgerMode(shadowEvidence());
    expect(r.mode).toBe('inline_with_validated_shadow');
    expect(r.reason_codes).toEqual([R.VALIDATED_SHADOW_PARALLEL]);
  });

  it('只有导入存根（内联事件为 0、在线命名空间仍在）→ 仍是影子并行态', () => {
    const r = resolveLedgerMode(
      baseEvidence({
        triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 1, closed: true, persisted: true, importStubOnly: false },
        inline: { eventCount: 0, onlinePresent: true },
      }),
    );
    expect(r.mode).toBe('inline_with_validated_shadow');
  });

  it('三层已持久但不闭合 → recovery_required', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        triples: { envelopeCount: 2, linkCount: 1, bodyCount: 0, stubCount: 0, closed: false, persisted: true, importStubOnly: false },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.SHADOW_NOT_CLOSED);
  });

  it('三层在、在线内联权威却不在、又无激活声明 → recovery（悬空）', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ inline: { eventCount: 0, onlinePresent: false } }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.SHADOW_WITHOUT_INLINE_AUTHORITY);
  });

  it('纯导入存根库（无内联事件、信封全由 stub 覆盖、在线内联尚未建文件）→ validated_shadow，可续写内联', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        triples: { envelopeCount: 2, linkCount: 0, bodyCount: 1, stubCount: 2, closed: true, persisted: true, importStubOnly: true },
        inline: { eventCount: 0, onlinePresent: false },
      }),
    );
    expect(r.mode).toBe('inline_with_validated_shadow');
  });

  it('部分信封非存根却缺内联权威：importStubOnly=false 仍 recovery（防止丢内联被导入态掩盖）', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        triples: { envelopeCount: 2, linkCount: 1, bodyCount: 1, stubCount: 1, closed: true, persisted: true, importStubOnly: false },
        inline: { eventCount: 0, onlinePresent: false },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.SHADOW_WITHOUT_INLINE_AUTHORITY);
  });
});

describe('D3a-3-0 triple_authoritative 完整激活元组', () => {
  function claimed(over: Partial<LedgerModeEvidence> = {}): LedgerModeEvidence {
    return shadowEvidence({
      meta: fullTupleMeta(),
      // 内联已迁出在线命名空间：inline_header 不存在（null），格式以 meta 副本为准
      header: { ledger_format_version: null },
      // 第二轮加固 P0-2：由仍在线的三层权威清单头承担一致性副本，必须显式 v2
      tripleHeader: { ledger_format_version: 2 },
      inline: { eventCount: 0, onlinePresent: false },
      ...over,
    });
  }

  it('electron：完整元组+三层闭合+内联已迁出（header 自然为 null）→ triple_authoritative', () => {
    const r = resolveLedgerMode(claimed());
    expect(r.mode).toBe('triple_authoritative');
    expect(r.reason_codes).toEqual([R.TRIPLE_AUTHORITATIVE_STEADY]);
  });

  it('内联仍在线但文件头 v2、元组完整 → 同样可识别 triple（文件头副本与 meta 一致）', () => {
    const r = resolveLedgerMode(
      claimed({ header: { ledger_format_version: 2 }, inline: { eventCount: 0, onlinePresent: false } }),
    );
    expect(r.mode).toBe('triple_authoritative');
  });

  it('Web 即使元组完整也永远不能识别为 triple_authoritative（无 safeStorage）', () => {
    const r = resolveLedgerMode(claimed({ platform: 'web' }));
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.WEB_FORBIDS_TRIPLE_AUTHORITATIVE);
  });

  it('memory 非持久后端同样不允许 triple_authoritative', () => {
    const r = resolveLedgerMode(claimed({ platform: 'memory' }));
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.MEMORY_FORBIDS_TRIPLE_AUTHORITATIVE);
  });

  it('元组完整但在线内联仍在 → recovery（convergeable）', () => {
    const r = resolveLedgerMode(claimed({ inline: { eventCount: 3, onlinePresent: true } }));
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.ACTIVATION_CLAIM_BUT_INLINE_STILL_ONLINE);
    expect(r.recovery_hint).toBe('convergeable');
  });

  it('元组完整但三层缺失 → recovery', () => {
    const r = resolveLedgerMode(
      claimed({
        triples: { envelopeCount: 0, linkCount: 0, bodyCount: 0, stubCount: 0, closed: false, persisted: false, importStubOnly: false },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.ACTIVATION_CLAIM_BUT_TRIPLES_MISSING);
  });

  it('元组完整但三层不闭合 → recovery', () => {
    const r = resolveLedgerMode(
      claimed({
        triples: { envelopeCount: 2, linkCount: 1, bodyCount: 0, stubCount: 0, closed: false, persisted: true, importStubOnly: false },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.ACTIVATION_CLAIM_BUT_TRIPLES_NOT_CLOSED);
  });

  it('元组完整但在线文件头不是 v2 → recovery（convergeable）', () => {
    const r = resolveLedgerMode(claimed({ header: { ledger_format_version: 1 } }));
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_HEADER_MISMATCH);
  });

  it('P0-2：元组完整、内联已迁出，但三层权威清单头缺失 → recovery（包装版本不算）', () => {
    const r = resolveLedgerMode(claimed({ tripleHeader: { ledger_format_version: null } }));
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.ACTIVATION_CLAIM_BUT_TRIPLE_HEADER_NOT_V2);
    expect(r.recovery_hint).toBe('unrecoverable');
  });

  it('P0-2：元组完整但三层权威清单头=1（与 meta=2 冲突）→ META_HEADER_MISMATCH', () => {
    const r = resolveLedgerMode(claimed({ tripleHeader: { ledger_format_version: 1 } }));
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_HEADER_MISMATCH);
  });

  it('P0-2：committed journal 收敛时同样要求 triple_header=2，缺失即 ARTIFACTS_MISSING', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        meta: fullTupleMeta(),
        header: { ledger_format_version: null },
        tripleHeader: { ledger_format_version: null },
        inline: { eventCount: 0, onlinePresent: false },
        journal: { phase: 'committed', activation_id: 'act-1' },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_COMMITTED_ARTIFACTS_MISSING);
    expect(r.diagnostics.join('|')).toContain('triple_header_not_v2');
  });

  it('P0-2：无激活声明但三层权威清单头自称为 v2 → HEADER_V2_WITHOUT_ACTIVATION', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ tripleHeader: { ledger_format_version: 2 } }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.HEADER_V2_WITHOUT_ACTIVATION);
  });

  it('P0-3：缺少任一元组字段都进入 ACTIVATION_TUPLE_INCOMPLETE（全有或全无）', () => {
    const partialCases: Array<Record<string, unknown>> = [
      { activation_id: null },
      { activated_at: null },
      { activation_generation_exclusive: null },
      { activation_event_seq_exclusive: null },
      { receipt_ref: null },
      { ledger_format_version: null },
    ];
    for (const over of partialCases) {
      const r = resolveLedgerMode(claimed({ meta: fullTupleMeta(over) }));
      expect(r.mode, `缺字段 ${JSON.stringify(over)} 应 recovery`).toBe('recovery_required');
      expect(r.reason_codes).toContain(R.ACTIVATION_TUPLE_INCOMPLETE);
    }
  });

  it('P0-3：只有旧字段 dual_body_activation_generation 非空也算声明，但元组不完整 → recovery', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ meta: { dual_body_activation_generation: 11 } }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.ACTIVATION_TUPLE_INCOMPLETE);
  });

  it('非激活稳态模式与激活字段同时存在 → META_MODE_CONFLICTS_WITH_EVIDENCE', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ meta: fullTupleMeta({ ledger_mode: 'inline_only' }) }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_MODE_CONFLICTS_WITH_EVIDENCE);
  });

  it('meta 格式副本与在线文件头不一致 → META_HEADER_MISMATCH recovery', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        meta: { dual_body_activation_generation: null, ledger_format_version: 2 },
        header: { ledger_format_version: 1 },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_HEADER_MISMATCH);
  });

  it('无激活声明但文件头自称 v2 → recovery', () => {
    const r = resolveLedgerMode(shadowEvidence({ header: { ledger_format_version: 2 } }));
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.HEADER_V2_WITHOUT_ACTIVATION);
  });

  it('meta.ledger_mode=activating 但没有 journal → recovery（在途证据缺失）', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ meta: { ledger_mode: 'activating', dual_body_activation_generation: null } }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.recovery_hint).toBe('rollbackable');
  });

  it('meta 显式 inline_only 但三层影子已存在 → 证据冲突 recovery', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ meta: { ledger_mode: 'inline_only', dual_body_activation_generation: null } }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_MODE_CONFLICTS_WITH_EVIDENCE);
  });
});

describe('D3a-3-0 activation journal 在途识别', () => {
  it('journal prepared（无激活声明、文件头未升版）→ activating/rollbackable，不自动续跑', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ journal: { phase: 'prepared', activation_id: 'act-1' } }),
    );
    expect(r.mode).toBe('activating');
    expect(r.journal_phase).toBe('prepared');
    expect(r.recovery_hint).toBe('rollbackable');
  });

  it('journal prepared 但 meta 已有激活字段 → 冲突 recovery', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        meta: fullTupleMeta(),
        journal: { phase: 'prepared', activation_id: 'act-1' },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_JOURNAL_CONFLICT);
  });

  it('journal prepared 但文件头已 v2 → recovery', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        header: { ledger_format_version: 2 },
        journal: { phase: 'prepared', activation_id: 'act-1' },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_PREPARED_HEADER_V2);
  });

  it('journal committed 且完整元组+制品齐全（待重启验证）→ activating/convergeable，不自动升 triple', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        meta: fullTupleMeta(),
        header: { ledger_format_version: null },
        tripleHeader: { ledger_format_version: 2 },
        inline: { eventCount: 0, onlinePresent: false },
        journal: { phase: 'committed', activation_id: 'act-1' },
      }),
    );
    expect(r.mode).toBe('activating');
    expect(r.journal_phase).toBe('committed');
    expect(r.recovery_hint).toBe('convergeable');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_COMMITTED_PENDING_VERIFY);
  });

  it('journal committed 但无激活声明 → recovery', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        header: { ledger_format_version: null },
        inline: { eventCount: 0, onlinePresent: false },
        journal: { phase: 'committed', activation_id: 'act-1' },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_JOURNAL_CONFLICT);
  });

  it('journal committed 但元组不完整 → META_JOURNAL_CONFLICT（不放宽成制品缺失）', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        meta: { ledger_mode: 'triple_authoritative', dual_body_activation_generation: 11 },
        journal: { phase: 'committed', activation_id: 'act-1' },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_JOURNAL_CONFLICT);
  });

  it('journal committed、元组完整但三层缺失 → ARTIFACTS_MISSING', () => {
    const r = resolveLedgerMode(
      baseEvidence({
        meta: fullTupleMeta(),
        header: { ledger_format_version: null },
        inline: { eventCount: 0, onlinePresent: false },
        journal: { phase: 'committed', activation_id: 'act-1' },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_COMMITTED_ARTIFACTS_MISSING);
  });

  it('journal committed 但在线内联仍在 → recovery（convergeable）', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        meta: fullTupleMeta(),
        header: { ledger_format_version: null },
        inline: { eventCount: 2, onlinePresent: true },
        journal: { phase: 'committed', activation_id: 'act-1' },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_COMMITTED_INLINE_STILL_ONLINE);
    expect(r.recovery_hint).toBe('convergeable');
  });

  it('P0-1：prepared journal 缺 activation_id → JOURNAL_IDENTITY_MISSING（rollbackable）', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ journal: { phase: 'prepared', activation_id: null } }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_IDENTITY_MISSING);
    expect(r.recovery_hint).toBe('rollbackable');
  });

  it('P0-1：committed journal 缺 activation_id → JOURNAL_IDENTITY_MISSING（unrecoverable）', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        meta: fullTupleMeta(),
        inline: { eventCount: 0, onlinePresent: false },
        journal: { phase: 'committed', activation_id: null },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_IDENTITY_MISSING);
    expect(r.recovery_hint).toBe('unrecoverable');
  });

  it('P0-1：committed journal.activation_id 与 meta 不一致 → META_JOURNAL_CONFLICT，细节只进 diagnostics', () => {
    const r = resolveLedgerMode(
      shadowEvidence({
        meta: fullTupleMeta(),
        header: { ledger_format_version: null },
        tripleHeader: { ledger_format_version: 2 },
        inline: { eventCount: 0, onlinePresent: false },
        journal: { phase: 'committed', activation_id: 'act-other' },
      }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes).toEqual([R.META_JOURNAL_CONFLICT]);
    expect(r.diagnostics.join('|')).toContain('activation_id_mismatch');
  });

  it('P0-1：Web 即使 journal 缺 activation_id，也只报平台禁入（平台门优先，不泄漏细节）', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ platform: 'web', journal: { phase: 'prepared', activation_id: null } }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.WEB_FORBIDS_TRIPLE_AUTHORITATIVE);
  });

  it('journal malformed → JOURNAL_UNREADABLE recovery', () => {
    const r = resolveLedgerMode(shadowEvidence({ journal: { phase: 'malformed' } }));
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);
    expect(r.recovery_hint).toBe('unrecoverable');
  });

  it('Web 出现 prepared journal 本身即非法 → recovery（平台不具备激活资格）', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ platform: 'web', journal: { phase: 'prepared' } }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.WEB_FORBIDS_TRIPLE_AUTHORITATIVE);
  });

  it('memory 出现 committed journal → recovery', () => {
    const r = resolveLedgerMode(
      shadowEvidence({ platform: 'memory', journal: { phase: 'committed' } }),
    );
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.MEMORY_FORBIDS_TRIPLE_AUTHORITATIVE);
  });
});

describe('D3a-3-0 纯函数纪律', () => {
  it('非法证据 fail-closed（ILLEGAL_EVIDENCE），不抛异常；动态细节只进 diagnostics', () => {
    const bad = baseEvidence({
      triples: { envelopeCount: -1, linkCount: 0, bodyCount: 0, stubCount: 0, closed: false, persisted: false, importStubOnly: false },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;
    const r = resolveLedgerMode(bad);
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes).toEqual([R.ILLEGAL_EVIDENCE]);
    expect(r.diagnostics.length).toBeGreaterThan(0);
    // diagnostics 不允许反向成为原因码
    expect(() => LedgerModeResolutionSchema.parse({ ...r, reason_codes: r.diagnostics })).toThrow();
    expect(r.recovery_hint).toBe('unrecoverable');
  });

  it('确定性：相同证据结果一致；且不修改被冻结的入参', () => {
    const ev = deepFreeze(shadowEvidence());
    const r1 = resolveLedgerMode(ev);
    const r2 = resolveLedgerMode(ev);
    expect(r1).toEqual(r2);
    LedgerModeResolutionSchema.parse(r1);
  });

  it('所有解析结果都满足 Resolution Schema（reason_codes 封闭枚举、diagnostics 为字符串数组）', () => {
    const samples: LedgerModeEvidence[] = [
      baseEvidence(),
      shadowEvidence(),
      shadowEvidence({ platform: 'web', meta: fullTupleMeta() }),
      shadowEvidence({ journal: { phase: 'prepared' } }),
      shadowEvidence({
        meta: fullTupleMeta(),
        header: { ledger_format_version: null },
        inline: { eventCount: 0, onlinePresent: false },
      }),
    ];
    for (const e of samples) LedgerModeResolutionSchema.parse(resolveLedgerMode(e));
  });

  it('isSteadyLedgerMode 只承认三种稳态', () => {
    expect(isSteadyLedgerMode('inline_only')).toBe(true);
    expect(isSteadyLedgerMode('inline_with_validated_shadow')).toBe(true);
    expect(isSteadyLedgerMode('triple_authoritative')).toBe(true);
    expect(isSteadyLedgerMode('activating')).toBe(false);
    expect(isSteadyLedgerMode('recovery_required')).toBe(false);
  });
});

describe('parseActivationJournalEvidence 严格信封（文件/Web 共用）', () => {
  const validData = { phase: 'prepared', activation_id: 'act-1' } as const;

  it('固定信封版本为 1，合法 file/web 信封分别解析成功', () => {
    expect(ACTIVATION_JOURNAL_ENVELOPE_VERSION).toBe(1);
    expect(parseActivationJournalEvidence({ version: 1, data: validData }, 'file'))
      .toEqual({ phase: 'prepared', activation_id: 'act-1' });
    expect(parseActivationJournalEvidence({ v: 1, data: { phase: 'committed', activation_id: 'act-2' } }, 'web'))
      .toEqual({ phase: 'committed', activation_id: 'act-2' });
  });

  it('file/web 包裹键不混用：file 不接受 {v:1}，web 不接受 {version:1}', () => {
    expect(parseActivationJournalEvidence({ v: 1, data: validData }, 'file').phase).toBe('malformed');
    expect(parseActivationJournalEvidence({ version: 1, data: validData }, 'web').phase).toBe('malformed');
  });

  it('无信封裸 data、错误版本、外层未知字段、内层未知字段全部 malformed', () => {
    const cases: unknown[] = [
      validData,
      { version: 2, data: validData },
      { v: 2, data: validData },
      { version: 1, data: validData, extra: 'x' },
      { v: 1, data: validData, extra: 'x' },
      { version: 1, data: { ...validData, sneaky: 1 } },
      { v: 1, data: { ...validData, sneaky: 1 } },
      null,
      'string',
      [],
    ];
    for (const c of cases) {
      expect(parseActivationJournalEvidence(c, 'file').phase).toBe('malformed');
      expect(parseActivationJournalEvidence(c, 'web').phase).toBe('malformed');
    }
  });

  it('非法 phase、缺失/空/非字符串 activation_id 全部 malformed', () => {
    const bad: unknown[] = [
      { version: 1, data: { phase: 'weird', activation_id: 'a' } },
      { version: 1, data: { phase: 'prepared' } },
      { version: 1, data: { phase: 'prepared', activation_id: '' } },
      { version: 1, data: { phase: 'prepared', activation_id: 3 } },
      { version: 1, data: { phase: 'malformed', activation_id: 'a' } },
    ];
    for (const c of bad) {
      expect(parseActivationJournalEvidence(c, 'file').phase).toBe('malformed');
    }
  });

  it('malformed 返回独立浅拷贝，冻结模板不被污染', () => {
    const m1 = parseActivationJournalEvidence(null, 'file');
    const m2 = parseActivationJournalEvidence('x', 'web');
    expect(m1).toEqual({ phase: 'malformed', activation_id: null });
    expect(m2).toEqual({ phase: 'malformed', activation_id: null });
    expect(m1).not.toBe(m2);
  });
});
