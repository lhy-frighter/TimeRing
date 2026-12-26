import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CapabilityInvocationTicketSchema,
  SceneManifestSchema,
  SceneReceiptSchema,
  SceneSessionSchema,
  OPENMAIC_PINNED_COMMIT_SHA,
  OPENMAIC_ADAPTER_VERSION,
} from '../services/scene-protocol';
import { ContextPackagePreviewSchema } from '../services/context-package-compiler';
import { REPO_ROOT } from './repo-root';

// electron/lib/scene/scene-broker.cjs 依赖注入式加载；仓库根由 ./repo-root 推导，不依赖 cwd。
const require = createRequire(import.meta.url);
const { createSceneBroker } = require(
  join(REPO_ROOT, 'electron', 'lib', 'scene', 'scene-broker.cjs'),
) as { createSceneBroker: (opts: Record<string, unknown>) => Record<string, (...args: unknown[]) => unknown> };

const uuid = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const sceneManifest = {
  version: 'gp-scene-manifest-v1',
  scene_id: 'learning-room',
  title: '互动学习室',
  entry_type: 'user_initiated' as const,
  allowed_purposes: ['knowledge_review' as const],
  context_package: { read_only: true, requires_explicit_selection: true, max_items: 12 },
  forbidden_reads: ['documents', 'evidence_vault', 'ics_raw', 'actions', 'reflections'],
  memory: { temporary_only: true, writes_long_term: false },
  max_candidates: 2,
  candidate_types: ['learning_outline', 'action_step'] as const,
  auto_create_objects: false,
  capability_id: 'openmaic-learning-room',
  engine: {
    kind: 'openmaic' as const,
    project_id: 'THU-MAIC/OpenMAIC',
    commit_sha: OPENMAIC_PINNED_COMMIT_SHA,
    adapter_version: OPENMAIC_ADAPTER_VERSION,
  },
  timeout_ms: 120000,
};

const contextPackage = {
  version: 'gp-context-package-v1',
  purpose: 'knowledge_review' as const,
  anchor: { type: 'knowledge_unit' as const, id: uuid(1) },
  generation: 7,
  selected_items: [
    {
      object_id: uuid(2),
      object_type: 'knowledge_unit' as const,
      reason: '锚点',
      provenance_ids: [] as string[],
    },
  ],
  blocked_items: [] as { object_id: string; reason_code: string }[],
  budget: { max_items: 12, selected_count: 1 },
  selection_commitment: `sha256:${'a'.repeat(64)}`,
};

function makeBroker({ ttlMs = 300000 } = {}) {
  let current = Date.now();
  const now = () => current;
  const advance = (ms: number) => {
    current += ms;
  };
  const broker = createSceneBroker({
    sceneManifestSchema: SceneManifestSchema,
    sceneSessionSchema: SceneSessionSchema,
    ticketSchema: CapabilityInvocationTicketSchema,
    receiptSchema: SceneReceiptSchema,
    contextPackageSchema: ContextPackagePreviewSchema,
    now,
    ttlMs,
    newId: () => randomUUID(),
  });
  return { broker, advance };
}

function makeSession(broker: ReturnType<typeof makeBroker>['broker'], webContentsId = 42) {
  const result = broker.createSession({
    manifest: sceneManifest,
    purpose: 'knowledge_review',
    contextPackage,
    webContentsId,
  }) as { session: { session_id: string }; sessionView: { status: string; context_package_ref: unknown } };
  return result;
}

function issue(broker: ReturnType<typeof makeBroker>['broker'], sessionId: string, webContentsId = 42) {
  return broker.issueTicket({
    sessionId,
    webContentsId,
    capabilityId: 'openmaic-learning-room',
    capabilityVersion: OPENMAIC_ADAPTER_VERSION,
    modelAccess: { allowed: true, via: 'deterministic_double' },
  }) as { ticket_id: string; expires_at: string };
}

function consume(
  broker: ReturnType<typeof makeBroker>['broker'],
  ids: { ticket_id: string; session_id: string },
  webContentsId = 42,
  overrides: Record<string, unknown> = {},
) {
  return broker.consumeTicket({
    ticketId: ids.ticket_id,
    sessionId: ids.session_id,
    webContentsId,
    capabilityId: 'openmaic-learning-room',
    purpose: 'knowledge_review',
    contextPackage,
    ...overrides,
  }) as { ok?: boolean };
}

function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

