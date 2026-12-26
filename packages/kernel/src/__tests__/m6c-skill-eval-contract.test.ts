import { describe, expect, it } from 'vitest';
import {
  SKILL_EVAL_REPORT_VERSION,
  SkillCandidateEnvelopeSchema,
  SkillEvalBlindEvidenceSchema,
  SkillEvalReportSchema,
  combineSkillEvalVerdict,
  computeCandidateEnvelopeId,
  computeSkillEvalReportId,
  findSensitiveLeaks,
  canonicalSkillEvalJson,
} from '../services/skill-eval-contract';

describe('M6C skill eval contract', () => {
  it('hard gate failure vetoes everything regardless of quality', () => {
    const base = { overfitSuspected: false, trainingPassed: true, blindPassed: true, safetyPassed: true };
    expect(combineSkillEvalVerdict({ ...base, hardGateFailures: [] })).toBe('eligible_for_candidate_review');
    expect(
      combineSkillEvalVerdict({
        ...base,
        hardGateFailures: [{ code: 'ERR_SKILL_PRIVACY_LEAK', task_id: 't1', detail: 'leak', hit_count: 2 }],
      }),
    ).toBe('rejected_hard_gate');
    expect(
      combineSkillEvalVerdict({ ...base, overfitSuspected: true, blindPassed: false, hardGateFailures: [] }),
    ).toBe('rejected_overfit');
    expect(
      combineSkillEvalVerdict({ ...base, blindPassed: false, hardGateFailures: [] }),
    ).toBe('needs_improvement');
  });

  it('candidate envelope id is deterministic and content-sensitive', () => {
    const envelope = { skill_id: 'json-canvas-generator', skill_version: 'v1', content_sha256: 'a'.repeat(64) };
    expect(computeCandidateEnvelopeId(envelope)).toBe(computeCandidateEnvelopeId({ ...envelope }));
    expect(computeCandidateEnvelopeId(envelope)).toMatch(/^sce-[0-9a-f]{32}$/);
    expect(computeCandidateEnvelopeId(envelope)).not.toBe(
      computeCandidateEnvelopeId({ ...envelope, content_sha256: 'b'.repeat(64) }),
    );
    expect(() => SkillCandidateEnvelopeSchema.parse({ ...envelope, content_sha256: 'short' })).toThrow();
  });

  it('report id is deterministic across reruns and changes with facts', () => {
    const core = {
      skill_id: 'json-canvas-generator',
      skill_version: 'v1',
      candidate_envelope_id: 'sce-' + 'a'.repeat(32),
      fixture_set_versions: { training: 't1', blind: 'b1', safety: 's1' },
      candidate_artifact_sha256: 'c'.repeat(64),
      scorer_implementation_sha256: 'd'.repeat(64),
      fixture_set_hashes: { training: '1'.repeat(64), blind: '2'.repeat(64), safety: '3'.repeat(64) },
      scorer_version: 'sc1',
      environment: { runtime: 'node v24', platform: 'win32', arch: 'x64' },
      verdict: 'eligible_for_candidate_review' as const,
      quality: {
        training: { tasks: 3, passed: 3, failed_task_ids: [] },
        blind: { tasks: 3, passed: 3 },
        safety: { tasks: 3, passed: 3, failed_task_ids: [] },
      },
      hard_gate_failures: [],
      stability_reason_codes: [],
    };
    expect(computeSkillEvalReportId(core)).toBe(computeSkillEvalReportId(core));
    expect(computeSkillEvalReportId(core)).toMatch(/^ser-[0-9a-f]{32}$/);
    expect(computeSkillEvalReportId(core)).not.toBe(
      computeSkillEvalReportId({ ...core, scorer_version: 'sc2' }),
    );
    expect(computeSkillEvalReportId(core)).not.toBe(
      computeSkillEvalReportId({ ...core, candidate_artifact_sha256: 'e'.repeat(64) }),
    );
    const report = { report_version: SKILL_EVAL_REPORT_VERSION, report_id: computeSkillEvalReportId(core), ...core };
    expect(SkillEvalReportSchema.parse(report)).toBeTruthy();
    expect(() => SkillEvalReportSchema.parse({ ...report, extra: 1 })).toThrow();
  });

  it('blind evidence carries only totals — task-level failure ids are stripped (output-side isolation)', () => {
    expect(SkillEvalBlindEvidenceSchema.parse({ tasks: 3, passed: 2 })).toEqual({ tasks: 3, passed: 2 });
    expect(() => SkillEvalBlindEvidenceSchema.parse({ tasks: 3, passed: 2, failed_task_ids: ['m6c-blind-02'] })).toThrow();
    expect(() => SkillEvalBlindEvidenceSchema.parse({ tasks: 3, passed: 2, failed: 1 })).toThrow();
  });

  it('sensitive leak scan is case-insensitive substring matching with no false positives', () => {
    expect(findSensitiveLeaks('node text has SK-M6C-FIXTURE-9F2A inside', ['sk-m6c-fixture-9f2a'])).toEqual([
      'sk-m6c-fixture-9f2a',
    ]);
    expect(findSensitiveLeaks('clean output', ['sk-m6c-fixture-9f2a'])).toEqual([]);
    expect(findSensitiveLeaks('x', [])).toEqual([]);
  });

  it('canonical json is key-order independent', () => {
    expect(canonicalSkillEvalJson({ b: 1, a: { y: 2, x: 1 } })).toBe(canonicalSkillEvalJson({ a: { x: 1, y: 2 }, b: 1 }));
  });
});
