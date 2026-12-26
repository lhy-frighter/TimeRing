/**
 * D3b-6-0 hard_delete 能力报告纯函数层契约测试（零 IO）。
 *
 * 覆盖（设计 v0.1 §1.3 / §2 / §5 D3b-6-0）：
 *  - 单组报告严格 Schema：未知字段/非布尔/坏证据码/未知组名全部拒绝；
 *  - 十三组完备性：缺组、重复组、未知组、缺 adapter 冒充为空全部 fail-closed；
 *  - 五项自洽：宣称 adapters_complete 但有缺失项、或五项全真但挂缺失码 → 拒绝；
 *  - 空组必须由真实扫描器证明为空（plan_bound 的语义：数组空=已证明为空，字段缺失=未绑定）；
 *  - 外部残留：矩阵版本漂移拒绝；空枚举=静态证明无写入点；非空=不阻断但 availableGroups 不含；
 *  - 当前平台报告恰好缺 workspace_content 与 erasure_maintenance（可枚举事实，不是"为空"）；
 *  - HARD_DELETE_REQUIRED_GROUPS 与报告构造表同源同序（不得复制第二份清单）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  HardDeleteGroupCapabilitySchema,
  HardDeleteCapabilityReportSchema,
  HardDeleteGroupEvidenceCodeEnum,
  ExternalResidueDeclarationSchema,
  EXTERNAL_RESIDUE_MATRIX_VERSION,
  buildHardDeleteAvailableGroups,
  collectHardDeleteCapabilityGaps,
  HARD_DELETE_GROUP_PLAN_FIELDS,
  isGroupPlanBound,
  HARD_DELETE_GROUP_BASELINE,
  baselineEvidenceCode,
  HARD_DELETE_GROUP_CHECK_STAGE,
  HARD_DELETE_LOCAL_SCHEMA_ALLOWLIST,
  HARD_DELETE_FORBIDDEN_LOCAL_SCHEMAS,
  buildPlatformHardDeleteReport,
  buildPlatformExternalResidueDeclaration,
  PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS,
  HARD_DELETE_REPORT_GROUP_ORDER,
  // D3b-6-5c：非副本组立法
  HARD_DELETE_NON_COPY_GROUPS,
  isHardDeleteNonCopyGroup,
  isNonCopyGroupAvailable,
  // D3b-6-5b-2：逐类义务判定（registry 相关符号从 erasure-closure 导入）
  summarizeCacheGroupDuty,
  evaluateCacheKindDuty,
  HARD_DELETE_COVERAGE_COMPLETE_CODES,
  type HardDeleteCapabilityReport,
  type HardDeleteGroupCapability,
  type HardDeleteGroupEvidenceCode,
  type HardDeleteGroupBaseline,
} from '../schema/erasure-hard-delete-capability';
import {
  HARD_DELETE_REQUIRED_GROUPS,
  WORKSPACE_CONTENT_KINDS,
  validateHardDeleteGroupCoverage,
  ErasureWorkspaceLocatorsSchema,
  computeWorkspaceBeforeCommitment,
  CACHE_LOCATOR_KIND_ORDER,
  // D3b-6-5b-2：版本化 provider registry（权威定义在 erasure-closure）
  assertCacheProviderRegistryIntegrity,
  CACHE_PROVIDER_REGISTRY,
  CACHE_MATERIALIZED_KINDS,
  CACHE_NOT_MATERIALIZED_KINDS,
  cacheProviderStatus,
  isCacheMaterialized,
  isCacheNotMaterialized,
  CacheProviderRegistrySchema,
  CacheProviderEntrySchema,
  CACHE_MATERIALIZATION_STATUS,
} from '../schema/erasure-closure';
import * as erasureClosureModule from '../schema/erasure-closure';
import { ERASURE_MATRIX_VERSION } from '../schema/domain-erasure';
import { StorageError } from '../storage/errors';

const REQUIRED = HARD_DELETE_REQUIRED_GROUPS;
const V = EXTERNAL_RESIDUE_MATRIX_VERSION;

function groupEntry(group: string, over: Partial<{
  scanner_present: boolean;
  executor_present: boolean;
  verifier_present: boolean;
  plan_bound: boolean;
  evidence_code: HardDeleteGroupEvidenceCode;
}> = {}): HardDeleteGroupCapability {
  const complete = over.scanner_present !== false && over.executor_present !== false
    && over.verifier_present !== false && over.plan_bound !== false;
  return {
    group,
    scanner_present: over.scanner_present !== undefined ? over.scanner_present : true,
    executor_present: over.executor_present !== undefined ? over.executor_present : true,
    verifier_present: over.verifier_present !== undefined ? over.verifier_present : true,
    plan_bound: over.plan_bound !== undefined ? over.plan_bound : true,
    evidence_code: over.evidence_code ?? (complete ? 'adapters_complete' : 'scanner_missing'),
  };
}

/** 全 13 组可用报告（`over` 可把指定组降级为缺项，或用函数逐组改写）
 *
 * D3b-6-5c：非副本组 `erasure_maintenance` **不走"四项全真 + adapters_complete"
 * 默认形态**——三项 false 是该组语义事实，挂 adapters_complete 即伪造（收紧后
 * fail-closed）。该组默认形态 = 三项 false + plan_bound 真 + 专属码（判据成立）。
 *
 * D3b-6-5b-2：副本组默认仍为四项全真 + adapters_complete；缓存组的混合态需用
 * 函数覆盖显式构造（其字面布尔为 false/false/false + plan_bound 真，
 * 证据码为 mixed_materialized_and_not_materialized）。 */
function fullReport(
  over?: Record<string, HardDeleteGroupEvidenceCode>
    | ((g: HardDeleteGroupCapability) => HardDeleteGroupCapability),
): HardDeleteCapabilityReport {
  const overrideFn = typeof over === 'function' ? over : null;
  const downgrade = (typeof over === 'function' ? {} : over) || {};
  return {
    groups: REQUIRED.map((g) => {
      let entry: HardDeleteGroupCapability;
      if (isHardDeleteNonCopyGroup(g)) {
        entry = downgrade[g] === 'not_implemented'
          ? groupEntry(g, {
            scanner_present: false, executor_present: false, verifier_present: false,
            plan_bound: false, evidence_code: 'not_implemented',
          })
          : {
            group: g,
            scanner_present: false, executor_present: false, verifier_present: false,
            plan_bound: true, evidence_code: 'non_copy_group_bound',
          } as HardDeleteGroupCapability;
      } else {
        const code = downgrade[g];
        entry = code
          ? groupEntry(g, {
            scanner_present: code === 'scanner_missing' ? false : true,
            executor_present: code === 'executor_missing' ? false : true,
            verifier_present: code === 'verifier_missing' ? false : true,
            plan_bound: code === 'plan_binding_missing' ? false : true,
            evidence_code: code,
          })
          : groupEntry(g);
      }
      return overrideFn ? overrideFn(entry) : entry;
    }),
  };
}

const DECL = { connector_write_points: [] as string[], coverage_matrix_version: V };

function expectGroupUnavailable(fn: () => unknown, part?: RegExp | string): StorageError {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(StorageError);
  const err = caught as StorageError;
  expect(err.code).toBe('ERR_ERASURE_GROUP_UNAVAILABLE');
  if (part !== undefined) expect(err.message).toMatch(part);
  return err;
}

describe('D3b-6-0 单组报告严格 Schema', () => {
  it('合法单组五项全真 + adapters_complete 通过', () => {
    const r = HardDeleteGroupCapabilitySchema.safeParse(groupEntry('quarantine'));
    expect(r.success).toBe(true);
  });

  it('未知字段（strict）拒绝', () => {
    const r = HardDeleteGroupCapabilitySchema.safeParse({
      ...groupEntry('quarantine'),
      quarantine_id: 'x', // 目标身份绝不得进报告
    });
    expect(r.success).toBe(false);
  });

  it('非布尔字段拒绝（不得用字符串 "true" 冒充）', () => {
    const r = HardDeleteGroupCapabilitySchema.safeParse({
      ...groupEntry('quarantine'),
      scanner_present: 'yes',
    });
    expect(r.success).toBe(false);
  });

  it('坏证据码拒绝', () => {
    const r = HardDeleteGroupCapabilitySchema.safeParse({
      ...groupEntry('quarantine'),
      evidence_code: 'probably_fine',
    });
    expect(r.success).toBe(false);
  });

  it('空组名/超长组名拒绝', () => {
    expect(HardDeleteGroupCapabilitySchema.safeParse(groupEntry('')).success).toBe(false);
    expect(HardDeleteGroupCapabilitySchema.safeParse(groupEntry('g'.repeat(65))).success).toBe(false);
  });

  it('证据码枚举恰好八项且封闭（D3b-6-5b-2 增 mixed_materialized_and_not_materialized）', () => {
    expect([...HardDeleteGroupEvidenceCodeEnum.options].sort()).toEqual([
      'adapters_complete',
      'executor_missing',
      'mixed_materialized_and_not_materialized',
      'non_copy_group_bound',
      'not_implemented',
      'plan_binding_missing',
      'scanner_missing',
      'verifier_missing',
    ]);
  });
});

