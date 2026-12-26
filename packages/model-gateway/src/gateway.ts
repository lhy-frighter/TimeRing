/**
 * ModelGateway — kernel calls abstract capability interfaces only.
 * The gateway decides whether a request is handled by rules, local model, or cloud.
 *
 * Routing priority:
 *   1. forceProvider (if specified and available)
 *   2. Privacy: sensitive -> local/rule only; personal -> local first; public -> cloud first
 *   3. Availability fallback chain: DeepSeek -> Ollama -> rule-based
 *
 * Level detection:
 *   Level 0: no model available (rules only)
 *   Level 1: Ollama local model available
 *   Level 2: DeepSeek cloud available (local also available for privacy fallback)
 */
import type { ModelProvider } from './provider';
import type { FetchLike } from './provider';
import {
  RuleBasedProvider,
  OllamaProvider,
  DeepSeekProvider,
} from './providers';
import type {
  GenerateRequest,
  GenerateResult,
  ExtractRequest,
  ExtractResult,
  GatewayStatus,
} from './types';
import { ModelLevel, PrivacyLevel } from './types';

export interface GatewayConfig {
  deepseekApiKey?: string;
  deepseekModel?: string;
  deepseekBaseUrl?: string;
  ollamaBaseUrl?: string;
  ollamaModel?: string;
  /** 桌面安全形态：密钥在主进程 safeStorage，渲染进程不可读（只影响 isConfigured/路由） */
  deepseekHasApiKey?: boolean;
  /** 桌面安全形态：经 IPC 的代理 fetch，Authorization 由主进程注入 */
  deepseekFetchImpl?: FetchLike;
  /** Health check cache interval in ms, default 60000 */
  healthCheckIntervalMs?: number;
}

interface HealthCacheEntry {
  available: boolean;
  latencyMs?: number;
  error?: string;
  checkedAt: number;
}

export class ModelGateway {
  private providers: Map<string, ModelProvider> = new Map();
  private healthCache: Map<string, HealthCacheEntry> = new Map();
  private healthCheckIntervalMs: number;
  private lastHealthCheck = 0;
  private config: GatewayConfig;

  readonly ruleBased: RuleBasedProvider;
  ollama: OllamaProvider;
  deepseek: DeepSeekProvider;

  constructor(config: GatewayConfig = {}) {
    this.config = config;
    this.ruleBased = new RuleBasedProvider();
    this.ollama = new OllamaProvider({
      baseUrl: config.ollamaBaseUrl,
      model: config.ollamaModel,
    });
    this.deepseek = new DeepSeekProvider({
      apiKey: config.deepseekApiKey,
      model: config.deepseekModel,
      baseUrl: config.deepseekBaseUrl,
      hasApiKey: config.deepseekHasApiKey,
      fetchImpl: config.deepseekFetchImpl,
    });

    this.register(this.ruleBased);
    this.register(this.ollama);
    this.register(this.deepseek);

    this.healthCheckIntervalMs = config.healthCheckIntervalMs ?? 60000;
  }

  /** Register a provider */
  register(provider: ModelProvider): void {
    this.providers.set(provider.name, provider);
  }

  /** Get a provider by name */
  getProvider(name: string): ModelProvider | undefined {
    return this.providers.get(name);
  }

  /** Update provider configuration at runtime and clear health cache */
  updateConfig(config: GatewayConfig): void {
    this.config = { ...this.config, ...config };
    this.deepseek = new DeepSeekProvider({
      apiKey: this.config.deepseekApiKey,
      model: this.config.deepseekModel,
      baseUrl: this.config.deepseekBaseUrl,
      hasApiKey: this.config.deepseekHasApiKey,
      fetchImpl: this.config.deepseekFetchImpl,
    });
    this.ollama = new OllamaProvider({
      baseUrl: this.config.ollamaBaseUrl,
      model: this.config.ollamaModel,
    });
    this.providers.set('deepseek', this.deepseek);
    this.providers.set('ollama', this.ollama);
    this.healthCache.clear();
    this.lastHealthCheck = 0;
  }

  /**
   * Detect current capability level.
   * Level 2: DeepSeek available
   * Level 1: Ollama available (DeepSeek not)
   * Level 0: neither available, rules only
   */
  async detectLevel(): Promise<ModelLevel> {
    await this.refreshHealthIfNeeded();
    if (this.healthCache.get('deepseek')?.available) return ModelLevel.Level2;
    if (this.healthCache.get('ollama')?.available) return ModelLevel.Level1;
    return ModelLevel.Level0;
  }

  /** Refresh health status with caching */
  async refreshHealthIfNeeded(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - this.lastHealthCheck < this.healthCheckIntervalMs) return;

