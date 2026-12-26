/**
 * D3b-6-5b 缓存定位符（prepare 期冻结）Schema 契约测试（零 IO）。
 *
 * 覆盖（设计 v0.3 §2 / §3）：
 *  - 五分支判别联合：view_cache 必须有 entries 且禁 epoch；四类 gap 必须无 entries/epoch；
 *  - 顶层恰含五类、无重复、固定 canonical 顺序（顺序从 ErasureClearedCacheKindEnum.options 派生）；
 *  - 部分清单 / 顺序错乱 / 重复 kind / 伪造 entries 全部 fail-closed；
 *  - 固定根相对名禁路径分隔与 `..`；before_sha256 须 Hex64；
 *  - 可信空集承诺（VIEW_CACHE_EMPTY_COMMITMENT）确定性；非空 entries 承诺随之改变；
 *  - canonical 顺序常量与 ErasureClearedCacheKindEnum 同源（不得有第二份字面量）。
 */
import { describe, it, expect } from 'vitest';
import {
  ViewCacheLocatorSchema,
  SessionProjectionGapSchema,
  DerivedIndexGapSchema,
  ExportCacheGapSchema,
  CoordinatorTempGapSchema,
  ErasureCacheLocatorSchema,
  ErasureCacheLocatorsSchema,
  CACHE_LOCATOR_DOMAIN,
  CACHE_LOCATOR_KIND_ORDER,
  CACHE_LOCATOR_GAP_KINDS,
  computeViewCacheBeforeCommitment,
  VIEW_CACHE_EMPTY_COMMITMENT,
  VIEW_CACHE_FILE_NAME,
  ErasureCacheTerminalSchema,
} from '../schema/erasure-closure';
import { ErasureClearedCacheKindEnum, CachesClearedResultSchema, cachesClearedResultForPlan, cacheClearedExpectedGap, Iso } from '../schema/erasure-journal';
import {
  CACHE_GAP_NOT_MATERIALIZED,
  CACHE_GAP_LEGACY_NO_LOCATOR,
  CACHE_GAP_NO_PROVIDER,
} from '../schema/erasure-closure';
import { ERASURE_MATRIX_VERSION } from '../schema/domain-erasure';

const HK = 'a'.repeat(64);
const HK2 = 'b'.repeat(64);

/** 完整五类清单（canonical 顺序） */
/** locator 侧四类 gap 的新形态（D3b-6-5b-2：not_materialized + 矩阵版本绑定） */
const GAP_LOCATOR = (kind: string) => ({
  kind: kind as any,
  evidence_gap: 'not_materialized' as const,
  matrix_version: ERASURE_MATRIX_VERSION,
});

function fullLocators(viewEntries = []) {
  return [
    {
      kind: 'view_cache' as const,
      entries: viewEntries,
      before_commitment: computeViewCacheBeforeCommitment(viewEntries),
    },
    GAP_LOCATOR('session_projection'),
    GAP_LOCATOR('derived_index'),
    GAP_LOCATOR('export_cache'),
    GAP_LOCATOR('coordinator_temp'),
  ];
}

