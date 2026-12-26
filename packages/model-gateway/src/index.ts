/**
 * @growth-partner/model-gateway
 *
 * 模型网关 — 内核只调用抽象能力接口（generate / extract），
 * 网关决定由规则、本地模型（Ollama）还是云端模型（DeepSeek）执行。
 *
 * Level 0：纯规则（无模型可用）
 * Level 1：本地 Ollama 可用
 * Level 2：云端 DeepSeek 可用
 *
 * 隐私路由：
 * - sensitive: 只走本地/规则
 * - personal:  本地优先
 * - public:    云端优先
 */

export { ModelGateway } from './gateway';
export type { GatewayConfig } from './gateway';

export type { ModelProvider, ProviderConfig } from './provider';

export { RuleBasedProvider, OllamaProvider, DeepSeekProvider } from './providers';

export { ModelLevel, PrivacyLevel } from './types';
export type {
  GenerateRequest,
  GenerateResult,
  ExtractRequest,
  ExtractResult,
  GatewayStatus,
  ProviderHealth,
  ChatMessage,
} from './types';

export * as Prompts from './prompts';
