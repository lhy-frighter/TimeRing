/**
 * M5C 世界视野舱测试（closeout 裁决 m04527 后）：官方公开来源连接器（arXiv Atom +
 * GitHub search，fake fetch）+ 控制器 world 分支编排。
 * 覆盖开工卡 W2/W4/W5 的编排层与连接器单元语义：
 * 预览零网络、五重预览 CAS（漂移 → ERR_SCENE_PREVIEW_STALE 零联网零票据）、
 * 无凭据无令牌无跨场景状态、候选 ≤8 全部 world_signal/simulated:false/source_refs 空、
 * connector_evidence 进运行视图与 SceneReceipt、worker_evidence 恒为 null、
 * 取消 = 用户取消不是失败（status cancelled / error_code null / 零候选）、
 * 裁决只记会话计数、退出幂等、回执不含正文 URL 全量列表。
 * 仓库根由 ./repo-root 推导，不依赖 cwd（createRequire 加载 electron/lib/scene/*.cjs）。
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  assertSceneWording,
  CapabilityInvocationTicketSchema,
  SceneCandidateEnvelopeSchema,
  SceneManifestSchema,
  SceneReceiptSchema,
  SceneSessionSchema,
  WorldSignalSchema,
  WORLD_CABIN_CAPABILITY_MANIFEST,
  WORLD_CABIN_ADAPTER_VERSION,
  WORLD_SOURCE_DOMAINS,
  ARXIV_API_BASE,
  GITHUB_API_BASE,
  WORLD_CABIN_CONNECTOR_PROJECT_ID,
  WORLD_TOPIC,
  WORLD_TIME_WINDOWS,
  WORLD_MAX_ITEMS,
  WORLD_DISPLAY_MAX,
  WORLD_SIGNAL_VERSION,
  SCENE_CANDIDATE_VERSION,
  SCENE_MAX_CANDIDATES,
  SCENE_PROJECTION_MAX_BYTES,
  SCENE_WORKER_TIMEOUT_MS,
  OPENMAIC_PROJECT_REFERENCE_CARD,
  OPENMAIC_CAPABILITY_MANIFEST,
  OPENMAIC_PINNED_COMMIT_SHA,
  OPENMAIC_PINNED_VERSION,
  OPENMAIC_ADAPTER_VERSION,
} from '../services/scene-protocol';
import { CapabilityManifestSchema, createCapabilityRegistry } from '../services/capability-registry';
import { ContextPackagePreviewSchema } from '../services/context-package-compiler';
import { REPO_ROOT } from './repo-root';

const require = createRequire(import.meta.url);
const { createSceneController } = require(join(REPO_ROOT, 'electron', 'lib', 'scene', 'scene-controller.cjs')) as {
  createSceneController: (opts: Record<string, unknown>) => SceneController;
};
const { createWorldConnector, createArxivRateGate, ARXIV_MIN_INTERVAL_MS } = require(join(REPO_ROOT, 'electron', 'lib', 'scene', 'world-connector.cjs')) as {
  createWorldConnector: (opts: Record<string, unknown>) => WorldConnector;
  createArxivRateGate: (opts?: Record<string, unknown>) => ArxivRateGate;
  ARXIV_MIN_INTERVAL_MS: number;
};
const { createNetworkGateway } = require(join(REPO_ROOT, 'electron', 'lib', 'scene', 'network-gateway.cjs')) as {
  createNetworkGateway: (opts: Record<string, unknown>) => NetworkGateway;
};

interface SceneController {
  describe(): Record<string, any>;
  preview(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  start(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  status(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  decide(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  cancel(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  exit(input: Record<string, unknown>, webContentsId: number): Promise<Record<string, any>>;
}
interface NetworkGateway {
  request(input: Record<string, unknown>): Promise<{ status: number; contentType: string; bytes: number; text: string; url: string }>;
}
interface WorldConnector {
  readSignals(input: Record<string, unknown>): Promise<Record<string, any>>;
}
interface ArxivRateGate {
  minIntervalMs: number;
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

const NOW = new Date('2026-11-18T12:00:00.000Z');
const HOUR = 3600 * 1000;

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

function xmlResponse(xml: string): Response {
  return new Response(xml, { status: 200, headers: { 'content-type': 'application/atom+xml; charset=utf-8' } });
}

interface RecordedCall {
  url: string;
  init: Record<string, any>;
}

type FetchImpl = (url: string, init?: Record<string, any>) => Promise<Response>;

function atomFeed(entries: Array<Record<string, unknown>>): string {
  const body = entries
    .map(
      (p) => `
  <entry>
    <id>${p.url}</id>
    <title>${p.title}</title>
    <summary>${p.summary}</summary>
    <published>${p.published}</published>
    <updated>${p.published}</updated>
  </entry>`
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${body}</feed>`;
}

function makeFetch(overrides: {
  papers?: Record<string, unknown>[];
  repos?: Record<string, unknown>[];
  hangPaths?: string[];
  failPaths?: string[];
}): { fetchImpl: FetchImpl; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchImpl = (url, init = {}) => {
    const record: RecordedCall = { url: String(url), init };
    calls.push(record);
    const parsed = new URL(url);
    for (const fragment of overrides.hangPaths ?? []) {
      if (parsed.pathname.includes(fragment)) {
        const signal = init.signal as AbortSignal | undefined;
        return new Promise<Response>((_, reject) => {
          if (signal) {
            signal.addEventListener('abort', () => reject(new Error('The operation was aborted')));
          }
        });
      }
    }
    for (const fragment of overrides.failPaths ?? []) {
      if (parsed.pathname.includes(fragment)) return Promise.reject(new Error('boom'));
    }
    if (parsed.pathname === '/api/query') {
      return Promise.resolve(xmlResponse(atomFeed(overrides.papers ?? [])));
    }
    if (parsed.pathname === '/search/repositories') {
      return Promise.resolve(jsonResponse({ items: overrides.repos ?? [] }));
    }
    return Promise.reject(new Error('unexpected url ' + url));
  };
  return { fetchImpl, calls };
}

function freshPaper(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Scaling laws for agentic workflows',
    summary: 'We study scaling behaviour of tool-using agents.',
    published: new Date(NOW.getTime() - 2 * HOUR).toISOString(),
    url: 'https://arxiv.org/abs/2601.00001',
    ...over,
  };
}

function freshRepo(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    full_name: 'acme/agent-kit',
    description: 'Toolkit for building agents',
    language: 'TypeScript',
    stargazers_count: 1200,
    created_at: new Date(NOW.getTime() - 3 * HOUR).toISOString(),
    html_url: 'https://github.com/acme/agent-kit',
    ...over,
  };
}

function makeController(fetchImpl: FetchImpl, extra: Record<string, unknown> = {}): SceneController {
  const bundle = {
    compileContextPackagePreview: (_anchor: unknown, _ids: unknown, _reader: unknown, _gen: unknown) => ({
      version: 'gp-context-package-v1',
      purpose: 'knowledge_review',
      anchor: { type: 'knowledge_unit', id: 'a0000000-0000-4000-8000-000000000001' },
      generation: 31,
      selected_items: [],
      blocked_items: [],
    }),
    createCapabilityRegistry,
    assertSceneWording,
    SceneManifestSchema,
    SceneSessionSchema,
    CapabilityInvocationTicketSchema,
    SceneReceiptSchema,
    ContextPackagePreviewSchema,
    SceneCandidateEnvelopeSchema,
    SCENE_PROJECTION_MAX_BYTES,
    SCENE_WORKER_TIMEOUT_MS,
    SCENE_MAX_CANDIDATES,
    SCENE_CANDIDATE_VERSION,
    OPENMAIC_PROJECT_REFERENCE_CARD,
    OPENMAIC_CAPABILITY_MANIFEST,
    OPENMAIC_PINNED_COMMIT_SHA,
    OPENMAIC_PINNED_VERSION,
    OPENMAIC_ADAPTER_VERSION,
    WORLD_CABIN_CAPABILITY_MANIFEST,
    WORLD_SOURCE_DOMAINS,
    ARXIV_API_BASE,
    GITHUB_API_BASE,
    WORLD_CABIN_CONNECTOR_PROJECT_ID,
    WORLD_CABIN_ADAPTER_VERSION,
    WORLD_TOPIC,
    WORLD_TIME_WINDOWS,
    WORLD_MAX_ITEMS,
    WORLD_DISPLAY_MAX,
  };
  return createSceneController({
    bundle,
    getDataStorage: () => ({ getGeneration: () => 31, getAllObjects: () => [], getObject: () => null, getProposalRecords: () => [] }),
    runWorker: async function* () {
      /* M5B worker 不在本测试范围 */
    },
    vendorRoot: '',
    fetchImpl,
    // A2-0（裁决 m00755）：控制器未注入 now 时会兜底真实时钟（scene-controller.cjs:62），
    // 固定夹具日期（2026-11-18）会随真实时间老化出 24h 新鲜度窗口 → full run 永久红测。
    // 注入固定时钟恢复确定性，不改 M5C 产品语义。
    now: () => NOW,
    ...extra,
  });
}