describe('D3b-6-5b 缓存定位符 Schema（判别联合）', () => {
  it('view_cache：合法 entries + Hex64 承诺通过', () => {
    const r = ViewCacheLocatorSchema.parse({
      kind: 'view_cache',
      entries: [{ rel: 'view-cache.json', before_sha256: HK }],
      before_commitment: HK,
    });
    expect(r.entries).toHaveLength(1);
  });

  it('view_cache：空 entries 合法（可信空集）', () => {
    const r = ViewCacheLocatorSchema.parse({
      kind: 'view_cache', entries: [], before_commitment: VIEW_CACHE_EMPTY_COMMITMENT,
    });
    expect(r.entries).toHaveLength(0);
  });

  it('view_cache：缺 entries / 缺 before_commitment / 坏 Hex64 / 未知字段全部拒绝', () => {
    expect(() => ViewCacheLocatorSchema.parse({ kind: 'view_cache', before_commitment: HK })).toThrow();
    expect(() => ViewCacheLocatorSchema.parse({ kind: 'view_cache', entries: [] })).toThrow();
    expect(() => ViewCacheLocatorSchema.parse({
      kind: 'view_cache', entries: [], before_commitment: 'not-hex',
    })).toThrow();
    expect(() => ViewCacheLocatorSchema.parse({
      kind: 'view_cache', entries: [], before_commitment: HK, extra: 1,
    })).toThrow();
  });

  it('view_cache：禁携带 epoch（内存类专属字段）', () => {
    expect(() => ViewCacheLocatorSchema.parse({
      kind: 'view_cache', entries: [], before_commitment: HK, epoch: 1,
    })).toThrow();
  });

  it('view_cache：rel 禁路径分隔与 ..', () => {
    for (const bad of ['../x', 'a/b', 'a\\b', '..']) {
      expect(() => ViewCacheLocatorSchema.parse({
        kind: 'view_cache',
        entries: [{ rel: bad, before_sha256: HK }],
        before_commitment: HK,
      })).toThrow();
    }
  });

  it('hardening P0-1：错误 rel 名必须拒绝（只允许固定 view-cache.json）', () => {
    for (const bad of ['other.json', 'view-cache', 'view_cache.json', 'VIEW-CACHE.JSON']) {
      expect(() => ViewCacheLocatorSchema.parse({
        kind: 'view_cache',
        entries: [{ rel: bad, before_sha256: HK }],
        before_commitment: computeViewCacheBeforeCommitment([{ rel: bad, before_sha256: HK }]),
      })).toThrow();
    }
  });

  it('hardening P0-1：双 entry 必须拒绝（真实根只有一个文件）', () => {
    expect(() => ViewCacheLocatorSchema.parse({
      kind: 'view_cache',
      entries: [
        { rel: 'view-cache.json', before_sha256: HK },
        { rel: 'view-cache.json', before_sha256: HK2 },
      ],
      before_commitment: HK,
    })).toThrow();
  });

  it('hardening P0-1：commitment 必须由 entries 重算得出（伪造即拒）', () => {
    const entries = [{ rel: 'view-cache.json' as const, before_sha256: HK }];
    const real = computeViewCacheBeforeCommitment(entries);
    // 伪造：用另一个 64hex 冒充承诺
    const forged = 'f'.repeat(64);
    expect(forged).not.toBe(real);
    expect(() => ErasureCacheLocatorsSchema.parse([
      { kind: 'view_cache', entries, before_commitment: forged },
      GAP_LOCATOR('session_projection'),
      GAP_LOCATOR('derived_index'),
      GAP_LOCATOR('export_cache'),
      GAP_LOCATOR('coordinator_temp'),
    ])).toThrow();
    // 正确承诺通过
    expect(() => ErasureCacheLocatorsSchema.parse([
      { kind: 'view_cache', entries, before_commitment: real },
      GAP_LOCATOR('session_projection'),
      GAP_LOCATOR('derived_index'),
      GAP_LOCATOR('export_cache'),
      GAP_LOCATOR('coordinator_temp'),
    ])).not.toThrow();
    // 空集承诺也必须由 entries 重算
    expect(() => ErasureCacheLocatorsSchema.parse([
      { kind: 'view_cache', entries: [], before_commitment: HK },
      GAP_LOCATOR('session_projection'),
      GAP_LOCATOR('derived_index'),
      GAP_LOCATOR('export_cache'),
      GAP_LOCATOR('coordinator_temp'),
    ])).toThrow();
  });

  it('未实现四类：四个独立 literal 分支，各自禁携带 entries / epoch / before_commitment', () => {
    const branches = {
      session_projection: SessionProjectionGapSchema,
      derived_index: DerivedIndexGapSchema,
      export_cache: ExportCacheGapSchema,
      coordinator_temp: CoordinatorTempGapSchema,
    };
    for (const [kind, schema] of Object.entries(branches)) {
      const r = schema.parse({ kind, evidence_gap: 'not_materialized', matrix_version: ERASURE_MATRIX_VERSION });
      expect(r.kind).toBe(kind);
      expect(() => schema.parse({
        kind, evidence_gap: 'not_materialized', matrix_version: ERASURE_MATRIX_VERSION, entries: [],
      })).toThrow();
      expect(() => schema.parse({
        kind, evidence_gap: 'not_materialized', matrix_version: ERASURE_MATRIX_VERSION, epoch: 1,
      })).toThrow();
      expect(() => schema.parse({
        kind, evidence_gap: 'not_materialized', matrix_version: ERASURE_MATRIX_VERSION, before_commitment: HK,
      })).toThrow();
      // 每个分支的 kind 是 literal：喂别的 kind 必须拒绝
      const other = kind === 'derived_index' ? 'export_cache' : 'derived_index';
      expect(() => schema.parse({ kind: other, evidence_gap: 'not_materialized', matrix_version: ERASURE_MATRIX_VERSION })).toThrow();
      // 旧值 no_production_provider 不再是新计划的合法值（v0.2 §4.2）
      expect(() => schema.parse({
        kind, evidence_gap: 'no_production_provider', matrix_version: ERASURE_MATRIX_VERSION,
      })).toThrow();
      // 缺 matrix_version 必须拒绝（版本绑定是硬约束）
      expect(() => schema.parse({ kind, evidence_gap: 'not_materialized' })).toThrow();
      // 矩阵版本不一致必须拒绝
      expect(() => schema.parse({
        kind, evidence_gap: 'not_materialized', matrix_version: 'f'.repeat(64),
      })).toThrow();
    }
    expect(CACHE_LOCATOR_GAP_KINDS).toEqual([
      'session_projection', 'derived_index', 'export_cache', 'coordinator_temp',
    ]);
  });

  it('未实现四类：evidence_gap 必须为固定字面量 not_materialized', () => {
    expect(() => DerivedIndexGapSchema.parse({
      kind: 'derived_index', evidence_gap: 'not_a_real_gap', matrix_version: ERASURE_MATRIX_VERSION,
    })).toThrow();
  });

  it('判别联合恰为五个 literal 分支（view + 四类 gap）', () => {
    // discriminatedUnion 的 options 数量即分支数；必须是 5，不是 2
    const opts = (ErasureCacheLocatorSchema as unknown as {
      options: ReadonlyArray<{ shape: { kind: { value: string } } }>;
    }).options;
    expect(opts).toHaveLength(5);
    const literals = opts.map((o) => o.shape.kind.value).sort();
    expect(literals).toEqual([...CACHE_LOCATOR_KIND_ORDER].sort());
  });

  it('判别联合：view_cache 分支不得缺 entries；gap 分支不得带 view 字段', () => {
    expect(() => ErasureCacheLocatorSchema.parse({ kind: 'view_cache', before_commitment: HK })).toThrow();
    expect(() => ErasureCacheLocatorSchema.parse({
      kind: 'export_cache', evidence_gap: 'not_materialized',
      matrix_version: ERASURE_MATRIX_VERSION, entries: [],
    })).toThrow();
  });

  it('顶层：完整五类 + canonical 顺序通过', () => {
    const r = ErasureCacheLocatorsSchema.parse(fullLocators());
    expect(r).toHaveLength(5);
    expect(r.map((x) => x.kind)).toEqual([...ErasureClearedCacheKindEnum.options]);
  });

  it('顶层：恰含五类——少一类 / 多一类均拒绝', () => {
    const four = fullLocators().slice(0, 4);
    expect(() => ErasureCacheLocatorsSchema.parse(four)).toThrow();
    const six = fullLocators().concat([{ kind: 'view_cache', entries: [], before_commitment: VIEW_CACHE_EMPTY_COMMITMENT }]);
    expect(() => ErasureCacheLocatorsSchema.parse(six)).toThrow();
  });

  it('顶层：重复 kind 拒绝（顺序校验同时拦住重复）', () => {
    // 把第 2 位（derived_index）也改成 session_projection → 顺序校验必失败
    const dup = fullLocators();
    dup[2] = GAP_LOCATOR('session_projection');
    expect(() => ErasureCacheLocatorsSchema.parse(dup)).toThrow();
  });

  it('顶层：canonical 顺序错乱拒绝（前移/后移/互换）', () => {
    const swapped = fullLocators();
    const t = swapped[0];
    swapped[0] = swapped[1];
    swapped[1] = t;
    expect(() => ErasureCacheLocatorsSchema.parse(swapped)).toThrow();

    const reversed = fullLocators().reverse();
    expect(() => ErasureCacheLocatorsSchema.parse(reversed)).toThrow();
  });

  it('canonical 顺序与 ErasureClearedCacheKindEnum 同源（不得有第二份字面量）', () => {
    // 枚举值必须由 CACHE_LOCATOR_KIND_ORDER 派生（D3b-6-5b 裁决①）
    expect(ErasureClearedCacheKindEnum.options).toEqual([...CACHE_LOCATOR_KIND_ORDER]);
    expect(CACHE_LOCATOR_KIND_ORDER).toEqual([
      'view_cache', 'session_projection', 'derived_index', 'export_cache', 'coordinator_temp',
    ]);
    // 顶层 Schema 的期望顺序由该常量派生：改常量会同步改 Schema 要求
    expect(fullLocators().map((x) => x.kind)).toEqual([...CACHE_LOCATOR_KIND_ORDER]);
  });
});