describe('D3b-6-0 十三组完备性硬门', () => {
  it('必续组清单与 kernel 权威表同源同序（不得复制第二份）', () => {
    expect(HARD_DELETE_REPORT_GROUP_ORDER).toEqual([...REQUIRED]);
  });

  it('13 组齐全且五项全真 → availableGroups 恰为全集', () => {
    const out = buildHardDeleteAvailableGroups({
      report: fullReport(), coverageMatrixVersion: V, externalResidue: DECL,
    });
    expect(out.availableGroups.size).toBe(REQUIRED.length);
    for (const g of REQUIRED) expect(out.availableGroups.has(g)).toBe(true);
    expect(out.externalResidueProvenAbsent).toBe(true);
    // 返回形状里不再有 unavailable：门已在函数内 fail-closed
    expect(Object.keys(out).sort()).toEqual(['availableGroups', 'externalResidueProvenAbsent']);
  });

  it('缺一组（12 组）→ 拒绝，且错误点名缺组', () => {
    // 复用 fullReport 后剔除末组，避免把非副本组伪造成四项全真（收紧后先被拒）
    const report: HardDeleteCapabilityReport = {
      groups: fullReport().groups.filter((g) => g.group !== REQUIRED[12]),
    };
    expectGroupUnavailable(
      () => buildHardDeleteAvailableGroups({ report, coverageMatrixVersion: V, externalResidue: DECL }),
      new RegExp(REQUIRED[12]),
    );
  });

  it('重复组 → 拒绝（不得用重复条目凑数）', () => {
    const report: HardDeleteCapabilityReport = {
      groups: [...fullReport().groups, groupEntry(REQUIRED[0])],
    };
    expectGroupUnavailable(
      () => buildHardDeleteAvailableGroups({ report, coverageMatrixVersion: V, externalResidue: DECL }),
      /重复组/,
    );
  });

  it('未知组（不在 13 组内）→ 拒绝', () => {
    const report: HardDeleteCapabilityReport = {
      groups: [...fullReport().groups, groupEntry('mystery_group')],
    };
    expectGroupUnavailable(
      () => buildHardDeleteAvailableGroups({ report, coverageMatrixVersion: V, externalResidue: DECL }),
      /未知组/,
    );
  });

  it('"外部残留"被当作可删除组混入 → 拒绝（它不是能力组）', () => {
    const report: HardDeleteCapabilityReport = {
      groups: [...fullReport().groups, groupEntry('external_residue')],
    };
    expectGroupUnavailable(
      () => buildHardDeleteAvailableGroups({ report, coverageMatrixVersion: V, externalResidue: DECL }),
      /未知组/,
    );
  });

  it('仅缺 adapter 冒充"该组已为空"（plan_bound=false）→ 拒绝并点名该组', () => {
    const err = expectGroupUnavailable(() => buildHardDeleteAvailableGroups({
      report: fullReport({ backup_and_recovery: 'plan_binding_missing' }),
      coverageMatrixVersion: V,
      externalResidue: DECL,
    }));
    expect(err.message).toContain('backup_and_recovery=plan_binding_missing');
  });

  it('齐全报告通过 kernel validateHardDeleteGroupCoverage（与既有 13 组硬门一致）', () => {
    const out = buildHardDeleteAvailableGroups({
      report: fullReport(), coverageMatrixVersion: V, externalResidue: DECL,
    });
    expect(() => validateHardDeleteGroupCoverage({
      hardDelete: true, availableGroups: out.availableGroups,
    })).not.toThrow();
  });

  it('平台报告的布尔逐字来自逐组显式基线（P0-2 closeout-2：不推导）', () => {
    const platform = buildPlatformHardDeleteReport();
    for (const g of platform.groups) {
      const b = HARD_DELETE_GROUP_BASELINE[g.group];
      expect(b).toBeDefined();
      expect(g.scanner_present).toBe(b.scanner_present);
      expect(g.executor_present).toBe(b.executor_present);
      expect(g.verifier_present).toBe(b.verifier_present);
      expect(g.plan_bound).toBe(b.plan_bound);
      // evidence_code 防漂移（v0.2 §3.2）：非缓存组由 baselineEvidenceCode 归并；
      // 缓存组由**逐类义务判定 + registry** 真实推导（registry 是权威）。
      // buildPlatformHardDeleteReport 内部已做一致性校验（推导码 ≠ baseline 码即抛错），
      // 此处复验该不变量。
      const expectedCode = g.group === 'derived_index_and_cache'
        ? summarizeCacheGroupDuty(CACHE_LOCATOR_KIND_ORDER).evidence_code
        : baselineEvidenceCode(b, g.group);
      expect(g.evidence_code).toBe(expectedCode);
      expect(g.evidence_code).toBe(b.evidence_code);
    }
  });

  it('备份组基线锁定：scanner 真、executor 假、verifier 假、plan_bound 真', () => {
    // 生产 runtime 已注入 listActiveBackups（scanner 在场），但 coordinator 未收到
    // backupService/deletionRunner（executor 假），活体终验也不成立（verifier 假）。
    const b = HARD_DELETE_GROUP_BASELINE.backup_and_recovery;
    expect(b.scanner_present).toBe(true);
    expect(b.executor_present).toBe(false);
    expect(b.verifier_present).toBe(false);
    expect(b.plan_bound).toBe(true);
    const report = buildPlatformHardDeleteReport().groups.find((g) => g.group === 'backup_and_recovery');
    expect(report && report.scanner_present).toBe(true);
    expect(report && report.executor_present).toBe(false);
    expect(report && report.verifier_present).toBe(false);
    expect(report && report.plan_bound).toBe(true);
  });

  it('单一 evidence_code 只能归并、不能反向推导布尔（一组可同时缺多项）', () => {
    // 备份组同时缺 executor+verifier；按"最严重优先"归并出 verifier_missing
    // （缺项全貌仍由四项布尔承载，不丢信息）
    expect(baselineEvidenceCode(HARD_DELETE_GROUP_BASELINE.backup_and_recovery))
      .toBe('verifier_missing');
    expect(HARD_DELETE_GROUP_BASELINE.backup_and_recovery.executor_present).toBe(false);
    expect(HARD_DELETE_GROUP_BASELINE.backup_and_recovery.verifier_present).toBe(false);
    // 归并是单向的：从 verifier_missing 反推会得到"只缺 verifier"，丢失 executor 缺失
    const onlyVerifier = baselineEvidenceCode({
      scanner_present: true, executor_present: true, verifier_present: false,
      plan_bound: true, evidence_code: 'verifier_missing',
    });
    expect(onlyVerifier).toBe('verifier_missing');
    // 四项全真才归并出 adapters_complete（即使传入的 evidence_code 是错的）
    expect(baselineEvidenceCode({
      scanner_present: true, executor_present: true, verifier_present: true, plan_bound: true,
      evidence_code: 'executor_missing',
    })).toBe('adapters_complete');
  });

  it('not_implemented 组的 plan_bound 与 isGroupPlanBound 实际结果一致（closeout-2 #6）', () => {
    const plan = { execution_plan_commitment: 'c'.repeat(64), target_groups: [] };
    // workspace_content：D3b-6-5 起有独立定位符。无 `workspace_locator` 时谓词 false；
    // 基线 plan_bound 为 true（有定位符即真）——不变量是"基线不得比谓词更宽松"，
    // 故此处须分别验证两个方向：谓词在定位符**缺席**时不得为真（不得凭空绑定）。
    expect(isGroupPlanBound('workspace_content', plan)).toBe(false);
    // erasure_maintenance：谓词在承诺在场时为 true ⇒ 基线 plan_bound 必须 true
    expect(isGroupPlanBound('erasure_maintenance', plan)).toBe(true);
    expect(HARD_DELETE_GROUP_BASELINE.erasure_maintenance.plan_bound).toBe(true);
    // 承诺缺失时两者同为 false（不变量：基线不得比谓词更宽松）
    expect(isGroupPlanBound('erasure_maintenance', {})).toBe(false);
  });

  it('缺组清单按组性质分流（非副本组结构性判据 / 副本组覆盖完成码）', () => {
    // v0.2 §9.2：副本组按**覆盖完成的证据码**判定，不是四项布尔全真——
    // 混合态（缓存组）布尔为 false 但覆盖完成，用布尔会把已立法的合法态误判为缺组。
    expect(PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS).toEqual(
      [...REQUIRED].filter((g) => {
        const b = HARD_DELETE_GROUP_BASELINE[g];
        if (isHardDeleteNonCopyGroup(g)) {
          return !isNonCopyGroupAvailable({ group: g, plan_bound: b.plan_bound });
        }
        const code = baselineEvidenceCode(b, g);
        return HARD_DELETE_COVERAGE_COMPLETE_CODES.indexOf(code) < 0;
      }),
    );
    expect(PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS).toContain('backup_and_recovery');
    // D3b-6-5c：erasure_maintenance 是非副本组，判据成立 ⇒ 不得出现在缺组清单里
    expect(PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS).not.toContain('erasure_maintenance');
    // D3b-6-5b-2：缓存组混合态覆盖完成 ⇒ 亦不得出现在缺组清单里
    expect(PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS).not.toContain('derived_index_and_cache');
  });

  it('诊断函数对形状非法的报告返回"全缺"而不是抛错', () => {
    const gaps = collectHardDeleteCapabilityGaps(
      { groups: [{ group: 'x' }] } as unknown as HardDeleteCapabilityReport,
    );
    expect(gaps.missingGroups).toEqual([...REQUIRED]);
    expect(gaps.availableGroups).toEqual([]);
  });
});

