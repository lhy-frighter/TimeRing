/**
 * 数据域分类（M3·D1；9A-2a 首立两类，ErasureRequest 语义收口时拆为三类）。
 *
 * 关键边界：**共用存储基础设施 ≠ 同属一个业务内核。** 正式分三类：
 * - GrowthDomainObject（人的成长对象）：note/question/document/event/action/commitment/goal/
 *   reflection/insight/value/model/derived_artifact——可进入方向、承诺、行动、成长投影与
 *   （经确认后的）知识/记忆。
 * - WorkspaceRecord（工作空间记录）：conversation_thread/message/conversation_turn/context_input 与
 *   草稿/临时场景记录——只是"发生过的对话与执行态"，**默认不进成长查询/投影、不被 Context Compiler
 *   自动读取、不构成长期记忆/人格/方向证据**；清空对话工作空间时随之处理。
 * - GovernanceRecord（治理/审计记录）：erasure_request（擦除请求）、migration_ledger（迁移台账），
 *   未来的 data_consent/memory_policy/exit_choice 对象化形态、erasure_receipt、权限与执行授权。**既不进成长投影，
 *   也不进普通工作空间列表**；不能因为清除对话工作空间而一起消失；导出单独成 governance_records 分区。
 *
 * 物理上三类可暂时共用同一事务协调器与文件系统（JsonFileStorage），但语义联合、投影、访问接口与
 * 导出分区必须分开（Decision 0016 / 9A-2a / ErasureRequest 语义收口评审）。
 */
import { ObjectTypeEnum, type ObjectType } from './common';
import type { AnyObject } from './objects';

/** 工作空间记录类型（对话域 + 草稿/临时场景 + 来源证据；未来其他非成长、非治理工作记录在此扩展） */
export const WORKSPACE_RECORD_TYPES = [
  'conversation_thread',
  'message',
  'conversation_turn',
  'context_input',
  'source_evidence',
] as const;
export type WorkspaceRecordType = (typeof WORKSPACE_RECORD_TYPES)[number];

/**
 * 治理/审计记录类型。当前对象化：erasure_request、migration_ledger、source_authorization；
 * 下列类型在对象化后加入：data_consent / memory_policy / exit_choice / erasure_receipt。
 */
export const GOVERNANCE_RECORD_TYPES = ['erasure_request', 'migration_ledger', 'source_authorization'] as const;
export type GovernanceRecordType = (typeof GOVERNANCE_RECORD_TYPES)[number];

const NON_GROWTH = new Set<string>([...WORKSPACE_RECORD_TYPES, ...GOVERNANCE_RECORD_TYPES]);

/** 成长域对象类型 = 全部对象类型减去工作空间记录与治理记录 */
export const GROWTH_DOMAIN_TYPES = ObjectTypeEnum.options.filter(
  (t): t is Exclude<ObjectType, WorkspaceRecordType | GovernanceRecordType> => !NON_GROWTH.has(t),
);

/**
 * M4 Step 4A（卡面第三部分）：知识枝条对象域**显式常量**。
 * 三类都属于成长域（用户资产、进成长投影与 K0→K4 知识枝条），但**晋升资格不同**：
 * - `knowledge_unit` 可作为 K1 的 ProposalRecord 晋升目标（用户确认后生成 K3 权威对象）；
 * - `knowledge_collection` / `knowledge_practice` 只能由用户在产品内直接创建/登记，
 *   **不得仅因属于成长域就自动成为 AI 可晋升类型**。
 * 这里显式登记，避免依赖「未登记补集」推导域归属。
 */
export const KNOWLEDGE_DOMAIN_TYPES = [
  'knowledge_unit',
  'knowledge_collection',
  'knowledge_practice',
] as const;
export type KnowledgeDomainType = (typeof KNOWLEDGE_DOMAIN_TYPES)[number];

/** fail-closed：显式登记的知识域类型必须确实落在成长域（防未来改域分类时静默漂移） */
for (const t of KNOWLEDGE_DOMAIN_TYPES) {
  if (!GROWTH_DOMAIN_TYPES.includes(t as (typeof GROWTH_DOMAIN_TYPES)[number])) {
    throw new Error(`知识域类型 ${t} 未落入成长域，请检查 WORKSPACE/GOVERNANCE_RECORD_TYPES 分类`);
  }
}

export function isWorkspaceRecordType(type: string): type is WorkspaceRecordType {
  return (WORKSPACE_RECORD_TYPES as readonly string[]).includes(type);
}

export function isGovernanceRecordType(type: string): type is GovernanceRecordType {
  return (GOVERNANCE_RECORD_TYPES as readonly string[]).includes(type);
}

/** 只有成长对象才返回 true；工作空间与治理记录都不是成长对象 */
export function isGrowthDomainType(type: string): boolean {
  return !isWorkspaceRecordType(type) && !isGovernanceRecordType(type);
}

/** 工作空间记录语义联合（Extract 按 type 判别式收敛） */
export type WorkspaceRecord = Extract<AnyObject, { type: WorkspaceRecordType }>;
/** 治理记录语义联合 */
export type GovernanceRecord = Extract<AnyObject, { type: GovernanceRecordType }>;
/** 人的成长域对象语义联合 */
export type GrowthDomainObject = Exclude<AnyObject, { type: WorkspaceRecordType | GovernanceRecordType }>;

/** 按数据域拆分一批对象（物理混存时的三向语义分流） */
export function partitionByDomain<T extends { type: string }>(objects: readonly T[]): {
  growth: T[];
  workspace: T[];
  governance: T[];
} {
  const growth: T[] = [];
  const workspace: T[] = [];
  const governance: T[] = [];
  for (const o of objects) {
    if (isWorkspaceRecordType(o.type)) workspace.push(o);
    else if (isGovernanceRecordType(o.type)) governance.push(o);
    else growth.push(o);
  }
  return { growth, workspace, governance };
}