describe('D3b-6-5b 缓存前像承诺（域标签 + canonical 输入）', () => {
  it('空态承诺确定性（同输入同输出）', () => {
    expect(VIEW_CACHE_EMPTY_COMMITMENT).toMatch(/^[0-9a-f]{64}$/);
    expect(computeViewCacheBeforeCommitment([])).toBe(VIEW_CACHE_EMPTY_COMMITMENT);
  });

  it('空集与单条目承诺必然不同（locator 改变 ⇒ 承诺改变）', () => {
    const one = computeViewCacheBeforeCommitment([{ rel: 'view-cache.json', before_sha256: HK }]);
    expect(one).not.toBe(VIEW_CACHE_EMPTY_COMMITMENT);
    expect(one).toMatch(/^[0-9a-f]{64}$/);
  });

  it('条目顺序不影响承诺（按 rel 排序后序列化）', () => {
    const a = computeViewCacheBeforeCommitment([
      { rel: 'a.json', before_sha256: HK },
      { rel: 'b.json', before_sha256: HK2 },
    ]);
    const b = computeViewCacheBeforeCommitment([
      { rel: 'b.json', before_sha256: HK2 },
      { rel: 'a.json', before_sha256: HK },
    ]);
    expect(a).toBe(b);
  });

  it('域标签独立（防跨用途承诺混淆）', () => {
    expect(CACHE_LOCATOR_DOMAIN).toBe('erasure-cache-locator/view-cache/v1');
  });

  it('固定根文件名：只有 view-cache.json 合法', () => {
    expect(VIEW_CACHE_FILE_NAME).toBe('view-cache.json');
  });
});

