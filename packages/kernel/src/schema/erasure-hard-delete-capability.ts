/**
 * D3b-6 hard_delete 能力报告纯函数层（设计 v0.1 §1.3 / §2 / §5 D3b-6-0）。
 *
 * 本片解决一个具体缺口：D3b-0 起协调器 prepare 手写
 *   const availableGroups = new Set(['authoritative_business_content', 'event_content']);
 * 这是**声明式自证**——它断言"我只有这两组可用"，却从不证明那两组真的有 scanner/
 * executor/verifier，也从不证明其余 11 组确实不存在。空组必须由真实扫描器证明为空，
 * 而不能用"缺 adapter"冒充。
 *
 * 因此本层把能力判定从「集合成员测试」升级为「逐组适配器证据报告」：
 *  - HardDeleteCapabilityReport 每组五项布尔（scanner/executor/verifier/plan_bound/
 *    evidence_code），缺任一项即不可用；
 *  - 报告形状经严格 Schema，只含组名与布尔/稳定码，**不含对象 ID、命令键、路径或正文**；
 *  - 完备性/重复/未知组由 buildHardDeleteAvailableGroups 统一收敛成 availableGroups，
 *    仍复用 kernel 侧 validateHardDeleteGroupCoverage 的 13 组硬门（不复制第二份清单）；
 *  - external_residue 不作可删除组：它只能以边界声明存在，且必须由静态资产断言证明
 *    "当前生产没有外部持久化连接器写入点"。
 *
 * 边界（本片硬约束）：
 *  - 纯函数、零 IO；不接生产、不解封、不改 main 的 ERR_ERASURE_HARD_DELETE_BLOCKED；
 *  - 报告只能从调用方注入的**真实依赖**与冻结定位符派生，禁止由 IPC/调用者直接传入；
 *  - 本层不做"调用者说它可用就算可用"的放行——五项布尔必须逐项为真。
 */

import { z } from 'zod';
import { StorageError } from '../storage/errors';
import {
  HARD_DELETE_REQUIRED_GROUPS,
  ErasureCacheLocatorsSchema,
  CACHE_LOCATOR_KIND_ORDER,
  isValidPersistedWorkspaceLocator,
  // D3b-6-5b-2：版本化 provider registry
  cacheProviderStatus,
  CACHE_GAP_NOT_MATERIALIZED,
  type CacheMaterializationStatus,
} from './erasure-closure';
// EXTERNAL_RESIDUE_MATRIX_VERSION 必须派生自权威矩阵版本常量（不得另立字面量）
import { ERASURE_MATRIX_VERSION } from './domain-erasure';
import { ErasureQuarantinePlanSchema } from './quarantine-settlement';
import { ErasureArchivePlanSchema, ErasurePlaintextLocatorsSchema } from './archive-settlement';
// closeout-3：定位符一律复用 erasure-journal 的权威冻结 Schema，本模块不再维护同构副本。
import {
  ErasureDraftsPlanSchema,
  ErasurePlanTargetGroupSchema,
} from './erasure-journal';
import type { ErasurePlanStage } from './erasure-journal';

/* ------------------------------ 封闭枚举 ------------------------------ */

/**
 * 组能力证据码（稳定，可进 Receipt/日志，但不含任何目标身份）：
 *  - adapters_complete：**全部**可擦副本类都物化且四要素齐备，与 PlanBody 定位符绑定；
 *  - mixed_materialized_and_not_materialized：**混合态且覆盖完成**（D3b-6-5b-2）——
 *    部分类物化（真实四要素）+ 部分类经版本化非物化证明豁免（executor/verifier
 *    义务为 N/A 已满足）。**不得**谎报为 `adapters_complete`（那会把"四类其实
 *    没有端口"读成"四类端口齐备"）；
 *  - non_copy_group_bound：**非副本组**且其结构性判据成立（D3b-6-5c：erasure_maintenance
 *    的收敛事务由 journal 状态机驱动，prepare 期已冻结完整执行承诺即证可驱动）。
 *    该组 scanner/executor/verifier 恒为 false 且如实上报，不是缺口；
 *  - scanner_missing：没有可信扫描来源（不得以空数组冒充"已扫描为空"）；
 *  - executor_missing：没有真实执行端口；
 *  - verifier_missing：没有活体终验手段；
 *  - plan_binding_missing：冻结计划未绑定该组定位符（如 PlanBody candidate_backup_ids 缺失）；
 *  - not_implemented：该组在当前平台无实现，必须显式缺组拒绝。
 */
export const HardDeleteGroupEvidenceCodeEnum = z.enum([
  'adapters_complete',
  'mixed_materialized_and_not_materialized',
  'non_copy_group_bound',
  'scanner_missing',
  'executor_missing',
  'verifier_missing',
  'plan_binding_missing',
  'not_implemented',
]);
export type HardDeleteGroupEvidenceCode = z.infer<typeof HardDeleteGroupEvidenceCodeEnum>;

/** 覆盖完成的证据码集合（能力门据此判可用，D3b-6-5b-2 §9.2） */
export const HARD_DELETE_COVERAGE_COMPLETE_CODES: readonly HardDeleteGroupEvidenceCode[] =
  Object.freeze(['adapters_complete', 'mixed_materialized_and_not_materialized']);

/**
 * 组能力报告单组形状（严格；无对象 ID / 命令键 / 路径 / 正文）。
 * group 必须属于 HARD_DELETE_REQUIRED_GROUPS——未知组在上层枚举门即拒绝。
 */
export const HardDeleteGroupCapabilitySchema = z
  .object({
    group: z.string().min(1).max(64),
    scanner_present: z.boolean(),
    executor_present: z.boolean(),
    verifier_present: z.boolean(),
    plan_bound: z.boolean(),
    evidence_code: HardDeleteGroupEvidenceCodeEnum,
  })
  .strict();
export type HardDeleteGroupCapability = z.infer<typeof HardDeleteGroupCapabilitySchema>;

/** 整份报告（严格；groups 恰好覆盖全部必续组，重复/缺失/未知全拒） */
export const HardDeleteCapabilityReportSchema = z
  .object({
    groups: z.array(HardDeleteGroupCapabilitySchema),
  })
  .strict();
export type HardDeleteCapabilityReport = z.infer<typeof HardDeleteCapabilityReportSchema>;

/** 固化顺序的必续组清单（与 kernel 权威表同源同序，供报告构造与静态断言共用） */
export const HARD_DELETE_REPORT_GROUP_ORDER: readonly string[] = HARD_DELETE_REQUIRED_GROUPS;

/* ------------------------------ 外部残留断言 ------------------------------ */

/**
 * 外部持久化连接器写入点的静态声明（设计 §2 末段）。
 *
 * 这不是"可删除组"：external_residue 的能力永远不能被证明为"已删除"，只能被证明为
 * "本机当前不存在这样的写入点"。因此它只作边界声明，且必须由调用方给出**可判定的
 * 静态事实**：当前生产代码中外部持久化写入点的枚举结果（空数组 = 无）。
 *
 * 任何非空枚举都不得阻断 completed（Q4 裁决），但必须在 Receipt/预览的边界声明中
 * 如实出现；未来若新增生产连接器，必须提升覆盖矩阵版本并把对应 adapter 纳入强制组。
 */
export const ExternalResidueDeclarationSchema = z
  .object({
    /** 当前生产枚举到的外部持久化写入点（空 = 无；不得含目标身份，只含稳定标识） */
    connector_write_points: z.array(z.string().min(1).max(128)),
    /** 矩阵版本；与 forced groups 不同步即拒绝（防新增连接器绕过矩阵提升） */
    coverage_matrix_version: z.string().min(1).max(64),
  })
  .strict();
export type ExternalResidueDeclaration = z.infer<typeof ExternalResidueDeclarationSchema>;

/**
 * 外部残留在界矩阵版本。
 *
 * **必须与权威 `ERASURE_MATRIX_VERSION` 同值同源**（D3b-6-1 接线时暴露的坑）：
 * 我在 D3b-6-0 另立了一个字面量 `'gp-erasure-coverage-v1'`，而计划的
 * `coverage.coverage_matrix_version` 用的是 `domain-erasure.ts` 的
 * `ERASURE_MATRIX_VERSION = 'gp-erasure-matrix-v1'`。两者不一致使
 * `buildHardDeleteAvailableGroups` 的版本核对把所有 hard_delete 请求误判为
 * "矩阵版本漂移"（d3b-2/d3b-4 冻结回归实测失败）。
 *
 * 该检查的立法意图是"防新增连接器绕过矩阵提升"，与另一个常量同值才能表达它；
 * 若真要升版，必须改 `ERASURE_MATRIX_VERSION`（唯一权威源），这里跟着派生。
 */
