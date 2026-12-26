/**
 * M5D：一次性跨场景交接（世界舱 → OpenMAIC 学习室）+ 场景内临时行动草稿。
 *
 * 覆盖开工卡 §2/§3/§7：
 * - 确认一（requestHandoff）：只签发不透明票据，零业务写入，预览不含正文摘要；
 * - 票据 fail-closed 矩阵：错窗口/错目标/错目的/commitment 漂移/过期/重放/来源场景退出；
 * - 确认二（startHandoffRun）：消费票据 → 固定版本 OpenMAIC Worker 只收到该交接包
 *   （requirement+projection 合成，不读个人模型）→ 候选带 handoff_ref、source_refs 恒空；
 * - Receipt：worker_evidence + handoff_evidence 并存、connector_evidence 恒空；
 * - 场景内临时行动草稿：采纳 action_step 生成、可编辑行动字段、出处不可编辑、
 *   一次性消费、退出即弃；全程零 commitDomain（持久化只发生在 main 层原子事务）。
 *
 * 仓库根由 ./repo-root 推导，不依赖 cwd（createRequire 加载 electron/lib/scene/*.cjs）。
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  assertSceneWording,
  CapabilityInvocationTicketSchema,
  SceneCandidateEnvelopeSchema,
  SceneHandoffEvidenceSchema,
  SceneHandoffPackageSchema,
  SceneHandoffTicketSchema,
  SceneManifestSchema,
  SceneReceiptSchema,
  SceneSessionSchema,
  HANDOFF_PURPOSE,
  HANDOFF_TICKET_TTL_MS,
  SCENE_HANDOFF_VERSION,
  SCENE_CANDIDATE_VERSION,
  SCENE_MAX_CANDIDATES,
  SCENE_PROJECTION_MAX_BYTES,
  SCENE_WORKER_TIMEOUT_MS,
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
} from '../services/scene-protocol';
import { createCapabilityRegistry } from '../services/capability-registry';
import { ContextPackagePreviewSchema } from '../services/context-package-compiler';
import { REPO_ROOT } from './repo-root';

const require = createRequire(import.meta.url);
const { createSceneController } = require(join(REPO_ROOT, 'electron', 'lib', 'scene', 'scene-controller.cjs')) as {
  createSceneController: (opts: Record<string, unknown>) => SceneController;
};
const { createWorldConnector, createArxivRateGate } = require(join(REPO_ROOT, 'electron', 'lib', 'scene', 'world-connector.cjs')) as {
  createWorldConnector: (opts: Record<string, unknown>) => Record<string, unknown>;
  createArxivRateGate: (opts?: Record<string, unknown>) => Record<string, unknown>;
};

interface SceneController {
  describe(): Record<string, any>;
  preview(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  requestHandoff(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  start(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  status(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  decide(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  cancel(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  exit(input: Record<string, unknown>, webContentsId: number): Promise<Record<string, any>>;
  getSceneDraft(draftId: string, webContentsId: number): Record<string, any> | null;
  updateSceneDraft(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  consumeSceneDraft(draftId: string, webContentsId: number): Record<string, any>;
}

const NOW = new Date('2026-11-18T12:00:00.000Z');
const HOUR = 3600 * 1000;

const OPENMAIC_ENGINE = {
  kind: 'openmaic',
  project_id: 'THU-MAIC/OpenMAIC',
  commit_sha: OPENMAIC_PINNED_COMMIT_SHA,
  adapter_version: OPENMAIC_ADAPTER_VERSION,
  components: ['@openmaic/generation'],
};

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

function xmlResponse(xml: string): Response {
  return new Response(xml, { status: 200, headers: { 'content-type': 'application/atom+xml; charset=utf-8' } });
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
  </entry>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${body}</feed>`;
}

function makeFetch(papers: Array<Record<string, unknown>>, repos: Array<Record<string, unknown>>): FetchImpl {
  const seen: string[] = [];
  const fn = (url: string) => {
    const parsed = new URL(url);
    seen.push(parsed.host + parsed.pathname);
    if (parsed.pathname === '/api/query') return Promise.resolve(xmlResponse(atomFeed(papers)));
    if (parsed.pathname === '/search/repositories') return Promise.resolve(jsonResponse({ items: repos }));
    return Promise.reject(new Error('unexpected url ' + url));
  };
  (fn as any).seen = seen;
  return fn as unknown as FetchImpl;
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

interface WorkerOutcome {
  pid: number;
  result: Record<string, any>;
  verifiedEngine: Record<string, any>;
  timedOut: boolean;
  cancelled: boolean;
}

/** 固定版本 Worker 测试双：返回真实句柄形状 {promise, cancel, pid}。 */
function fakeWorker(outlines: Array<Record<string, unknown>>) {
  const requests: Array<Record<string, any>> = [];
  const handle = (request: Record<string, any>) => {
    requests.push(request);
    const result = {
      version: 'gp-scene-worker-result-v1',
      run_id: request.run_id,
      scene_session_id: request.scene_session_id,
      purpose: request.purpose,
      status: 'completed',
      outlines,
      engine: {
        kind: 'openmaic',
        project_id: 'THU-MAIC/OpenMAIC',
        commit_sha: OPENMAIC_PINNED_COMMIT_SHA,
        adapter_version: OPENMAIC_ADAPTER_VERSION,
      },
    };
    const outcome: WorkerOutcome = { pid: 4242, result, verifiedEngine: { ...OPENMAIC_ENGINE }, timedOut: false, cancelled: false };
    return { promise: Promise.resolve(outcome), cancel: () => undefined, pid: 4242 };
  };
  return { handle, requests };
}