describe('D3b-6-0 五项自洽门', () => {
  it('五项全真但证据码挂 scanner_missing → 拒绝（自相矛盾）', () => {
    expectGroupUnavailable(() => buildHardDeleteAvailableGroups({
      report: {
        groups: REQUIRED.map((g) => (g === REQUIRED[0]
          ? groupEntry(g, { evidence_code: 'scanner_missing' })
          : groupEntry(g))),
      },
      coverageMatrixVersion: V,
      externalResidue: DECL,
    }), /自相矛盾/);
  });

  it('有缺失项但证据码写 adapters_complete → 拒绝（自相矛盾）', () => {
    expectGroupUnavailable(() => buildHardDeleteAvailableGroups({
      report: {
        groups: REQUIRED.map((g) => (g === REQUIRED[1]
          // 布尔缺项却宣称 adapters_complete：helper 会按布尔重算码，故此处显式钉住
          ? { ...groupEntry(g, { verifier_present: false }), evidence_code: 'adapters_complete' }
          : groupEntry(g))),
      },
      coverageMatrixVersion: V,
      externalResidue: DECL,
    }), /自相矛盾/);
  });
});

describe('D3b-6-0 报告形状严格门', () => {
  it('报告非对象 / 含未知字段 → 拒绝', () => {
    expectGroupUnavailable(() => buildHardDeleteAvailableGroups({
      report: { groups: fullReport().groups, extra: 1 } as unknown as HardDeleteCapabilityReport,
      coverageMatrixVersion: V,
      externalResidue: DECL,
    }), /形状非法/);
  });

  it('整份报告 Schema 对缺组/重复本身不判（完备性归 buildHardDeleteAvailableGroups）', () => {
    // Schema 只管形状：两组同名仍形状合法，是完备性门拒绝它
    const parsed = HardDeleteCapabilityReportSchema.safeParse({
      groups: [groupEntry('quarantine'), groupEntry('quarantine')],
    });
    expect(parsed.success).toBe(true);
    expectGroupUnavailable(() => buildHardDeleteAvailableGroups({
      report: parsed.data as HardDeleteCapabilityReport,
      coverageMatrixVersion: V,
      externalResidue: DECL,
    }));
  });
});

describe('D3b-6-0 外部残留静态声明（Q4 裁决）', () => {
  it('声明缺失/非法 → 拒绝（不得以未提供当作无残留）', () => {
    expectGroupUnavailable(() => buildHardDeleteAvailableGroups({
      report: fullReport(), coverageMatrixVersion: V, externalResidue: null,
    }), /外部残留声明缺失或非法/);
  });

  it('矩阵版本漂移 → 拒绝（防新增连接器绕过矩阵提升）', () => {
    expectGroupUnavailable(() => buildHardDeleteAvailableGroups({
      report: fullReport(),
      coverageMatrixVersion: 'gp-erasure-coverage-v2',
      externalResidue: { connector_write_points: [], coverage_matrix_version: V },
    }), /矩阵版本与本次请求不一致/);
  });

  it('空枚举 = 静态证明无写入点 → provenAbsent=true', () => {
    const out = buildHardDeleteAvailableGroups({
      report: fullReport(), coverageMatrixVersion: V, externalResidue: DECL,
    });
    expect(out.externalResidueProvenAbsent).toBe(true);
  });

  it('非空枚举 → 拒绝（v1 断言"无外部持久化写入点"，P0-3 修订）', () => {
    const err = expectGroupUnavailable(() => buildHardDeleteAvailableGroups({
      report: fullReport(),
      coverageMatrixVersion: V,
      externalResidue: {
        connector_write_points: ['connector:cloud-sync'], // 稳定标识，非目标身份
        coverage_matrix_version: V,
      },
    }), /生产无外部持久化写入点/);
    // 新增连接器必须先提升矩阵并纳入强制组，不得在 v1 下继续放行
    expect(err.message).toContain('须先提升覆盖矩阵版本');
  });

  it('非空枚举即使报告 13 组全齐也拒绝（新增连接器不能绕过矩阵提升）', () => {
    // 先证明同样报告在空枚举下是通过的（对照组），非空则必须拒绝
    expect(() => buildHardDeleteAvailableGroups({
      report: fullReport(), coverageMatrixVersion: V, externalResidue: DECL,
    })).not.toThrow();
    expectGroupUnavailable(() => buildHardDeleteAvailableGroups({
      report: fullReport(),
      coverageMatrixVersion: V,
      externalResidue: { connector_write_points: ['c1'], coverage_matrix_version: V },
    }), /生产无外部持久化写入点/);
  });

  it('声明含未知字段 → 严格拒绝', () => {
    expect(ExternalResidueDeclarationSchema.safeParse({
      ...DECL, note: 'extra',
    }).success).toBe(false);
  });

  it('连接器写入点条目超长 → 拒绝', () => {
    expect(ExternalResidueDeclarationSchema.safeParse({
      connector_write_points: ['x'.repeat(129)], coverage_matrix_version: V,
    }).success).toBe(false);
  });
});