export const EXTERNAL_RESIDUE_MATRIX_VERSION = ERASURE_MATRIX_VERSION;

/* ------------------------------ 组可用性收敛 ------------------------------ */

/**
 * **非副本组**封闭集合（D3b-6-5c 立法，路径 A）。
 *
 * 这几组不是"一组可擦除的用户数据副本"，而是擦除机制自身的收尾/治理事务：
 *  - `erasure_maintenance`：阶段 11 的 PlanBody DEK 吊销 + 双槽/journal/哨兵
 *    物理收敛。那些资产**本身就是 journal 状态机的一部分**，不针对任何用户
 *    数据副本；把它当副本组要 scanner/executor/verifier 三件套，等于要求
 *    "擦除机制再擦一遍自己"，语义上不成立。
 *
 * 因此它们的可用性判据**不是** `scanner && executor && verifier && plan_bound`
 * （那是副本组判据），而是各自的结构性证明（见 `NON_COPY_GROUP_PREDICATE`）。
 * 若强行套用副本组判据，该组会永远缺组，hardDelete 被一个不存在的缺口挡住。
 *
 * 边界：本集合**只放宽判据，不放宽硬门**——这组仍必须在报告中出现且通过
 * 自己的判据，缺报告/判据失败一律 ERR_ERASURE_GROUP_UNAVAILABLE。
 */
export const HARD_DELETE_NON_COPY_GROUPS = Object.freeze([
  'erasure_maintenance',
] as const);
export type HardDeleteNonCopyGroup = (typeof HARD_DELETE_NON_COPY_GROUPS)[number];

export function isHardDeleteNonCopyGroup(group: string): group is HardDeleteNonCopyGroup {
  return (HARD_DELETE_NON_COPY_GROUPS as readonly string[]).includes(group);
}

/**
 * 非副本组的可用性判据（逐组显式，禁止从 evidence_code 反推）。
 *
 * `erasure_maintenance` 的判据：**plan_bound 为真**（即 prepare 期已冻结完整
 * 执行承诺 `execution_plan_commitment`）。理由：该组的"擦除"由 journal 状态机
 * 的阶段 11 完成，而阶段 11 能运行的唯一前提就是有一份已冻结、已承诺的执行
 * 计划——承诺在场即证明收敛事务可被驱动。scanner/executor/verifier 三项布尔
 * 对该组**恒定 false 且如实上报**（不是缺口，是该组无此语义），不得伪装成 true。
 */
export function isNonCopyGroupAvailable(entry: {
  group: string;
  scanner_present?: boolean;
  executor_present?: boolean;
  verifier_present?: boolean;
  plan_bound: boolean;
  evidence_code?: HardDeleteGroupEvidenceCode;
}): boolean {
  if (entry.group === 'erasure_maintenance') return entry.plan_bound === true;
  return false;
}

export interface BuildAvailableGroupsInput {
  /** 本次 hard_delete 请求的全部组能力报告（可为空数组；不可用即不可用） */
  report: HardDeleteCapabilityReport;
  /** 冻结矩阵版本；与 EXTERNAL_RESIDUE_MATRIX_VERSION 不一致 → fail-closed */
  coverageMatrixVersion: string;
  /** 外部残留静态声明（可为 null = 调用方未提供；视为不可证明） */
  externalResidue: ExternalResidueDeclaration | null;
}

export interface BuildAvailableGroupsResult {
  /** 收敛后的可用组集合（恰好 = 13 个必续组；少一个即已抛错，不会返回不完整集合） */
  availableGroups: ReadonlySet<string>;
  /** 外部残留是否已被静态断言证明为"无写入点" */
  externalResidueProvenAbsent: boolean;
}

/**
 * 把逐组能力报告收敛为 availableGroups，是 hard_delete 能力门的**单一 fail-closed 入口**。
 * 五道硬门依次执行，任一不过即 ERR_ERASURE_GROUP_UNAVAILABLE：
 *  1) 报告形状严格 Schema（未知字段/非布尔/坏证据码一律拒）；
 *  2) 外部残留声明在场且矩阵版本与本次请求一致（不得以未提供/版本漂移冒充"无残留"）；
 *  3) 组名合法性：重复组、未知组拒绝（未知组不得静默忽略）；
 *  4) 恰好覆盖固化 13 组：报告缺组拒绝——缺 adapter 不是"该组为空"，
 *     空组也必须由真实扫描器证明为空；
 *  5) 每个必续组五项全真：任一项为假即拒绝，并在错误里点名该组与稳定证据码
 *     （缺 verifier / 缺 plan 绑定 / 未实现都不是"可以继续"的理由）。
 *
 * 之所以让本函数自己抛错而不是只返回集合交给 validateHardDeleteGroupCoverage：
 * 后者只看"集合里有没有这 13 个名字"，无法分辨"缺 adapter"与"真实扫过为空"。能力门必须
 * 能区分这两者，否则调用方漏调任一道门都会把缺口放行。validateHardDeleteGroupCoverage
 * 仍由 D3b-6-1 一并调用作冗余保险，本函数不复制它的清单语义。
 *
 * 需要"缺哪组、为什么"的诊断（UI 展示）请用 collectHardDeleteCapabilityGaps——那是纯诊断，
 * 不抛错，也不得被当作放行依据。
 */
