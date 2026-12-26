/**
 * Phase 3 tests — model gateway routing, degradation, provider contracts.
 */
import { describe, it, expect } from 'vitest';
import { ModelGateway } from '../gateway';
import { RuleBasedProvider } from '../providers/rule-based';
import { OllamaProvider } from '../providers/ollama';
import { DeepSeekProvider } from '../providers/deepseek';
import { ModelLevel, PrivacyLevel } from '../types';
import { buildSystemPrompt } from '../prompts';
import type { ModelProvider } from '../provider';
import type { ProviderHealth } from '../types';

function makeMockProvider(name: string, type: 'cloud' | 'local' | 'rule', level: number, available = true): ModelProvider {
  return {
    name,
    type,
    level,
    model: `${name}-mock`,
    async checkHealth(): Promise<ProviderHealth> {
      return { available, latencyMs: 1, lastChecked: new Date().toISOString() };
    },
    async generate() {
      return { text: `response from ${name}`, provider: name, model: `${name}-mock`, level, latencyMs: 1 };
    },
    async extract<T>() {
      return { data: { source: name } as unknown as T, rawText: `{"source":"${name}"}`, success: true, provider: name, model: `${name}-mock`, level, latencyMs: 1 };
    },
  };
}

describe('RuleBasedProvider', () => {
  const provider = new RuleBasedProvider();

  it('is always healthy', async () => {
    const health = await provider.checkHealth();
    expect(health.available).toBe(true);
  });

  it('returns Level 0', () => {
    expect(provider.level).toBe(ModelLevel.Level0);
  });

  it('generate returns guidance, not fake AI content', async () => {
    const result = await provider.generate({ prompt: 'I want to set a goal' });
    expect(result.level).toBe(ModelLevel.Level0);
    expect(result.provider).toBe('rule-based');
    expect(result.text).toContain('规则模式');
    expect(result.text.length).toBeGreaterThan(20);
  });

  it('extract returns basic structured data', async () => {
    const result = await provider.extract<{ date?: string; possibleActions?: string[] }>({
      text: 'I need to finish the report by 2026-09-01 and read chapter 3',
      instruction: 'extract actions and dates',
    });
    expect(result.success).toBe(true);
    expect(result.data).not.toBeNull();
    expect(result.data!.date).toBe('2026-09-01');
  });
});

describe('ModelGateway routing', () => {
  it('falls back to rule-based via forceProvider', async () => {
    const gateway = new ModelGateway({ deepseekApiKey: '' });
    const result = await gateway.generate({ prompt: 'hello', forceProvider: 'rule-based', privacy: PrivacyLevel.Sensitive });
    expect(result.provider).toBe('rule-based');
    expect(result.level).toBe(ModelLevel.Level0);
  });

  it('respects forceProvider', async () => {
    const gateway = new ModelGateway();
    const result = await gateway.generate({ prompt: 'test', forceProvider: 'rule-based', privacy: PrivacyLevel.Sensitive });
    expect(result.provider).toBe('rule-based');
  });

  it('routes to forced mock provider', async () => {
    const gateway = new ModelGateway();
    const mockLocal = makeMockProvider('mock-local', 'local', ModelLevel.Level1, true);
    gateway.register(mockLocal);
    await gateway.refreshHealthIfNeeded(true);

    const result = await gateway.generate({
      prompt: 'private thought',
      privacy: PrivacyLevel.Sensitive,
      forceProvider: 'mock-local',
    });
    expect(result.provider).toBe('mock-local');
  });

  it('prefers cloud for public requests when available', async () => {
    const gateway = new ModelGateway();
    const mockCloud = makeMockProvider('deepseek', 'cloud', ModelLevel.Level2, true);
    gateway.register(mockCloud);
    await gateway.refreshHealthIfNeeded(true);

    const result = await gateway.generate({
      prompt: 'explain a concept',
      privacy: PrivacyLevel.Public,
    });
    expect(result.provider).toBe('deepseek');
  });

  it('prefers local for personal requests when available', async () => {
    const gateway = new ModelGateway();
    const mockLocal = makeMockProvider('ollama', 'local', ModelLevel.Level1, true);
    gateway.register(mockLocal);
    await gateway.refreshHealthIfNeeded(true);

    const result = await gateway.generate({
      prompt: 'how do I feel about my progress',
      privacy: PrivacyLevel.Personal,
    });
    expect(result.provider).toBe('ollama');
  });
});