    const checks = await Promise.all(
      Array.from(this.providers.values()).map(async (p) => {
        const health = await p.checkHealth();
        return [p.name, {
          available: health.available,
          latencyMs: health.latencyMs,
          error: health.error,
          checkedAt: now,
        }] as const;
      }),
    );

    for (const [name, health] of checks) {
      this.healthCache.set(name, health);
    }
    this.lastHealthCheck = now;
  }

  /** Get gateway status */
  async getStatus(): Promise<GatewayStatus> {
    await this.refreshHealthIfNeeded();
    const currentLevel = await this.detectLevel();

    const providers: GatewayStatus['providers'] = {};
    for (const [name, provider] of this.providers) {
      const health = this.healthCache.get(name);
      providers[name] = {
        available: health?.available ?? false,
        type: provider.type,
        model: provider.model,
        latencyMs: health?.latencyMs,
        error: health?.error,
      };
    }
    return { currentLevel, providers };
  }

  /**
   * Select provider for a request.
   *
   * Routing:
   * - forceProvider: use it directly if available
   * - sensitive: ollama -> rule-based (cloud forbidden)
   * - personal: ollama -> deepseek -> rule-based (local first)
   * - public: deepseek -> ollama -> rule-based (cloud first, more capable)
   */
  private selectProvider(request: Pick<GenerateRequest, 'privacy' | 'forceProvider'>): ModelProvider {
    if (request.forceProvider) {
      const forced = this.providers.get(request.forceProvider);
      if (forced && (request.forceProvider === 'rule-based' || this.healthCache.get(forced.name)?.available)) {
        return forced;
      }
    }

    const privacy = request.privacy ?? PrivacyLevel.Personal;

    let candidates: string[];
    switch (privacy) {
      case PrivacyLevel.Sensitive:
        candidates = ['ollama', 'rule-based'];
        break;
      case PrivacyLevel.Public:
        candidates = ['deepseek', 'ollama', 'rule-based'];
        break;
      case PrivacyLevel.Personal:
      default:
        candidates = ['ollama', 'deepseek', 'rule-based'];
        break;
    }

    for (const name of candidates) {
      const provider = this.providers.get(name);
      if (!provider) continue;
      if (name === 'rule-based') return provider;
      if (this.healthCache.get(name)?.available) return provider;
    }

    return this.ruleBased;
  }

  /**
   * 路由预判 — 发送前告知实际 provider 与数据范围（宪法级要求：知情在发送之前）。
   * UI 的数据范围提示应调用本方法，而不是用 detectLevel 的等级猜 provider。
   */
  async preview(
    request: Pick<GenerateRequest, 'privacy' | 'forceProvider'>,
  ): Promise<{
    provider: string;
    type: 'cloud' | 'local' | 'rule';
    model: string;
    level: ModelLevel;
    dataScope: PrivacyLevel;
  }> {
    await this.refreshHealthIfNeeded();
    const p = this.selectProvider(request);
    return {
      provider: p.name,
      type: p.type,
      model: p.model,
      level: p.level,
      dataScope: request.privacy ?? PrivacyLevel.Personal,
    };
  }

  /** Text generation — 业务代码唯一入口。privacy 必填：知情路由是发送的一部分。 */
  async generate(
    request: GenerateRequest & { privacy: PrivacyLevel },
  ): Promise<GenerateResult> {
    await this.refreshHealthIfNeeded();
    const provider = this.selectProvider(request);

    try {
      return await provider.generate(request);
    } catch (e) {
      if (provider.name !== 'rule-based') {
        this.healthCache.set(provider.name, {
          available: false,
          error: e instanceof Error ? e.message : 'call failed',
          checkedAt: Date.now(),
        });
        const fallback = this.selectProvider({ ...request, forceProvider: undefined });
        if (fallback.name !== provider.name) {
          return fallback.generate(request);
        }
      }
      throw e;
    }
  }

  /** Structured extraction — 业务代码唯一入口。privacy 必填。 */
  async extract<T>(
    request: ExtractRequest & { privacy: PrivacyLevel },
  ): Promise<ExtractResult<T>> {
    await this.refreshHealthIfNeeded();
    const provider = this.selectProvider(request);

    try {
      return await provider.extract<T>(request);
    } catch (e) {
      if (provider.name !== 'rule-based') {
        this.healthCache.set(provider.name, {
          available: false,
          error: e instanceof Error ? e.message : 'call failed',
          checkedAt: Date.now(),
        });
        const fallback = this.selectProvider({ ...request, forceProvider: undefined });
        if (fallback.name !== provider.name) {
          return fallback.extract<T>(request);
        }
      }
      throw e;
    }
  }
}