export function buildHardDeleteAvailableGroups(
  input: BuildAvailableGroupsInput,
): BuildAvailableGroupsResult {
  if (!input || typeof input !== 'object') {
    throw new StorageError('ERR_ERASURE_GROUP_UNAVAILABLE', 'hard_delete 能力报告缺失');
  }
  const parsed = HardDeleteCapabilityReportSchema.safeParse(input.report);
  if (!parsed.success) {
    throw new StorageError(
      'ERR_ERASURE_GROUP_UNAVAILABLE',
      'hard_delete 能力报告形状非法：' + parsed.error.issues.map((i) => i.path.join('.')).join(','),
    );
  }
  if (typeof input.coverageMatrixVersion !== 'string' || input.coverageMatrixVersion.length === 0) {
    throw new StorageError('ERR_ERASURE_GROUP_UNAVAILABLE', 'hard_delete 缺覆盖矩阵版本');
  }
  const decl = ExternalResidueDeclarationSchema.safeParse(input.externalResidue);
  if (!decl.success) {
    throw new StorageError(
      'ERR_ERASURE_GROUP_UNAVAILABLE',
      'hard_delete 外部残留声明缺失或非法：必须静态证明当前生产无外部持久化写入点',
    );
  }
  if (input.externalResidue!.coverage_matrix_version !== input.coverageMatrixVersion) {
    throw new StorageError(
      'ERR_ERASURE_GROUP_UNAVAILABLE',
      '外部残留声明矩阵版本与本次请求不一致：'
      + input.externalResidue!.coverage_matrix_version + ' ≠ ' + input.coverageMatrixVersion,
    );
  }

  const required = HARD_DELETE_REQUIRED_GROUPS;
  const seen = new Set<string>();
  const availableGroups = new Set<string>();
  const unavailable: Record<string, HardDeleteGroupEvidenceCode> = {};
  for (const entry of parsed.data.groups) {
    if (seen.has(entry.group)) {
      throw new StorageError('ERR_ERASURE_GROUP_UNAVAILABLE', '能力报告重复组：' + entry.group);
    }
    seen.add(entry.group);
    if (!required.includes(entry.group as (typeof required)[number])) {
      throw new StorageError('ERR_ERASURE_GROUP_UNAVAILABLE', '能力报告含未知组：' + entry.group);
    }
    // 可用性判据按组性质分流：
    //  - 非副本组（erasure_maintenance）：走结构性判据 isNonCopyGroupAvailable；
    //  - 副本组：**覆盖完成的证据码**判定（v0.2 §9.2）。
    //    布尔字段保持字面事实（not_materialized 类的端口确实不存在 ⇒ false），
    //    义务是否满足由证据码承载——含"非物化类 N/A 已满足"的混合态。
    //    若此处改回四项布尔全真，混合态覆盖完成会被误判为缺组。
    const complete = isHardDeleteNonCopyGroup(entry.group)
      ? isNonCopyGroupAvailable(entry)
      : HARD_DELETE_COVERAGE_COMPLETE_CODES.includes(entry.evidence_code);
    if (complete) {
      // 证据码必须与布尔自洽：宣称完整就不能同时挂着**缺失**码。
      // P0（复判修正）：非副本组判据成立时**只接受 `non_copy_group_bound`**。
      // 上一版还允许 `adapters_complete`（"三件套与计划绑定齐备"的冻结定义），
      // 与该组"三项恒 false"的语义事实自相矛盾——伪造报告（三项 false +
      // plan_bound=true + adapters_complete）会因此被放行（实测 availableGroups=13）。
      // 该码的冻结定义不因立法而改：立法放宽的是**判据**，不是**码的含义**。
      const allowed = isHardDeleteNonCopyGroup(entry.group)
        ? ['non_copy_group_bound']
        : HARD_DELETE_COVERAGE_COMPLETE_CODES;
      if (allowed.indexOf(entry.evidence_code) < 0) {
        throw new StorageError(
          'ERR_ERASURE_GROUP_UNAVAILABLE',
          '能力报告自相矛盾（判据成立但证据码为 ' + entry.evidence_code
          + '，应为 ' + allowed.join('/') + '）：' + entry.group,
        );
      }
      // **码与布尔必须自洽**（v0.2 §9.2 的另一半）：
      // `adapters_complete` 的冻结定义是"三件套与计划绑定齐备"——挂它就必须
      // 四布尔全真。混合态（部分类端口 N/A，布尔如实 false）只能挂
      // `mixed_materialized_and_not_materialized`。没有这道检查，
      // "false/false/false + plan_bound=true + adapters_complete" 会被当成
      // 覆盖完成放行——那正是 v0.2 裁决卡要消灭的伪造形态。
      if (entry.evidence_code === 'adapters_complete'
        && !(entry.scanner_present && entry.executor_present
          && entry.verifier_present && entry.plan_bound)) {
        throw new StorageError(
          'ERR_ERASURE_GROUP_UNAVAILABLE',
          '能力报告自相矛盾（adapters_complete 要求三件套与计划绑定齐备，'
          + '但存在缺失项）：' + entry.group,
        );
      }
      availableGroups.add(entry.group);
    } else {
      // 判据不成立时，不得挂"完整/非副本组成立"的码
      if (HARD_DELETE_COVERAGE_COMPLETE_CODES.indexOf(entry.evidence_code) >= 0
        || (isHardDeleteNonCopyGroup(entry.group) && entry.evidence_code === 'non_copy_group_bound')) {
        throw new StorageError(
          'ERR_ERASURE_GROUP_UNAVAILABLE',
          '能力报告自相矛盾（有缺失项但证据码为 ' + entry.evidence_code + '）：' + entry.group,
        );
      }
      unavailable[entry.group] = entry.evidence_code;
    }
  }
  const missing = required.filter((g) => !seen.has(g));
  if (missing.length > 0) {
    throw new StorageError(
      'ERR_ERASURE_GROUP_UNAVAILABLE',
      '能力报告缺组（缺组不等于空组，空组也须由真实扫描器证明为空）：' + missing.join(','),
    );
  }

  // external_residue 不是可删除组：v1 静态断言必须证明"当前生产无外部持久化写入点"。
  // **非空即拒绝**（P0-3 修订）：签认的冻结口径是"新增生产连接器必须先提升矩阵并纳入
  // 治理"；若允许 coverage-v1 下非空继续放行，新增连接器就能在未提升矩阵时照常执行
  // hard_delete，Q4 就形同虚设。未来版本如何处理，必须由新的矩阵版本显式立法——
  // 届时新增 connector_policy 分支，而不是在本函数里留一个"有条件放行"的口子。
  const connectorPoints = input.externalResidue!.connector_write_points;
  if (connectorPoints.length > 0) {
    throw new StorageError(
      'ERR_ERASURE_GROUP_UNAVAILABLE',
      'hard_delete v1 断言"生产无外部持久化写入点"，但发现 ' + connectorPoints.length
      + ' 个连接器写入点：' + connectorPoints.slice(0, 4).join(',')
      + '；须先提升覆盖矩阵版本并把对应 adapter 纳入强制组后才能执行',
    );
  }
  // 门 5：任一必续组五项不齐 → 拒绝。错误文案点名组与证据码，供 UI 展示"缺哪组、为什么"。
  const incomplete = required.filter((g) => !availableGroups.has(g));
  if (incomplete.length > 0) {
    throw new StorageError(
      'ERR_ERASURE_GROUP_UNAVAILABLE',
      'hard_delete 有 ' + incomplete.length + ' 个必续组适配器不完整：'
      + incomplete.map((g) => g + '=' + unavailable[g]).join(', '),
    );
  }
  const externalResidueProvenAbsent = true;
  return { availableGroups, externalResidueProvenAbsent };
}

/* ------------------------------ 纯诊断（不放行） ------------------------------ */

export interface HardDeleteCapabilityGaps {
  /** 报告未覆盖的必续组（缺条目） */
  missingGroups: string[];
  /** 重复出现的组名 */
  duplicateGroups: string[];
  /** 不在 13 组内的组名 */
  unknownGroups: string[];
  /** 在场但五项不齐的组 → 稳定证据码 */
  unavailable: Record<string, HardDeleteGroupEvidenceCode>;
  /** 五项全齐的组 */
  availableGroups: string[];
}

/**
 * 纯诊断：把能力报告的缺口枚举成稳定事实，**不抛错、不得作为放行依据**。
 * 供 UI 展示"缺哪组、为什么"与 D3b-6-2 全链脚本做负例断言使用；真正的门只有
 * buildHardDeleteAvailableGroups。
 */
export function collectHardDeleteCapabilityGaps(
  report: HardDeleteCapabilityReport,
): HardDeleteCapabilityGaps {
  const parsed = HardDeleteCapabilityReportSchema.safeParse(report);
  if (!parsed.success) {
    return {
      missingGroups: [...HARD_DELETE_REQUIRED_GROUPS],
      duplicateGroups: [],
      unknownGroups: [],
      unavailable: {},
      availableGroups: [],
    };
  }
  const required = HARD_DELETE_REQUIRED_GROUPS;
  const seen = new Set<string>();
  const duplicateGroups: string[] = [];
  const unknownGroups: string[] = [];
  const unavailable: Record<string, HardDeleteGroupEvidenceCode> = {};
  const availableGroups: string[] = [];
  for (const entry of parsed.data.groups) {
    if (seen.has(entry.group)) {
      duplicateGroups.push(entry.group);
      continue;
    }
    seen.add(entry.group);
    if (!required.includes(entry.group as (typeof required)[number])) {
      unknownGroups.push(entry.group);
      continue;
    }
    // 判据按组性质分流（与 buildHardDeleteAvailableGroups 同口径）：
    // 诊断函数必须与能力门给出一致的可用/不可用划分，否则 UI 展示会与
    // 实际放行结果漂移（"诊断说缺、门却放行"）。
    const complete = isHardDeleteNonCopyGroup(entry.group)
      ? isNonCopyGroupAvailable(entry)
      // v0.2 §9.2：副本组的可用性由**覆盖完成的证据码**判定，不是四项布尔全真。
      // 布尔保持字面事实（not_materialized 类的端口确实不存在 ⇒ false），
      // 义务是否满足由证据码承载（含 N/A 已满足的混合态）。
      : HARD_DELETE_COVERAGE_COMPLETE_CODES.includes(entry.evidence_code);
    // 证据码与能力门同口径（P0 复判修正）：非副本组判据成立时**只认**
    // `non_copy_group_bound`——伪造的 `adapters_complete`（三项 false + 该码）
    // 与冻结定义自相矛盾，必须如实落到 unavailable。
    const okCode = isHardDeleteNonCopyGroup(entry.group)
      ? entry.evidence_code === 'non_copy_group_bound'
      : HARD_DELETE_COVERAGE_COMPLETE_CODES.includes(entry.evidence_code);
    if (complete && okCode) availableGroups.push(entry.group);
    else unavailable[entry.group] = entry.evidence_code;
  }
  return {
    missingGroups: required.filter((g) => !seen.has(g)),
    duplicateGroups,
    unknownGroups,
    unavailable,
    availableGroups,
  };
}

