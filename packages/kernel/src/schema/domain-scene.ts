/**
 * M5D：场景行动草稿的原子晋升（世界舱外部信号 → 引用 document + 真实 Action）。
 *
 * 与其他领域命令相同的纯构造工厂：只"构造并校验"一次 commitDomain 将要写入的
 * 对象与事件，不落盘。主进程在单写队列内调用，把结果交给 storage.commitDomain
 * 原子提交——citation document 与 Action 要么同时出现，要么同时不出现。
 *
 * 安全边界：
 * - renderer 只提交 scene_draft_id 与用户编辑后的行动字段；来源 URL/provider/
 *   signal_id/published_at 等出处字段一律由主进程从冻结的 Scene 状态读取后经
 *   rawInput.citation 传入（renderer 不可伪造出处）。
 * - citation document 的 ID 由规范化信号身份确定性派生：同一信号重放复用同一份
 *   citation；已存在但字段不一致时 fail-closed，绝不覆盖。
 * - 不新增对象类型：复用 document → action.why_ref_ids → reflection.action_ref_id。
 */
import { z } from 'zod';
import { AnyObjectSchema, type AnyObject } from './objects';
import { createEvent, LedgerEventSchema, type LedgerEvent } from './events';
import { deterministicUuid } from '../services/syllabus-candidates';
import { sha256Text } from '../storage/receipt';

/** 与 scene-protocol 的 isoSchema 同界：严格 ISO datetime（拒绝宽松日期串）。 */
const isoSchema = z.string().datetime();

/** citation metadata 白名单（写入 document.metadata.world_signal_citation 的全部字段）。 */
export const WorldSignalCitationSchema = z
  .object({
    version: z.literal(1),
    signal_id: z.string().min(8).max(80),
    provider: z.string().min(1).max(120),
    original_source_url: z
      .string()
      .url()
      .max(500)
      // 与 WorldSignalSchema 同边界：只接受 http(s) 一手出处（拒绝 ftp:/javascript: 等非常规 scheme）。
      .refine((value) => /^https?:\/\//i.test(value), 'original_source_url must be http(s)'),
    published_at: isoSchema.nullable(),
    observed_at: isoSchema,
    source_kind: z.enum(['news', 'research', 'social', 'aggregator', 'official']),
    statement_kind: z.enum(['factual_report', 'opinion', 'analysis', 'system_inference']),
    freshness_basis: z.enum(['published_at', 'observed_at_aggregate']),
  })
  .strict()
  // 与 WorldSignalSchema 的跨字段约束逐字同界（P1）：新鲜度依据与时间字段必须自洽。
  .superRefine((citation, ctx) => {
    if (citation.freshness_basis === 'published_at' && citation.published_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['published_at'],
        message: 'freshness_basis=published_at requires a non-null published_at',
      });
    }
    if (citation.freshness_basis === 'observed_at_aggregate' && citation.source_kind !== 'aggregator') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['freshness_basis'],
        message: 'freshness_basis=observed_at_aggregate is only allowed for source_kind=aggregator',
      });
    }
  });

export type WorldSignalCitation = z.infer<typeof WorldSignalCitationSchema>;

export const ConfirmSceneActionDraftInputSchema = z
  .object({
    /** 主进程从冻结 Scene 状态读取的出处（renderer 不可提交这些字段）。 */
    citation: WorldSignalCitationSchema,
    /** citation document 的标题 = 信号标题（主进程冻结）。 */
    citation_title: z.string().min(1).max(200),
    /** 用户最终确认的行动字段（可编辑部分）。 */
    action: z
      .object({
        title: z.string().trim().min(1).max(500),
        description: z.string().max(8000).optional(),
        due_date: z.string().nullable().optional(),
        action_kind: z.enum(['task', 'exploration', 'experiment', 'conversation', 'experience']).optional(),
        execution_mode: z.enum(['self', 'collaborate', 'delegate']).optional(),
      })
      .strict(),
    /** 行动对象 ID（主进程确定性派生，不由 renderer 提交）。 */
    action_id: z.string().uuid(),
    /** 确认时刻（主进程时钟，ISO）。 */
    confirmed_at: isoSchema,
  })
  .strict();

export type ConfirmSceneActionDraftInput = z.infer<typeof ConfirmSceneActionDraftInputSchema>;

/**
 * M5D closeout P0-8：确认输入的规范化口径（幂等指纹的唯一依据）。
 * - 字符串统一 trim；可选字段显式补默认值（description→''、due_date→null、
 *   action_kind→'task'、execution_mode→'self'），字段缺省/空串/纯空白归一到同一形态；
 * - 只保留语义字段：renderer 的瞬态状态（时间戳、随机数、未触及字段的抖动）不进入指纹。
 * 同一语义提交无论字段顺序、空白、缺省形态如何，都得到同一指纹 → 幂等重放命中首次回执；
 * 语义不同 → 指纹不同 → ERR_IDEMPOTENCY_CONFLICT。
 */
export const SceneConfirmInputSchema = z
  .object({
    scene_draft_id: z.string().trim().min(1).max(80),
    title: z.string().trim().min(1).max(500),
    description: z.string().trim().max(8000).default(''),
    due_date: z
      .string()
      .trim()
      .max(40)
      .nullable()
      .optional()
      .transform((value) => (value ? value : null)),
    action_kind: z.enum(['task', 'exploration', 'experiment', 'conversation', 'experience']).default('task'),
    execution_mode: z.enum(['self', 'collaborate', 'delegate']).default('self'),
  })
  .strict();

export type SceneConfirmInput = z.infer<typeof SceneConfirmInputSchema>;

