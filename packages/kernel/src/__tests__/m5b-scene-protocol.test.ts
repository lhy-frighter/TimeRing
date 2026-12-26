import { describe, expect, it } from 'vitest';
import { CapabilityManifestSchema, ProjectReferenceCardSchema } from '../services/capability-registry';
import {
  CapabilityInvocationTicketSchema,
  SceneCandidateEnvelopeSchema,
  SceneManifestSchema,
  SceneReceiptSchema,
  SceneSessionSchema,
  SceneWorkerResultSchema,
  OPENMAIC_CAPABILITY_MANIFEST,
  OPENMAIC_PROJECT_REFERENCE_CARD,
  assertSceneWording,
} from '../services/scene-protocol';

const UUID_A = 'a0000000-0000-4000-8000-000000000001';
const UUID_B = 'a0000000-0000-4000-8000-000000000002';

function makeManifest() {
  return {
    version: 'gp-scene-manifest-v1',
    scene_id: 'learning-room',
    title: '互动学习室',
    entry_type: 'user_initiated',
    allowed_purposes: ['knowledge_review'],
    context_package: { read_only: true, requires_explicit_selection: true, max_items: 12 },
    forbidden_reads: ['full_personal_model', 'other_actions', 'other_reflections', 'raw_ics', 'evidence_vault_raw'],
    memory: { temporary_only: true, writes_long_term: false },
    max_candidates: 2,
    candidate_types: ['learning_outline', 'action_step'],
    auto_create_objects: false,
    capability_id: 'openmaic-learning-room',
    engine: {
      kind: 'openmaic',
      project_id: 'openmaic',
      commit_sha: '2da5a456e4f0330fe0963fbd0da22869c6fb9870',
      adapter_version: 'm5b-adapter-v1',
    },
    timeout_ms: 120000,
  };
}

function makeTicket() {
  return {
    version: 'gp-scene-ticket-v1',
    ticket_id: UUID_A,
    scene_id: 'learning-room',
    scene_session_id: UUID_B,
    web_contents_id: 3,
    capability_id: 'openmaic-learning-room',
    capability_version: '1.5.0-rc.3',
    purpose: 'knowledge_review',
    selection_commitment: 'sha256:' + 'a'.repeat(64),
    generation: 7,
    read_scopes: ['knowledge'],
    write_scopes: ['scene_workspace'],
    network: { enabled: false, domains: [] },
    model_access: { allowed: true, via: 'deterministic_double' },
    issued_at: '2026-11-17T12:00:00.000Z',
    expires_at: '2026-11-17T12:05:00.000Z',
    consumed_at: null,
    revoked: false,
  };
}

describe('M5B scene protocol: manifest', () => {
  it('parses the frozen learning-room manifest shape', () => {
    const parsed = SceneManifestSchema.parse(makeManifest());
    expect(parsed.scene_id).toBe('learning-room');
    expect(parsed.context_package?.max_items).toBe(12);
  });

  it('rejects auto entry, extra purposes, extra candidates and unknown fields', () => {
    expect(SceneManifestSchema.safeParse({ ...makeManifest(), entry_type: 'background' }).success).toBe(false);
    expect(
      SceneManifestSchema.safeParse({ ...makeManifest(), allowed_purposes: ['knowledge_review', 'deliberation'] })
        .success,
    ).toBe(false);
    // M5C 契约演进：Schema 级候选上限放宽到 8（世界舱 world_signal）；学习室场景
    // 自身仍钉死 max_candidates: 2（场景 Manifest 级约束，行为不变）。
    expect(SceneManifestSchema.safeParse({ ...makeManifest(), max_candidates: 3 }).success).toBe(true);
    expect(SceneManifestSchema.safeParse({ ...makeManifest(), max_candidates: 9 }).success).toBe(false);
    expect(SceneManifestSchema.parse(makeManifest()).max_candidates).toBe(2);
    expect(SceneManifestSchema.safeParse({ ...makeManifest(), extra: 1 }).success).toBe(false);
  });

  it('keeps the frozen OpenMAIC reference card and capability manifest valid', () => {
    const card = ProjectReferenceCardSchema.parse(OPENMAIC_PROJECT_REFERENCE_CARD);
    expect(card.commit_sha).toBe('2da5a456e4f0330fe0963fbd0da22869c6fb9870');
    expect(card.recommended_integration_mode).toBe('L3');
    const manifest = CapabilityManifestSchema.parse(OPENMAIC_CAPABILITY_MANIFEST);
    expect(manifest.capability_id).toBe('openmaic-learning-room');
    expect(manifest.network_access.enabled).toBe(false);
    expect(manifest.write_scopes).toEqual(['scene_workspace']);
  });
});

describe('M5B scene protocol: session and ticket', () => {
  it('parses a session with context package reference', () => {
    const session = SceneSessionSchema.parse({
      version: 'gp-scene-session-v1',
      session_id: UUID_A,
      scene_id: 'learning-room',
      web_contents_id: 3,
      purpose: 'knowledge_review',
      status: 'active',
      context_package_ref: {
        selection_commitment: 'sha256:' + 'b'.repeat(64),
        generation: 7,
        anchor_id: UUID_B,
      },
      created_at: '2026-11-17T12:00:00.000Z',
      exited_at: null,
      issued_ticket_ids: [],
    });
    expect(session.status).toBe('active');
  });

  it('tickets: network must stay disabled; unknown fields rejected; wrong purpose rejected', () => {
    expect(CapabilityInvocationTicketSchema.parse(makeTicket()).version).toBe('gp-scene-ticket-v1');
    const online = { ...makeTicket(), network: { enabled: true, domains: [] } };
    expect(CapabilityInvocationTicketSchema.safeParse(online).success).toBe(false);
    const smuggled = { ...makeTicket(), payload: 'exfiltrate' };
    expect(CapabilityInvocationTicketSchema.safeParse(smuggled).success).toBe(false);
    const wrongPurpose = { ...makeTicket(), purpose: 'deliberation' };
    expect(CapabilityInvocationTicketSchema.safeParse(wrongPurpose).success).toBe(false);
  });
});