function worldStartInput(preview: Record<string, any>, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scene_id: 'world-cabin',
    time_window: '24h',
    expected_commitment: preview.world.selection_commitment,
    expected_generation: preview.generation,
    expected_topic: preview.world.topic,
    expected_time_window: preview.world.time_window,
    expected_domains: preview.world.domains,
    ...over,
  };
}

async function pollStatus(controller: SceneController, runId: string): Promise<Record<string, any>> {
  let view: Record<string, any> | null = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    view = controller.status({ run_id: runId }, 1);
    if (view.ok && view.status !== 'running') break;
  }
  return view as Record<string, any>;
}

describe('M5C: world cabin pinned contract', () => {
  it('capability manifest enables network only for the two official public sources', () => {
    const manifest = CapabilityManifestSchema.parse(WORLD_CABIN_CAPABILITY_MANIFEST);
    expect(manifest.capability_id).toBe('world-cabin-connector');
    expect(manifest.category).toBe('connect');
    expect(manifest.status).toBe('active');
    expect(manifest.network_access.enabled).toBe(true);
    expect(manifest.network_access.allowlist).toEqual(['export.arxiv.org', 'api.github.com']);
    expect(manifest.read_scopes).toEqual(['external_public_signals']);
    expect(manifest.write_scopes).toEqual(['scene_workspace']);
    expect(manifest.model_requirements.required).toBe(false);
    expect(manifest.model_requirements.mode).toBe('none');
    expect(manifest.source_projects).toEqual([]); // 无外部项目依赖（World Monitor 仅设计参照）
  });

  it('WorldSignalSchema rejects unknown fields, non-http urls and missing freshness basis', () => {
    const signal = {
      version: WORLD_SIGNAL_VERSION,
      signal_id: 'ws-abcdef0123456789',
      topic: WORLD_TOPIC,
      title: 't',
      summary_or_excerpt: 's',
      provider: 'p',
      original_source_url: 'https://example.com/a',
      published_at: NOW.toISOString(),
      observed_at: NOW.toISOString(),
      freshness_state: 'fresh',
      freshness_basis: 'published_at',
      source_kind: 'news',
      statement_kind: 'factual_report',
    };
    expect(WorldSignalSchema.parse(signal).signal_id).toBe('ws-abcdef0123456789');
    expect(WorldSignalSchema.safeParse({ ...signal, extra: 1 }).success).toBe(false);
    expect(WorldSignalSchema.safeParse({ ...signal, original_source_url: 'ftp://example.com/a' }).success).toBe(false);
    // closeout（裁决 m04826）：observed_at_aggregate 只能用于 aggregator 来源，其余来源一律拒绝。
    expect(WorldSignalSchema.safeParse({ ...signal, freshness_basis: 'observed_at_aggregate' }).success).toBe(false);
    expect(
      WorldSignalSchema.safeParse({ ...signal, freshness_basis: 'observed_at_aggregate', source_kind: 'aggregator', published_at: null }).success,
    ).toBe(true);
    expect(WorldSignalSchema.safeParse({ ...signal, freshness_basis: 'vibes' }).success).toBe(false);
  });

  it('receipts stay backward compatible: legacy connector_evidence with session_kind still parses; mutual exclusion enforced', () => {
    const receipt = {
      version: 'gp-scene-receipt-v1',
      receipt_id: '11111111-2222-4333-8444-555555555555',
      scene_id: 'learning-room',
      scene_session_id: '22222222-3333-4444-8555-666666666666',
      purpose: 'knowledge_review',
      run_id: 'run-1',
      status: 'completed',
      started_at: NOW.toISOString(),
      finished_at: NOW.toISOString(),
      candidates_emitted: 2,
      candidates_accepted: 0,
      candidates_rejected: 0,
      tickets_issued: 1,
      tickets_consumed: 1,
      tickets_revoked: 0,
      audit_ids: [1],
      worker_evidence: { pid: 4242, project_id: 'THU-MAIC/OpenMAIC', commit_sha: OPENMAIC_PINNED_COMMIT_SHA, adapter_version: OPENMAIC_ADAPTER_VERSION, components: ['@openmaic/generation'] },
      error_code: null,
      temporary_permissions_revoked: true,
    };
    expect(SceneReceiptSchema.parse(receipt).version).toBe('gp-scene-receipt-v1');
    // 旧版连接器证据（带 session_kind）仍可解析（向后兼容；世界舱回执 purpose=world_exploration）。
    const legacy = {
      ...receipt,
      scene_id: 'world-cabin',
      purpose: 'world_exploration',
      worker_evidence: null,
      connector_evidence: { provider: 'worldmonitor', endpoints: ['/api/bootstrap?tier=fast&public=1'], observed_at: NOW.toISOString(), item_count: 3, session_kind: 'anonymous_session' },
    };
    expect(SceneReceiptSchema.parse(legacy).connector_evidence?.provider).toBe('worldmonitor');
    // 新版连接器证据（无 session_kind）解析。
    const modern = {
      ...legacy,
      connector_evidence: { provider: 'arxiv+github', endpoints: ['/api/query', '/search/repositories'], observed_at: NOW.toISOString(), item_count: 5 },
    };
    expect(SceneReceiptSchema.parse(modern).connector_evidence?.provider).toBe('arxiv+github');
    // P1-1 互斥：Worker 与 Connector 证据不得同时非空。
    const both = { ...receipt, connector_evidence: { provider: 'arxiv+github', endpoints: ['/api/query'], observed_at: NOW.toISOString(), item_count: 1 } };
    expect(SceneReceiptSchema.safeParse(both).success).toBe(false);
    // completed world_exploration 必须带 connector 证据。
    const worldReceipt = { ...modern, connector_evidence: null };
    expect(SceneReceiptSchema.safeParse(worldReceipt).success).toBe(false);
  });

  it('envelope: world_signal candidates must carry empty source_refs', () => {
    const signal = WorldSignalSchema.parse({
      version: WORLD_SIGNAL_VERSION,
      signal_id: 'ws-abcdef0123456789',
      topic: WORLD_TOPIC,
      title: 't',
      summary_or_excerpt: 's',
      provider: 'p',
      original_source_url: 'https://example.com/a',
      published_at: NOW.toISOString(),
      observed_at: NOW.toISOString(),
      freshness_state: 'fresh',
      freshness_basis: 'published_at',
      source_kind: 'news',
      statement_kind: 'factual_report',
    });
    const base = {
      version: SCENE_CANDIDATE_VERSION,
      candidate_id: '11111111-2222-4333-8444-555555555555',
      candidate_type: 'world_signal',
      title: 't',
      summary: 's',
      source_refs: [],
      selection_commitment: 'sha256:' + 'a'.repeat(64),
      generation: 1,
      engine: { kind: 'connector', project_id: WORLD_CABIN_CONNECTOR_PROJECT_ID, adapter_version: 'm5c-adapter-v1' },
      evidence: { facts: ['provider: p'], inferences: [] },
      expires_at: NOW.toISOString(),
      status: 'pending',
      simulated: false,
      world_signal: signal,
    };
    expect(SceneCandidateEnvelopeSchema.parse(base).candidate_type).toBe('world_signal');
    expect(SceneCandidateEnvelopeSchema.safeParse({ ...base, source_refs: ['a0000000-0000-4000-8000-000000000001'] }).success).toBe(false);
  });

  it('ticket schema keeps network self-consistency and world binding optional', () => {
    const ticket = {
      version: 'gp-scene-ticket-v1',
      ticket_id: '11111111-2222-4333-8444-555555555555',
      scene_id: 'world-cabin',
      scene_session_id: '22222222-3333-4444-8555-666666666666',
      web_contents_id: 1,
      capability_id: 'world-cabin-connector',
      capability_version: '1.0.0',
      purpose: 'world_exploration',
      selection_commitment: 'sha256:' + 'b'.repeat(64),
      generation: 31,
      read_scopes: ['external_public_signals'],
      write_scopes: ['scene_workspace'],
      network: { enabled: true, domains: ['export.arxiv.org', 'api.github.com'] },
      model_access: { allowed: false, via: 'deterministic_double' },
      world_binding: { topic: WORLD_TOPIC, time_window: '24h' },
      issued_at: NOW.toISOString(),
      expires_at: new Date(NOW.getTime() + HOUR).toISOString(),
      consumed_at: null,
      revoked: false,
    };
    expect(CapabilityInvocationTicketSchema.parse(ticket).world_binding?.topic).toBe(WORLD_TOPIC);
    expect(CapabilityInvocationTicketSchema.safeParse({ ...ticket, network: { enabled: true, domains: [] } }).success).toBe(false);
  });
});

