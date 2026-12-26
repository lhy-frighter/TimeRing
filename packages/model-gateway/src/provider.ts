/**
 * ModelProvider 接口 — 所有模型提供者必须实现。
 *
 * 三个实现：
 *   - DeepSeekProvider  云端 API（Level 2）
 *   - OllamaProvider    本地模型（Level 1）
 *   - RuleBasedProvider 规则降级（Level 0）
 */
import type {
  GenerateRequest,
  GenerateResult,
  ExtractRequest,
  ExtractResult,
  ProviderHealth,
} from './types';

export interface ModelProvider {
  /** 唯一标识：deepseek / ollama / rule-based */
  readonly name: string;
  /** 类型：cloud / local / rule */
  readonly type: 'cloud' | 'local' | 'rule';
  /** 能力等级 */
  readonly level: number;
  /** 人类可读的模型名 */
  readonly model: string;

  /** 健康检查：检测 provider 是否可用 */
  checkHealth(): Promise<ProviderHealth>;

  /** 文本生成 */
  generate(request: GenerateRequest): Promise<GenerateResult>;

  /** 结构化提取 */
  extract<T>(request: ExtractRequest): Promise<ExtractResult<T>>;
}

/**
 * 可注入的 fetch 实现（M0.5 密钥迁移）。
 * 桌面形态下由渲染进程注入 IPC 代理：请求经主进程转发，
 * Authorization 头由主进程从 safeStorage 解密后注入——渲染进程永远拿不到明文密钥。
 * 注入 fetchImpl 时，provider 不再自行添加 Authorization 头。
 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Provider 构造配置 */
export interface ProviderConfig {
  /** API Key（云端 provider）。桌面安全形态下留空，改用 hasApiKey + fetchImpl 代理 */
  apiKey?: string;
  /** API 基础 URL */
  baseUrl?: string;
  /** 模型名 */
  model?: string;
  /** 请求超时（毫秒） */
  timeoutMs?: number;
  /** 注入的 fetch 实现（桌面 IPC 代理）。提供后 provider 不自带 Authorization 头 */
  fetchImpl?: FetchLike;
  /** 密钥存在于主进程密钥库（渲染进程不可读明文，只影响 isConfigured/路由） */
  hasApiKey?: boolean;
}

/** 生成结果工厂 */
export function makeResult(
  provider: ModelProvider,
  text: string,
  startTime: number,
  usage?: GenerateResult['usage'],
): GenerateResult {
  return {
    text,
    provider: provider.name,
    model: provider.model,
    level: provider.level,
    latencyMs: Date.now() - startTime,
    usage,
  };
}