describe('D3b-6-5b hardening P0-2 收敛哨兵 cache_terminal（权威严格 Schema）', () => {
  /** 合法五类终态：view 携带终态承诺，四类 gap 为 null */
  function fullTerminal(): any[] {
    return [
      { kind: 'view_cache', after_commitment: VIEW_CACHE_EMPTY_COMMITMENT, evidence_gap: null },
      { kind: 'session_projection', evidence_gap: 'no_production_provider', after_commitment: null },
      { kind: 'derived_index', evidence_gap: 'no_production_provider', after_commitment: null },
      { kind: 'export_cache', evidence_gap: 'no_production_provider', after_commitment: null },
      { kind: 'coordinator_temp', evidence_gap: 'no_production_provider', after_commitment: null },
    ];
  }

  it('合法五类终态通过', () => {
    expect(ErasureCacheTerminalSchema.safeParse(fullTerminal()).success).toBe(true);
  });

  it('决定性反例：空数组 cache_terminal 必须被拒（不得绕过缓存重验）', () => {
    expect(ErasureCacheTerminalSchema.safeParse([]).success).toBe(false);
  });

  it('缺项 / 多项 / 未知 kind 一律拒绝', () => {
    expect(ErasureCacheTerminalSchema.safeParse(fullTerminal().slice(0, 4)).success).toBe(false);
    expect(ErasureCacheTerminalSchema.safeParse(
      [...fullTerminal(), { kind: 'coordinator_temp', evidence_gap: 'no_production_provider', after_commitment: null }],
    ).success).toBe(false);
    expect(ErasureCacheTerminalSchema.safeParse(
      [{ kind: 'unknown_kind', after_commitment: HK, evidence_gap: null }, ...fullTerminal().slice(1)],
    ).success).toBe(false);
  });

  it('顺序错乱必须被拒（固定 canonical 顺序）', () => {
    const t = fullTerminal();
    expect(ErasureCacheTerminalSchema.safeParse([t[1], t[0], t[2], t[3], t[4]]).success).toBe(false);
  });

  it('view_cache 必须携带 64hex 终态承诺', () => {
    for (const bad of [null, undefined, '', 'not-hex', HK.slice(0, 63), HK + 'a']) {
      const t = fullTerminal();
      t[0].after_commitment = bad;
      expect(ErasureCacheTerminalSchema.safeParse(t).success).toBe(false);
    }
  });

  it('gap 类不得伪造终态承诺', () => {
    for (const bad of [VIEW_CACHE_EMPTY_COMMITMENT, HK, '']) {
      const t = fullTerminal();
      t[1].after_commitment = bad;
      expect(ErasureCacheTerminalSchema.safeParse(t).success).toBe(false);
    }
  });

  it('gap 类缺 evidence_gap 或伪造 evidence_gap 必须被拒', () => {
    const t1 = fullTerminal();
    delete t1[1].evidence_gap;
    expect(ErasureCacheTerminalSchema.safeParse(t1).success).toBe(false);
    const t2 = fullTerminal();
    t2[1].evidence_gap = 'fake_gap';
    expect(ErasureCacheTerminalSchema.safeParse(t2).success).toBe(false);
  });

  it('未知字段一律拒绝（不得夹带额外声明）', () => {
    const t = fullTerminal();
    t[0].extra = 1;
    expect(ErasureCacheTerminalSchema.safeParse(t).success).toBe(false);
  });

  it('hardening P0-1：legacy-soft gap 枚举必须被 terminal Schema 承认（写得出→读得回）', () => {
    const legacy: any[] = [
      { kind: 'view_cache', evidence_gap: null, after_commitment: VIEW_CACHE_EMPTY_COMMITMENT },
      { kind: 'session_projection', evidence_gap: 'legacy_soft_no_prepare_locator', after_commitment: null },
      { kind: 'derived_index', evidence_gap: 'legacy_soft_no_prepare_locator', after_commitment: null },
      { kind: 'export_cache', evidence_gap: 'legacy_soft_no_prepare_locator', after_commitment: null },
      { kind: 'coordinator_temp', evidence_gap: 'legacy_soft_no_prepare_locator', after_commitment: null },
    ];
    expect(ErasureCacheTerminalSchema.safeParse(legacy).success).toBe(true);
  });

  it('hardening P0-1：伪造 gap 枚举仍须被拒', () => {
    const t = fullTerminal();
    t[1].evidence_gap = 'not_a_real_gap';
    expect(ErasureCacheTerminalSchema.safeParse(t).success).toBe(false);
  });

  it('hardening P0-3：真实类 terminal 承诺必须为固定字面量', () => {
    const t = fullTerminal();
    t[0].after_commitment = 'f'.repeat(64);
    expect(ErasureCacheTerminalSchema.safeParse(t).success).toBe(false);
  });
});

