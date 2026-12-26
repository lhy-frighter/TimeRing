/**
 * 治理决定判别联合 + 敏感等级 + 擦除回执边界测试（M3·D1 第二纵切开工前收口）。
 */
import { describe, it, expect } from 'vitest';
import {
  parseGovernanceDecision,
  GovernanceDecisionSchema,
  resolveEffectiveSensitivity,
  ErasureReceiptSchema,
  type GovernanceDecisionInput,
} from '../schema/governance';
import {
  createGovernanceDecisionEvent,
  createErasureReceiptEvent,
} from '../schema/events';

const base = {
  subject_ref: 'model:deepseek',
  scope_ref: 'this-thread',
  decision: 'allow',
  policy_version: 'm3-d1-v1',
};

describe('governance DECISION discriminated union (only 3 kinds)', () => {
  it('accepts the three decision kinds and fills defaults', () => {
    const kinds: GovernanceDecisionInput[] = [
      { ...base, governance_kind: 'data_consent', provider: 'deepseek' },
      { ...base, governance_kind: 'memory_policy', policy: 'temporary' },
      { ...base, governance_kind: 'exit_choice', choice: 'necessary-first', choice_scope: 'thread' },
    ];
    for (const k of kinds) {
      const d = parseGovernanceDecision(k);
      expect(GovernanceDecisionSchema.safeParse(d).success).toBe(true);
      expect(d.declared_sensitivity).toBe('personal');
      expect(d.effective_at).toMatch(/Z$/);
    }
  });

  it('REJECTS erasure_receipt as a user governance decision', () => {
    expect(() =>
      parseGovernanceDecision({
        ...base,
        governance_kind: 'erasure_receipt',
        erased_categories: ['chat'],
      } as unknown as GovernanceDecisionInput),
    ).toThrow();
  });

  it('rejects unknown kind / missing structured fields / empty scope', () => {
    expect(() =>
      parseGovernanceDecision({ ...base, governance_kind: 'whatever' } as unknown as GovernanceDecisionInput),
    ).toThrow();
    expect(() =>
      parseGovernanceDecision({ governance_kind: 'data_consent' } as unknown as GovernanceDecisionInput),
    ).toThrow();
    expect(() =>
      parseGovernanceDecision({ ...base, scope_ref: '', governance_kind: 'data_consent' }),
    ).toThrow();
  });
});

describe('effective sensitivity is computed by trusted layer and can only be raised', () => {
  it('data_consent floors to sensitive even if caller declares low', () => {
    const d = parseGovernanceDecision({
      ...base,
      governance_kind: 'data_consent',
      declared_sensitivity: 'low',
    });
    const r = resolveEffectiveSensitivity(d);
    expect(r.effective_sensitivity).toBe('sensitive');
    expect(r.classification_reason).toContain('离开本机');
  });

  it('sensitive data category raises floor to sensitive', () => {
    const d = parseGovernanceDecision({
      ...base,
      governance_kind: 'data_consent',
      declared_sensitivity: 'personal',
      data_categories: ['event-ledger', 'health-record'],
    });
    expect(resolveEffectiveSensitivity(d).effective_sensitivity).toBe('sensitive');
  });

  it('caller may declare higher than floor but never lower', () => {
    const d = parseGovernanceDecision({
      ...base,
      governance_kind: 'memory_policy',
      declared_sensitivity: 'sensitive',
      policy: 'temporary',
    });
    expect(resolveEffectiveSensitivity(d).effective_sensitivity).toBe('sensitive');
    const low = parseGovernanceDecision({
      ...base,
      governance_kind: 'memory_policy',
      declared_sensitivity: 'low',
      policy: 'temporary',
    });
    // floor personal > declared low -> raised to personal
    expect(resolveEffectiveSensitivity(low).effective_sensitivity).toBe('personal');
  });

  it('decision event carries declared + effective + reason', () => {
    const ev = createGovernanceDecisionEvent({
      ...base,
      governance_kind: 'data_consent',
      declared_sensitivity: 'low',
    });
    const p = ev.payload as unknown as {
      declared_sensitivity: string;
      effective_sensitivity: string;
      classification_reason: string;
    };
    expect(p.declared_sensitivity).toBe('low');
    expect(p.effective_sensitivity).toBe('sensitive');
    expect(p.classification_reason).toBeTruthy();
  });
});

describe('erasure receipt is system-issued only', () => {
  it('createErasureReceiptEvent requires a structured receipt and is actor=system', () => {
    const ev = createErasureReceiptEvent({
      governance_kind: 'erasure_receipt',
      subject_ref: 'erase:job-1',
      scope_ref: 'device',
      outcome: 'success',
      erased_at: new Date().toISOString(),
      targets: [{ target: 'event-ledger', status: 'erased' }],
      backup_handling: 'backups filtered by delete token',
      verification: 'rescan confirms not recoverable',
      policy_version: 'm3-d3b-v1',
      effective_sensitivity: 'sensitive',
    });
    expect(ev.actor).toBe('system');
    expect(ev.source).toBe('system');
  });

  it('rejects malformed erasure receipt (no targets / bad outcome)', () => {
    expect(() =>
      createErasureReceiptEvent({} as never),
    ).toThrow();
    expect(ErasureReceiptSchema.safeParse({
      governance_kind: 'erasure_receipt',
      subject_ref: 'x', scope_ref: 'device', outcome: 'bogus',
      erased_at: new Date().toISOString(), targets: [],
      backup_handling: 'b', verification: 'v', policy_version: 'p', effective_sensitivity: 'personal',
    }).success).toBe(false);
  });
});