export function canonicalSceneConfirmInput(raw: unknown): SceneConfirmInput {
  // 枚举字段先去空白再校验（z.enum 无 trim）；trim 后为空串会按非法枚举拒绝，
  // 缺省字段仍走 schema 默认值。
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const preprocessed = {
    ...source,
    action_kind: typeof source.action_kind === 'string' ? source.action_kind.trim() : source.action_kind,
    execution_mode: typeof source.execution_mode === 'string' ? source.execution_mode.trim() : source.execution_mode,
  };
  const parsed = SceneConfirmInputSchema.parse(preprocessed);
  return {
    scene_draft_id: parsed.scene_draft_id,
    title: parsed.title,
    description: parsed.description,
    due_date: parsed.due_date ?? null,
    action_kind: parsed.action_kind,
    execution_mode: parsed.execution_mode,
  };
}

/** 由规范化信号身份确定性派生 citation document ID（同信号重放 → 同 ID → 复用/冲突判定）。 */
export function worldSignalCitationDocumentId(signalId: string): string {
  return deterministicUuid(`world-signal:${signalId}:citation`);
}

/**
 * 由草稿身份确定性派生 Action ID（M5D closeout P0-1）：
 * 同一草稿的首次提交与“响应丢失后的原键重放”必须产出同一个 Action ID，
 * 幂等命中回放才能返回与首次完全一致的语义。
 */
export function sceneDraftActionId(draftId: string): string {
  return deterministicUuid(`scene-draft:${draftId}:action`);
}

/** 判定两个 citation 是否逐字段一致（title + 白名单全部字段）。 */
function sameCitation(existing: unknown, citation: WorldSignalCitation, citationTitle: string): boolean {
  if (!existing || typeof existing !== 'object') return false;
  const doc = existing as Record<string, unknown>;
  if (doc.type !== 'document') return false;
  if (String(doc.title ?? '') !== citationTitle) return false;
  if (doc.content !== '') return false;
  if (doc.source_type !== 'imported' || doc.original_format !== 'external-link') return false;
  const meta = doc.metadata && typeof doc.metadata === 'object' ? (doc.metadata as Record<string, unknown>) : {};
  const found = meta.world_signal_citation;
  if (!found || typeof found !== 'object') return false;
  const a = JSON.stringify(citation);
  const b = JSON.stringify(found);
  return a === b;
}

/**
 * 构造"确认场景行动草稿"的一次原子写入：
 * - citation document（content 恒为空串；出处只存白名单 metadata）；
 * - 真实 Action（why_ref_ids 精确指向 citation document）；
 * - 两条 content-free 事件（document_imported + action created）。
 *
 * existingCitation：按确定性 ID 从权威存储读出的既有 document（可空）。
 * 同 ID 已存在且逐字段一致 → 复用（不重复产出 document 对象与事件）；
 * 任一字段不一致 → 抛 ERR_SCENE_CITATION_CONFLICT（fail-closed，禁止覆盖）。
 */
export function buildConfirmSceneActionDraft(existingCitation: unknown, rawInput: unknown): {
  objects: AnyObject[];
  events: LedgerEvent[];
  reused_citation: boolean;
  citation_document_id: string;
} {
  const input = ConfirmSceneActionDraftInputSchema.parse(rawInput);
  const citation = input.citation;
  const citationId = worldSignalCitationDocumentId(citation.signal_id);
  const confirmedAt = input.confirmed_at;

  const objects: AnyObject[] = [];
  const events: LedgerEvent[] = [];
  let reused = false;

  if (existingCitation !== null && existingCitation !== undefined) {
    if (!sameCitation(existingCitation, citation, input.citation_title)) {
      const error = new Error('同源 citation document 已存在但内容不一致，拒绝覆盖') as Error & { code?: string };
      error.code = 'ERR_SCENE_CITATION_CONFLICT';
      throw error;
    }
    reused = true;
  } else {
    const document = AnyObjectSchema.parse({
      id: citationId,
      type: 'document',
      created_at: confirmedAt,
      updated_at: confirmedAt,
      source: 'tool',
      status: 'active',
      confidence: null,
      tags: ['world-cabin', 'external-signal'],
      title: input.citation_title,
      content: '',
      source_type: 'imported',
      original_format: 'external-link',
      metadata: {
        world_signal_citation: citation,
      },
      privacy_level: 'public',
    });
    objects.push(document);
    events.push(
      LedgerEventSchema.parse(
        createEvent('document_imported', citationId, 'document', 'user', 'tool', {
          filename: `world-signal:${citation.signal_id}`,
          format: 'external-link',
          file_size: 0,
          // P1（closeout）：正文恒为空串，这里写真实的空正文 SHA-256，
          // 不再用 signal_id 伪造内容哈希。
          content_hash: sha256Text(''),
          heading_count: 0,
          paragraph_count: 0,
        }),
      ),
    );
  }

  const action = AnyObjectSchema.parse({
    id: input.action_id,
    created_at: confirmedAt,
    updated_at: confirmedAt,
    source: 'user',
    confidence: null,
    tags: ['world-cabin', 'scene-promoted'],
    type: 'action',
    status: 'active',
    action_status: 'pending',
    title: input.action.title,
    description: input.action.description ?? '',
    due_date: input.action.due_date ?? null,
    action_kind: input.action.action_kind ?? 'task',
    execution_mode: input.action.execution_mode ?? 'self',
    why_ref_ids: [citationId],
  });
  objects.push(action);
  events.push(LedgerEventSchema.parse(createEvent('created', action.id, 'action', 'user', 'user', { object: action })));

  return {
    objects,
    events,
    reused_citation: reused,
    citation_document_id: citationId,
  };
}