function makeController(
  fetchImpl: FetchImpl,
  opts: {
    worker?: { handle: (request: Record<string, any>) => Record<string, any>; requests: Array<Record<string, any>> };
    clock?: { value: number };
  } = {},
): { controller: SceneController; storage: { commits: number }; worker: { requests: Array<Record<string, any>> }; fetchSeen: string[] } {
  const storage = { commits: 0 };
  const bundle = {
    compileContextPackagePreview: () => ({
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
    SceneHandoffPackageSchema,
    SceneHandoffTicketSchema,
    SceneHandoffEvidenceSchema,
    ContextPackagePreviewSchema,
    SceneCandidateEnvelopeSchema,
    SCENE_HANDOFF_VERSION,
    HANDOFF_PURPOSE,
    HANDOFF_TICKET_TTL_MS,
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
  const worker = opts.worker ?? fakeWorker([
    { title: '信号研读：核心概念梳理', description: '按学习拆解阅读该信号的要点。', key_points: ['要点一', '要点二'] },
    { title: '行动草稿：一周内做一次小复现', description: '把学习产出落成一次现实练习。', key_points: [] },
  ]);
  const controller = createSceneController({
    bundle,
    getDataStorage: () => ({
      getGeneration: () => 31,
      getAllObjects: () => [],
      getObject: () => null,
      getProposalRecords: () => [],
      commitDomain: () => {
        storage.commits += 1;
        return { receipt: {}, objects: [] };
      },
    }),
    // 与真实契约同形：scene-runtime 注入 runSceneWorker({request, timeoutMs, vendorRoot})。
    runWorker: ({ request }: { request: Record<string, any> }) => worker.handle(request),
    vendorRoot: '',
    fetchImpl,
    // 测试专用连接器：arXiv 闸门零间隔（确定性，不受进程级共享闸门 3s 节流影响）。
    connectorFactory: ({ gateway, now: connectorNow }: Record<string, any>) =>
      createWorldConnector({ gateway, now: connectorNow, arxivGate: createArxivRateGate({ minIntervalMs: 0 }) }),
    // 固定时钟：所有夹具（发布时间/TTL 断言）都锚定在 NOW；显式 clock 测试可推进。
    now: () => new Date(opts.clock ? opts.clock.value : NOW.getTime()),
  });
  return { controller, storage, worker, fetchSeen: (fetchImpl as any).seen as string[] };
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

async function pollStatus(controller: SceneController, runId: string, webContentsId = 1): Promise<Record<string, any>> {
  let view: Record<string, any> | null = null;
  for (let i = 0; i < 80; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    view = controller.status({ run_id: runId }, webContentsId);
    if (view.ok && view.status !== 'running') break;
  }
  return view as Record<string, any>;
}

/** 前置：完成一次真实连接器世界舱运行（fake fetch），拿到 completed 运行与 world_signal 候选。 */
async function completedWorldRun(controller: SceneController): Promise<{ runId: string; candidateId: string; candidateIds: string[]; signal: Record<string, any> }> {
  const preview = controller.preview({ scene_id: 'world-cabin', time_window: '24h' }, 1);
  const started = controller.start(worldStartInput(preview), 1);
  expect(started.ok).toBe(true);
  const view = await pollStatus(controller, started.run_id);
  expect(view.status === 'completed' ? 'completed' : `failed:${view.error_code}`).toBe('completed');
  const candidates = view.candidates.filter((c: Record<string, any>) => c.candidate_type === 'world_signal');
  expect(candidates.length).toBeGreaterThan(0);
  return { runId: started.run_id, candidateId: candidates[0].candidate_id, candidateIds: candidates.map((c: Record<string, any>) => c.candidate_id), signal: candidates[0].world_signal };
}

/** P0-7：交接前必须先在场景内裁决 accept——这是唯一的权威接受路径。 */
function acceptCandidate(controller: SceneController, runId: string, candidateId: string, webContentsId = 1): void {
  const decided = controller.decide({ run_id: runId, candidate_id: candidateId, decision: 'accept' }, webContentsId);
  expect(decided.ok).toBe(true);
}

describe('M5D: one-time handoff ticket (确认一)', () => {
  it('issues an opaque ticket with a safe preview and a 10-minute TTL; zero business writes', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller, storage } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    const before = storage.commits;

    acceptCandidate(controller, run.runId, run.candidateId);
    const issued = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);
    expect(issued.ok).toBe(true);
    expect(issued.ticket_id).toMatch(/^[0-9a-f-]{16,}$/);
    expect(issued.handoff_id).toBeTruthy();
    expect(issued.commitment).toMatch(/^sha256:[0-9a-f]{64}$/);
    // TTL = 10 分钟（HANDOFF_TICKET_TTL_MS）。
    expect(Date.parse(issued.expires_at) - Date.parse(NOW.toISOString())).toBe(HANDOFF_TICKET_TTL_MS);
    // 安全预览：不含正文摘要，只含出处与新鲜度。
    expect(issued.preview.title).toBe(run.signal.title);
    expect(issued.preview.provider).toBe(run.signal.provider);
    expect(issued.preview.original_source_url).toBe(run.signal.original_source_url);
    expect(issued.preview).not.toHaveProperty('summary_or_excerpt');
    // 确认一零写入：不写业务对象、不建行动/知识/context_input。
    expect(storage.commits).toBe(before);
  });

  it('fails closed for unknown runs, wrong windows and unknown candidates', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);

    const unknownRun = controller.requestHandoff({ scene_id: 'world-cabin', run_id: 'run-nope', candidate_id: run.candidateId }, 1);
    expect(unknownRun.ok).toBe(false);
    expect(unknownRun.code).toBe('ERR_SCENE_RUN_UNKNOWN');

    const wrongWindow = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 2);
    expect(wrongWindow.ok).toBe(false);
    expect(wrongWindow.code).toBe('ERR_SCENE_RUN_UNKNOWN');

    const unknownCandidate = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: 'nope' }, 1);
    expect(unknownCandidate.ok).toBe(false);
    expect(unknownCandidate.code).toBe('ERR_SCENE_CANDIDATE_UNKNOWN');

    const wrongScene = controller.requestHandoff({ scene_id: 'learning-room', run_id: run.runId, candidate_id: run.candidateId }, 1);
    expect(wrongScene.ok).toBe(false);
    expect(wrongScene.code).toBe('ERR_SCENE_UNKNOWN');
  });

  it('preview endpoint shows the exact signal before spending the ticket', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    acceptCandidate(controller, run.runId, run.candidateId);
    const issued = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);

    const preview = controller.preview({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id }, 1);
    expect(preview.ok).toBe(true);
    expect(preview.purpose).toBe(HANDOFF_PURPOSE);
    expect(preview.signal.title).toBe(run.signal.title);
    expect(preview.signal.original_source_url).toBe(run.signal.original_source_url);
    expect(preview.signal.summary_or_excerpt).toBe(run.signal.summary_or_excerpt);
    expect(preview.ticket.consumed_at).toBeNull();

    // 票据未被消费：预览是只读的。
    const again = controller.preview({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id }, 1);
    expect(again.ticket.consumed_at).toBeNull();

    const wrongWindow = controller.preview({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id }, 2);
    expect(wrongWindow.ok).toBe(false);
    expect(wrongWindow.code).toBe('ERR_SCENE_HANDOFF_WINDOW');
    const unknown = controller.preview({ scene_id: 'learning-room', handoff_ticket_id: 'nope' }, 1);
    expect(unknown.ok).toBe(false);
    expect(unknown.code).toBe('ERR_SCENE_HANDOFF_TICKET_UNKNOWN');
  });
});

