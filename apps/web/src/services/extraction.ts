/**
 * KnowledgeService — 文档导入与知识提取编排（从 DocumentImport 抽出）。
 * - 提示词统一来自 prompts.ts 的 DOCUMENT_EXTRACTION
 * - LLM JSON 一律过 zod；解析失败降级为"仅入库不提案"
 * - 隐私：文档任务默认 personal（简历、日记、课程材料从不是公共信息）
 */
import { z } from 'zod';
import type { Kernel } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { Prompts, PrivacyLevel, ModelLevel } from '@growth-partner/model-gateway';
import { parseLlmJson } from './llm';

/** 与内核 proposeChange 对齐的提案草案（先过 zod，再交给内核的 schema 二次校验） */
export const ExtractedProposalsSchema = z.object({
  proposals: z.array(z.object({
    object_type: z.enum(['goal', 'action']),
    title: z.string().min(1),
    description: z.string().optional(),
    rationale: z.string().optional(),
    impact: z.enum(['low', 'medium', 'high']).optional(),
  })).max(10).default([]),
});
export type ExtractedProposals = z.infer<typeof ExtractedProposalsSchema>;

export interface ExtractionOutcome {
  proposalsCreated: number;
  summaryCreated: boolean;
  /** 给用户的诚实信息（包括降级原因） */
  message: string;
}

/** 文档提取：LLM 输出过 zod 后才转为提案（解析失败 → 只入库不提案） */
export async function extractFromDocument(
  kernel: Kernel,
  gateway: ModelGateway,
  input: { title: string; content: string; docId: string; modelLevel: ModelLevel },
): Promise<ExtractionOutcome> {
  const excerpt = input.content.slice(0, 3000);
  const result = await gateway.generate({
    systemPrompt: '你是成长合伙人的文档分析助手。只提取文档中明确提到的目标与行动，不要编造；没有相关内容就返回空数组。只输出 JSON，不要输出其他内容。',
    prompt: `${Prompts.DOCUMENT_EXTRACTION}\n\n文档标题：${input.title}\n\n文档内容：\n${excerpt}\n\n请按以下 JSON 结构输出（每个条目会作为提案进入确认门）：\n{"proposals": [{"object_type": "goal" 或 "action", "title": "简短标题", "description": "详细描述", "rationale": "为什么这与成长相关", "impact": "low" 或 "medium" 或 "high"}]}`,
    temperature: 0.3,
    privacy: PrivacyLevel.Personal, // 文档默认 personal；public/sensitive 的标记入口随 Policy 层补充
  });

  const parsed = parseLlmJson(result.text, ExtractedProposalsSchema);
  if (!parsed || parsed.proposals.length === 0) {
    return {
      proposalsCreated: 0,
      summaryCreated: false,
      message: '模型没有从文档中提取到明确的目标或行动（已跳过提案生成，文档本身已入库）。',
    };
  }

  let created = 0;
  for (const p of parsed.proposals) {
    kernel.proposeChange({
      object_type: p.object_type,
      proposed_object: {
        type: p.object_type,
        title: p.title,
        description: p.description ?? '',
        ...(p.object_type === 'goal' ? { goal_status: 'exploring' } : { action_status: 'pending' }),
      },
      rationale: p.rationale ?? `从文档《${input.title}》中提取`,
      impact: p.impact ?? 'medium',
      triggered_by: input.docId,
      model_used: result.provider,
      confidence: result.level === ModelLevel.Level2 ? 0.75 : 0.6,
    });
    created += 1;
  }

  // 摘要派生（有提案或内容较长时生成）
  let summaryCreated = false;
  if (created > 0 || input.content.length > 200) {
    const summary = await generateSummary(gateway, input.title, input.content);
    if (summary) {
      kernel.addDerivedArtifact({
        artifact_type: 'summary',
        content: summary,
        source_document_id: input.docId,
        model_used: result.provider,
        generation_meta: { extracted_proposals: created },
      });
      summaryCreated = true;
    }
  }

  return {
    proposalsCreated: created,
    summaryCreated,
    message: `《${input.title}》已生成 ${created} 条提案，请在确认门查看。`,
  };
}

const SummarySchema = z.object({ summary: z.string().min(1) });

async function generateSummary(gateway: ModelGateway, title: string, content: string): Promise<string> {
  try {
    const result = await gateway.generate({
      systemPrompt: '你是成长合伙人的文档摘要助手。用2-3句话概括文档核心内容，标注关键事实。只输出 JSON：{"summary": "..."}',
      prompt: `标题：${title}\n\n${content.slice(0, 3000)}`,
      temperature: 0.3,
      privacy: PrivacyLevel.Personal,
    });
    const parsed = parseLlmJson(result.text, SummarySchema);
    return parsed?.summary?.trim() ?? '';
  } catch {
    return '';
  }
}