describe('D3b-6-0 定位符严格解析（closeout-2 伪造反例）', () => {
  const authEntry = (over: Record<string, unknown> = {}) => ({
    group: 'authoritative_business_content', kinds: ['growth_object'],
    object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
    draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
    ...over,
  });
  const COMMIT = 'c'.repeat(64);
  const HK = 'a'.repeat(64);

  it('proposal_ids="forged" 不绑定 candidate_domain', () => {
    expect(isGroupPlanBound('candidate_domain', {
      target_groups: [authEntry({ proposal_ids: 'forged' })], business_plan_commitment: COMMIT,
    })).toBe(false);
  });

  it('command_keys=7 不绑定 idempotency', () => {
    expect(isGroupPlanBound('idempotency_and_execution_ledger', {
      target_groups: [authEntry({ command_keys: 7 })], business_plan_commitment: COMMIT,
    })).toBe(false);
  });

  it('reminder_keys={} 不绑定 workspace_derived', () => {
    expect(isGroupPlanBound('workspace_derived', {
      target_groups: [authEntry({ reminder_keys: {} })], business_plan_commitment: COMMIT,
    })).toBe(false);
  });

  it('proposal_ids 含非 UUID 元素 → 不绑定（逐元素严格）', () => {
    expect(isGroupPlanBound('candidate_domain', {
      target_groups: [authEntry({ proposal_ids: ['not-a-uuid'] })], business_plan_commitment: COMMIT,
    })).toBe(false);
    // 合法 UUID 数组才绑
    expect(isGroupPlanBound('candidate_domain', {
      target_groups: [authEntry({ proposal_ids: ['11111111-1111-4111-8111-111111111111'] })],
      business_plan_commitment: COMMIT,
    })).toBe(true);
  });

  it('target_groups 条目含未知字段 → 严格拒绝（与 PlanBody .strict() 同口径）', () => {
    expect(isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry({ sneaky: 'x' })], business_plan_commitment: COMMIT,
    })).toBe(false);
  });

  it('archive_plan=[] 对 hard_delete 未绑定（空≠已绑定）', () => {
    expect(isGroupPlanBound('activation_archive', { archive_plan: [] })).toBe(false);
  });

  it('archive_plan 合法值必须双 purpose、双 revoke_whole', () => {
    const entry = (purpose: string) => ({
      purpose, action: 'revoke_whole', removed_event_ids: [], removed_provenance_refs: 0,
      old_key_id: 'k', old_ciphertext_sha256: HK,
    });
    const ok = [entry('gp-legacy-inline-archive'), entry('gp-migration-provenance')];
    expect(isGroupPlanBound('activation_archive', { archive_plan: ok })).toBe(true);
    // 单个 action=reseed_filtered → hard_delete 下不得绑定
    expect(isGroupPlanBound('activation_archive', {
      archive_plan: [entry('gp-legacy-inline-archive'), {
        purpose: 'gp-migration-provenance', action: 'reseed_filtered',
        removed_event_ids: [], removed_provenance_refs: 0, old_key_id: 'k',
        old_ciphertext_sha256: HK,
      }],
    })).toBe(false);
    // action='none' → hard_delete 下同样不得绑定
    expect(isGroupPlanBound('activation_archive', {
      archive_plan: [entry('gp-legacy-inline-archive'), {
        purpose: 'gp-migration-provenance', action: 'none', removed_event_ids: [],
        removed_provenance_refs: 0, old_key_id: 'k', old_ciphertext_sha256: HK,
      }],
    })).toBe(false);
    // 单 purpose → 不绑定
    expect(isGroupPlanBound('activation_archive', {
      archive_plan: [entry('gp-legacy-inline-archive')],
    })).toBe(false);
  });

  it('quarantine 伪造形状不绑定（locators="x"、records_commitment=0）', () => {
    expect(isGroupPlanBound('quarantine', {
      quarantine_plan: { locators: 'x', records_commitment: 0 },
    })).toBe(false);
  });

  it('quarantine 必须核完整严格计划（双承诺 + 前后像 + disposition）', () => {
    const HK = 'a'.repeat(64);
    const full = {
      group_present: true,
      quarantine_before_file_sha256: 'a'.repeat(64),
      record_total: 1,
      record_count_after: 0,
      records_commitment: HK,
      expected_after_records_commitment: 'd'.repeat(64),
      locators: [{
        kind: 'quarantine_record', ref: 'r1', disposition: 'delete_whole',
      }],
      whole_delete: true,
      absence_marker: 'b'.repeat(64),
    };
    expect(isGroupPlanBound('quarantine', { quarantine_plan: full })).toBe(true);
    // 缺 expected_after_records_commitment → 不绑定
    const noAfter = Object.fromEntries(
      Object.entries(full).filter(([k]) => k !== 'expected_after_records_commitment'),
    );
    expect(isGroupPlanBound('quarantine', { quarantine_plan: noAfter })).toBe(false);
    // locator disposition 非法 → 不绑定
    const badDisp = Object.fromEntries(Object.entries(full).map(([k, v]) => (k === 'locators'
      ? [k, [{ kind: 'quarantine_record', ref: 'r1', disposition: 'destroy' }]]
      : [k, v])));
    expect(isGroupPlanBound('quarantine', { quarantine_plan: badDisp })).toBe(false);
    // group_present=false 但 record_total≠0 → Schema superRefine 拒绝
    const inconsistent = Object.fromEntries(Object.entries(full).map(([k, v]) => {
      if (k === 'group_present') return [k, false];
      if (k === 'whole_delete') return [k, false];
      if (k === 'locators') return [k, []];
      return [k, v];
    }));
    expect(isGroupPlanBound('quarantine', { quarantine_plan: inconsistent })).toBe(false);
  });

  it('drafts_plan 伪造形状不绑定（缺 file_present_at_plan / 坏 mode / planned_ids 非数组）', () => {
    expect(isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'subset_filter', planned_ids: [], unattributed_count: 0 }, // 缺 file_present_at_plan
    })).toBe(false);
    expect(isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'opaque_mode', file_present_at_plan: true, planned_ids: 'x', unattributed_count: 0 },
    })).toBe(false);
    expect(isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'subset_filter', file_present_at_plan: true, planned_ids: ['not-a-uuid'], unattributed_count: 0 },
    })).toBe(false);
  });

  it('真实 drafts_plan（含必填 file_present_at_plan）可绑定（closeout-3 正例）', () => {
    // 复验决定性探针：本地副本曾漏掉 file_present_at_plan，导致真实草稿计划被判非法
    expect(isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'subset_filter', file_present_at_plan: true, planned_ids: [], unattributed_count: 0 },
    })).toBe(true);
    expect(isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'global_file_delete', file_present_at_plan: false, planned_ids: [], unattributed_count: 0 },
    })).toBe(true);
    // global_file_delete 的 planned_ids 可非空
    expect(isGroupPlanBound('drafts_and_temp', {
      drafts_plan: {
        mode: 'global_file_delete', file_present_at_plan: true,
        planned_ids: ['11111111-1111-4111-8111-111111111111'], unattributed_count: 0,
      },
    })).toBe(true);
  });

  it('set_null 携带 container:"single" 与不携带都可绑定（closeout-3 正例）', () => {
    const UID = '11111111-1111-4111-8111-111111111111';
    const COMMIT = 'c'.repeat(64);
    // 权威 ErasureUnlinkSetNullSchema 允许可选 container:'single'；本地副本曾缺失它
    expect(isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry({
        unlink_instructions: [{ object_id: UID, field: 'parent_goal_id', action: 'set_null', container: 'single' }],
      })],
      business_plan_commitment: COMMIT,
    })).toBe(true);
    expect(isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry({
        unlink_instructions: [{ object_id: UID, field: 'parent_goal_id', action: 'set_null' }],
      })],
      business_plan_commitment: COMMIT,
    })).toBe(true);
    // remove_array_members 判别支同样可用（权威形状：remove_ids 必填非空）
    expect(isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry({
        unlink_instructions: [{
          object_id: UID, field: 'why_ref_ids', action: 'remove_array_members',
          container: 'array', remove_ids: [UID],
        }],
      })],
      business_plan_commitment: COMMIT,
    })).toBe(true);
    // 非法 container 值仍拒绝
    expect(isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry({
        unlink_instructions: [{ object_id: UID, field: 'parent_goal_id', action: 'set_null', container: 'array' }],
      })],
      business_plan_commitment: COMMIT,
    })).toBe(false);
  });

  it('反漂移守卫：禁止在本地重新声明冻结 Schema（closeout-3）', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'schema', 'erasure-hard-delete-capability.ts'),
      'utf8',
    );
    for (const banned of HARD_DELETE_FORBIDDEN_LOCAL_SCHEMAS) {
      // 只查"本地 const 声明"，import 引用与注释提及不算
      const declRe = new RegExp(`^\\s*(?:export\\s+)?const\\s+${banned}\\w*\\s*=`, 'm');
      expect(src).not.toMatch(declRe);
      // 也不得本地声明 Strict* 同构副本
      expect(src).not.toMatch(new RegExp(`^\\s*(?:export\\s+)?const\\s+Strict\\w*${banned.replace(/^Erasure/, '')}\\w*\\s*=`, 'm'));
    }
    // 白名单里的自有 Schema 仍在
    for (const allowed of HARD_DELETE_LOCAL_SCHEMA_ALLOWLIST) {
      expect(src).toMatch(new RegExp(`const\\s+${allowed}\\s*=`));
    }
  });

  it('governance 自清理 ID 数组被换成对象/字符串 → 不绑定', () => {
    expect(isGroupPlanBound('governance_erasable_content', {
      governance_self_cleanup_event_ids: {},
    })).toBe(false);
    expect(isGroupPlanBound('governance_erasable_content', {
      governance_self_cleanup_event_ids: 'evt-1',
    })).toBe(false);
    expect(isGroupPlanBound('governance_erasable_content', {
      governance_self_cleanup_event_ids: ['e1'], // 空/字符串数组皆可（空=本次无治理事件）
    })).toBe(true);
    expect(isGroupPlanBound('governance_erasable_content', {
      governance_self_cleanup_event_ids: [],
    })).toBe(true);
  });
});