/* ------------------------------ 计划绑定 ---------------------------------- */

/**
 * 冻结计划中该组必须出现的定位符键（PlanBody/ExecutionPlan）。
 *
 * 与 D3b-4 已冻结的 PlanBody 字段逐字对齐（见 erasure-journal.ts / archive-settlement.ts）。
 *
 * **这张表只是文档索引，不是判定实现**：`isGroupPlanBound` 从不读它，而是走下面的
 * 逐组结构判定器（`GROUP_PLAN_PREDICATES`）。原因见 P0-1 修订：通用字段存在不能
 * 证明具体组已绑定——`target_groups: []` 会同时让 workspace_content、candidate_domain、
 * idempotency、workspace_derived 四个组判真，而它们在 PlanBody 里根本没有各自的独立
 * 条目。保留本表只为让"某组本应看哪个字段"可查。
 */
export const HARD_DELETE_GROUP_PLAN_FIELDS: Readonly<
  Record<string, readonly string[]>
> = Object.freeze({
  authoritative_business_content: Object.freeze(['target_groups[group=authoritative_business_content]', 'business_plan_commitment']),
  // D3b-6-5：`workspace_locator`（恰一条：四类 kinds + thread_ids/object_ids/
  // thread_message_counts/unlink_instructions + 重算承诺）已是 prepare 期冻结定位符。
  workspace_content: Object.freeze(['workspace_locator']),
  drafts_and_temp: Object.freeze(['drafts_plan']),
  event_content: Object.freeze(['target_groups[group=event_content]', 'redaction_batch_ids']),
  governance_erasable_content: Object.freeze(['governance_self_cleanup_event_ids']),
  // D3b-6-5b：`cache_locators`（五类完整清单）已是 prepare 期冻结定位符。
  // `stage_results` 仍是**动态执行结果**，不得充当 plan binding 证据（P0-1 修订第 3 条）。
  derived_index_and_cache: Object.freeze(['cache_locators']),
  backup_and_recovery: Object.freeze(['candidate_backup_ids', 'erasure_credential_id']),
  idempotency_and_execution_ledger: Object.freeze(['target_groups[group=authoritative_business_content].command_keys']),
  candidate_domain: Object.freeze(['target_groups[group=authoritative_business_content].proposal_ids']),
  workspace_derived: Object.freeze(['target_groups[group=authoritative_business_content].reminder_keys']),
  erasure_maintenance: Object.freeze(['execution_plan_commitment']),
  activation_archive: Object.freeze(['archive_plan']),
  quarantine: Object.freeze(['quarantine_plan']),
});

/** 冻结计划定位符视图（只读最小面；协调器从密封 PlanBody 派生后传入） */
export interface FrozenPlanLocatorView {
  target_groups?: unknown;
  business_plan_commitment?: unknown;
  drafts_plan?: unknown;
  redaction_batch_ids?: unknown;
  governance_self_cleanup_event_ids?: unknown;
  candidate_backup_ids?: unknown;
  erasure_credential_id?: unknown;
  archive_plan?: unknown;
  quarantine_plan?: unknown;
  /** D3b-6-1 closeout P0-2：明文/临时/恢复副本 locator 全集（backup 组 plan_bound 子证据） */
  plaintext_temp_recovery_locators?: unknown;
  /** D3b-6-5b：缓存定位符五类完整清单（derived_index_and_cache 组 plan_bound 证据） */
  cache_locators?: unknown;
  /** D3b-6-5：workspace_content 组独立冻结定位符（恰一条，含四类 kinds/thread_ids/object_ids/计数/解除指令） */
  workspace_locator?: unknown;
  execution_plan_commitment?: unknown;
}

/** 非空字符串（空串不算承诺）；非空数组/对象也不算"合法定位符"——必须过各自 Schema */
function locatorPresent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return true;
  return typeof value === 'object';
}

/* ------------------------- 定位符严格判定（closeout-3：只复用，不复制） ------------------------- */

const UuidShape = z.string().uuid();
const KeyStringShape = z.string().min(1).max(160);

/**
 * 按 group 名取出 target_groups 里那一条并**严格解析**；解析失败返回 null。
 *
 * **直接复用权威 `ErasurePlanTargetGroupSchema`**（closeout-3 修订）：上一版在这里
 * 维护了一份"同构"本地副本，随即与权威 Schema 漂移——本地 `set_null` 少了权威的
 * 可选 `container:'single'`，导致正常的入向引用清洗计划被判非法，hard_delete 会在
 * 实际可执行时错误报 plan_binding_missing。本模块**不得**再声明任何冻结 Schema 副本
 * （见文件末尾的静态守卫）；只复用它。
 */
function strictTargetGroupEntry(
  plan: FrozenPlanLocatorView,
  group: string,
): z.infer<typeof ErasurePlanTargetGroupSchema> | null {
  const groups = plan.target_groups;
  if (!Array.isArray(groups)) return null;
  for (const raw of groups) {
    if (!raw || typeof raw !== 'object') continue;
    if ((raw as Record<string, unknown>).group !== group) continue;
    const parsed = ErasurePlanTargetGroupSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }
  return null;
}

/**
 * 组 → 冻结定位符判定器（**唯一的 plan binding 权威实现**）。
 *
 * 每条判定必须回答一个具体问题："本组的 scanner 在 prepare 里把它的目标冻结到哪个
 * 字段了？" 判定失败一律 plan_binding_missing。规则：
 *  - `requireKey`：键必须真实在场（数组可以是空的：scanner 跑过 = 已证明为空）；
 *  - 组在当前 PlanBody 没有独立冻结定位符 → 恒判未绑定，无论 PlanBody 长什么样，
 *    需先为该组立法显式定位符。D3b-6-5 已为 workspace_content 立法（`workspace_locator`），
 *    D3b-6-5b 已为 derived_index_and_cache 立法（`cache_locators`）。
 */
type GroupPlanPredicate = (plan: FrozenPlanLocatorView) => boolean;

/**
 * 数组字段严格在场：必须是**数组**（空数组合法=已证明为空）且逐元素过 Schema。
 * closeout-2 之前这里只判"键非 null"，于是 `proposal_ids:'forged'` /
 * `command_keys:7` / `reminder_keys:{}` 都让对应组误判为已绑定。
 */
function strictArray(value: unknown, element: z.ZodTypeAny): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((v) => element.safeParse(v).success);
}