describe('M5C: official public source connector (fake fetch)', () => {
  it('fans out to the two official endpoints with no credentials and no shared state', async () => {
    const { fetchImpl, calls } = makeFetch({ papers: [freshPaper()], repos: [freshRepo()] });
    const gateway = createNetworkGateway({ fetchImpl, allowedDomains: ['export.arxiv.org', 'api.github.com'], maxBytes: 8 * 1024 * 1024 });
    const connector = createWorldConnector({ gateway, arxivGate: createArxivRateGate({ minIntervalMs: 0 }), now: () => NOW });
    const outcome = await connector.readSignals({ topic: WORLD_TOPIC, timeWindow: '7d', maxItems: 20 });
    expect(outcome.provider).toBe('arxiv+github');
    expect(outcome.endpoints).toEqual(['/api/query', '/search/repositories']);
    expect(outcome.session_kind).toBeUndefined();
    expect(calls).toHaveLength(2);
    const arxivCall = calls.find((c) => c.url.includes('/api/query'));
    const githubCall = calls.find((c) => c.url.includes('/search/repositories'));
    expect(arxivCall?.url).toContain('export.arxiv.org');
    expect(arxivCall?.url).toContain('sortBy=submittedDate');
    expect((githubCall?.init.headers as Record<string, string>)['User-Agent']).toBe('growth-partner-world-cabin');
    // 第二次读取不得复用任何状态（每次运行新建连接器；此处同实例也不应有会话缓存效应）。
    const before = calls.length;
    await connector.readSignals({ topic: WORLD_TOPIC, timeWindow: '7d', maxItems: 20 });
    expect(calls.length).toBe(before + 2);
    expect(outcome.item_count).toBe(2);
  });

  it('normalizes provenance: research/official kinds with deterministic ids and published_at basis', async () => {
    const { fetchImpl } = makeFetch({ papers: [freshPaper()], repos: [freshRepo()] });
    const gateway = createNetworkGateway({ fetchImpl, allowedDomains: ['export.arxiv.org', 'api.github.com'], maxBytes: 8 * 1024 * 1024 });
    const connector = createWorldConnector({ gateway, arxivGate: createArxivRateGate({ minIntervalMs: 0 }), now: () => NOW });
    const first = await connector.readSignals({ topic: WORLD_TOPIC, timeWindow: '7d', maxItems: 20 });
    const kinds = first.signals.map((s: Record<string, any>) => [s.provider, s.source_kind, s.statement_kind]);
    expect(kinds).toContainEqual(['arxiv', 'research', 'factual_report']);
    expect(kinds).toContainEqual(['github', 'official', 'factual_report']);
    for (const signal of first.signals) {
      expect(signal.signal_id).toMatch(/^ws-[0-9a-f]{16}$/);
      expect(signal.freshness_basis).toBe('published_at');
      expect(signal.published_at).not.toBeNull();
      expect(() => WorldSignalSchema.parse(signal)).not.toThrow();
    }
    const second = await connector.readSignals({ topic: WORLD_TOPIC, timeWindow: '7d', maxItems: 20 });
    expect(second.signals.map((s: Record<string, any>) => s.signal_id)).toEqual(first.signals.map((s: Record<string, any>) => s.signal_id));
  });

  it('time window filters by published freshness (24h drops 40h-old items; stale never shown)', async () => {
    const papers = [
      freshPaper({ url: 'https://arxiv.org/abs/a', published: new Date(NOW.getTime() - 2 * HOUR).toISOString() }),
      freshPaper({ url: 'https://arxiv.org/abs/b', published: new Date(NOW.getTime() - 40 * HOUR).toISOString() }),
      freshPaper({ url: 'https://arxiv.org/abs/c', published: new Date(NOW.getTime() - 30 * 24 * HOUR).toISOString() }),
    ];
    const { fetchImpl } = makeFetch({ papers, repos: [] });
    const gateway = createNetworkGateway({ fetchImpl, allowedDomains: ['export.arxiv.org', 'api.github.com'], maxBytes: 8 * 1024 * 1024 });
    const connector = createWorldConnector({ gateway, arxivGate: createArxivRateGate({ minIntervalMs: 0 }), now: () => NOW });
    const day = await connector.readSignals({ topic: WORLD_TOPIC, timeWindow: '24h', maxItems: 20 });
    expect(day.signals).toHaveLength(1);
    const week = await connector.readSignals({ topic: WORLD_TOPIC, timeWindow: '7d', maxItems: 20 });
    expect(week.signals).toHaveLength(2);
  });

  it('fail-closed: any endpoint failure rejects the whole read (no partial signals)', async () => {
    const { fetchImpl } = makeFetch({ papers: [freshPaper()], repos: [freshRepo()], failPaths: ['/search/repositories'] });
    const gateway = createNetworkGateway({ fetchImpl, allowedDomains: ['export.arxiv.org', 'api.github.com'], maxBytes: 8 * 1024 * 1024 });
    const connector = createWorldConnector({ gateway, arxivGate: createArxivRateGate({ minIntervalMs: 0 }), now: () => NOW });
    await expect(connector.readSignals({ topic: WORLD_TOPIC, timeWindow: '24h', maxItems: 20 })).rejects.toMatchObject({ code: 'ERR_SCENE_NETWORK_UNREACHABLE' });
  });

  it('drops items without a source url or a publish time (P1-2: 缺发布时间不标 fresh)', async () => {
    const { fetchImpl } = makeFetch({
      papers: [freshPaper({ url: '' }), freshPaper({ url: 'https://arxiv.org/abs/ok', published: '' }), freshPaper({ url: 'https://arxiv.org/abs/good' })],
      repos: [freshRepo({ html_url: '', created_at: '' })],
    });
    const gateway = createNetworkGateway({ fetchImpl, allowedDomains: ['export.arxiv.org', 'api.github.com'], maxBytes: 8 * 1024 * 1024 });
    const connector = createWorldConnector({ gateway, arxivGate: createArxivRateGate({ minIntervalMs: 0 }), now: () => NOW });
    const outcome = await connector.readSignals({ topic: WORLD_TOPIC, timeWindow: '24h', maxItems: 20 });
    expect(outcome.signals).toHaveLength(1);
    expect(outcome.signals[0].provider).toBe('arxiv');
  });
});

