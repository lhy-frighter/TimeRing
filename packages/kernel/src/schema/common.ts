/**
 * 八通用字段 — 所有十二类基础对象共享。
 * 依据《个人成长内核规范 v0.5》第三章。
 */
import { z } from 'zod';

/** 对象类型枚举 */
export const ObjectTypeEnum = z.enum([
  'note',        // 笔记：快速捕捉
  'question',    // 问题：尚未想清楚
  'document',    // 文档：导入的外部资料
  'event',       // 事件：发生了什么
  'action',      // 行动：具体下一步
  'commitment',  // 承诺：对自己的约定
  'goal',        // 目标：方向级期望
  'reflection',  // 反思：意义建构
  'insight',     // 洞察：提炼出的模式
  'value',       // 价值：什么重要
  'model',       // 个人模型：自我理解
  'derived_artifact', // 派生制品：AI 生成的摘要/计划/复盘
  'conversation_thread', // 对话线程（M3·D1·9A：对话权威容器）
  'message',     // 对话消息（M3·D1·9A：正文唯一权威副本，事件只存元数据）
  'conversation_turn', // 对话轮次执行态（M3·D1·9A-2a：工作空间记录，非成长状态）
  'context_input', // 情境输入（M3·D1·9B：用户原话/来源材料/AI提取/摘要，工作空间记录，不自动成为长期事实）
  'erasure_request', // 擦除请求（M3·D1：治理/审计类工作空间记录，只登记删除意图，D1 阶段 hardDelete 全程 BLOCKED）
  'migration_ledger', // 迁移台账（M3·D2：治理记录，legacy→file 迁移权威状态机）
  'source_evidence', // 来源证据（M4 步 2：非成长工作空间记录，一份已授权来源对应一份有界、可单独擦除的原文）
  'source_authorization', // 来源授权（M4 步 2：治理记录，授权/撤销与可重试清理意图）
  'knowledge_unit', // 知识单元（M4 步 4A·K3：用户确认后的原子知识，带原文出处与版本链）
  'knowledge_collection', // 知识集合（M4 步 4A·K2：组织知识单元，不拥有知识正文）
  'knowledge_practice', // 知识实践（M4 步 4A·K4：知识在现实行动中的验证记录，投影视图不复制正文）
]);

export type ObjectType = z.infer<typeof ObjectTypeEnum>;

/** 来源标注 — 体验语义层硬约束：每条数据必须可追溯 */
export const SourceEnum = z.enum([
  'user',           // 用户直接记录
  'ai-proposal',    // AI 提案（待确认门）
  'ai-inference',   // AI 推断（候选认识）
  'system',         // 系统生成
  'tool',           // 工具采集
]);
export type Source = z.infer<typeof SourceEnum>;

/** 对象生命周期状态 */
export const ObjectStatusEnum = z.enum([
  'proposed',   // AI 提案，待用户确认
  'active',     // 生效中
  'archived',   // 归档（不再活跃但保留）
  'deleted',    // 软删除（可恢复）
  'superseded', // 被新版本取代
]);
export type ObjectStatus = z.infer<typeof ObjectStatusEnum>;

/** 八通用字段 Schema */
export const CommonFieldsSchema = z.object({
  /** UUID v4 */
  id: z.string().uuid(),
  /** 对象类型 */
  type: ObjectTypeEnum,
  /** 创建时间 ISO 8601 */
  created_at: z.string().datetime(),
  /** 最后更新时间 ISO 8601 */
  updated_at: z.string().datetime(),
  /** 来源 */
  source: SourceEnum,
  /** 生命周期状态 */
  status: ObjectStatusEnum.default('active'),
  /** 置信度 0–1；用户记录为 null，AI 来源必填 */
  confidence: z.number().min(0).max(1).nullable(),
  /** 标签 */
  tags: z.array(z.string()).default([]),
  /** 上一版本 ID（版本取代时指向旧对象） */
  previous_version_id: z.string().uuid().nullable().optional(),
});

export type CommonFields = z.infer<typeof CommonFieldsSchema>;

/**
 * 构造通用字段的工厂函数。
 * 用户记录 confidence 为 null；AI 来源必须提供。
 */
export function createCommonFields(
  type: ObjectType,
  source: Source,
  confidence: number | null = null,
): CommonFields {
  const now = new Date().toISOString();
  // AI 来源必须有置信度
  if ((source === 'ai-proposal' || source === 'ai-inference') && confidence === null) {
    throw new Error(`AI 来源 (${source}) 必须提供 confidence 值 (0–1)`);
  }
  return {
    id: crypto.randomUUID(),
    type,
    created_at: now,
    updated_at: now,
    source,
    status: source === 'ai-proposal' ? 'proposed' : 'active',
    confidence,
    tags: [],
  };
}