const GROUP_PLAN_PREDICATES: Readonly<Record<string, GroupPlanPredicate>> = Object.freeze({
  // authoritative：自身条目**严格解析通过** + business_plan_commitment 非空承诺
  authoritative_business_content(plan) {
    const entry = strictTargetGroupEntry(plan, 'authoritative_business_content');
    return !!entry && locatorPresent(plan.business_plan_commitment);
  },
  // event_content：自身条目严格通过 + redaction 批次数组严格在场
  event_content(plan) {
    const entry = strictTargetGroupEntry(plan, 'event_content');
    return !!entry && strictArray(plan.redaction_batch_ids, KeyStringShape);
  },
  // workspace_content：D3b-6-5 起有独立冻结定位符 `workspace_locator`（恰一条、
  // kinds 固定顺序、承诺由内容重算）。此前恒判未绑定（无独立定位符，D3b-6-0 F1）；
  // 现在据**真实冻结内容**判定——数组可空（已证明为空），但键必须真实在场。
  workspace_content(plan) {
    const loc = plan.workspace_locator;
    if (!Array.isArray(loc) || loc.length !== 1) return false;
    const entry = loc[0] as Record<string, unknown>;
    // 四项内容键必须全部在场（缺键即未绑定：计划必须显式冻结"此处无"）
    if (!Array.isArray(entry.thread_ids)) return false;
    if (!Array.isArray(entry.object_ids)) return false;
    if (!Array.isArray(entry.unlink_instructions)) return false;
    if (entry.thread_message_counts === null
      || typeof entry.thread_message_counts !== 'object') return false;
    // 合法持久化形态（旧四类或新五类）均可：kinds 固定顺序与承诺各自按对应
    // 形态核对（旧四类按旧四类重算、新五类按五类重算），伪造承诺即未绑定。
    return isValidPersistedWorkspaceLocator(entry);
  },
  // drafts_and_temp：直接复用权威 ErasureDraftsPlanSchema（含必填
  // file_present_at_plan——本地副本曾漏掉它，真实 drafts_plan 会被 strict 拒绝）。
  drafts_and_temp(plan) {
    return ErasureDraftsPlanSchema.safeParse(plan.drafts_plan).success;
  },
  // governance_erasable_content：治理自清理事件 ID 严格字符串数组（空=本次无治理事件）
  governance_erasable_content(plan) {
    return strictArray(plan.governance_self_cleanup_event_ids, KeyStringShape);
  },
  // derived_index_and_cache（D3b-6-5b hardening P0-2；D3b-6-5b-2 v0.2 §5.1 再修订）：
  // prepare 期冻结 `cache_locators` 必须**严格解析通过**，且**五类逐类有合法绑定**：
  //  - 物化类（当前仅 view_cache）必须携带真实 locator（entries + 重算承诺）；
  //  - 非物化类必须携带 `not_materialized` + 与权威逐字一致的 `matrix_version`。
  //
  // v0.2 修订：旧实现要求"五类全部无 gap 占位"才判绑定——那让**版本化的合法
  // 非物化证明**反而使 plan_bound 为假。现按逐类义务模型判定：
  // `not_materialized` 是 prepare 期冻结的**正面证据**，因此 plan_bound 可为真；
  // 真正决定组是否 complete 的是 executor/verifier 义务，那由 coordinator 的
  // 逐类义务判定 + `mixed_materialized_and_not_materialized` 承载（见 §3.2）。
  //
  // `stage_results` 是动态执行结果，仍不得充当 prepare 期证据。
  derived_index_and_cache(plan) {
    const parsed = ErasureCacheLocatorsSchema.safeParse(plan.cache_locators);
    if (!parsed.success) return false;
    // 五类逐类核对注册表状态与 locator 形态一致
    for (const loc of parsed.data) {
      const status = cacheProviderStatus(loc.kind);
      if (!status) return false; // 未在显式注册表中 ⇒ 不是合法绑定
      if (status.status === 'materialized') {
        // 物化类必须是真实 locator 形态（判别联合已保证：gap 分支 kind 不同）
        if (loc.kind !== 'view_cache') return false;
        if ((loc as { entries?: unknown }).entries === undefined) return false;
      } else {
        // 非物化类必须是 not_materialized + 矩阵版本逐字一致
        const gap = loc as { evidence_gap?: string; matrix_version?: string };
        if (gap.evidence_gap !== CACHE_GAP_NOT_MATERIALIZED) return false;
        if (gap.matrix_version !== ERASURE_MATRIX_VERSION) return false;
      }
    }
    return true;
  },
  // backup_and_recovery：候选备份 ID 严格字符串数组 + 统一擦除凭证 ID 非空
  backup_and_recovery(plan) {
    return strictArray(plan.candidate_backup_ids, KeyStringShape)
      && locatorPresent(plan.erasure_credential_id);
  },
  // idempotency：authoritative 条目的 command_keys 严格字符串数组
  idempotency_and_execution_ledger(plan) {
    const entry = strictTargetGroupEntry(plan, 'authoritative_business_content');
    return !!entry && strictArray(entry.command_keys, KeyStringShape);
  },
  // candidate_domain：authoritative 条目的 proposal_ids 严格 UUID 数组
  candidate_domain(plan) {
    const entry = strictTargetGroupEntry(plan, 'authoritative_business_content');
    return !!entry && strictArray(entry.proposal_ids, UuidShape);
  },
  // workspace_derived：authoritative 条目的 reminder_keys 严格字符串数组
  workspace_derived(plan) {
    const entry = strictTargetGroupEntry(plan, 'authoritative_business_content');
    return !!entry && strictArray(entry.reminder_keys, KeyStringShape);
  },
  // erasure_maintenance：只有完整执行承诺非空可证（PlanBody 自身承诺），无独立目标定位符
  erasure_maintenance(plan) {
    return locatorPresent(plan.execution_plan_commitment);
  },
  /**
   * activation_archive：hard_delete 下归档组必须**双 purpose 且全部 revoke_whole**。
   *
   * 空数组不得判绑定（closeout-2）：设计 §2 冻结 activation_archive = "同一 settlement
   * 双 revoke_whole"，而 `[]` 是"没有归档 purpose"（未迁移的自用库才会出现）——
   * 把 [] 当绑定等于让"归档组从未建立"冒充"已证明吊销"。非空必须过
   * ErasureArchivePlanSchema（严格条目 + 双 purpose + 固定顺序 + purpose 唯一），
   * 且**逐条 action === 'revoke_whole'**。
   *
   * 注：soft（非 hard_delete）允许 reseed_filtered/none，那是 D3b-6-1 的场景——
   * 本谓词是 hard_delete 能力门专用，故只认 revoke_whole。
   */
  activation_archive(plan) {
    const parsed = ErasureArchivePlanSchema.safeParse(plan.archive_plan);
    if (!parsed.success) return false;
    const entries = parsed.data;
    if (entries.length === 0) return false; // [] ≠ 已绑定
    return entries.length === 2 && entries.every((e) => e.action === 'revoke_whole');
  },
  /**
   * quarantine：完整严格计划（ErasureQuarantinePlanSchema）。
   * 必须核 locator 类型与 disposition、quarantine_before_file_sha256、
   * records_commitment 与 expected_after_records_commitment 双承诺——
   * Schema 的 superRefine 已强制 group_present⇄record_total/locators 等不变量。
   */
  quarantine(plan) {
    return ErasureQuarantinePlanSchema.safeParse(plan.quarantine_plan).success;
  },
  /**
   * 伪组 `plaintext_recovery`（D3b-6-1 closeout P0-2）：明文/临时/恢复副本 locator 全集。
   * 它不是一个可控副本组，而是 backup 组 plan_bound 的**子证据**——
   * 必须过权威 `ErasurePlaintextLocatorsSchema` 严格解析（kind 封闭枚举、rel 固定根
   * 白名单、before_sha256=Hex64、action='delete'、(kind,rel) 唯一）。空数组合法
   * （扫描器已运行并证明无副本）；undefined/伪形状 → 未绑定。
   */
  plaintext_recovery(plan) {
    return ErasurePlaintextLocatorsSchema.safeParse(plan.plaintext_temp_recovery_locators).success;
  },
});

/**
 * 严格逐组判定该组是否与冻结计划定位符绑定。
 *
 * 不复用 `HARD_DELETE_GROUP_PLAN_FIELDS` 的字段存在性检查——那种"通用字段存在即算
 * 绑定"会把一个 target_groups 空数组同时当成四个组都已证明为空（P0-1）。本函数改为
 * 逐组走 `GROUP_PLAN_PREDICATES`，对没有独立冻结定位符的组恒判未绑定。
 */
export function isGroupPlanBound(group: string, plan: FrozenPlanLocatorView): boolean {
  const predicate = GROUP_PLAN_PREDICATES[group];
  if (!predicate) return false;
  if (!plan || typeof plan !== 'object') return false;
  return predicate(plan);
}

/* --------------------- D3b-6-5b-2 逐类义务判定（v0.2 §3） --------------------- */

/**
 * `derived_index_and_cache` 组的**逐类义务判定**（纯函数，供 coordinator 复用）。
 *
 * v0.2 必修 P0-3 的核心：不能把不存在的端口伪装为 `true`，也不能把"无义务"
 * 与"未满足"混为一谈。故义务模型按**类状态**分流：
 *
 * ```
 * materialized    ⇒ locator / executor / verifier / plan_binding 全部 required
 * not_materialized ⇒ locator: n/a、executor: n/a_satisfied、verifier: n/a_satisfied、
 *                    plan_binding: required（版本化声明已冻结进 PlanBody）
 * ```
 *
 * **`n_a` 不是 `satisfied: true` 的同义词**：`n_a: true` 表示"义务不存在"，
 * `satisfied: true` 表示"义务被满足"。报告消费方据此可区分二者。
 *
 * @param kind 缓存类别
 * @param evidence 协调器从真实 deps 与冻结计划派生的**字面事实**
 */
