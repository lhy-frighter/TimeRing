/**
 * DialogueService — 对话编排（从 ChatPanel 抽出）。
 * 提示词唯一来源是 model-gateway 的 prompts.ts；本服务负责情境注入与调用。
 * privacy 必填：用户自由对话默认 personal（本地优先）。
 */
import type { Kernel } from '@growth-partner/kernel';
import type { ModelGateway, ChatMessage, GenerateResult } from '@growth-partner/model-gateway';
import { Prompts, PrivacyLevel } from '@growth-partner/model-gateway';
import { formatContextForPrompt } from '@growth-partner/kernel';

export type DialogueMode = 'organize' | 'decide' | 'action' | 'review' | 'reflect';

export interface RouteInfo {
  provider: string;
  type: 'cloud' | 'local' | 'rule';
  model: string;
  dataScope: string;
}

/** 发送前路由预判——知情必须在发送之前（宪法级要求） */
export async function previewRoute(
  gateway: ModelGateway,
  privacy: PrivacyLevel = PrivacyLevel.Personal,
): Promise<RouteInfo> {
  const p = await gateway.preview({ privacy });
  const dataScope =
    p.type === 'cloud'
      ? '数据将发送至云端模型'
      : p.type === 'local'
        ? '数据不出本机'
        : '无模型，使用本地规则生成';
  return { provider: p.provider, type: p.type, model: p.model, dataScope };
}

export async function sendDialogue(
  kernel: Kernel,
  gateway: ModelGateway,
  opts: {
    mode: DialogueMode;
    text: string;
    history: ChatMessage[];
    temperature?: number;
    privacy?: PrivacyLevel;
  },
): Promise<GenerateResult> {
  const ctx = kernel.assembleContext();
  let ctxSummary = formatContextForPrompt(ctx);
  // 注入用户自述的情境快照（如有）
  const snapshot = localStorage.getItem('gp:context-snapshot');
  if (snapshot) {
    ctxSummary = `【当前情境快照】${snapshot}\n\n${ctxSummary}`;
  }

  const systemPrompt = Prompts.buildSystemPrompt(opts.mode, ctxSummary);
  return gateway.generate({
    systemPrompt,
    prompt: opts.text,
    history: opts.history,
    temperature: opts.temperature ?? (opts.mode === 'action' ? 0.5 : 0.7),
    privacy: opts.privacy ?? PrivacyLevel.Personal,
  });
}

/** 数据范围提示文案（基于实际路由预判，而非能力等级猜测） */
export function dataScopeNotice(route: RouteInfo): string {
  if (route.type === 'cloud') {
    return `发送后将使用云端模型（${route.model}）。你的消息和相关上下文会离开本机，请避免输入敏感信息。`;
  }
  if (route.type === 'local') {
    return `将使用本机模型（${route.model}），数据不离开你的设备。`;
  }
  return '当前无模型连接，使用规则模式回应。核心记录功能不受影响。';
}

/** 从 AI 回应中提取建议标题（规则模式回应无结构化内容时用用户消息兜底） */
export function suggestTitle(content: string, userFallback?: string): string {
  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
  const meaningful = lines.find((l) =>
    !l.startsWith('【规则模式】') && !l.startsWith('你可以') && !l.startsWith('-')
  ) ?? lines[0] ?? '';
  const cleaned = meaningful
    .replace(/^[#\-\d.\s、]+/, '')
    .replace(/^你说的是[：:]?\s*/, '')
    .trim();
  return cleaned.slice(0, 40) || (userFallback ?? '').slice(0, 40);
}