describe('ModelGateway degradation', () => {
  it('falls back when selected provider throws', async () => {
    const gateway = new ModelGateway();
    const failingProvider: ModelProvider = {
      name: 'failing',
      type: 'cloud',
      level: ModelLevel.Level2,
      model: 'failing-model',
      async checkHealth() {
        return { available: true, latencyMs: 1, lastChecked: new Date().toISOString() };
      },
      async generate() {
        throw new Error('network error');
      },
      async extract() {
        throw new Error('network error');
      },
    };
    gateway.register(failingProvider);
    await gateway.refreshHealthIfNeeded(true);

    const result = await gateway.generate({ prompt: 'test', forceProvider: 'failing', privacy: PrivacyLevel.Public });
    expect(result.provider).toBe('rule-based');
    expect(result.level).toBe(ModelLevel.Level0);
  });

  it('rule-based is always available', async () => {
    const gateway = new ModelGateway();
    const health = await gateway.ruleBased.checkHealth();
    expect(health.available).toBe(true);
  });
});

describe('provider contract', () => {
  it('all providers implement ModelProvider interface', () => {
    const providers: ModelProvider[] = [
      new RuleBasedProvider(),
      new OllamaProvider(),
      new DeepSeekProvider(),
    ];
    for (const p of providers) {
      expect(typeof p.name).toBe('string');
      expect(['cloud', 'local', 'rule']).toContain(p.type);
      expect(typeof p.level).toBe('number');
      expect(typeof p.model).toBe('string');
      expect(typeof p.checkHealth).toBe('function');
      expect(typeof p.generate).toBe('function');
      expect(typeof p.extract).toBe('function');
    }
  });

  it('DeepSeek reports not configured without API key', async () => {
    const provider = new DeepSeekProvider({ apiKey: '' });
    expect(provider.isConfigured).toBe(false);
    const health = await provider.checkHealth();
    expect(health.available).toBe(false);
  });

  it('proxy mode counts as configured without plaintext key', () => {
    // M0.5：桌面代理形态——渲染进程零明文，isConfigured 由 hasApiKey 驱动
    const provider = new DeepSeekProvider({ hasApiKey: true });
    expect(provider.isConfigured).toBe(true);
    expect(() => provider.checkHealth()).not.toThrow();
  });

  it('Ollama and DeepSeek have correct levels', () => {
    expect(new OllamaProvider().level).toBe(ModelLevel.Level1);
    expect(new DeepSeekProvider({ apiKey: 'x' }).level).toBe(ModelLevel.Level2);
  });
});

describe('gateway status', () => {
  it('returns status with all providers', async () => {
    const gateway = new ModelGateway({ deepseekApiKey: '' });
    const status = await gateway.getStatus();
    expect(status.providers).toHaveProperty('rule-based');
    expect(status.providers).toHaveProperty('ollama');
    expect(status.providers).toHaveProperty('deepseek');
    expect(status.providers['rule-based'].available).toBe(true);
    expect([ModelLevel.Level0, ModelLevel.Level1, ModelLevel.Level2]).toContain(status.currentLevel);
  });
});

describe('dialogue prompt context isolation guard', () => {
  it('通用规则与 action 模式都要求并行事项不自动与当前话题因果化', () => {
    const action = buildSystemPrompt('action', '并行的目标（未必是本次话题）：- 计算机二级刷题');
    expect(action).toContain('彼此独立');
    expect(action).not.toContain('参考用户当前的活跃目标和待办行动，给出与当前阶段相关的建议');
    const organize = buildSystemPrompt('organize');
    expect(organize).toContain('彼此独立');
  });
});
