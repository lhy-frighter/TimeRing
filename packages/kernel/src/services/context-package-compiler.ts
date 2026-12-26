/**
 * M4 Step 4C：Context Package 交接边界（纯函数、本地、零落盘、零模型调用）。
 *
 * 目标不是运行 Agent，而是把 4B 的情境草案冻结成 M5 AgentRuntime 可以安全
 * 消费的**有界、可解释、版本化**接口：
 *  - 输入仍走 4B 冻结的 compileKnowledgeContext（单一权威实现，不复制其语义）；
 *  - 附加 purpose（本次参考范围的服务目的）与 budget（有界）；
 *  - selection_commitment 只绑定版本、目的、anchor、generation、所选条目的
 *    id/类型与顺序（canonical JSON 后 SHA-256），**不对正文做可离线猜测的裸 SHA**；
 *  - 不含 document/ICS/Evidence Vault 原文，不含 prompt/模型名/API Key/Skill/工具；
 *  - 零写入、零 context_input、零落盘、零模型调用；renderer 不允许自行构造
 *    package，主进程必须调用本编译器重新生成。
 */

import { z } from 'zod';
import {
  compileKnowledgeContext,
  KNOWLEDGE_CONTEXT_DRAFT_MAX_ITEMS,
} from './knowledge-context-compiler';
import type { KnowledgeContextAnchorType } from './knowledge-context-compiler';
import { canonicalJson, sha256Text } from '../storage/receipt';

/** Context Package 契约版本；字段语义或绑定范围变化时必须升版本。 */
export const CONTEXT_PACKAGE_VERSION = 'gp-context-package-v1' as const;

/** 4C 提供的三种参考目的；M5 Harness 只能按目的消费，不得自行扩展语义。 */
export const CONTEXT_PACKAGE_PURPOSES = ['deliberation', 'practice_planning', 'knowledge_review'] as const;
export type ContextPackagePurpose = (typeof CONTEXT_PACKAGE_PURPOSES)[number];

/** 单份 Context Package 最多提供的条目数（与 4B 情境草案同一上限）。 */
export const CONTEXT_PACKAGE_MAX_ITEMS = KNOWLEDGE_CONTEXT_DRAFT_MAX_ITEMS;

/** 严格、版本化的 Context Package Preview Schema（main 返回给 renderer 的唯一 DTO 形状）。 */
export const ContextPackagePreviewSchema = z
  .object({
    version: z.literal(CONTEXT_PACKAGE_VERSION),
    purpose: z.enum(CONTEXT_PACKAGE_PURPOSES),
    anchor: z
      .object({
        type: z.enum(['knowledge_unit', 'knowledge_collection']),
        id: z.string().uuid(),
      })
      .strict(),
    generation: z.number().int().nonnegative(),
    selected_items: z
      .array(
        z
          .object({
            object_id: z.string().uuid(),
            object_type: z.enum(['knowledge_unit', 'knowledge_practice']),
            reason: z.string().min(1).max(300),
            provenance_ids: z.array(z.string().uuid()),
          })
          .strict(),
      )
      .max(CONTEXT_PACKAGE_MAX_ITEMS),
    blocked_items: z
      .array(
        z
          .object({
            object_id: z.string().uuid(),
            reason_code: z.string().min(1).max(120),
          })
          .strict(),
      ),
    budget: z
      .object({
        max_items: z.literal(CONTEXT_PACKAGE_MAX_ITEMS),
        selected_count: z.number().int().nonnegative(),
      })
      .strict(),
    selection_commitment: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict();

export type ContextPackagePreview = z.infer<typeof ContextPackagePreviewSchema>;

/**
 * selection_commitment：只绑定 version、purpose、anchor、generation、
 * 所选条目的 id/类型与顺序。正文、理由文本、出处列表都不参与绑定
 * （理由是给人看的解释；出处数量可在 UI 呈现，但不是承诺的一部分）。
 */
function computeSelectionCommitment(
  purpose: ContextPackagePurpose,
  anchor: { type: KnowledgeContextAnchorType; id: string },
  generation: number,
  selectedItems: ReadonlyArray<{ object_id: string; object_type: string }>,
): string {
  const binding = {
    version: CONTEXT_PACKAGE_VERSION,
    purpose,
    anchor: { type: anchor.type, id: anchor.id },
    generation,
    selected: selectedItems.map((s) => ({ object_id: s.object_id, object_type: s.object_type })),
  };
  return sha256Text(canonicalJson(binding));
}

/**
 * 编译一份有界、可解释的 Context Package Preview。
 *
 * 条目核验（活体、类型、上限、blocked 语义）完全复用 4B 冻结的
 * compileKnowledgeContext；本函数只追加 purpose / budget / commitment，
 * 不引入第二套核验逻辑。
 *
 * @param purpose     本次参考范围的服务目的（deliberation / practice_planning / knowledge_review）
 * @param anchor      用户显式选择的锚点（知识单元或集合）
 * @param selectedIds 用户显式选中的对象 id；按用户给出顺序保留，默认/推荐为空
 * @param reader      队列内/本地活体读取器：id -> 对象（不存在返回 null/undefined）
 * @param generation  当前读模型代数（进入 commitment 绑定）
 */
export function compileContextPackagePreview(
  purpose: ContextPackagePurpose,
  anchor: { type: KnowledgeContextAnchorType; id: string },
  selectedIds: string[],
  reader: (id: string) => unknown,
  generation: number,
): ContextPackagePreview {
  if (typeof purpose !== 'string' || !(CONTEXT_PACKAGE_PURPOSES as readonly string[]).includes(purpose)) {
    throw new Error('ERR_PAYLOAD');
  }
  const draft = compileKnowledgeContext(anchor, selectedIds, reader, generation);
  return {
    version: CONTEXT_PACKAGE_VERSION,
    purpose,
    anchor: draft.anchor,
    generation: draft.generation,
    selected_items: draft.selected_items,
    blocked_items: draft.blocked_items,
    budget: {
      max_items: CONTEXT_PACKAGE_MAX_ITEMS,
      selected_count: draft.selected_items.length,
    },
    selection_commitment: computeSelectionCommitment(purpose, draft.anchor, draft.generation, draft.selected_items),
  };
}