describe('M5D: learning run on a spent ticket (确认二)', () => {
  it('consumes the ticket once, runs the pinned worker on only that signal, and emits handoff-bound candidates', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller, storage, worker } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    acceptCandidate(controller, run.runId, run.candidateId);
    const issued = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);

    const started = controller.start(
      { scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment },
      1,
    );
    expect(started.ok).toBe(true);
    expect(started.purpose).toBe(HANDOFF_PURPOSE);
    expect(started.handoff.signal.title).toBe(run.signal.title);

    const view = await pollStatus(controller, started.run_id);
    expect(view.status).toBe('completed');
    // Worker 只收到该交接包（requirement 含信号标题；projection 仅一条外部信号条目）。
    expect(worker.requests).toHaveLength(1);
    expect(worker.requests[0].requirement).toContain(run.signal.title);
    expect(worker.requests[0].projection.items).toHaveLength(1);
    expect(worker.requests[0].projection.items[0].object_id).toBe(run.signal.signal_id);
    // 候选 ≤2，全部绑定 handoff_ref、source_refs 恒空（外部 URL 不得塞进 UUID source_refs）。
    expect(view.candidates.length).toBe(2);
    for (const candidate of view.candidates) {
      expect(candidate.source_refs).toEqual([]);
      expect(candidate.selection_commitment).toBe(issued.commitment);
      expect(candidate.handoff_ref.handoff_id).toBe(issued.handoff_id);
      expect(candidate.handoff_ref.ticket_id).toBe(issued.ticket_id);
      expect(candidate.handoff_ref.signal_id).toBe(run.signal.signal_id);
      expect(candidate.engine.kind).toBe('openmaic');
      expect(candidate.engine.commit_sha).toBe(OPENMAIC_PINNED_COMMIT_SHA);
    }
    expect(view.candidates[0].candidate_type).toBe('learning_outline');
    expect(view.candidates[1].candidate_type).toBe('action_step');
    expect(view.handoff.commitment).toBe(issued.commitment);
    expect(view.worker_evidence.pid).toBe(4242);
    expect(view.connector_evidence).toBeNull();
    // 全程零内核写入（持久化只发生在 main 层 ConfirmSceneActionDraft 原子事务）。
    expect(storage.commits).toBe(0);

    // 重放：同一票据不得二次执行。
    const replay = controller.start(
      { scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment },
      1,
    );
    expect(replay.ok).toBe(false);
    expect(replay.code).toBe('ERR_SCENE_HANDOFF_TICKET_CONSUMED');
  });

  it('rejects commitment drift, wrong window, wrong scene and wrong purpose without spending the ticket', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    acceptCandidate(controller, run.runId, run.candidateId);
    const issued = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);

    const drift = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: 'sha256:' + '0'.repeat(64) }, 1);
    expect(drift.ok).toBe(false);
    expect(drift.code).toBe('ERR_SCENE_HANDOFF_COMMITMENT');

    const wrongWindow = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment }, 2);
    expect(wrongWindow.ok).toBe(false);
    expect(wrongWindow.code).toBe('ERR_SCENE_HANDOFF_WINDOW');

    const wrongScene = controller.start({ scene_id: 'world-cabin', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment }, 1);
    expect(wrongScene.ok).toBe(false);
    expect(wrongScene.code).toBe('ERR_SCENE_HANDOFF_TARGET');

    // 票据仍未消费，正确输入随后仍可成功。
    const ok = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment }, 1);
    expect(ok.ok).toBe(true);
  });

  it('expires after the 10-minute TTL (injectable clock)', async () => {
    const clock = { value: NOW.getTime() };
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller } = makeController(fetchImpl, { clock });
    const run = await completedWorldRun(controller);
    acceptCandidate(controller, run.runId, run.candidateId);
    const issued = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);

    clock.value += HANDOFF_TICKET_TTL_MS + 60 * 1000;
    const started = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment }, 1);
    expect(started.ok).toBe(false);
    expect(started.code).toBe('ERR_SCENE_HANDOFF_TICKET_EXPIRED');
  });

  it('revokes unspent tickets when the source scene exits; spent tickets stay consumed', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    // P0-4：一票一候选 —— 用两个不同候选各签一张票。
    expect(run.candidateIds.length).toBeGreaterThanOrEqual(2);
    acceptCandidate(controller, run.runId, run.candidateIds[0]);
    const issuedA = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateIds[0] }, 1);
    acceptCandidate(controller, run.runId, run.candidateIds[1]);
    const issuedB = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateIds[1] }, 1);
    expect(issuedA.ok).toBe(true);
    expect(issuedB.ok).toBe(true);
    expect(issuedA.ticket_id).not.toBe(issuedB.ticket_id);

    // B 先正常消费（交给 Worker 即消费，不得二次执行）。
    const spent = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issuedB.ticket_id, expected_commitment: issuedB.commitment }, 1);
    expect(spent.ok).toBe(true);
    await pollStatus(controller, spent.run_id);

    // 来源场景退出 → 未消费票据撤销。
    const exit = await controller.exit({ run_id: run.runId }, 1);
    expect(exit.ok).toBe(true);
    const revoked = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issuedA.ticket_id, expected_commitment: issuedA.commitment }, 1);
    expect(revoked.ok).toBe(false);
    expect(revoked.code).toBe('ERR_SCENE_HANDOFF_TICKET_REVOKED');

    // 已消费票据不受撤销影响：重放仍拒绝。
    const replay = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issuedB.ticket_id, expected_commitment: issuedB.commitment }, 1);
    expect(replay.ok).toBe(false);
    expect(replay.code).toBe('ERR_SCENE_HANDOFF_TICKET_CONSUMED');

    // P0-7：只有被真实消费的候选才计入 accepted（A 的接受状态已随票据撤销回滚）。
    expect(exit.receipt.candidates_accepted).toBe(1);
  });

  it('P0-7: an unconsumed ticket leaves no phantom acceptance — exit rolls the candidate back and revokes the ticket', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    acceptCandidate(controller, run.runId, run.candidateId);
    const issued = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);
    expect(issued.ok).toBe(true);

    // 票据从未被学习室消费 → 来源退出时撤销票据并回滚 accepted 状态（来源 Receipt accepted=0）。
    const exit = await controller.exit({ run_id: run.runId }, 1);
    expect(exit.ok).toBe(true);
    expect(exit.receipt.status).toBe('completed');
    expect(exit.receipt.candidates_accepted).toBe(0);

    const revoked = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment }, 1);
    expect(revoked.ok).toBe(false);
    expect(revoked.code).toBe('ERR_SCENE_HANDOFF_TICKET_REVOKED');
  });

  it('P0-7: a candidate that was never decided cannot hand off (acceptance is authoritative in SceneDecide)', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    // 未裁决（pending 且无 decisions 记录）的候选直接签票 → 拒绝。
    const sneak = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);
    expect(sneak.ok).toBe(false);
    expect(sneak.code).toBe('ERR_SCENE_CANDIDATE_NOT_ACCEPTED');
  });

  it('P0-C: an accept decision alone never counts as accepted — only real ticket consumption does', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    // accept → 直接退出（从未签票）：来源 Receipt accepted=0。
    acceptCandidate(controller, run.runId, run.candidateId);
    const exitNoTicket = await controller.exit({ run_id: run.runId }, 1);
    expect(exitNoTicket.ok).toBe(true);
    expect(exitNoTicket.receipt.candidates_accepted).toBe(0);

    // 对照：accept → 签票 → 成功消费 → 退出：accepted 恰为 1。
    const fetchImpl2 = makeFetch([freshPaper()], [freshRepo()]);
    const ctrl2 = makeController(fetchImpl2);
    const run2 = await completedWorldRun(ctrl2.controller);
    acceptCandidate(ctrl2.controller, run2.runId, run2.candidateId);
    const issued = ctrl2.controller.requestHandoff({ scene_id: 'world-cabin', run_id: run2.runId, candidate_id: run2.candidateId }, 1);
    expect(issued.ok).toBe(true);
    const started = ctrl2.controller.start({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment }, 1);
    expect(started.ok).toBe(true);
    await pollStatus(ctrl2.controller, started.run_id);
    const exitConsumed = await ctrl2.controller.exit({ run_id: run2.runId }, 1);
    expect(exitConsumed.ok).toBe(true);
    expect(exitConsumed.receipt.candidates_accepted).toBe(1);
  });

  it('P0-B: ticket preview is refused with no signal body once the source scene has exited', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    acceptCandidate(controller, run.runId, run.candidateId);
    const issued = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);
    expect(issued.ok).toBe(true);

    // 来源退出前：预览可用（存活票据 + active 来源会话）。
    const before = controller.preview({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id }, 1);
    expect(before.ok).toBe(true);

    // 来源退出 → 未消费票据撤销：预览 fail-closed，响应零正文（无标题/摘要/URL）。
    await controller.exit({ run_id: run.runId }, 1);
    const after = controller.preview({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id }, 1);
    expect(after.ok).toBe(false);
    const body = JSON.stringify(after);
    expect(body).not.toContain('summary_or_excerpt');
    expect(body).not.toContain('original_source_url');
    expect(body).not.toContain('"title"');
  });

  it('P0-4: one ticket per candidate — repeat clicks replay the same ticket; consumption blocks re-issue; ignored candidates cannot hand off', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    expect(run.candidateIds.length).toBeGreaterThanOrEqual(2);
    const otherCandidateId = run.candidateIds[1];

    acceptCandidate(controller, run.runId, run.candidateId);
    const issued = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);
    expect(issued.ok).toBe(true);
    // 同候选重复点击 → 返回同一张未消费票据（不产生第二张）。
    const repeat = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);
    expect(repeat.ok).toBe(true);
    expect(repeat.ticket_id).toBe(issued.ticket_id);
    expect(repeat.handoff_id).toBe(issued.handoff_id);

    // P0-7：接受（accept）只能来自场景内裁决——先 accept 后签票，因此不能用 ignore 反悔。
    const regret = controller.decide({ run_id: run.runId, candidate_id: run.candidateId, decision: 'reject' }, 1);
    expect(regret.ok).toBe(false);
    expect(regret.code).toBe('ERR_SCENE_CANDIDATE_DECIDED');

    // 被忽略（reject）的候选禁止交接。
    const ignored = controller.decide({ run_id: run.runId, candidate_id: otherCandidateId, decision: 'reject' }, 1);
    expect(ignored.ok).toBe(true);
    const rejectedHandoff = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: otherCandidateId }, 1);
    expect(rejectedHandoff.ok).toBe(false);
    expect(rejectedHandoff.code).toBe('ERR_SCENE_CANDIDATE_DECIDED');

    // 票据消费后，同候选再次签票被拒（不生成无限票据）。
    const started = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment }, 1);
    expect(started.ok).toBe(true);
    await pollStatus(controller, started.run_id);
    const reissue = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);
    expect(reissue.ok).toBe(false);
    expect(reissue.code).toBe('ERR_SCENE_HANDOFF_TICKET_CONSUMED');
  });

  it('worker failure keeps the fail-closed chain: failed run, no candidates, stable code', async () => {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    // 仅交接学习运行失败；世界舱运行仍正常完成（拿到真实候选与票据）。
    const base = fakeWorker([
      { title: '信号研读：核心概念梳理', description: '按学习拆解阅读该信号的要点。', key_points: ['要点一'] },
      { title: '行动草稿：一周内做一次小复现', description: '把学习产出落成一次现实练习。', key_points: [] },
    ]);
    const failingWorker = {
      handle: (request: Record<string, any>) => {
        if (request.purpose === HANDOFF_PURPOSE) {
          throw Object.assign(new Error('spawn failed'), { code: 'ERR_SCENE_ENGINE_UNAVAILABLE' });
        }
        return base.handle(request);
      },
    };
    const { controller } = makeController(fetchImpl, { worker: failingWorker as any });
    const run = await completedWorldRun(controller);
    acceptCandidate(controller, run.runId, run.candidateId);
    const issued = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);
    const started = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment }, 1);
    expect(started.ok).toBe(false);
    expect(started.code).toBe('ERR_SCENE_ENGINE_UNAVAILABLE');
  });
});