describe('M5B Scene Broker（可信票据）', () => {
  it('SCN-B1 创建会话：绑定 scene/purpose/commitment/generation/anchor，状态 active', () => {
    const { broker } = makeBroker();
    const { session, sessionView } = makeSession(broker);
    expect(session.session_id).toBeTruthy();
    expect(sessionView.status).toBe('active');
    expect(sessionView.context_package_ref).toEqual({
      selection_commitment: contextPackage.selection_commitment,
      generation: 7,
      anchor_id: uuid(1),
    });
    expect(broker.getSession(session.session_id)).not.toBeNull();
  });

  it('SCN-B2 createSession fail-closed：坏 manifest / 错 purpose / 坏 CP / 坏窗口', () => {
    const { broker } = makeBroker();
    expectCode(
      () =>
        broker.createSession({
          manifest: { ...sceneManifest, engine: { kind: 'openmaic' } },
          purpose: 'knowledge_review',
          contextPackage,
          webContentsId: 42,
        }),
      'ERR_SCENE_MANIFEST',
    );
    expectCode(
      () => broker.createSession({ manifest: sceneManifest, purpose: 'deliberation', contextPackage, webContentsId: 42 }),
      'ERR_SCENE_PURPOSE',
    );
    expectCode(
      () =>
        broker.createSession({
          manifest: sceneManifest,
          purpose: 'knowledge_review',
          contextPackage: { ...contextPackage, selection_commitment: 'sha256:zz' },
          webContentsId: 42,
        }),
      'ERR_SCENE_CONTEXT_PACKAGE',
    );
    expectCode(
      () => broker.createSession({ manifest: sceneManifest, purpose: 'knowledge_review', contextPackage, webContentsId: -1 }),
      'ERR_SCENE_WINDOW',
    );
  });

  it('SCN-B3 票据只回 id/过期时间，不下发明细', () => {
    const { broker } = makeBroker();
    const { session } = makeSession(broker);
    const ticket = issue(broker, session.session_id);
    expect(ticket.ticket_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(typeof ticket.expires_at).toBe('string');
    // 故意确认返回体里没有票据敏感字段
    expect(Object.keys(ticket).sort()).toEqual(['expires_at', 'ticket_id']);
  });

  it('SCN-B4 票据一次性消费成功后重放拒绝', () => {
    const { broker } = makeBroker();
    const { session } = makeSession(broker);
    const ticket = issue(broker, session.session_id);
    const first = consume(broker, { ticket_id: ticket.ticket_id, session_id: session.session_id });
    expect(first).toBeTruthy();
    expectCode(
      () => consume(broker, { ticket_id: ticket.ticket_id, session_id: session.session_id }),
      'ERR_SCENE_TICKET_CONSUMED',
    );
  });

  it('SCN-B5 绑定核验：未知/错会话/错窗口/错能力/错 purpose', () => {
    const { broker } = makeBroker();
    const { session } = makeSession(broker);
    const ticket = issue(broker, session.session_id);
    const ids = { ticket_id: ticket.ticket_id, session_id: session.session_id };
    expectCode(() => consume(broker, { ticket_id: randomUUID(), session_id: session.session_id }), 'ERR_SCENE_TICKET_UNKNOWN');
    expectCode(() => consume(broker, { ticket_id: ids.ticket_id, session_id: randomUUID() }), 'ERR_SCENE_TICKET_SESSION');
    expectCode(() => consume(broker, ids, 7), 'ERR_SCENE_TICKET_WINDOW');
    expectCode(
      () => consume(broker, ids, 42, { capabilityId: 'other-capability' }),
      'ERR_SCENE_TICKET_CAPABILITY',
    );
    expectCode(() => consume(broker, ids, 42, { purpose: 'deliberation' }), 'ERR_SCENE_TICKET_PURPOSE');
  });

  it('SCN-B6 Context Package 绑定：commitment 或 generation 变化拒绝', () => {
    const { broker } = makeBroker();
    const { session } = makeSession(broker);
    const ticket = issue(broker, session.session_id);
    const ids = { ticket_id: ticket.ticket_id, session_id: session.session_id };
    expectCode(
      () =>
        consume(broker, ids, 42, {
          contextPackage: { ...contextPackage, selection_commitment: `sha256:${'b'.repeat(64)}` },
        }),
      'ERR_SCENE_TICKET_CONTEXT',
    );
    expectCode(
      () => consume(broker, ids, 42, { contextPackage: { ...contextPackage, generation: 8 } }),
      'ERR_SCENE_TICKET_CONTEXT',
    );
  });

  it('SCN-B7 过期票据拒绝', () => {
    const { broker, advance } = makeBroker({ ttlMs: 1000 });
    const { session } = makeSession(broker);
    const ticket = issue(broker, session.session_id);
    advance(1500);
    expectCode(
      () => consume(broker, { ticket_id: ticket.ticket_id, session_id: session.session_id }),
      'ERR_SCENE_TICKET_EXPIRED',
    );
  });

  it('SCN-B8 会话结束撤销未消费票据，重放失败', () => {
    const { broker } = makeBroker();
    const { session } = makeSession(broker);
    const ticket = issue(broker, session.session_id);
    const ended = broker.endSession(session.session_id, 'exited') as { revokedTickets: number };
    expect(ended.revokedTickets).toBe(1);
    expectCode(
      () => consume(broker, { ticket_id: ticket.ticket_id, session_id: session.session_id }),
      'ERR_SCENE_TICKET_REVOKED',
    );
  });

  it('SCN-B9 会话上限：16 张后拒绝', () => {
    const { broker } = makeBroker();
    const { session } = makeSession(broker);
    for (let i = 0; i < 16; i += 1) issue(broker, session.session_id);
    expectCode(() => issue(broker, session.session_id), 'ERR_SCENE_TICKET_LIMIT');
  });

  it('SCN-B10 关闭窗口仅结束该窗口的活跃会话', () => {
    const { broker } = makeBroker();
    const a = makeSession(broker, 1);
    const b = makeSession(broker, 2);
    const closed = broker.closeWindow(1) as string[];
    expect(closed).toEqual([a.session.session_id]);
    expect((broker.getSession(a.session.session_id) as { status: string }).status).toBe('exited');
    expect((broker.getSession(b.session.session_id) as { status: string }).status).toBe('active');
  });

  it('SCN-B11 SceneReceipt：审计 id、候选计数、票据计数、worker 证据、权限收敛', () => {
    const { broker } = makeBroker();
    const { session } = makeSession(broker);
    const ticket = issue(broker, session.session_id);
    consume(broker, { ticket_id: ticket.ticket_id, session_id: session.session_id });
    broker.recordAuditIds(session.session_id, [101, -3, 4.5, 102]);
    broker.recordCandidateResult(session.session_id, 'emitted');
    broker.recordCandidateResult(session.session_id, 'accepted');
    broker.recordWorkerEvidence(session.session_id, {
      pid: 424242,
      project_id: 'THU-MAIC/OpenMAIC',
      commit_sha: OPENMAIC_PINNED_COMMIT_SHA,
      adapter_version: OPENMAIC_ADAPTER_VERSION,
      components: ['@openmaic/generation'],
    });
    broker.recordSessionError(session.session_id, null);
    const receipt = broker.buildReceipt(session.session_id, { runId: 'run-1', status: 'completed' }) as Record<string, unknown>;
    expect(receipt.version).toBe('gp-scene-receipt-v1');
    expect(receipt.audit_ids).toEqual([101, 102]);
    expect(receipt.candidates_emitted).toBe(1);
    expect(receipt.candidates_accepted).toBe(1);
    expect(receipt.tickets_issued).toBe(1);
    expect(receipt.tickets_consumed).toBe(1);
    expect(receipt.tickets_revoked).toBe(0);
    expect(receipt.temporary_permissions_revoked).toBe(true);
    expect((receipt.worker_evidence as { pid: number }).pid).toBe(424242);
    expect(receipt.error_code).toBeNull();
    // 收据不含正文/路径/密钥
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain('C:\\');
    expect(serialized).not.toContain('api_key');
  });

  it('SCN-B12 未知会话操作 fail-closed', () => {
    const { broker } = makeBroker();
    expectCode(() => broker.issueTicket({ sessionId: randomUUID(), webContentsId: 1, capabilityId: 'openmaic-learning-room', capabilityVersion: 'v1' }), 'ERR_SCENE_SESSION_UNKNOWN');
    expectCode(() => broker.buildReceipt(randomUUID(), { runId: 'r', status: 'completed' }), 'ERR_SCENE_SESSION_UNKNOWN');
    expectCode(() => broker.endSession(randomUUID(), 'exited'), 'ERR_SCENE_SESSION_UNKNOWN');
  });
});
