/**
 * 模型网关类型定义。
 *
 * 核心原则：
 * - 业务代码只调用抽象能力接口（generate / extract），不绑定具体模型
 * - 网关决定由规则、本地模型还是云端模型执行
 * - Level 0（无模型）下所有能力必须可降级
 */

/** 模型能力等级 */
export enum ModelLevel {
  /** 无模型：纯规则 */
  Level0 = 0,
  /** 本地模型（Ollama）可用 */
  Level1 = 1,
  /** 云端模型（DeepSeek）可用 */
  Level2 = 2,
}

/** 任务隐私级别 — 决定是否允许云端处理 */
export enum PrivacyLevel {
  /** 公开/非敏感：可走云端 */
  Public = 'public',
  /** 个人内容：优先本地，用户同意可走云端 */
  Personal = 'personal',
  /** 敏感内容：只走本地或规则，禁止云端 */
  Sensitive = 'sensitive',
}

/** 生成请求 */
export interface GenerateRequest {
  /** 系统提示词 */
  systemPrompt?: string;
  /** 用户消息 */
  prompt: string;
  /** 对话历史（多轮对话） */
  history?: ChatMessage[];
  /** 温度 0–1，默认 0.7 */
  temperature?: number;
  /** 最大输出 token */
  maxTokens?: number;
  /** 隐私级别，默认 personal */
  privacy?: PrivacyLevel;
  /** 强制使用指定 provider（测试用） */
  forceProvider?: string;
}

/** 结构化提取请求 */
export interface ExtractRequest {
  /** 待提取的文本 */
  text: string;
  /** 提取指令（自然语言描述要提取什么） */
  instruction: string;
  /** 期望的 JSON Schema（zod schema 序列化为描述） */
  schemaHint?: string;
  /** 隐私级别 */
  privacy?: PrivacyLevel;
  /** 强制使用指定 provider（测试用） */
  forceProvider?: string;
}

/** 对话消息 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** 生成结果 */
export interface GenerateResult {
  /** 生成的文本 */
  text: string;
  /** 实际使用的 provider 名称 */
  provider: string;
  /** 实际使用的模型标识 */
  model: string;
  /** 响应时的能力等级 */
  level: ModelLevel;
  /** token 使用量（如果 provider 提供） */
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  /** 处理耗时（毫秒） */
  latencyMs: number;
}

/** 提取结果 */
export interface ExtractResult<T = unknown> {
  /** 提取出的结构化数据 */
  data: T | null;
  /** 原始文本响应（解析失败时保留） */
  rawText: string;
  /** 是否成功解析为结构化数据 */
  success: boolean;
  /** 实际使用的 provider */
  provider: string;
  /** 实际使用的模型 */
  model: string;
  /** 能力等级 */
  level: ModelLevel;
  /** 处理耗时 */
  latencyMs: number;
}

/** Provider 健康状态 */
export interface ProviderHealth {
  available: boolean;
  latencyMs?: number;
  error?: string;
  lastChecked: string;
}

/** 网关状态 */
export interface GatewayStatus {
  currentLevel: ModelLevel;
  providers: Record<string, {
    available: boolean;
    type: 'cloud' | 'local' | 'rule';
    model?: string;
    latencyMs?: number;
    error?: string;
  }>;
}