describe('M5D: in-scene action draft (确认三的前半)', () => {
  async function runWithDraft() {
    const fetchImpl = makeFetch([freshPaper()], [freshRepo()]);
    const { controller, storage } = makeController(fetchImpl);
    const run = await completedWorldRun(controller);
    acceptCandidate(controller, run.runId, run.candidateId);
    const issued = controller.requestHandoff({ scene_id: 'world-cabin', run_id: run.runId, candidate_id: run.candidateId }, 1);
    const started = controller.start({ scene_id: 'learning-room', handoff_ticket_id: issued.ticket_id, expected_commitment: issued.commitment }, 1);
    const view = await pollStatus(controller, started.run_id);
    const actionCandidate = view.candidates.find((c: Record<string, any>) => c.candidate_type === 'action_step');
    const decided = controller.decide({ run_id: started.run_id, candidate_id: actionCandidate.candidate_id, decision: 'accept' }, 1);
    expect(decided.ok).toBe(true);
    return { controller, storage, started, view, decided, issued, run };
  }

  it('accepting the action_step creates an in-memory draft bound to the frozen citation', async () => {
    const { controller, decided, storage } = await runWithDraft();
    const draft = decided.scene_draft;
    expect(draft).toBeTruthy();
    expect(draft.draft_id).toBeTruthy();
    expect(draft.confirmed).toBe(false);
    // 出处来自主进程冻结的交接包（renderer 不可伪造）。
    expect(draft.citation.signal_id).toBeTruthy();
    expect(draft.citation.provider).toBeTruthy();
    expect(draft.citation.original_source_url).toMatch(/^https:/);
    expect(draft.citation.version).toBe(1);
    // 行动字段来自候选（用户仍可编辑）。
    expect(draft.action.title).toBeTruthy();
    expect(draft.action.action_kind).toBe('task');
    expect(controller.getSceneDraft(draft.draft_id, 1)).toBeTruthy();
    expect(storage.commits).toBe(0); // 草稿不写内核
  });

  it('drafts are editable in action fields only; citation stays frozen', async () => {
    const { controller, decided } = await runWithDraft();
    const draft = decided.scene_draft;
    const edited = controller.updateSceneDraft(
      { scene_draft_id: draft.draft_id, action: { title: '更现实的行动：给论文作者写一封提问邮件', due_date: '2026-11-30', action_kind: 'conversation' } },
      1,
    );
    expect(edited.ok).toBe(true);
    expect(edited.scene_draft.action.title).toBe('更现实的行动：给论文作者写一封提问邮件');
    expect(edited.scene_draft.action.action_kind).toBe('conversation');
    expect(edited.scene_draft.action.due_date).toBe('2026-11-30');
    // 出处字段不可通过草稿编辑篡改。
    const tamper = controller.updateSceneDraft(
      { scene_draft_id: draft.draft_id, citation: { ...draft.citation, original_source_url: 'https://evil.example.com' } } as Record<string, unknown>,
      1,
    );
    expect(tamper.ok).toBe(true); // 未知字段被忽略
    expect(controller.getSceneDraft(draft.draft_id, 1)!.citation.original_source_url).toBe(draft.citation.original_source_url);
    // 错窗口/未知草稿 fail-closed。
    const foreign = controller.updateSceneDraft({ scene_draft_id: draft.draft_id, action: { title: 'x' } }, 2);
    expect(foreign.ok).toBe(false);
    expect(foreign.code).toBe('ERR_SCENE_DRAFT_UNKNOWN');
  });

  it('consume is one-shot; exit discards unconfirmed drafts; foreign windows cannot read them', async () => {
    const { controller, decided, started } = await runWithDraft();
    const draft = decided.scene_draft;
    const consumed = controller.consumeSceneDraft(draft.draft_id, 1);
    expect(consumed.ok).toBe(true);
    const replay = controller.consumeSceneDraft(draft.draft_id, 1);
    expect(replay.ok).toBe(false);
    expect(replay.code).toBe('ERR_SCENE_DRAFT_CONSUMED');

    // 未消费的新草稿在退出后即弃。
    const second = controller.decide({ run_id: started.run_id, candidate_id: decided.scene_draft.candidate_id, decision: 'accept' }, 1);
    expect(second.ok).toBe(false); // 同一候选不能裁决两次
    expect(second.code).toBe('ERR_SCENE_CANDIDATE_DECIDED');
    const foreign = controller.getSceneDraft(draft.draft_id, 2);
    expect(foreign).toBeNull();

    // 退出学习运行：草稿随场景状态一起收敛。
    const exit = await controller.exit({ run_id: started.run_id }, 1);
    expect(exit.ok).toBe(true);
    expect(controller.getSceneDraft(draft.draft_id, 1)).toBeNull();
  });

  it('handoff receipt carries worker + handoff evidence and excludes connector evidence', async () => {
    const { controller, started, issued, run } = await runWithDraft();
    const exit = await controller.exit({ run_id: started.run_id }, 1);
    expect(exit.ok).toBe(true);
    expect(exit.receipt.status).toBe('completed');
    expect(exit.receipt.purpose).toBe(HANDOFF_PURPOSE);
    expect(exit.receipt.worker_evidence.pid).toBe(4242);
    expect(exit.receipt.handoff_evidence.handoff_id).toBe(issued.handoff_id);
    expect(exit.receipt.handoff_evidence.ticket_id).toBe(issued.ticket_id);
    expect(exit.receipt.handoff_evidence.commitment).toBe(issued.commitment);
    expect(exit.receipt.handoff_evidence.signal_id).toBe(run.signal.signal_id);
    // P0-4：目标回执可精确回指来源世界舱运行（场景/会话/运行/候选）。
    expect(exit.receipt.handoff_evidence.source_scene_id).toBe('world-cabin');
    expect(exit.receipt.handoff_evidence.source_run_id).toBe(run.runId);
    expect(exit.receipt.handoff_evidence.source_candidate_id).toBe(run.candidateId);
    expect(typeof exit.receipt.handoff_evidence.source_scene_session_id).toBe('string');
    expect(exit.receipt.handoff_evidence.source_scene_session_id.length).toBeGreaterThan(0);
    expect(exit.receipt.connector_evidence).toBeNull();
    expect(exit.receipt.temporary_permissions_revoked).toBe(true);
    // 回执不泄漏正文/原始 URL 全量列表。
    const receiptText = JSON.stringify(exit.receipt);
    expect(receiptText).not.toContain(run.signal.summary_or_excerpt);
    expect(receiptText).not.toContain('abs/2601.00001');
  });
});