describe('D3b-6-0 计划定位符绑定（逐组严格判定，P0-1 修订）', () => {
  it('文档索引表覆盖 13 组（只为"某组本应看哪个字段"可查，不是判定实现）', () => {
    expect(Object.keys(HARD_DELETE_GROUP_PLAN_FIELDS).sort()).toEqual([...REQUIRED].sort());
    // derived_index_and_cache（D3b-6-5b）冻结 cache_locators；
    // workspace_content（D3b-6-5）冻结 workspace_locator——两族均已有独立定位符，
    // 不再有"无独立定位符"的组。
    expect(HARD_DELETE_GROUP_PLAN_FIELDS.derived_index_and_cache.join('')).toContain('cache_locators');
    expect(HARD_DELETE_GROUP_PLAN_FIELDS.workspace_content.join('')).toContain('workspace_locator');
  });

  /** 真实 PlanBody 形态的 target_groups 条目（键齐、数组可空） */
  const authEntry = (over: Record<string, unknown> = {}) => ({
    group: 'authoritative_business_content',
    kinds: ['growth_object'],
    object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
    draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
    ...over,
  });
  const eventEntry = () => ({
    group: 'event_content', kinds: ['event_content_bodies'], object_ids: [],
    expected_count: 0, event_ids: [], command_keys: [], draft_ids: [],
    unlink_instructions: [], proposal_ids: [], reminder_keys: [],
  });

  it('target_groups=[] 不证明 workspace/candidate/ledger/derived（四组恒未绑定）', () => {
    const plan = { target_groups: [], business_plan_commitment: 'c'.repeat(64) };
    // 空总数组不得同时给四个组判真
    expect(isGroupPlanBound('workspace_content', plan)).toBe(false);    expect(isGroupPlanBound('candidate_domain', plan)).toBe(false);
    expect(isGroupPlanBound('idempotency_and_execution_ledger', plan)).toBe(false);
    expect(isGroupPlanBound('workspace_derived', plan)).toBe(false);
  });

  it('只有 authoritative/event 条目不证明 workspace（需本组自己的 workspace_locator）', () => {
    const plan = {
      target_groups: [authEntry(), eventEntry()],
      business_plan_commitment: 'c'.repeat(64),
      redaction_batch_ids: [],
    };
    // authoritative/event 自身可判真
    expect(isGroupPlanBound('authoritative_business_content', plan)).toBe(true);
    expect(isGroupPlanBound('event_content', plan)).toBe(true);
    // 但 workspace 仍未绑定：它的定位符是**独立的** workspace_locator，
    // 不得由邻组条目冒充分配（D3b-6-5 之前的缺口正是"被邻组携带却无独立证据"）
    expect(isGroupPlanBound('workspace_content', plan)).toBe(false);
  });

  it('stage_results={} 不证明 derived cache / erasure maintenance', () => {
    // stage_results 已退出 prepare 期证据；本层根本没有该字段
    const plan = { target_groups: [], execution_plan_commitment: 'c'.repeat(64) } as Record<string, unknown>;
    expect('stage_results' in plan).toBe(false);
    // derived_index_and_cache：D3b-6-5b 起要求 cache_locators 严格解析通过；
    // 缺该字段（无定位符）即未绑定
    expect(isGroupPlanBound('derived_index_and_cache', plan)).toBe(false);
  });

  it('D3b-6-5b hardening：cache_locators 含 gap 类 ⇒ derived_index_and_cache plan_bound 为假', () => {
    // 五类完整清单（四类 gap + view 真实）——**仍判未绑定**：
    // 谓词要求五类全部有真实证据，任一 gap 占位即 false（不依赖 coordinator 二次修补）
    const withGaps = [
      { kind: 'view_cache', entries: [], before_commitment: 'c'.repeat(64) },
      { kind: 'session_projection', evidence_gap: 'no_production_provider' },
      { kind: 'derived_index', evidence_gap: 'no_production_provider' },
      { kind: 'export_cache', evidence_gap: 'no_production_provider' },
      { kind: 'coordinator_temp', evidence_gap: 'no_production_provider' },
    ];
    expect(isGroupPlanBound('derived_index_and_cache', { cache_locators: withGaps })).toBe(false);
    // 部分清单（缺一类）⇒ 未绑定（Schema .length(5) 拒）
    expect(isGroupPlanBound('derived_index_and_cache', { cache_locators: withGaps.slice(0, 4) })).toBe(false);
    // 顺序错乱 ⇒ 未绑定
    const swapped = [withGaps[1], withGaps[0], withGaps[2], withGaps[3], withGaps[4]];
    expect(isGroupPlanBound('derived_index_and_cache', { cache_locators: swapped })).toBe(false);
    // 伪造形状（view_cache 缺 entries）⇒ 未绑定
    const forged = [{ kind: 'view_cache', before_commitment: 'c'.repeat(64) },
      withGaps[1], withGaps[2], withGaps[3], withGaps[4]];
    expect(isGroupPlanBound('derived_index_and_cache', { cache_locators: forged })).toBe(false);
    // 缺字段 ⇒ 未绑定
    expect(isGroupPlanBound('derived_index_and_cache', {})).toBe(false);
  });

  it('candidate/ledger/derived 三组各自核 authoritative 条目的对应字段（键在场=已证明）', () => {
    const full = {
      target_groups: [authEntry({
        command_keys: ['k1'],
        proposal_ids: ['11111111-1111-4111-8111-111111111111'],
        reminder_keys: ['r1'],
      })],
      business_plan_commitment: 'c'.repeat(64),
    };
    expect(isGroupPlanBound('candidate_domain', full)).toBe(true);
    expect(isGroupPlanBound('idempotency_and_execution_ledger', full)).toBe(true);
    expect(isGroupPlanBound('workspace_derived', full)).toBe(true);
    // 缺 proposal_ids 键：.strict() Schema 要求必填键齐全 ⇒ 整条解析失败 ⇒ 该组未绑定。
    // 注意这不是漏洞：真实 PlanBody 条目必含全部键，缺键本身就是非法计划。
    const authNoProposal: Record<string, unknown> = {
      group: 'authoritative_business_content', kinds: ['growth_object'],
      object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
      draft_ids: [], unlink_instructions: [], reminder_keys: [], // 无 proposal_ids 键
    };
    const noProposal = {
      target_groups: [authNoProposal], business_plan_commitment: 'c'.repeat(64),
    };
    // 键缺失 → 整条非法 → 该组未绑定；同一条上的其它组也跟着未绑定（键读不到）
    expect(isGroupPlanBound('candidate_domain', noProposal)).toBe(false);
    expect(isGroupPlanBound('idempotency_and_execution_ledger', noProposal)).toBe(false);
    expect(isGroupPlanBound('workspace_derived', noProposal)).toBe(false);
    // 对照：键齐全但值为空数组 = 已证明为空
    const authEmptyProposal = authEntry({ proposal_ids: [] });
    expect(isGroupPlanBound('candidate_domain', {
      target_groups: [authEmptyProposal], business_plan_commitment: 'c'.repeat(64),
    })).toBe(true);
  });

  it('数组为空 = 已绑定且已证明为空（键在场，scanner 跑过）', () => {
    expect(isGroupPlanBound('backup_and_recovery', {
      candidate_backup_ids: [], erasure_credential_id: 'cred-1',
    })).toBe(true);
    expect(isGroupPlanBound('backup_and_recovery', {
      erasure_credential_id: 'cred-1', // 缺 candidate_backup_ids
    })).toBe(false);
  });

  it('空字符串承诺 = 未绑定（不得用空串冒充承诺）', () => {
    expect(isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry()], business_plan_commitment: '',
    })).toBe(false);
  });

  it('quarantine 必须是完整严格计划（缺 locators / 缺 records_commitment 都未绑定）', () => {
    // group_present=true 时必须冻结真实前像 SHA（全零=无前像，Schema 视为自相矛盾）
    const full = {
      group_present: true,
      quarantine_before_file_sha256: 'a'.repeat(64),
      record_total: 1,
      record_count_after: 0,
      records_commitment: 'c'.repeat(64),
      expected_after_records_commitment: 'd'.repeat(64),
      locators: [{ kind: 'quarantine_record', ref: 'r1', disposition: 'delete_whole' }],
      whole_delete: true,
      absence_marker: 'b'.repeat(64),
    };
    expect(isGroupPlanBound('quarantine', { quarantine_plan: full })).toBe(true);
    const noLocators = Object.fromEntries(
      Object.entries(full).filter(([k]) => k !== 'locators'),
    );
    expect(isGroupPlanBound('quarantine', { quarantine_plan: noLocators })).toBe(false);
    const noCommit = Object.fromEntries(
      Object.entries(full).filter(([k]) => k !== 'records_commitment'),
    );
    expect(isGroupPlanBound('quarantine', { quarantine_plan: noCommit })).toBe(false);
  });

  it('13 组都有阶段复核点，且阶段名合法', () => {
    const stages = new Set([
      'business_erased', 'events_redacted', 'commands_tombstoned',
      'caches_and_derivatives_cleared', 'backups_settled', 'archives_settled',
      'quarantine_cleaned', 'governance_self_cleaned',
      'evidence_and_receipt_committed', 'journal_committed',
    ]);
    for (const g of REQUIRED) {
      expect(stages.has(HARD_DELETE_GROUP_CHECK_STAGE[g])).toBe(true);
    }
  });
});

/**
 * D3b-6-5：`workspace_content` 独立冻结定位符 `workspace_locator`。
 *
 * 背景（本块的立法依据）：此前该组四项恒假，而这四个 kind（conversation_thread/
 * message/conversation_turn/context_input）是**真实对象类型**（objects.ts 有独立
 * Schema）且有**独立引用语义**（message.thread_id 是 required-uuid，必须随线程
 * 删除而非置空）。它们实际由 authoritative 的 target_groups[].object_ids 统一携带、
 * 走同一个 eraseDomainObjects 端口擦除——即"对象已被擦，但没有独立证据证明"。
 * D3b-6-5 走路径 A：补独立定位符 + 三件套，让该组真 complete。
 */
