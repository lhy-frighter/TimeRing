/**
 * DeepSeekProvider — cloud model (Level 2).
 * Calls DeepSeek API (OpenAI-compatible format).
 * Most capable but requires network and API key.
 */
import type { ModelProvider, ProviderConfig, FetchLike } from '../provider';
import type {
  GenerateRequest,
  GenerateResult,
  ExtractRequest,
  ExtractResult,
  ProviderHealth,
} from '../types';
import { ModelLevel } from '../types';

export class DeepSeekProvider implements ModelProvider {
  readonly name = 'deepseek';
  readonly type = 'cloud' as const;
  readonly level = ModelLevel.Level2;
  readonly model: string;
  private apiKey: string;
  private baseUrl: string;
  private timeoutMs: number;
  /** 注入的 fetch（桌面：主进程代理并注入 Authorization；web：直连但密钥不再经渲染进程保存） */
  private fetchFn: FetchLike;
  /** 代理形态：Authorization 由主进程注入，provider 不自带 */
  private readonly useProxy: boolean;
  /** 密钥是否存在于主进程密钥库（isConfigured 判定用） */
  private hasApiKey: boolean;

  constructor(config: ProviderConfig = {}) {
    this.apiKey = config.apiKey
      ?? (typeof process !== 'undefined' ? (process.env?.DEEPSEEK_API_KEY ?? '') : '');
    this.baseUrl = config.baseUrl ?? 'https://api.deepseek.com';
    this.model = config.model ?? 'deepseek-chat';
    this.timeoutMs = config.timeoutMs ?? 60000;
    this.useProxy = config.fetchImpl !== undefined;
    this.fetchFn = config.fetchImpl ?? ((url, init) => fetch(url, init));
    this.hasApiKey = config.hasApiKey ?? false;
  }

  get isConfigured(): boolean {
    return this.apiKey.length > 0 || this.hasApiKey;
  }

  private authHeaders(): Record<string, string> {
    if (this.useProxy) return {};
    return this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {};
  }

  async checkHealth(): Promise<ProviderHealth> {
    const start = Date.now();
    if (!this.isConfigured) {
      return {
        available: false,
        latencyMs: 0,
        error: 'API key not configured',
        lastChecked: new Date().toISOString(),
      };
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await this.fetchFn(`${this.baseUrl}/models`, {
        headers: this.authHeaders(),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.status === 401) {
        return {
          available: false,
          latencyMs: Date.now() - start,
          error: 'Invalid API key',
          lastChecked: new Date().toISOString(),
        };
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return {
        available: true,
        latencyMs: Date.now() - start,
        lastChecked: new Date().toISOString(),
      };
    } catch (e) {
      return {
        available: false,
        latencyMs: Date.now() - start,
        error: e instanceof Error ? e.message : 'Cloud API unreachable',
        lastChecked: new Date().toISOString(),
      };
    }
  }

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    if (!this.isConfigured) throw new Error('Cloud API key not configured');

    const start = Date.now();
    const messages: Array<{ role: string; content: string }> = [];
    if (request.systemPrompt) messages.push({ role: 'system', content: request.systemPrompt });
    if (request.history) {
      for (const msg of request.history) messages.push({ role: msg.role, content: msg.content });
    }
    messages.push({ role: 'user', content: request.prompt });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.authHeaders(),
        },
        body: JSON.stringify({
          model: this.model,
          messages,
          temperature: request.temperature ?? 0.7,
          max_tokens: request.maxTokens ?? 4096,
          stream: false,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`DeepSeek HTTP ${res.status}: ${errBody.slice(0, 200)}`);
      }
      const data = await res.json() as {
        choices?: Array<{ message?: { content: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      return {
        text: data.choices?.[0]?.message?.content ?? '',
        provider: this.name,
        model: this.model,
        level: this.level,
        latencyMs: Date.now() - start,
        usage: data.usage ? {
          promptTokens: data.usage.prompt_tokens,
          completionTokens: data.usage.completion_tokens,
          totalTokens: data.usage.total_tokens,
        } : undefined,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async extract<T>(request: ExtractRequest): Promise<ExtractResult<T>> {
    const start = Date.now();
    const prompt = [
      request.instruction,
      '',
      'Extract structured information from the text below. Return only JSON, no markdown fences or other text:',
      '',
      `Text: ${request.text}`,
      '',
      request.schemaHint ? `JSON structure: ${request.schemaHint}` : '',
    ].filter(Boolean).join('\n');

    const result = await this.generate({ prompt, temperature: 0.05, maxTokens: 2048, privacy: request.privacy });
    return this.parseJson<T>(result.text, start);
  }

  private parseJson<T>(text: string, start: number): ExtractResult<T> {
    const jsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/) || text.match(/\{[\s\S]*\}/);
    const jsonStr = jsonMatch ? (jsonMatch[1] ?? jsonMatch[0]) : text;
    try {
      return {
        data: JSON.parse(jsonStr.trim()) as T,
        rawText: text,
        success: true,
        provider: this.name,
        model: this.model,
        level: this.level,
        latencyMs: Date.now() - start,
      };
    } catch {
      return {
        data: null,
        rawText: text,
        success: false,
        provider: this.name,
        model: this.model,
        level: this.level,
        latencyMs: Date.now() - start,
      };
    }
  }
}