describe('M5C: world cabin controller orchestration', () => {
  it('describe exposes the world scene with official public sources and no credentials', () => {
    const { fetchImpl } = makeFetch({ papers: [], repos: [] });
    const controller = makeController(fetchImpl);
    const desc = controller.describe();
    expect(desc.world.scene_id).toBe('world-cabin');
    expect(desc.world.domains).toEqual(['export.arxiv.org', 'api.github.com']);
    expect(desc.world.requires_credentials).toBe(false);
    expect(desc.world.engine.kind).toBe('connector');
    expect(desc.world.engine.project_id).toBe(WORLD_CABIN_CONNECTOR_PROJECT_ID);
    expect(desc.world.engine).not.toHaveProperty('commit_sha');
    expect(desc.world.credential_note).toContain('无需凭据');
  });

  it('preview is read-only: zero network, stable commitment, changes with the time window', () => {
    const { fetchImpl, calls } = makeFetch({ papers: [], repos: [] });
    const controller = makeController(fetchImpl);
    const day = controller.preview({ scene_id: 'world-cabin', time_window: '24h' }, 1);
    const week = controller.preview({ scene_id: 'world-cabin', time_window: '7d' }, 1);
    expect(calls).toHaveLength(0);
    expect(day.ok).toBe(true);
    expect(day.world.selection_commitment).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(day.world.selection_commitment).not.toBe(week.world.selection_commitment);
    expect(day.world.requires_credentials).toBe(false);
    expect(day.world.domains).toEqual(['export.arxiv.org', 'api.github.com']);
    expect(day.world.request_shape.max_bytes).toBe(8 * 1024 * 1024);
  });

  it('preview CAS: any drift in commitment/generation/topic/window/domains → ERR_SCENE_PREVIEW_STALE with zero network and zero tickets', () => {
    const { fetchImpl, calls } = makeFetch({ papers: [freshPaper()], repos: [freshRepo()] });
    const controller = makeController(fetchImpl);
    const preview = controller.preview({ scene_id: 'world-cabin', time_window: '24h' }, 1);
    const attempts = [
      worldStartInput(preview, { expected_commitment: 'sha256:' + '0'.repeat(64) }),
      worldStartInput(preview, { expected_generation: 30 }),
      worldStartInput(preview, { expected_topic: '其他主题' }),
      worldStartInput(preview, { expected_time_window: '7d' }),
      worldStartInput(preview, { expected_domains: ['evil.example.com'] }),
      { scene_id: 'world-cabin', time_window: '24h' },
    ];
    for (const attempt of attempts) {
      const result = controller.start(attempt, 1);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('ERR_SCENE_PREVIEW_STALE');
    }
    expect(calls).toHaveLength(0);
  });

  it('full run: real connector read → ≤8 world_signal candidates → connector_evidence in view and receipt', async () => {
    const papers = Array.from({ length: 12 }, (_, i) => freshPaper({ url: `https://arxiv.org/abs/${i}` }));
    const { fetchImpl, calls } = makeFetch({ papers, repos: [freshRepo()] });
    const controller = makeController(fetchImpl);
    const preview = controller.preview({ scene_id: 'world-cabin', time_window: '24h' }, 1);
    const started = controller.start(worldStartInput(preview), 1);
    expect(started.ok).toBe(true);
    expect(started.scene_id).toBe('world-cabin');
    expect(started.purpose).toBe('world_exploration');
    const view = await pollStatus(controller, started.run_id);
    expect(view.status).toBe('completed');
    expect(view.candidates.length).toBeGreaterThan(0);
    expect(view.candidates.length).toBeLessThanOrEqual(8);
    for (const candidate of view.candidates) {
      expect(candidate.candidate_type).toBe('world_signal');
      expect(candidate.simulated).toBe(false);
      expect(candidate.source_refs).toEqual([]);
      expect(candidate.engine.kind).toBe('connector');
      expect(candidate.engine.project_id).toBe(WORLD_CABIN_CONNECTOR_PROJECT_ID);
      expect(candidate.world_signal.topic).toBe(WORLD_TOPIC);
    }
    expect(view.worker_evidence).toBeNull();
    expect(view.connector_evidence.provider).toBe('arxiv+github');
    expect(view.connector_evidence.item_count).toBeGreaterThan(0);
    expect(calls.filter((c) => c.url.includes('/api/wm-session'))).toHaveLength(0);

    const firstId = view.candidates[0].candidate_id;
    const secondId = view.candidates[1].candidate_id;
    const accept = controller.decide({ run_id: started.run_id, candidate_id: firstId, decision: 'accept' }, 1);
    const reject = controller.decide({ run_id: started.run_id, candidate_id: secondId, decision: 'reject' }, 1);
    expect(accept.ok).toBe(true);
    expect(accept.decisions.accepted).toContain(firstId);
    expect(reject.decisions.rejected).toContain(secondId);
    const repeat = controller.decide({ run_id: started.run_id, candidate_id: firstId, decision: 'accept' }, 1);
    expect(repeat.ok).toBe(false);
    expect(repeat.code).toBe('ERR_SCENE_CANDIDATE_DECIDED');

    const exit = await controller.exit({ run_id: started.run_id }, 1);
    expect(exit.ok).toBe(true);
    expect(exit.receipt.status).toBe('completed');
    expect(exit.receipt.connector_evidence.provider).toBe('arxiv+github');
    expect(exit.receipt.worker_evidence).toBeNull();
    expect(exit.receipt.temporary_permissions_revoked).toBe(true);
    const receiptText = JSON.stringify(exit.receipt);
    expect(receiptText).not.toContain('abs/'); // 不含正文/深层 URL 全量列表
    expect(receiptText).not.toContain('wms_');
    const again = await controller.exit({ run_id: started.run_id }, 1);
    expect(again.ok).toBe(true);
    expect(again.receipt.receipt_id).toBe(exit.receipt.receipt_id);
    const gone = controller.status({ run_id: started.run_id }, 1);
    expect(gone.ok).toBe(false);
    expect(gone.code).toBe('ERR_SCENE_RUN_UNKNOWN');
  });

  it('cancel mid-flight: user cancellation is not a failure (cancelled, error_code null, zero candidates)', async () => {
    const { fetchImpl } = makeFetch({ papers: [freshPaper()], repos: [], hangPaths: ['/api/query'] });
    const controller = makeController(fetchImpl);
    const preview = controller.preview({ scene_id: 'world-cabin', time_window: '24h' }, 1);
    const started = controller.start(worldStartInput(preview), 1);
    expect(started.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const cancelled = controller.cancel({ run_id: started.run_id }, 1);
    expect(cancelled.ok).toBe(true);
    const view = await pollStatus(controller, started.run_id);
    expect(view.status).toBe('cancelled');
    expect(view.error_code).toBeNull();
    expect(view.candidates).toHaveLength(0);
    const exit = await controller.exit({ run_id: started.run_id }, 1);
    expect(exit.ok).toBe(true);
    expect(exit.receipt.status).toBe('cancelled');
    expect(exit.receipt.error_code).toBeNull();
  });

  it('fail-closed matrix: unknown scene, bad window, endpoint failure, wrong window run access', async () => {
    const { fetchImpl } = makeFetch({ papers: [freshPaper()], repos: [], failPaths: ['/api/query'] });
    const controller = makeController(fetchImpl);
    const unknown = controller.start({ scene_id: 'nope' }, 1);
    expect(unknown.ok).toBe(false);
    expect(unknown.code).toBe('ERR_SCENE_UNKNOWN');
    const badWindow = controller.preview({ scene_id: 'world-cabin', time_window: '30d' }, 1);
    expect(badWindow.ok).toBe(false);
    expect(badWindow.code).toBe('ERR_PAYLOAD');
    const preview = controller.preview({ scene_id: 'world-cabin', time_window: '24h' }, 1);
    const started = controller.start(worldStartInput(preview), 1);
    expect(started.ok).toBe(true);
    const view = await pollStatus(controller, started.run_id);
    expect(view.status).toBe('failed');
    expect(view.candidates).toHaveLength(0);
    expect(view.error_code).toBe('ERR_SCENE_NETWORK_UNREACHABLE');
    const foreign = controller.status({ run_id: started.run_id }, 2);
    expect(foreign.ok).toBe(false);
    expect(foreign.code).toBe('ERR_SCENE_RUN_UNKNOWN');
  });
});

describe('M5C 第三轮 closeout（裁决 m04826）：新鲜度跨字段约束 + 进程级 arXiv RateGate', () => {
  const signalFixture = (over: Record<string, unknown> = {}) => ({
    version: WORLD_SIGNAL_VERSION,
    signal_id: 'ws-abcdef0123456789',
    topic: WORLD_TOPIC,
    title: 't',
    summary_or_excerpt: 's',
    provider: 'arxiv',
    original_source_url: 'https://arxiv.org/abs/2601.00001',
    published_at: NOW.toISOString(),
    observed_at: NOW.toISOString(),
    freshness_state: 'fresh',
    freshness_basis: 'published_at',
    source_kind: 'research',
    statement_kind: 'factual_report',
    ...over,
  });

  it('schema: freshness_basis=published_at requires a non-null published_at', () => {
    const result = WorldSignalSchema.safeParse(signalFixture({ published_at: null }));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(JSON.stringify(result.error.issues)).toContain('published_at');
    }
  });

  it('schema: observed_at_aggregate is only allowed for aggregator sources', () => {
    // research + observed_at_aggregate → 拒绝（用户探针复现：RESEARCH_OBSERVED_AGGREGATE_ACCEPTED 必须=false）
    const broken = signalFixture({ published_at: null, freshness_basis: 'observed_at_aggregate' });
    expect(WorldSignalSchema.safeParse(broken).success).toBe(false);
    // 合法组合：明确的实时聚合视图
    const ok = WorldSignalSchema.safeParse(
      signalFixture({ published_at: null, freshness_basis: 'observed_at_aggregate', source_kind: 'aggregator' }),
    );
    expect(ok.success).toBe(true);
  });

  it('rate gate: requests serialize and start at least 3s apart (arXiv ToU)', async () => {
    let clock = 0;
    const starts: number[] = [];
    const gate = createArxivRateGate({
      minIntervalMs: ARXIV_MIN_INTERVAL_MS,
      nowMs: () => clock,
      delayFn: async (ms: number) => {
        clock += ms;
      },
    });
    const first = gate.run(async () => {
      starts.push(clock);
    });
    const second = gate.run(async () => {
      starts.push(clock);
    });
    await Promise.all([first, second]);
    expect(starts).toHaveLength(2);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(ARXIV_MIN_INTERVAL_MS);
  });

  it('rate gate: cancelling while queued never sends the request', async () => {
    let clock = 0;
    const runs: number[] = [];
    const gate = createArxivRateGate({
      minIntervalMs: ARXIV_MIN_INTERVAL_MS,
      nowMs: () => clock,
      delayFn: async (ms: number) => {
        clock += ms;
      },
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    }); // 先造好 deferred，再入队——否则 release 在任务真正执行前还是 noop
    const first = gate.run(() => held);
    const aborter = new AbortController();
    const second = gate.run(
      async () => {
        runs.push(clock);
      },
      aborter.signal,
    );
    aborter.abort(); // 排队期间取消
    release(); // 先放行第一笔，串行链才会推进到第二笔的取消检查
    await expect(second).rejects.toMatchObject({ code: 'ERR_SCENE_NETWORK_ABORTED' });
    await first;
    expect(runs).toHaveLength(0); // 请求从未发送
  });

  it('rate gate: a failed request is never retried automatically', async () => {
    let clock = 0;
    let calls = 0;
    const gate = createArxivRateGate({
      minIntervalMs: ARXIV_MIN_INTERVAL_MS,
      nowMs: () => clock,
      delayFn: async (ms: number) => {
        clock += ms;
      },
    });
    const first = gate.run(async () => {
      calls += 1;
      throw new Error('boom');
    });
    await expect(first).rejects.toThrow('boom');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toBe(1); // 失败不自动重试
  });

  it('two windows share the process gate: arXiv fetches never overlap and respect the 3s spacing', async () => {
    let clock = 0;
    const starts: number[] = [];
    const ends: number[] = [];
    const sharedGate = createArxivRateGate({
      minIntervalMs: ARXIV_MIN_INTERVAL_MS,
      nowMs: () => clock,
      delayFn: async (ms: number) => {
        clock += ms;
      },
    });
    const gateway = {
      request: async (input: Record<string, any>) => {
        if (String(input.url).includes('arxiv')) {
          starts.push(clock);
          await Promise.resolve();
          ends.push(clock);
          return { status: 200, contentType: 'application/atom+xml', bytes: 1, text: atomFeed([freshPaper()]), url: String(input.url) };
        }
        return { status: 200, contentType: 'application/json', bytes: 1, text: JSON.stringify({ items: [freshRepo()] }), url: String(input.url) };
      },
    };
    const a = createWorldConnector({ gateway, arxivGate: sharedGate, now: () => NOW });
    const b = createWorldConnector({ gateway, arxivGate: sharedGate, now: () => NOW });
    await Promise.all([
      a.readSignals({ topic: WORLD_TOPIC, timeWindow: '7d', maxItems: 20 }),
      b.readSignals({ topic: WORLD_TOPIC, timeWindow: '7d', maxItems: 20 }),
    ]);
    expect(starts).toHaveLength(2);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(ARXIV_MIN_INTERVAL_MS);
    expect(starts[1]).toBeGreaterThanOrEqual(ends[0]); // 串行：第二窗 arXiv 在第一窗结束后才开始
  });

  it('github rate-limit responses fail closed without retries', async () => {
    let githubCalls = 0;
    const gateway = {
      request: async (input: Record<string, any>) => {
        if (String(input.url).includes('github')) {
          githubCalls += 1;
          // 与真实 NetworkGateway 一致：非 2xx 直接抛稳定码（fail-closed，无重试）
          return Promise.reject(Object.assign(new Error('github rate limited'), { code: 'ERR_SCENE_NETWORK_STATUS' }));
        }
        return { status: 200, contentType: 'application/atom+xml', bytes: 1, text: atomFeed([freshPaper()]), url: String(input.url) };
      },
    };
    const connector = createWorldConnector({ gateway, arxivGate: createArxivRateGate({ minIntervalMs: 0 }), now: () => NOW });
    await expect(connector.readSignals({ topic: WORLD_TOPIC, timeWindow: '24h', maxItems: 20 })).rejects.toMatchObject({
      code: 'ERR_SCENE_NETWORK_STATUS',
    });
    expect(githubCalls).toBe(1); // 403 → fail-closed，不持续请求
  });
});