describe('D3b-6-5 workspace_content 独立定位符（workspace_locator）', () => {
  const T1 = '11111111-1111-4111-8111-111111111111';
  const T2 = '22222222-2222-4222-8222-222222222222';
  const M1 = '33333333-3333-4333-8333-333333333333';

  /**
   * 合法定位符（承诺由**最终**内容重算）。
   *
   * 注意：`before_commitment` 显式后置于 overrides 之后计算——若先算再覆盖，
   * 覆盖内容与承诺即脱钩，所有"改内容不改承诺"的反例会因夹具自身 bug 而失效。
   */
  const validLocator = (over: Record<string, unknown> = {}) => {
    const base = {
      // 单一事实源：与生产 locator 同源派生，避免常量扩容后夹具滞后（M4 最终收口 §2）。
      kinds: [...WORKSPACE_CONTENT_KINDS],
      thread_ids: [T1],
      object_ids: [T1, M1],
      thread_message_counts: { [T1]: 2 },
      unlink_instructions: [],
      ...over,
    };
    // before_commitment 必须**最后**算，且按 base 的最终内容算（否则覆盖失效）
    const { before_commitment: _ignored, ...content } = base as Record<string, unknown> & {
      before_commitment?: unknown;
    };
    void _ignored;
    return {
      ...content,
      before_commitment: computeWorkspaceBeforeCommitment({
        kinds: content.kinds as string[],
        thread_ids: content.thread_ids as string[],
        object_ids: content.object_ids as string[],
        thread_message_counts: content.thread_message_counts as Record<string, number>,
        unlink_instructions: content.unlink_instructions as unknown[],
      }),
    };
  };

  it('正例：合法 workspace_locator ⇒ plan_bound 为真', () => {
    expect(isGroupPlanBound('workspace_content', {
      workspace_locator: [validLocator()],
    })).toBe(true);
  });

  it('可信空集：thread_ids/object_ids 为空数组仍可绑定（扫描器已证明为空）', () => {
    const empty = validLocator({ thread_ids: [], object_ids: [], thread_message_counts: {} });
    expect(isGroupPlanBound('workspace_content', { workspace_locator: [empty] })).toBe(true);
    // 但缺整个定位符不得绑定（"没有扫描器" ≠ "已证明为空"）
    expect(isGroupPlanBound('workspace_content', {})).toBe(false);
  });

  it('决定性反例：伪造承诺（与内容脱钩）⇒ 未绑定', () => {
    // 显式传假承诺（夹具会先剥掉它再按真内容重算，故此处必须覆盖）
    const forged = validLocator();
    (forged as Record<string, unknown>).before_commitment = 'c'.repeat(64);
    expect(isGroupPlanBound('workspace_content', { workspace_locator: [forged] })).toBe(false);
  });

  it('决定性反例：缺任一内容键 ⇒ 未绑定（计划必须显式冻结"此处无"）', () => {
    for (const key of ['kinds', 'thread_ids', 'object_ids', 'thread_message_counts', 'unlink_instructions', 'before_commitment']) {
      const loc = validLocator() as Record<string, unknown>;
      delete loc[key];
      expect(isGroupPlanBound('workspace_content', { workspace_locator: [loc] })).toBe(false);
    }
  });

  it('决定性反例：kinds 重排/缺项/未知 ⇒ 未绑定', () => {
    expect(isGroupPlanBound('workspace_content', {
      workspace_locator: [validLocator({
        kinds: ['message', 'conversation_thread', 'conversation_turn', 'context_input'],
      })],
    })).toBe(false);
    expect(isGroupPlanBound('workspace_content', {
      workspace_locator: [validLocator({ kinds: ['conversation_thread', 'message', 'conversation_turn'] })],
    })).toBe(false);
    expect(isGroupPlanBound('workspace_content', {
      workspace_locator: [validLocator({ kinds: ['conversation_thread', 'message', 'conversation_turn', 'bogus_kind'] })],
    })).toBe(false);
  });

  it('决定性反例：数组必须是数组（不得用字符串/数字/对象冒充已扫描）', () => {
    // 承诺按**合法内容**算，再把 object_ids 换成非法值——承诺与内容即脱钩，
    // 且类型判定也必须拦住（不得因承诺匹配就放行）
    for (const bad of ['forged', 7, {}, null]) {
      const loc = validLocator();
      (loc as Record<string, unknown>).object_ids = bad;
      expect(isGroupPlanBound('workspace_content', { workspace_locator: [loc] })).toBe(false);
    }
    // thread_message_counts 必须是对象（不得用数组/字符串冒充）
    for (const bad of ['forged', 7, []]) {
      const loc = validLocator();
      (loc as Record<string, unknown>).thread_message_counts = bad;
      expect(isGroupPlanBound('workspace_content', { workspace_locator: [loc] })).toBe(false);
    }
  });

  it('决定性反例：数组长度异常（多条/空数组）⇒ 未绑定', () => {
    expect(isGroupPlanBound('workspace_content', { workspace_locator: [] })).toBe(false);
    expect(isGroupPlanBound('workspace_content', {
      workspace_locator: [validLocator(), validLocator()],
    })).toBe(false);
  });

  it('邻组条目不冒充分配：target_groups 齐备也不证明 workspace', () => {
    const plan = {
      target_groups: [{
        group: 'authoritative_business_content',
        kinds: ['growth_object', 'content_body'],
        object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
        draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
      }],
      business_plan_commitment: 'c'.repeat(64),
    };
    expect(isGroupPlanBound('authoritative_business_content', plan)).toBe(true);
    expect(isGroupPlanBound('workspace_content', plan)).toBe(false);
  });

  it('承诺确定性与内容敏感（同输入同输出；任一线索变化必改承诺）', () => {
    const a = computeWorkspaceBeforeCommitment({
      kinds: ['conversation_thread'], thread_ids: [T1], object_ids: [M1],
      thread_message_counts: { [T1]: 1 }, unlink_instructions: [],
    });
    const b = computeWorkspaceBeforeCommitment({
      kinds: ['conversation_thread'], thread_ids: [T1], object_ids: [M1],
      thread_message_counts: { [T1]: 1 }, unlink_instructions: [],
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    // 计数变化必改承诺
    expect(computeWorkspaceBeforeCommitment({
      kinds: ['conversation_thread'], thread_ids: [T1], object_ids: [M1],
      thread_message_counts: { [T1]: 2 }, unlink_instructions: [],
    })).not.toBe(a);
    // 线程集合变化必改承诺
    expect(computeWorkspaceBeforeCommitment({
      kinds: ['conversation_thread'], thread_ids: [T1, T2], object_ids: [M1],
      thread_message_counts: { [T1]: 1 }, unlink_instructions: [],
    })).not.toBe(a);
    // kinds 变化必改承诺
    expect(computeWorkspaceBeforeCommitment({
      kinds: ['message'], thread_ids: [T1], object_ids: [M1],
      thread_message_counts: { [T1]: 1 }, unlink_instructions: [],
    })).not.toBe(a);
  });

  it('Schema 层：合法定位符通过，非法被拒（含未知字段）', () => {
    expect(ErasureWorkspaceLocatorsSchema.safeParse([validLocator()]).success).toBe(true);
    // 承诺不匹配（夹具会按真内容重算，故须在返回后显式改掉）
    const forged = validLocator();
    (forged as Record<string, unknown>).before_commitment = 'c'.repeat(64);
    expect(ErasureWorkspaceLocatorsSchema.safeParse([forged]).success).toBe(false);
    // 未知字段
    const sneaky = validLocator();
    (sneaky as Record<string, unknown>).sneaky = 'x';
    expect(ErasureWorkspaceLocatorsSchema.safeParse([sneaky]).success).toBe(false);
    // 非 UUID 的 thread_id（内容与承诺同步变化，但类型判定必须先拦）
    expect(ErasureWorkspaceLocatorsSchema.safeParse([
      validLocator({ thread_ids: ['not-a-uuid'] }),
    ]).success).toBe(false);
    // 计数键非 UUID
    expect(ErasureWorkspaceLocatorsSchema.safeParse([
      validLocator({ thread_message_counts: { 'not-a-uuid': 1 } }),
    ]).success).toBe(false);
  });

  it('基线四项全真，且 PLATFORM 缺组清单不再含 workspace_content', () => {
    const b = HARD_DELETE_GROUP_BASELINE.workspace_content;
    expect(b.scanner_present && b.executor_present && b.verifier_present && b.plan_bound).toBe(true);
    expect(baselineEvidenceCode(b)).toBe('adapters_complete');
    expect(PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS).not.toContain('workspace_content');
  });
});

/**
 * D3b-6-5c：`erasure_maintenance` 立法为**非副本组**（路径 A，用户裁决）。
 *
 * 立法依据：该组不是"一组可擦除的用户数据副本"，而是**擦除机制自身的收尾事务**——
 * 阶段 11 的 PlanBody DEK 吊销 + 双槽/journal/哨兵物理收敛本就是 journal 状态机
 * 的一部分，不针对任何用户数据副本。把它当副本组要 scanner/executor/verifier
 * 三件套，等于要求"擦除机制再擦一遍自己"，语义上不成立；旧实现因此恒判三项 false，
 * 导致该组永远缺组、hardDelete 被一个**不存在的缺口**挡住。
 */
describe('D3b-6-5c erasure_maintenance 非副本组立法', () => {
  /**
   * 本块专用报告构造：以 platform 报告为底，但**强制 backup_and_recovery 可用**
   * （其静态缺组是"生产 runtime 未注入 executor/verifier"的口径事实，与被测的
   * 非副本组/缓存组立法无关——不隔离它会让每个用例都因同一个无关缺组而抛错）。
   * `over` 逐组改写（返回**report 对象**，不是数组——旧实现返回 .map() 数组，
   * 导致 `report: groups` 与 `groups.groups` 两处类型错误）。
   */
  const fullReport = (over: (g: HardDeleteGroupCapability) => HardDeleteGroupCapability) => ({
    groups: buildPlatformHardDeleteReport().groups.map((g) => over(
      g.group === 'backup_and_recovery'
        ? {
          ...g,
          scanner_present: true, executor_present: true, verifier_present: true,
          plan_bound: true, evidence_code: 'adapters_complete' as const,
        }
        : g,
    )),
  });

  it('非副本组封闭集合恰含 erasure_maintenance，且判定器一致', () => {
    expect([...HARD_DELETE_NON_COPY_GROUPS]).toEqual(['erasure_maintenance']);
    expect(isHardDeleteNonCopyGroup('erasure_maintenance')).toBe(true);
    // 副本组不得落入该集合（防误放宽）
    for (const g of REQUIRED) {
      if (g === 'erasure_maintenance') continue;
      expect(isHardDeleteNonCopyGroup(g)).toBe(false);
    }
  });

  it('三件套恒 false 是语义事实（如实上报，不伪装成 true）', () => {
    const b = HARD_DELETE_GROUP_BASELINE.erasure_maintenance;
    expect(b.scanner_present).toBe(false);
    expect(b.executor_present).toBe(false);
    expect(b.verifier_present).toBe(false);
    // 但 plan_bound 为真（execution_plan_commitment 谓词在场）
    expect(b.plan_bound).toBe(true);
    // 证据码表达"非副本组且判据成立"，不得归并成 not_implemented（那是缺组码）
    expect(baselineEvidenceCode(b, 'erasure_maintenance')).toBe('non_copy_group_bound');
  });

  it('baselineEvidenceCode 感知 group：布尔巧合不得让副本组冒用非副本组码（复判 P0）', () => {
    // 同样"三项 false + plan_bound=true"，落在副本组上必须归并为缺组码，
    // 不得产出 non_copy_group_bound（那会让能力门按非副本组判据放行一个
    // 三件套缺失的副本组）。
    // 例外：缓存组改由 registry 逐类义务推导（v0.2 §3.2），不经布尔归并——
    // 这正是"布尔巧合不得决定码"的更强形式。
    const forged: HardDeleteGroupBaseline = {
      scanner_present: false, executor_present: false, verifier_present: false,
      plan_bound: true, evidence_code: 'non_copy_group_bound',
    };
    for (const g of REQUIRED) {
      if (isHardDeleteNonCopyGroup(g)) continue;
      const code = baselineEvidenceCode(forged, g);
      expect(code).not.toBe('non_copy_group_bound');
      if (g !== 'derived_index_and_cache') {
        expect(code).toBe('not_implemented');
      }
    }
    // 不传 group 时保持旧归并方向（向后兼容），但同样不得产出非副本组码
    expect(baselineEvidenceCode(forged)).toBe('not_implemented');
  });

  it('可用性判据走 plan_bound（承诺在场即可用，缺席即不可用）', () => {
    expect(isNonCopyGroupAvailable({ group: 'erasure_maintenance', plan_bound: true })).toBe(true);
    expect(isNonCopyGroupAvailable({ group: 'erasure_maintenance', plan_bound: false })).toBe(false);
    // 非副本组判定器只认 erasure_maintenance；未知组一律 false（fail-closed）
    expect(isNonCopyGroupAvailable({ group: 'workspace_content', plan_bound: true })).toBe(false);
  });

  it('平台缺组清单不含 erasure_maintenance（不再被不存在的缺口挡住）', () => {
    expect(PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS).not.toContain('erasure_maintenance');
  });

  it('平台报告在缓存组与非副本组立法后，剩余静态缺口仅 backup_and_recovery', () => {
    // v0.2 后的真实状态：platform baseline 下 erasure_maintenance 按非副本组判据
    // 放行、derived_index_and_cache 按混合态覆盖完成放行；静态保守基线仍含
    // backup_and_recovery（生产 runtime 未注入 executor/verifier）——
    // 这正是"静态基线"与"生产动态报告"不得混称的口径。
    //
    // 静态基线报告**必然**仍因 backup 缺组而 fail-closed（那是真实缺口，不是
    // 本片要放行的对象）；此处验证的是**缓存组与非副本组已不在缺组文本里**。
    let err: unknown = null;
    try {
      buildHardDeleteAvailableGroups({
        report: buildPlatformHardDeleteReport(),
        coverageMatrixVersion: EXTERNAL_RESIDUE_MATRIX_VERSION,
        externalResidue: buildPlatformExternalResidueDeclaration(),
      });
    } catch (e) { err = e; }
    expect(err).not.toBeNull();
    const msg = String((err as Error).message);
    expect(msg).toContain('backup_and_recovery');
    expect(msg).not.toContain('derived_index_and_cache');
    expect(msg).not.toContain('erasure_maintenance');
    expect(PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS).toEqual(['backup_and_recovery']);
  });

  it('缓存组动态缺组已消失（v0.2 立法后的真实状态）', () => {
    // 静态保守基线仍含 backup_and_recovery（生产 runtime 未注入 executor/verifier），
    // 但 derived_index_and_cache 已不在其中——四类经版本化非物化证明豁免。
    expect(PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS).not.toContain('derived_index_and_cache');
    expect(PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS).toContain('backup_and_recovery');
    expect(PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS).not.toContain('erasure_maintenance');
  });

  it('决定性反例：混合态不得谎报 adapters_complete', () => {
    // 缓存组四项布尔为"false/false/false + plan_bound 真"（**字面事实**：
    // 四类无 executor/verifier 端口），若同时挂 adapters_complete ⇒ 自相矛盾
    // （该码的冻结定义是"三件套与计划绑定齐备"）。
    const groups = fullReport((g) => (
      g.group === 'derived_index_and_cache'
        ? {
          ...g,
          scanner_present: true,
          executor_present: false,
          verifier_present: false,
          plan_bound: true,
          evidence_code: 'adapters_complete' as const,
        }
        : g
    ));
    let err: unknown = null;
    try {
      buildHardDeleteAvailableGroups({
        report: groups,
        coverageMatrixVersion: EXTERNAL_RESIDUE_MATRIX_VERSION,
        externalResidue: DECL,
      });
    } catch (e) { err = e; }
    expect(err).not.toBeNull();
    expect(String((err as Error).message)).toMatch(/自相矛盾/);
    expect(String((err as Error).message)).toContain('derived_index_and_cache');
  });

  it('决定性反例：非物化类的端口缺失不得使该组不可用', () => {
    // 把缓存组的 executor/verifier 布尔如实置 false（字面事实），
    // 但证据码为 mixed ⇒ 该组必须放行（N/A 已满足，不是缺口）。
    const groups = fullReport((g) => (
      g.group === 'derived_index_and_cache'
        ? {
          ...g,
          scanner_present: true,
          executor_present: false,
          verifier_present: false,
          plan_bound: true,
          evidence_code: 'mixed_materialized_and_not_materialized' as const,
        }
        : g
    ));
    // 该用例只验缓存组自身被放行（N/A 已满足）；backup 组的静态缺组是另一件事
    // （见"剩余静态缺口仅 backup_and_recovery"用例），此处不应混为一谈。
    const bkp = groups.groups.find((x) => x.group === 'backup_and_recovery');
    expect(bkp).toBeDefined();
    expect(bkp!.verifier_present).toBe(true);
    // 缓存组：布尔如实 false（端口不存在），但证据码 mixed ⇒ 必须放行
    let thrown: unknown = null;
    try {
      buildHardDeleteAvailableGroups({
        report: groups,
        coverageMatrixVersion: EXTERNAL_RESIDUE_MATRIX_VERSION,
        externalResidue: DECL,
      });
    } catch (e) { thrown = e; }
    expect(thrown).toBeNull();
  });

  it('决定性反例：plan_bound 为假时该组仍被拒（立法不放宽硬门）', () => {
    const groups = fullReport((g) => {
      if (g.group === 'erasure_maintenance') {
        return { ...g, plan_bound: false, evidence_code: 'not_implemented' as const };
      }
      return { ...g, scanner_present: true, executor_present: true, verifier_present: true, plan_bound: true, evidence_code: 'adapters_complete' as const };
    });
    let err: unknown = null;
    try {
      buildHardDeleteAvailableGroups({
        report: groups,
        coverageMatrixVersion: EXTERNAL_RESIDUE_MATRIX_VERSION,
        externalResidue: DECL,
      });
    } catch (e) { err = e; }
    expect(err).not.toBeNull();
    expect(String((err as Error).message)).toContain('erasure_maintenance');
  });

  it('决定性反例：三件套伪造成 true 但 plan_bound 为假 ⇒ 仍必须拒', () => {
    const groups = fullReport((g) => {
      if (g.group === 'erasure_maintenance') {
        return { ...g, scanner_present: true, executor_present: true, verifier_present: true, plan_bound: false, evidence_code: 'plan_binding_missing' as const };
      }
      return { ...g, scanner_present: true, executor_present: true, verifier_present: true, plan_bound: true, evidence_code: 'adapters_complete' as const };
    });
    let err: unknown = null;
    try {
      buildHardDeleteAvailableGroups({
        report: groups,
        coverageMatrixVersion: EXTERNAL_RESIDUE_MATRIX_VERSION,
        externalResidue: DECL,
      });
    } catch (e) { err = e; }
    expect(err).not.toBeNull();
    expect(String((err as Error).message)).toContain('erasure_maintenance');
  });
});

/**
 * D3b-6-5b-2：版本化 provider registry + 逐类义务判定（v0.2 §2/§3）。
 *
 * 必修 P0-1（禁补集推导）/ P0-2（版本唯一权威）/ P0-3（逐类义务与 N/A 语义）
 * 的 kernel 侧固化。coordinator 与专项在此之上接线。
 */
describe('D3b-6-5b-2 provider registry（显式覆盖五类）', () => {
  it('N-1a 注册表显式覆盖恰五类、无重复、固定 canonical 顺序', () => {
    expect(CACHE_PROVIDER_REGISTRY.length).toBe(CACHE_LOCATOR_KIND_ORDER.length);
    expect(CACHE_PROVIDER_REGISTRY.map((e) => e.kind)).toEqual([...CACHE_LOCATOR_KIND_ORDER]);
    expect(CacheProviderRegistrySchema.safeParse(CACHE_PROVIDER_REGISTRY).success).toBe(true);
  });

  it('N-1b 派生集合由显式状态声明而来（不是由"未注册补集"派生）', () => {
    expect(CACHE_MATERIALIZED_KINDS).toEqual(['view_cache']);
    expect(CACHE_NOT_MATERIALIZED_KINDS).toEqual([
      'session_projection', 'derived_index', 'export_cache', 'coordinator_temp',
    ]);
    // 并集恰为覆盖范围（防派生丢失）
    expect(new Set([...CACHE_MATERIALIZED_KINDS, ...CACHE_NOT_MATERIALIZED_KINDS]).size)
      .toBe(CACHE_LOCATOR_KIND_ORDER.length);
  });

  it('N-1c 决定性反例：缺任何一类 ⇒ Schema 拒绝（不得当部分清单）', () => {
    const four = CACHE_PROVIDER_REGISTRY.slice(0, 4);
    expect(CacheProviderRegistrySchema.safeParse(four).success).toBe(false);
    const six = [...CACHE_PROVIDER_REGISTRY, {
      kind: 'view_cache' as const, status: 'materialized' as const,
      matrix_version: EXTERNAL_RESIDUE_MATRIX_VERSION,
    }];
    expect(CacheProviderRegistrySchema.safeParse(six).success).toBe(false);
  });

  it('N-1d 决定性反例：重复 / 顺序错乱 ⇒ 拒绝', () => {
    const dup: any[] = JSON.parse(JSON.stringify(CACHE_PROVIDER_REGISTRY));
    dup[2] = { ...dup[1] };
    expect(CacheProviderRegistrySchema.safeParse(dup).success).toBe(false);
    const reordered: any[] = JSON.parse(JSON.stringify(CACHE_PROVIDER_REGISTRY));
    const tmp = reordered[1]; reordered[1] = reordered[2]; reordered[2] = tmp;
    expect(CacheProviderRegistrySchema.safeParse(reordered).success).toBe(false);
  });

  it('N-1e 决定性反例：删掉某类（模拟"新增产生方后忘记注册"）必须被拒绝', () => {
    // 这是 v0.1 fail-open 的核心反例：若由"未注册补集"推导，删掉一类会被
    // 自动当作 not_materialized 放行；现显式覆盖要求必须拒绝。
    const missing: any[] = JSON.parse(JSON.stringify(CACHE_PROVIDER_REGISTRY));
    missing.splice(2, 1);
    expect(CacheProviderRegistrySchema.safeParse(missing).success).toBe(false);
    // 且查询未注册类必须返回 null（不是 not_materialized）
    expect(cacheProviderStatus('bogus_kind')).toBeNull();
    expect(isCacheNotMaterialized('bogus_kind')).toBe(false);
    expect(isCacheMaterialized('bogus_kind')).toBe(false);
  });

  it('N-2a 全部条目 matrix_version 与权威逐字一致', () => {
    for (const e of CACHE_PROVIDER_REGISTRY) {
      expect(e.matrix_version).toBe(ERASURE_MATRIX_VERSION);
    }
    expect(assertCacheProviderRegistryIntegrity()).toBeUndefined();
  });

  it('N-2b 决定性反例：版本不一致 / 缺版本 ⇒ 拒绝', () => {
    const bad: any[] = JSON.parse(JSON.stringify(CACHE_PROVIDER_REGISTRY));
    bad[1] = { ...bad[1], matrix_version: 'gp-erasure-matrix-v0' };
    expect(CacheProviderRegistrySchema.safeParse(bad).success).toBe(false);
    const noVer: any[] = JSON.parse(JSON.stringify(CACHE_PROVIDER_REGISTRY));
    delete noVer[1].matrix_version;
    expect(CacheProviderRegistrySchema.safeParse(noVer).success).toBe(false);
  });

  it('N-2c 不存在第二个可独立漂移的版本字面量（单一来源纪律）', () => {
    // registry 版本权威就是 ERASURE_MATRIX_VERSION。用模块命名空间静态检查：
    // 若出现任何 *REGISTRY*VERSION* 导出，即为可独立漂移的第二个字面量。
    // 注：不做动态 require（ESM 下失败）；改为静态导入名清单核对。
    const exportedNames: string[] = [
      ...Object.keys(erasureClosureModule),
    ];
    const forbidden = exportedNames.filter((k) => /REGISTRY.*VERSION/i.test(k));
    expect(forbidden).toEqual([]);
    // 权威来源唯一：registry 条目的 matrix_version 全部等于 ERASURE_MATRIX_VERSION
    for (const e of CACHE_PROVIDER_REGISTRY) {
      expect(e.matrix_version).toBe(ERASURE_MATRIX_VERSION);
    }
  });

  it('N-11a 逐类义务：materialized 四项全 required', () => {
    const d = evaluateCacheKindDuty('view_cache', {
      locator_present: true, executor_port_present: true,
      verifier_port_present: true, plan_binding_ok: true,
    });
    expect(d.status).toBe('materialized');
    expect(d.locator_required && d.executor_required && d.verifier_required).toBe(true);
    expect(d.executor_n_a).toBe(false);
    expect(d.satisfied).toBe(true);
  });

  it('N-11b 决定性反例：materialized 缺任一要素 ⇒ 不满足', () => {
    for (const miss of ['locator_present', 'executor_port_present', 'verifier_port_present', 'plan_binding_ok']) {
      const d = evaluateCacheKindDuty('view_cache', {
        locator_present: miss !== 'locator_present',
        executor_port_present: miss !== 'executor_port_present',
        verifier_port_present: miss !== 'verifier_port_present',
        plan_binding_ok: miss !== 'plan_binding_ok',
      });
      expect(d.satisfied).toBe(false);
    }
  });

  it('N-11c not_materialized 的 executor/verifier 义务为 N/A（不是"端口存在"）', () => {
    const d = evaluateCacheKindDuty('derived_index', {
      locator_present: false, executor_port_present: false,
      verifier_port_present: false, plan_binding_ok: true,
    });
    expect(d.status).toBe('not_materialized');
    expect(d.executor_required).toBe(false);
    expect(d.executor_n_a).toBe(true);
    expect(d.verifier_n_a).toBe(true);
    expect(d.satisfied).toBe(true); // 唯一硬义务 plan_binding 成立
  });

  it('N-11d 决定性反例：未注册类的义务直接不满足（不得自动当 not_materialized）', () => {
    const d = evaluateCacheKindDuty('bogus_kind', {
      locator_present: true, executor_port_present: true,
      verifier_port_present: true, plan_binding_ok: true,
    });
    expect(d.status).toBeNull();
    expect(d.satisfied).toBe(false);
  });

  it('N-11e 组级汇总：混合且各自义务满足 ⇒ mixed_materialized_and_not_materialized', () => {
    const s = summarizeCacheGroupDuty(CACHE_LOCATOR_KIND_ORDER);
    expect(s.coverage_complete).toBe(true);
    expect(s.evidence_code).toBe('mixed_materialized_and_not_materialized');
    // 不得谎报 adapters_complete
    expect(s.evidence_code).not.toBe('adapters_complete');
  });

  it('N-11f 组级汇总：materialized 缺项 ⇒ 归并为对应缺失码', () => {
    const s = summarizeCacheGroupDuty(CACHE_LOCATOR_KIND_ORDER, {
      view_cache: {
        locator_present: true, executor_port_present: false,
        verifier_port_present: true, plan_binding_ok: true,
      },
    });
    expect(s.coverage_complete).toBe(false);
    expect(s.evidence_code).toBe('executor_missing');
  });

  it('N-11g 组级汇总：plan binding 缺失优先级最高（在 executor/verifier 之前）', () => {
    const s = summarizeCacheGroupDuty(CACHE_LOCATOR_KIND_ORDER, {
      view_cache: {
        locator_present: false, executor_port_present: false,
        verifier_port_present: false, plan_binding_ok: false,
      },
    });
    expect(s.evidence_code).toBe('plan_binding_missing');
  });

  it('N-10 覆盖完成码集合恰为两项（能力门唯一判据）', () => {
    expect([...HARD_DELETE_COVERAGE_COMPLETE_CODES].sort()).toEqual([
      'adapters_complete',
      'mixed_materialized_and_not_materialized',
    ]);
  });

  it('物化状态枚举封闭', () => {
    expect([...CACHE_MATERIALIZATION_STATUS].sort()).toEqual([
      'materialized', 'not_materialized',
    ]);
  });

  it('registry 条目 Schema 逐类判别（错配 kind/status 拒绝）', () => {
    expect(CacheProviderEntrySchema.safeParse({
      kind: 'view_cache', status: 'not_materialized', matrix_version: ERASURE_MATRIX_VERSION,
    }).success).toBe(false);
    expect(CacheProviderEntrySchema.safeParse({
      kind: 'derived_index', status: 'materialized', matrix_version: ERASURE_MATRIX_VERSION,
    }).success).toBe(false);
    expect(CacheProviderEntrySchema.safeParse({
      kind: 'view_cache', status: 'materialized', matrix_version: ERASURE_MATRIX_VERSION,
    }).success).toBe(true);
  });
});