describe('D3b-6-5b hardening P0-3 阶段 5 真实类终态承诺（Schema 冻结）', () => {
  it('真实类 after_commitment 必须是固定空态承诺字面量', () => {
    const base = { changed: true, verified_empty: true as const };
    // 正确字面量通过
    expect(CachesClearedResultSchema.safeParse({
      completed_at: '2026-10-09T00:00:00.000Z',
      cleared: ['view_cache'],
      per_kind_evidence: {
        view_cache: { ...base, after_commitment: VIEW_CACHE_EMPTY_COMMITMENT },
        session_projection: { changed: false, evidence_gap: 'no_production_provider' },
        derived_index: { changed: false, evidence_gap: 'no_production_provider' },
        export_cache: { changed: false, evidence_gap: 'no_production_provider' },
        coordinator_temp: { changed: false, evidence_gap: 'no_production_provider' },
      },
    }).success).toBe(true);
  });

  it('决定性反例：真实类 after_commitment=null 必须被拒（半提交现场）', () => {
    const ev: any = {
      view_cache: { changed: true, verified_empty: true, after_commitment: null },
      session_projection: { changed: false, evidence_gap: 'no_production_provider' },
      derived_index: { changed: false, evidence_gap: 'no_production_provider' },
      export_cache: { changed: false, evidence_gap: 'no_production_provider' },
      coordinator_temp: { changed: false, evidence_gap: 'no_production_provider' },
    };
    expect(CachesClearedResultSchema.safeParse({
      completed_at: '2026-10-09T00:00:00.000Z',
      cleared: ['view_cache'],
      per_kind_evidence: ev,
    }).success).toBe(false);
  });

  it('决定性反例：真实类承诺为任意其他 64hex 必须被拒', () => {
    const ev: any = {
      view_cache: { changed: true, verified_empty: true, after_commitment: 'f'.repeat(64) },
      session_projection: { changed: false, evidence_gap: 'no_production_provider' },
      derived_index: { changed: false, evidence_gap: 'no_production_provider' },
      export_cache: { changed: false, evidence_gap: 'no_production_provider' },
      coordinator_temp: { changed: false, evidence_gap: 'no_production_provider' },
    };
    expect(CachesClearedResultSchema.safeParse({
      completed_at: '2026-10-09T00:00:00.000Z',
      cleared: ['view_cache'],
      per_kind_evidence: ev,
    }).success).toBe(false);
  });

  it('决定性反例：gap 类不得携带 verified_empty（legacy 不得升级为已核空）', () => {
    const ev: any = {
      view_cache: { changed: true, verified_empty: true, after_commitment: VIEW_CACHE_EMPTY_COMMITMENT },
      // 伪造：把无 provider 类写成已核空
      session_projection: { changed: true, verified_empty: true, after_commitment: VIEW_CACHE_EMPTY_COMMITMENT },
      derived_index: { changed: false, evidence_gap: 'no_production_provider' },
      export_cache: { changed: false, evidence_gap: 'no_production_provider' },
      coordinator_temp: { changed: false, evidence_gap: 'no_production_provider' },
    };
    // 该样本形状合法（都是真实类），但 cleared 必须与 verified 类集一致——
    // 若把 session_projection 写进 cleared 则键集对账拒绝
    expect(CachesClearedResultSchema.safeParse({
      completed_at: '2026-10-09T00:00:00.000Z',
      cleared: ['view_cache'],
      per_kind_evidence: ev,
    }).success).toBe(false);
  });

  it('P0-1：stage gap 与 terminal gap 同一封闭枚举（legacy gap 放行，伪造 gap 拒绝）', () => {
    const mk = (gap: string): any => ({
      completed_at: '2026-10-09T00:00:00.000Z',
      cleared: ['view_cache'],
      per_kind_evidence: {
        view_cache: { changed: true, verified_empty: true, after_commitment: VIEW_CACHE_EMPTY_COMMITMENT },
        session_projection: { changed: false, evidence_gap: gap },
        derived_index: { changed: false, evidence_gap: gap },
        export_cache: { changed: false, evidence_gap: gap },
        coordinator_temp: { changed: false, evidence_gap: gap },
      },
    });
    expect(CachesClearedResultSchema.safeParse(mk('legacy_soft_no_prepare_locator')).success).toBe(true);
    expect(CachesClearedResultSchema.safeParse(mk('no_production_provider')).success).toBe(true);
    expect(CachesClearedResultSchema.safeParse(mk('made_up_gap')).success).toBe(false);
  });
});