export function evaluateCacheKindDuty(
  kind: string,
  evidence: {
    /** 该类的真实 locator 是否在场（仅 materialized 有意义） */
    locator_present: boolean;
    /** 该类的真实 executor 端口是否在场（字面事实，非"义务满足"） */
    executor_port_present: boolean;
    /** 该类的真实 verifier 端口是否在场（字面事实，非"义务满足"） */
    verifier_port_present: boolean;
    /** 该类的 prepare 期冻结证据是否合法（plan binding） */
    plan_binding_ok: boolean;
  },
): {
  kind: string;
  status: CacheMaterializationStatus | null;
  /** 逐类义务是否满足（per-kind 判定的唯一结论） */
  satisfied: boolean;
  locator_required: boolean;
  locator_satisfied: boolean;
  executor_required: boolean;
  /** executor 义务不存在（N/A）——不是"端口存在" */
  executor_n_a: boolean;
  executor_satisfied: boolean;
  verifier_required: boolean;
  verifier_n_a: boolean;
  verifier_satisfied: boolean;
  plan_binding_satisfied: boolean;
} {
  const status = cacheProviderStatus(kind);
  if (!status) {
    // 未在显式注册表中：既不是物化也不是合法非物化 ⇒ 义务直接不满足（fail-closed）。
    // **不得**把"未注册"自动当作 not_materialized（必修 P0-1）。
    return {
      kind, status: null, satisfied: false,
      locator_required: true, locator_satisfied: false,
      executor_required: true, executor_n_a: false, executor_satisfied: false,
      verifier_required: true, verifier_n_a: false, verifier_satisfied: false,
      plan_binding_satisfied: false,
    };
  }
  if (status.status === 'materialized') {
    const locatorOk = evidence.locator_present;
    const executorOk = evidence.executor_port_present;
    const verifierOk = evidence.verifier_port_present;
    const planOk = evidence.plan_binding_ok;
    return {
      kind, status: 'materialized',
      satisfied: locatorOk && executorOk && verifierOk && planOk,
      locator_required: true, locator_satisfied: locatorOk,
      executor_required: true, executor_n_a: false, executor_satisfied: executorOk,
      verifier_required: true, verifier_n_a: false, verifier_satisfied: verifierOk,
      plan_binding_satisfied: planOk,
    };
  }
  // not_materialized：locator/executor/verifier 义务不存在（N/A 已满足），
  // 唯一硬义务是 plan_binding（版本化声明已冻结进 PlanBody）。
  return {
    kind, status: 'not_materialized',
    satisfied: evidence.plan_binding_ok,
    locator_required: false, locator_satisfied: true,
    executor_required: false, executor_n_a: true, executor_satisfied: true,
    verifier_required: false, verifier_n_a: true, verifier_satisfied: true,
    plan_binding_satisfied: evidence.plan_binding_ok,
  };
}

/**
 * 组级汇总判据（v0.2 §3.2）：由逐类义务结果推导组证据码与覆盖完成性。
 *
 * - 全部 materialized 且各自义务满足 ⇒ `adapters_complete`；
 * - **混合**（部分 materialized + 部分 not_materialized）且各自义务满足 ⇒
 *   `mixed_materialized_and_not_materialized`；
 * - 任一义务不满足 ⇒ 按缺失项归并（最严重优先）。
 */
/**
 * 组级汇总判据（v0.2 §3.2）：由逐类义务结果推导组证据码与覆盖完成性。
 *
 * - 全部 materialized 且各自义务满足 ⇒ `adapters_complete`；
 * - **混合**（部分 materialized + 部分 not_materialized）且各自义务满足 ⇒
 *   `mixed_materialized_and_not_materialized`；
 * - 任一义务不满足 ⇒ 按缺失项归并（最严重优先）。
 *
 * `evidence` 为**逐类字面事实**（协调器从真实 deps 与冻结计划派生）。
 * 省略时视为"全部义务满足"（供纯函数自检与负例构造使用）。
 */
export function summarizeCacheGroupDuty(
  kinds: readonly string[],
  evidence?: Record<string, {
    locator_present: boolean;
    executor_port_present: boolean;
    verifier_port_present: boolean;
    plan_binding_ok: boolean;
  }>,
): {
  coverage_complete: boolean;
  evidence_code: HardDeleteGroupEvidenceCode;
  per_kind: ReadonlyArray<ReturnType<typeof evaluateCacheKindDuty>>;
} {
  const allOk = {
    locator_present: true, executor_port_present: true, verifier_port_present: true,
    plan_binding_ok: true,
  };
  const perKind = kinds.map((k) => evaluateCacheKindDuty(k, (evidence && evidence[k]) || allOk));
  const allSatisfied = perKind.every((k) => k.satisfied);
  const hasNotMaterialized = perKind.some((k) => k.status === 'not_materialized');
  const allMaterialized = perKind.every((k) => k.status === 'materialized');
  if (allSatisfied && allMaterialized) {
    return { coverage_complete: true, evidence_code: 'adapters_complete', per_kind: perKind };
  }
  if (allSatisfied && hasNotMaterialized) {
    return {
      coverage_complete: true,
      evidence_code: 'mixed_materialized_and_not_materialized',
      per_kind: perKind,
    };
  }
  // 归并缺失码（最严重优先）
  const anyUnknown = perKind.some((k) => k.status === null);
  const anyPlanMissing = perKind.some((k) => !k.plan_binding_satisfied);
  const anyVerifierMissing = perKind.some((k) => k.verifier_required && !k.verifier_satisfied);
  const anyExecutorMissing = perKind.some((k) => k.executor_required && !k.executor_satisfied);
  const anyScannerMissing = perKind.some((k) => k.locator_required && !k.locator_satisfied);
  const code: HardDeleteGroupEvidenceCode = anyUnknown
    ? 'not_implemented'
    : anyPlanMissing ? 'plan_binding_missing'
      : anyVerifierMissing ? 'verifier_missing'
        : anyExecutorMissing ? 'executor_missing'
          : anyScannerMissing ? 'scanner_missing'
            : 'not_implemented';
  return { coverage_complete: false, evidence_code: code, per_kind: perKind };
}

/* ------------------------------ 组实现状态 ------------------------------ */

/**
 * 单组能力基线（**逐组显式四项布尔**，P0-2 closeout-2 修订）。
 *
 * 上一版用"单一 evidence_code → 全局缺项表"推导四项布尔，被证明无法表达
 * "一个组同时缺两项"的真实情形：备份组 scanner 实际在场（生产 runtime 已注入
 * `listActiveBackups`），但 executor 与 verifier 都不成立（coordinator 没收到
 * `backupService`/`deletionRunner`，活体终验 `verifyErasureRevocation` 也缺）。
 * 单一码 `scanner_missing` 推导出的四项是 scanner=false/executor=true/
 * verifier=true——**三项全写反**。故改为逐组直接写四项事实，不再经全局码推导。
 */
export interface HardDeleteGroupBaseline {
  scanner_present: boolean;
  executor_present: boolean;
  verifier_present: boolean;
  plan_bound: boolean;
  evidence_code: HardDeleteGroupEvidenceCode;
}

/** 四项全真的共享基线（避免逐组重复字面量，并让"全真"只有一个来源） */
const ALL_TRUE: HardDeleteGroupBaseline = Object.freeze({
  scanner_present: true, executor_present: true, verifier_present: true,
  plan_bound: true, evidence_code: 'adapters_complete',
});