describe('M5D: capability registry honesty (closeout P0-2)', () => {
  const invocation = {
    capability_id: OPENMAIC_CAPABILITY_MANIFEST.capability_id,
    caller: 'scene:learning-room',
    purpose: 'M5D handoff learning run',
    read_scopes: ['external_public_signals'],
    write_scopes: ['scene_workspace'],
    network: false,
  };

  it('OpenMAIC manifest registers both knowledge and external_public_signals; the allowed audit records the exact declared scopes', () => {
    // Manifest 必须如实登记两类读取：知识回顾 + 外部公开信号（Worker 实际收到 WorldSignal 投影）。
    expect(OPENMAIC_CAPABILITY_MANIFEST.read_scopes).toContain('knowledge');
    expect(OPENMAIC_CAPABILITY_MANIFEST.read_scopes).toContain('external_public_signals');

    const registry = createCapabilityRegistry({ now: () => NOW });
    registry.registerReferenceCard(OPENMAIC_PROJECT_REFERENCE_CARD as never);
    registry.register(OPENMAIC_CAPABILITY_MANIFEST as never);
    const result = registry.assertInvocation(invocation as never);
    expect(result.manifest.capability_id).toBe(OPENMAIC_CAPABILITY_MANIFEST.capability_id);
    const log = registry.getAuditLog();
    const last = log[log.length - 1];
    expect(last.decision).toBe('allowed');
    // 审计 detail 携带稳定 scope 码：M5D 审计 scope 可被外部核对。
    expect(String(last.detail ?? '')).toContain('read_scopes=external_public_signals');
    expect(String(last.detail ?? '')).toContain('write_scopes=scene_workspace');
  });

  it('counterexample: a knowledge-only declaration is NOT a valid external-signal authorization record', () => {
    const registry = createCapabilityRegistry({ now: () => NOW });
    registry.registerReferenceCard(OPENMAIC_PROJECT_REFERENCE_CARD as never);
    registry.register({ ...(OPENMAIC_CAPABILITY_MANIFEST as unknown as Record<string, unknown>), read_scopes: ['knowledge'] } as never);
    // 若 M5D 只申报 knowledge，则外部信号读取会被能力门拒绝——审计不可能把它记成合规授权。
    expect(() => registry.assertInvocation(invocation as never)).toThrow('ERR_CAPABILITY_SCOPE_DENIED');
    const log = registry.getAuditLog();
    const last = log[log.length - 1];
    expect(last.decision).toBe('denied');
    expect(last.reason_code).toBe('ERR_CAPABILITY_SCOPE_DENIED');
    expect(String(last.detail ?? '')).toContain('read_denied=1');
  });

  it('knowledge_review purpose keeps declaring exactly knowledge (M5B path unchanged)', () => {
    const registry = createCapabilityRegistry({ now: () => NOW });
    registry.registerReferenceCard(OPENMAIC_PROJECT_REFERENCE_CARD as never);
    registry.register(OPENMAIC_CAPABILITY_MANIFEST as never);
    expect(() =>
      registry.assertInvocation({
        capability_id: OPENMAIC_CAPABILITY_MANIFEST.capability_id,
        caller: 'scene:learning-room',
        purpose: 'M5B knowledge review',
        read_scopes: ['knowledge'],
        write_scopes: ['scene_workspace'],
        network: false,
      } as never),
    ).not.toThrow();
  });
});