describe('D3b-6-5b hardening P1 权威 ISO 校验', () => {
  it('合法 ISO 通过', () => {
    expect(Iso.safeParse('2026-10-09T00:00:00.000Z').success).toBe(true);
    expect(Iso.safeParse('2026-10-09T00:00:00Z').success).toBe(true);
  });

  it('决定性反例：非法日历值必须被拒（手写正则挡不住）', () => {
    // 2026-99-99T99:99:99Z 通过常见手写正则，但不合法
    expect(Iso.safeParse('2026-99-99T99:99:99Z').success).toBe(false);
    expect(Iso.safeParse('2026-13-01T00:00:00Z').success).toBe(false);
    expect(Iso.safeParse('2026-02-30T00:00:00.000Z').success).toBe(false);
    expect(Iso.safeParse('2026-00-01T00:00:00.000Z').success).toBe(false);
  });

  it('空串 / 非 UTC / 非字符串一律拒绝', () => {
    expect(Iso.safeParse('').success).toBe(false);
    expect(Iso.safeParse('2026-10-09T00:00:00.000+08:00').success).toBe(false);
    expect(Iso.safeParse(0 as any).success).toBe(false);
  });
});

describe('D3b-6-5b hardening P0 类别绑定 + D3b-6-5b-2 三值计划变体绑定', () => {
  const T = '2026-10-09T00:00:00.000Z';
  // 三值变体（v0.2 §9.1）：新计划 / 字段缺席 legacy / 旧声明 legacy 窄兼容
  const NEW = cachesClearedResultForPlan({ variant: 'new' });
  const LEG = cachesClearedResultForPlan({ variant: 'legacy_absent' });
  const OLDGAP = cachesClearedResultForPlan({ variant: 'legacy_old_gap' });
  /** 新计划四类 gap：not_materialized（版本化非物化证明） */
  const GAP_NEW: any = {
    session_projection: { changed: false, evidence_gap: 'not_materialized' },
    derived_index: { changed: false, evidence_gap: 'not_materialized' },
    export_cache: { changed: false, evidence_gap: 'not_materialized' },
    coordinator_temp: { changed: false, evidence_gap: 'not_materialized' },
  };
  /** legacy 字段缺席四类 gap */
  const GAP_LEG: any = {
    session_projection: { changed: false, evidence_gap: 'legacy_soft_no_prepare_locator' },
    derived_index: { changed: false, evidence_gap: 'legacy_soft_no_prepare_locator' },
    export_cache: { changed: false, evidence_gap: 'legacy_soft_no_prepare_locator' },
    coordinator_temp: { changed: false, evidence_gap: 'legacy_soft_no_prepare_locator' },
  };
  /** legacy 旧声明四类 gap（D3b-6-5b 冻结期写出的值） */
  const GAP_OLD: any = {
    session_projection: { changed: false, evidence_gap: 'no_production_provider' },
    derived_index: { changed: false, evidence_gap: 'no_production_provider' },
    export_cache: { changed: false, evidence_gap: 'no_production_provider' },
    coordinator_temp: { changed: false, evidence_gap: 'no_production_provider' },
  };
  const VIEW_REAL = { changed: true, verified_empty: true, after_commitment: VIEW_CACHE_EMPTY_COMMITMENT };

  it('正例：新计划（四类 not_materialized + view 真实）通过', () => {
    expect(NEW.safeParse({
      completed_at: T, cleared: ['view_cache'],
      per_kind_evidence: { view_cache: VIEW_REAL, ...GAP_NEW },
    }).success).toBe(true);
  });

  it('正例：legacy-soft 字段缺席（四类 legacy gap + view 真实）通过', () => {
    expect(LEG.safeParse({
      completed_at: T, cleared: ['view_cache'],
      per_kind_evidence: { view_cache: VIEW_REAL, ...GAP_LEG },
    }).success).toBe(true);
  });

  it('正例：legacy 旧声明窄兼容（四类 no_production_provider + view 真实）通过', () => {
    expect(OLDGAP.safeParse({
      completed_at: T, cleared: ['view_cache'],
      per_kind_evidence: { view_cache: VIEW_REAL, ...GAP_OLD },
    }).success).toBe(true);
  });

  it('决定性反例：view_cache 伪装成 gap 必须被拒', () => {
    // 若被接受，终验会跳过唯一真实缓存副本并可能先签 completed
    const forged: any = {
      completed_at: T, cleared: [],
      per_kind_evidence: {
        view_cache: { changed: false, evidence_gap: 'not_materialized' },
        ...GAP_NEW,
      },
    };
    expect(NEW.safeParse(forged).success).toBe(false);
    expect(LEG.safeParse(forged).success).toBe(false);
    expect(OLDGAP.safeParse(forged).success).toBe(false);
  });

  it('决定性反例：新计划使用 legacy gap 必须被拒', () => {
    const forged: any = {
      completed_at: T, cleared: ['view_cache'],
      per_kind_evidence: { view_cache: VIEW_REAL, ...GAP_LEG },
    };
    expect(NEW.safeParse(forged).success).toBe(false);
  });

  it('决定性反例：legacy 字段缺席使用 not_materialized 必须被拒（不得冒充新计划）', () => {
    expect(LEG.safeParse({
      completed_at: T, cleared: ['view_cache'],
      per_kind_evidence: { view_cache: VIEW_REAL, ...GAP_NEW },
    }).success).toBe(false);
  });

  it('决定性反例：legacy 旧声明分支使用 not_materialized 必须被拒', () => {
    expect(OLDGAP.safeParse({
      completed_at: T, cleared: ['view_cache'],
      per_kind_evidence: { view_cache: VIEW_REAL, ...GAP_NEW },
    }).success).toBe(false);
  });

  it('决定性反例：新计划使用旧声明 gap 必须被拒（v0.2 §4.2：旧值不进新计划）', () => {
    expect(NEW.safeParse({
      completed_at: T, cleared: ['view_cache'],
      per_kind_evidence: { view_cache: VIEW_REAL, ...GAP_OLD },
    }).success).toBe(false);
  });

  it('决定性反例：gap 类伪装真实 verified_empty 必须被拒', () => {
    const forged: any = {
      completed_at: T, cleared: ['view_cache'],
      per_kind_evidence: {
        view_cache: VIEW_REAL,
        session_projection: { changed: true, verified_empty: true, after_commitment: VIEW_CACHE_EMPTY_COMMITMENT },
        derived_index: { changed: false, evidence_gap: 'not_materialized' },
        export_cache: { changed: false, evidence_gap: 'not_materialized' },
        coordinator_temp: { changed: false, evidence_gap: 'not_materialized' },
      },
    };
    expect(NEW.safeParse(forged).success).toBe(false);
  });

  it('类别绑定：键位即类别（错位/缺键/多键一律拒绝）', () => {
    const base: any = {
      completed_at: T, cleared: ['view_cache'],
      per_kind_evidence: { view_cache: VIEW_REAL, ...GAP_NEW },
    };
    // 缺一类
    const missing: any = JSON.parse(JSON.stringify(base));
    delete missing.per_kind_evidence.export_cache;
    expect(NEW.safeParse(missing).success).toBe(false);
    // 多一类
    const extra: any = JSON.parse(JSON.stringify(base));
    extra.per_kind_evidence.unknown_kind = { changed: false, evidence_gap: 'not_materialized' };
    expect(NEW.safeParse(extra).success).toBe(false);
    // 类别错位：view 键放真实、derived 键也放真实
    const swapped: any = JSON.parse(JSON.stringify(base));
    swapped.per_kind_evidence.derived_index = { changed: true, verified_empty: true, after_commitment: VIEW_CACHE_EMPTY_COMMITMENT };
    expect(NEW.safeParse(swapped).success).toBe(false);
  });

  it('cleared 必须恰为唯一真实类 view_cache', () => {
    expect(NEW.safeParse({
      completed_at: T, cleared: [],
      per_kind_evidence: { view_cache: VIEW_REAL, ...GAP_NEW },
    }).success).toBe(false);
    expect(NEW.safeParse({
      completed_at: T, cleared: ['view_cache', 'derived_index'],
      per_kind_evidence: { view_cache: VIEW_REAL, ...GAP_NEW },
    }).success).toBe(false);
  });

  it('决定性反例：三个变体入口缺整个 per_kind_evidence 都必须被拒', () => {
    expect(NEW.safeParse({ completed_at: T, cleared: [] }).success).toBe(false);
    expect(LEG.safeParse({ completed_at: T, cleared: [] }).success).toBe(false);
    expect(OLDGAP.safeParse({ completed_at: T, cleared: [] }).success).toBe(false);
  });

  it('base Schema 仍可解析历史结果（兼容旧 PlanBody），但不得用作封位/终验门槛', () => {
    // 历史现场可能没有 evidence，base 须放行（否则旧 PlanBody 无法解析）
    expect(CachesClearedResultSchema.safeParse({ completed_at: T, cleared: [] }).success).toBe(true);
    // 但三个变体入口都必须拒绝——封位与终验一律走变体入口
    expect(NEW.safeParse({ completed_at: T, cleared: [] }).success).toBe(false);
    expect(LEG.safeParse({ completed_at: T, cleared: [] }).success).toBe(false);
    expect(OLDGAP.safeParse({ completed_at: T, cleared: [] }).success).toBe(false);
  });

  it('变体 → gap 期望值映射是单一映射（不得在两处各写判断）', () => {
    expect(cacheClearedExpectedGap('new')).toBe(CACHE_GAP_NOT_MATERIALIZED);
    expect(cacheClearedExpectedGap('legacy_absent')).toBe(CACHE_GAP_LEGACY_NO_LOCATOR);
    expect(cacheClearedExpectedGap('legacy_old_gap')).toBe(CACHE_GAP_NO_PROVIDER);
  });
});