/**
 * 当前平台（triple_authoritative 文件端 + 生产运行时接线）的组能力基线。
 *
 * **本表是 D3b-6-0 的保守下界，不是"完整清单"**（P0-2 两次修订）：每组四项布尔
 * 逐项来自真实依赖核对，禁止从预置 complete 开始。D3b-6-1 的模块私有构造器必须
 * 对真实 deps 做 typeof 判定后才允许升级。
 *
 * 逐组依据（closeout-2 复核 electron/lib/erasure/erasure-runtime.cjs 与
 * erasure-coordinator.cjs 的真实接线）：
 *  - authoritative_business_content：eraseDomainObjects + 入向引用清洗 + terminalVerify
 *    + 条目自带 object_ids/command_keys/proposal_ids/reminder_keys → 四项全真。
 *  - event_content：redactEventTriples + verifyEventClosure + redaction_batch_ids → 全真。
 *  - governance_erasable_content：selfCleanErasureGovernanceEvents + 治理字段复核
 *    + governance_self_cleanup_event_ids → 全真。
 *  - idempotency / candidate_domain / workspace_derived：与 authoritative 共用同一条
 *    target_groups 条目的 command_keys / proposal_ids / reminder_keys，共用
 *    markCommandErased / eraseDomainObjects → 全真。
 *  - **backup_and_recovery（真实缺项不是 scanner）**：生产 runtime **已注入**
 *    `listActiveBackups`（scanner 在场），但 coordinator 未收到 `backupService` /
 *    `deletionRunner`（executor 不成立），活体终验 `verifyErasureRevocation`
 *    因缺 backupService 也不成立（verifier 不成立）；candidate_backup_ids +
 *    erasure_credential_id 是 prepare 期冻结定位符（plan_bound 真）。
 *    → scanner=true、executor=false、verifier=false、plan_bound=true。
 *  - activation_archive：settleArchives + verifySettlementChainFromDisk 已接线；
 *    但 hard_delete 要求双 purpose 双 revoke_whole，prepare 侧据实冻结 → 全真。
 *  - quarantine：cleanQuarantine + quarantine verifyConverged 已接线，
 *    `deps.listQuarantineLocators` 在 runtime 已注入，quarantine_plan 在场 → 全真。
 *  - drafts_and_temp：Drafts.readDraftsStrict/applySubsetFilter 已接线，
 *    drafts_plan 在场 → 全真。
 *  - derived_index_and_cache：clearCachesAndDerivatives 端口在，但**无 prepare 期
 *    冻结定位符**（stage_results 是动态结果）→ 只 plan_bound 为假。
 *  - workspace_content：D3b-6-5 起有独立冻结定位符 `workspace_locator`（四类 kinds +
 *    thread_ids/object_ids/thread_message_counts/unlink_instructions + 重算承诺）。
 *    四类是真实对象类型且引用语义独立（message.thread_id 为 required-uuid，
 *    必须随线程删除），不得并入邻组冒充满备 → 四项全真。
 *    executor 与 authoritative 共用 eraseDomainObjects（按对象 ID 擦除，
 *    不区分 type），但 plan_bound 由**本组自己的**定位符证明。
 *  - erasure_maintenance：D3b-6-5c 立法为**非副本组**。三项恒 false 是语义事实
 *    （收敛属 journal 状态机，非副本组擦除），plan_bound 走执行承诺谓词（在场为真），
 *    证据码为 `non_copy_group_bound`（不是缺失码，可用性按 plan_bound 判定）。
 */
export const HARD_DELETE_GROUP_BASELINE: Readonly<
  Record<string, HardDeleteGroupBaseline>
> = Object.freeze({
  authoritative_business_content: ALL_TRUE,
  event_content: ALL_TRUE,
  governance_erasable_content: ALL_TRUE,
  idempotency_and_execution_ledger: ALL_TRUE,
  candidate_domain: ALL_TRUE,
  workspace_derived: ALL_TRUE,
  activation_archive: ALL_TRUE,
  quarantine: ALL_TRUE,
  drafts_and_temp: ALL_TRUE,
  // 备份组：scanner 在场（runtime 已注入 listActiveBackups），executor+verifier 同时缺失。
  // evidence_code 按"最严重优先"取 verifier_missing（归并方向与 baselineEvidenceCode 一致：
  // 缺项全貌由四项布尔承载，单码只是稳定文案）。
  backup_and_recovery: Object.freeze({
    scanner_present: true, executor_present: false, verifier_present: false,
    plan_bound: true, evidence_code: 'verifier_missing',
  }),
  // 缓存组（D3b-6-5b 建立 view_cache 四要素；D3b-6-5b-2 v0.2 完成非物化豁免立法）：
  // `listCacheLocators` / `clearCacheKind` / `verifyCacheKindLive` 端口已真实注入，
  // `cache_locators` 已纳入 prepare 冻结，且版本化 provider registry 显式覆盖五类
  // （view_cache 物化 + 四类 not_materialized）。
  //
  // 布尔字段保持**字面事实**（v0.2 §9.2，不得把 N/A 写成端口存在）：
  //  - scanner_present: true（registry 查询 + view 真实扫描器在场）；
  //  - executor_present: **false**——`clearCacheKind` 端口存在，但四类无 executor
  //    且其义务为 N/A（不是端口存在）。如实报 false，不伪造；
  //  - verifier_present: **false**——同理，四类 verifier 义务为 N/A。
  //  - plan_bound: **true**——五类逐类有合法 prepare 期冻结证据
  //    （view 真实 locator + 四类版本化非物化声明）。
  // 证据码为混合态覆盖完成：`mixed_materialized_and_not_materialized`。
  // **不得**写 `adapters_complete`（那会把"四类没有端口"读成"四类端口齐备"）。
  derived_index_and_cache: Object.freeze({
    scanner_present: true, executor_present: false, verifier_present: false,
    plan_bound: true, evidence_code: 'mixed_materialized_and_not_materialized',
  }),
  // workspace_content：D3b-6-5（路径 A：补独立证据源）。四类 kind 是真实对象类型
  // （objects.ts 独立 Schema）且有独立引用语义（message.thread_id 为 required-uuid，
  // 必须随线程删除），不能并入邻组冒充满备。prepare 现冻结独立定位符
  // `workspace_locator`，executor 走 eraseDomainObjects（按对象 ID 擦除，
  // 不区分 type），verifier 活体重读副本桶。
  workspace_content: ALL_TRUE,
  // erasure_maintenance：D3b-6-5c（路径 A：立法为非副本组）。该组不是"一组可擦除的
  // 用户数据副本"，而是擦除机制自身的收尾事务——阶段 11 的 PlanBody DEK 吊销 +
  // 双槽/journal/哨兵物理收敛本就是 journal 状态机的一部分，不针对任何副本。
  // 故 scanner/executor/verifier **恒为 false 且如实上报**（不是缺口，是该组无此
  // 语义）；plan_bound 走 execution_plan_commitment 谓词（承诺在场时为真）。
  // 可用性由 isNonCopyGroupAvailable 按 plan_bound 判定，不走副本组四布尔判据。
  erasure_maintenance: Object.freeze({
    scanner_present: false, executor_present: false, verifier_present: false,
    plan_bound: true, evidence_code: 'non_copy_group_bound',
  }),
});

/**
 * 逐组基线 → 稳定证据码（四项布尔 → 单码的**唯一**归并方向）。
 *
 * 为什么还需要归并：报告 Schema 的 evidence_code 是单值封闭枚举（主进程/UI 只消费
 * 它做稳定文案），但一组可能同时缺多项——这里按"最严重优先"取一个码：
 * not_implemented > plan_binding_missing > verifier_missing > executor_missing
 * > scanner_missing > adapters_complete。缺项全貌仍由四项布尔承载，不丢信息。
 *
 * **必须传 group**（复判 P0 修正）：`non_copy_group_bound` 只对非副本组合法。
 * 任意"三项 false + plan_bound=true"的**副本组**若被归并成该码，会与该码的冻结
 * 定义（非副本组且判据成立）矛盾——能力门会把它放行，而它的三件套明明缺失。
 * group 参数使归并方向由组性质决定，而不是由布尔巧合决定。
 *
 * 注意：`baselineEvidenceCode` 只从逐组显式布尔归并出文案码，**不得反向用单码
 * 推导布尔**（那正是 closeout-2 修掉的 second-hop 错误：备份组真实缺
 * executor+verifier，单码只能表达一项）。
 */
export function baselineEvidenceCode(
  b: HardDeleteGroupBaseline,
  group?: string,
): HardDeleteGroupEvidenceCode {
  // 非副本组：三件套恒 false 是该组的语义事实（不是缺口），判据另走 plan_bound。
  // 只有立法认定的非副本组才允许产出该码（closeout 要求 2：感知 group，
  // 防止未来任意副本组被布尔巧合误标为非副本组）。
  if (group !== undefined && isHardDeleteNonCopyGroup(group)) {
    return b.plan_bound ? 'non_copy_group_bound' : 'not_implemented';
  }
  // 缓存组（D3b-6-5b-2）：码由**逐类义务判定 + registry** 真实推导，不由布尔归并。
  // 布尔保持字面事实（非物化类端口不存在 ⇒ false），无法表达"混合态覆盖完成"，
  // 若走归并会得出 plan_binding_missing 而把已立法的合法态误判为缺组。
  if (group === 'derived_index_and_cache') {
    return summarizeCacheGroupDuty(CACHE_LOCATOR_KIND_ORDER).evidence_code;
  }
  if (b.scanner_present && b.executor_present && b.verifier_present && b.plan_bound) {
    return 'adapters_complete';
  }
  if (!b.scanner_present && !b.executor_present && !b.verifier_present) return 'not_implemented';
  if (!b.plan_bound) return 'plan_binding_missing';
  if (!b.verifier_present) return 'verifier_missing';
  if (!b.executor_present) return 'executor_missing';
  return 'scanner_missing';
}