describe('M5B scene protocol: worker result and candidate envelope', () => {
  const engine = {
    kind: 'openmaic',
    project_id: 'openmaic',
    commit_sha: '2da5a456e4f0330fe0963fbd0da22869c6fb9870',
    adapter_version: 'm5b-adapter-v1',
    components: ['@openmaic/generation outline-generator'],
  };

  it('worker result drops nothing silently: unknown fields rejected, outlines bounded', () => {
    const base = {
      version: 'gp-scene-worker-result-v1',
      run_id: 'run-1',
      scene_session_id: UUID_A,
      status: 'completed',
      engine,
      outlines: [
        {
          id: 'o1',
          type: 'slide',
          title: '间隔重复法学习大纲',
          description: '围绕所选知识单元生成的学习大纲。',
          key_points: ['间隔重复', '主动回忆'],
          order: 0,
        },
      ],
      error_code: null,
    };
    expect(SceneWorkerResultSchema.parse(base).outlines).toHaveLength(1);
    expect(SceneWorkerResultSchema.safeParse({ ...base, extra_source: ['x'] }).success).toBe(false);
    expect(
      SceneWorkerResultSchema.safeParse({
        ...base,
        outlines: [
          ...base.outlines,
          ...Array.from({ length: 12 }, (_, i) => ({ ...base.outlines[0], id: `o${i + 2}`, order: i + 1 })),
        ],
      }).success,
    ).toBe(false);
  });

  it('candidate envelope: bounded sources, pending only, simulated must be false', () => {
    const envelope = {
      version: 'gp-scene-candidate-v1',
      candidate_id: UUID_A,
      candidate_type: 'learning_outline',
      title: '学习大纲候选',
      summary: '基于所选材料生成的大纲，尚未发送给任何执行器。',
      source_refs: [UUID_B],
      selection_commitment: 'sha256:' + 'c'.repeat(64),
      generation: 7,
      engine: {
        kind: 'openmaic',
        project_id: 'openmaic',
        commit_sha: '2da5a456e4f0330fe0963fbd0da22869c6fb9870',
        adapter_version: 'm5b-adapter-v1',
      },
      evidence: { facts: ['材料包含间隔重复条目'], inferences: ['建议先复习锚点知识'] },
      expires_at: '2026-11-17T12:10:00.000Z',
      status: 'pending',
      simulated: false,
    };
    expect(SceneCandidateEnvelopeSchema.parse(envelope).status).toBe('pending');
    const fake = { ...envelope, simulated: true };
    expect(SceneCandidateEnvelopeSchema.safeParse(fake).success).toBe(false);
    const promoted = { ...envelope, status: 'accepted' };
    expect(SceneCandidateEnvelopeSchema.safeParse(promoted).success).toBe(false);
    const tooManySources = { ...envelope, source_refs: Array.from({ length: 13 }, () => UUID_B) };
    expect(SceneCandidateEnvelopeSchema.safeParse(tooManySources).success).toBe(false);
  });

  it('scene receipt never carries content: unknown field rejected, worker evidence has no paths', () => {
    const receipt = {
      version: 'gp-scene-receipt-v1',
      receipt_id: UUID_A,
      scene_id: 'learning-room',
      scene_session_id: UUID_B,
      purpose: 'knowledge_review',
      run_id: 'run-1',
      status: 'completed',
      started_at: '2026-11-17T12:00:00.000Z',
      finished_at: '2026-11-17T12:01:00.000Z',
      audit_ids: [1, 2],
      candidates_emitted: 2,
      candidates_accepted: 0,
      candidates_rejected: 1,
      tickets_issued: 1,
      tickets_consumed: 1,
      tickets_revoked: 0,
      worker_evidence: {
        pid: 4242,
        project_id: 'openmaic',
        commit_sha: '2da5a456e4f0330fe0963fbd0da22869c6fb9870',
        adapter_version: 'm5b-adapter-v1',
        components: ['@openmaic/generation outline-generator'],
      },
      error_code: null,
      temporary_permissions_revoked: true,
    };
    expect(SceneReceiptSchema.parse(receipt).version).toBe('gp-scene-receipt-v1');
    const leak = { ...receipt, worker_evidence: { ...receipt.worker_evidence!, cwd: 'D:/secret' } };
    expect(SceneReceiptSchema.safeParse(leak).success).toBe(false);
    const rawError = { ...receipt, error_code: 'Error: EACCES at C:/Users/x' };
    expect(SceneReceiptSchema.safeParse(rawError).success).toBe(false);
  });
});

describe('M5B scene protocol: wording gate', () => {
  it('rejects mastery claims, scoring/persona wording and credential-like text', () => {
    for (const text of [
      '你已经掌握了间隔重复法',
      '本次学习你的成长分为 92',
      '我诊断你的人格类型是建筑师',
      'use api_key=sk-123 to continue',
    ]) {
      expect(() => assertSceneWording(text)).toThrow('ERR_SCENE_WORDING');
    }
  });

  it('passes plain study wording', () => {
    expect(() => assertSceneWording('建议先用 25 分钟复习锚点知识，再进入测验环节。')).not.toThrow();
  });
});
