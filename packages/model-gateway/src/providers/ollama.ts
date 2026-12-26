/**
 * OllamaProvider — local model (Level 1).
 * Calls Ollama HTTP API (default http://localhost:11434).
 * Data stays on local machine; suitable for personal/sensitive content.
 */
import type { ModelProvider, ProviderConfig } from '../provider';
import type {
  GenerateRequest,
  GenerateResult,
  ExtractRequest,
  ExtractResult,
  ProviderHealth,
} from '../types';
import { ModelLevel } from '../types';

export class OllamaProvider implements ModelProvider {
  readonly name = 'ollama';
  readonly type = 'local' as const;
  readonly level = ModelLevel.Level1;
  readonly model: string;
  private baseUrl: string;
  private timeoutMs: number;

  constructor(config: ProviderConfig = {}) {
    this.baseUrl = config.baseUrl ?? 'http://localhost:11434';
    this.model = config.model ?? 'qwen2.5:7b';
    this.timeoutMs = config.timeoutMs ?? 30000;
  }

  async checkHealth(): Promise<ProviderHealth> {
    const start = Date.now();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { models?: Array<{ name: string }> };
      const modelPrefix = this.model.split(':')[0];
      const modelAvailable = data.models?.some((m) => m.name.startsWith(modelPrefix));
      return {
        available: !!modelAvailable,
        latencyMs: Date.now() - start,
        error: modelAvailable ? undefined : `Model ${this.model} not installed. Run: ollama pull ${this.model}`,
        lastChecked: new Date().toISOString(),
      };
    } catch (e) {
      return {
        available: false,
        latencyMs: Date.now() - start,
        error: e instanceof Error ? e.message : 'Ollama unreachable',
        lastChecked: new Date().toISOString(),
      };
    }
  }

  async generate(request: GenerateRequest): Promise<GenerateResult> {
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
      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          messages,
          stream: false,
          options: {
            temperature: request.temperature ?? 0.7,
            num_predict: request.maxTokens ?? 2048,
          },
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
      const data = await res.json() as {
        message?: { content: string };
        prompt_eval_count?: number;
        eval_count?: number;
      };
      return {
        text: data.message?.content ?? '',
        provider: this.name,
        model: this.model,
        level: this.level,
        latencyMs: Date.now() - start,
        usage: {
          promptTokens: data.prompt_eval_count,
          completionTokens: data.eval_count,
          totalTokens: (data.prompt_eval_count ?? 0) + (data.eval_count ?? 0),
        },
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
      'Extract structured information from the text below. Return only JSON, no other content:',
      '',
      request.text,
      '',
      request.schemaHint ? `Expected JSON structure: ${request.schemaHint}` : '',
    ].filter(Boolean).join('\n');

    const result = await this.generate({ prompt, temperature: 0.1, maxTokens: 1024, privacy: request.privacy });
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