/**
 * 构造"当前平台能力基线"报告（供 D3b-6-1 之前的负例与静态断言）。
 * 四项布尔**逐字来自 HARD_DELETE_GROUP_BASELINE**，不做任何推导；
 * evidence_code 由 baselineEvidenceCode 归并。这不是可用报告：
 * buildHardDeleteAvailableGroups 一定因不完整组抛 ERR_ERASURE_GROUP_UNAVAILABLE，
 * hard_delete 在生产保持 BLOCKED。
 */
export function buildPlatformHardDeleteReport(): HardDeleteCapabilityReport {
  const groups = HARD_DELETE_REQUIRED_GROUPS.map((group) => {
    const b = HARD_DELETE_GROUP_BASELINE[group] ?? HARD_DELETE_GROUP_BASELINE.workspace_content;
    // evidence_code 由归并函数产出，不从基线字面量读——保证两者永不漂移。
    // 传 group：non_copy_group_bound 只对立法认定的非副本组合法（复判 P0 修正）；
    // 缓存组则由逐类义务判定真实推导（registry 是权威，见下方特判）。
    const code = group === 'derived_index_and_cache'
      ? summarizeCacheGroupDuty(CACHE_LOCATOR_KIND_ORDER).evidence_code
      : baselineEvidenceCode(b, group);
    // 一致性校验：baseline 显式码与推导码必须相同（防止两处漂移）
    if (code !== b.evidence_code) {
      throw new Error('平台基线证据码漂移：' + group + ' baseline=' + b.evidence_code
        + ' 推导=' + code);
    }
    return {
      group,
      scanner_present: b.scanner_present,
      executor_present: b.executor_present,
      verifier_present: b.verifier_present,
      plan_bound: b.plan_bound,
      evidence_code: code,
    };
  });
  return { groups };
}

/**
 * 当前平台能力报告缺组清单（稳定顺序，供静态断言与错误文案使用）。
 *
 * **判据按组性质分流**（D3b-6-5c 路径 A，与 buildHardDeleteAvailableGroups 同口径）：
 *  - 副本组：四项布尔全真才算可用；
 *  - 非副本组（erasure_maintenance）：走结构性判据 `isNonCopyGroupAvailable`。
 *    若此处仍套四布尔，该组会永远出现在缺组清单里——那是"不存在的缺口"。
 */
export const PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS: readonly string[] =
  HARD_DELETE_REQUIRED_GROUPS.filter((g) => {
    const b = HARD_DELETE_GROUP_BASELINE[g];
    if (!b) return true;
    // 判据按组性质分流（与 buildHardDeleteAvailableGroups / collectHardDeleteCapabilityGaps
    // 三处同口径）：非副本组走结构性判据；副本组按**覆盖完成的证据码**判定。
    // 不能用四布尔——混合态（部分类非物化、端口 N/A）的布尔为 false 但覆盖完成，
    // 用布尔会把已立法的合法态误判为缺组。
    const code = baselineEvidenceCode(b, g);
    if (isHardDeleteNonCopyGroup(g)) {
      return !isNonCopyGroupAvailable({
        group: g,
        scanner_present: b.scanner_present,
        executor_present: b.executor_present,
        verifier_present: b.verifier_present,
        plan_bound: b.plan_bound,
        evidence_code: code,
      });
    }
    return HARD_DELETE_COVERAGE_COMPLETE_CODES.indexOf(code) < 0;
  });

/**
 * 当前平台的外部持久化连接器写入点静态枚举（D3b-6-1 供协调器直接构造声明用）。
 *
 * 这是**静态资产事实**：生产代码中不存在外部持久化连接器写入点（D0 资产表口径）。
 * 若未来新增生产连接器，必须同步把对应 adapter 纳入强制组并提升覆盖矩阵版本——
 * 那时这里要改为真枚举，而不是继续返回空数组。
 *
 * @returns {string[]} 连接器写入点稳定标识列表（空 = 无）
 */
export function enumerateExternalConnectorWritePoints(): string[] {
  // v1 冻结：无外部持久化连接器写入点。
  return [];
}

/**
 * 构造当前平台的外部残留静态声明（矩阵版本取 EXTERNAL_RESIDUE_MATRIX_VERSION）。
 * 供主进程能力门直接复用，避免调用方另写一份"空枚举 + 版本"的拼接。
 */
export function buildPlatformExternalResidueDeclaration(): ExternalResidueDeclaration {
  return {
    connector_write_points: enumerateExternalConnectorWritePoints(),
    coverage_matrix_version: EXTERNAL_RESIDUE_MATRIX_VERSION,
  };
}

/* ------------------------------ 阶段绑定辅助 ------------------------------ */

/**
 * 组 → 该组能力证据应能在哪些执行阶段被复核（用于 D3b-6-1 的 stage 级复核点）。
 * 与 erasure-capability.ts 的 ERASURE_STAGE_ALLOWED_PORTS 同源而非同一张表的复制：
 * 这里只声明"该组的证据必须在位图前进到哪个阶段之后仍然成立"。
 */
export const HARD_DELETE_GROUP_CHECK_STAGE: Readonly<
  Record<string, ErasurePlanStage>
> = Object.freeze({
  authoritative_business_content: 'business_erased',
  workspace_content: 'business_erased',
  drafts_and_temp: 'business_erased',
  event_content: 'events_redacted',
  idempotency_and_execution_ledger: 'commands_tombstoned',
  derived_index_and_cache: 'caches_and_derivatives_cleared',
  backup_and_recovery: 'backups_settled',
  activation_archive: 'archives_settled',
  quarantine: 'quarantine_cleaned',
  governance_erasable_content: 'governance_self_cleaned',
  erasure_maintenance: 'journal_committed',
  candidate_domain: 'business_erased',
  workspace_derived: 'business_erased',
});

/* --------------------- 反漂移守卫（closeout-3） --------------------- */

/**
 * 冻结 Schema 白名单（本模块允许声明的 Schema 名）。
 *
 * 背景教训（两轮 P0 同源）：本模块曾为了"复用"而维护 `StrictTargetGroupEntrySchema` /
 * `StrictUnlinkInstructionSchema` / `StrictDraftsPlanShape` 三份"同构副本"，随即与权威
 * Schema 漂移——本地 `set_null` 少了权威的可选 `container:'single'`，本地 drafts 副本
 * 漏了权威必填的 `file_present_at_plan`。结果是**合法 PlanBody 被判非法**，hard_delete
 * 在真实可执行时错误报 plan_binding_missing（复验探针 realDraftsPlan=false、
 * realSetNull=false）。同构副本 = 必然漂移的重复定义。
 *
 * 因此：定位符一律 import 权威 Schema；本文件若再出现任何
 * `ErasurePlanTargetGroup*` / `ErasureDraftsPlan*` / `ErasureUnlinkInstruction*` 的
 * **本地声明**，即按漂移处理。verify 脚本 H2 段会把本源码按行扫描执行这条守卫。
 */
export const HARD_DELETE_LOCAL_SCHEMA_ALLOWLIST: readonly string[] = Object.freeze([
  // 本模块自己的 API Schema（与权威 PlanBody 定位符 Schema 无关）
  'HardDeleteGroupCapabilitySchema',
  'HardDeleteCapabilityReportSchema',
  'ExternalResidueDeclarationSchema',
]);

/** 禁止在本模块本地声明的权威 Schema 名前缀（漂移哨兵，供静态守卫扫描） */
export const HARD_DELETE_FORBIDDEN_LOCAL_SCHEMAS: readonly string[] = Object.freeze([
  'ErasurePlanTargetGroup',
  'ErasureDraftsPlan',
  'ErasureUnlinkInstruction',
  'ErasureQuarantinePlan',
  'ErasureArchivePlan',
]);
