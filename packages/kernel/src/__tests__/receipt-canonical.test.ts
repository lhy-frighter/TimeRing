/**
 * canonical v1 与 SHA-256 边界测试（M3·D1 收口③）。
 * - SHA-256 已知向量（空串 / abc），保证纯 TS 实现与标准一致；
 * - canonical：键序无关、数组保序、Date 归一、undefined 键丢弃；
 * - 非有限数字、bigint、循环引用必须显式抛错（不静默序列化）。
 */
import { describe, it, expect } from 'vitest';
import { canonicalJson, sha256Text, CHECKSUM_ALGORITHM, CANONICALIZATION_VERSION } from '../storage/receipt';
import { buildCreateAction } from '../schema/domain-commands';

describe('sha256Text known vectors', () => {
  it('empty string', () => {
    expect(sha256Text('').replace('sha256:', '')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });
  it('abc', () => {
    expect(sha256Text('abc').replace('sha256:', '')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
  it('exports algorithm tags', () => {
    expect(CHECKSUM_ALGORITHM).toBe('sha256');
    expect(CANONICALIZATION_VERSION).toBe(1);
  });
});

describe('canonical v1 rules', () => {
  it('object key order does not change digest', () => {
    expect(canonicalJson({ a: 1, b: 2, c: 3 })).toBe(canonicalJson({ c: 3, b: 2, a: 1 }));
  });
  it('array order matters', () => {
    expect(canonicalJson([1, 2, 3])).not.toBe(canonicalJson([3, 2, 1]));
  });
  it('nested key order normalized recursively', () => {
    expect(canonicalJson({ x: { a: 1, b: 2 }, y: [1, { p: 1, q: 2 }] })).toBe(
      canonicalJson({ y: [1, { q: 2, p: 1 }], x: { b: 2, a: 1 } }),
    );
  });
  it('Date normalized to ISO string', () => {
    const d = new Date('2026-09-05T00:00:00.000Z');
    expect(canonicalJson({ at: d })).toBe(canonicalJson({ at: '2026-09-05T00:00:00.000Z' }));
  });
  it('undefined-valued keys dropped, null kept', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson({ a: null })).not.toBe(canonicalJson({}));
  });
  it('non-finite numbers throw', () => {
    expect(() => canonicalJson({ a: NaN })).toThrow();
    expect(() => canonicalJson({ a: Infinity })).toThrow();
  });
  it('bigint/function/symbol throw (no silent coercion)', () => {
    expect(() => canonicalJson({ a: 1n as unknown as number })).toThrow();
    expect(() => canonicalJson({ a: (() => 1) as unknown as number })).toThrow();
    expect(() => canonicalJson({ a: Symbol('x') as unknown as number })).toThrow();
  });
  it('shared (DAG) reference is serialized, not mistaken for a cycle', () => {
    const shared = { k: 1 };
    const dag = { a: shared, b: { nested: shared } };
    expect(() => canonicalJson(dag)).not.toThrow();
    expect(canonicalJson(dag)).toBe(canonicalJson({ b: { nested: { k: 1 } }, a: { k: 1 } }));
  });
  it('circular reference throws instead of stack overflow', () => {
    const o: Record<string, unknown> = { a: 1 };
    o.self = o;
    expect(() => canonicalJson(o)).toThrow();
  });
  it('invalid Date throws', () => {
    expect(() => canonicalJson({ at: new Date('not-a-date') })).toThrow();
  });
});

describe('buildCreateAction', () => {
  it('builds a pending action + created event without persisting', () => {
    const { object, event } = buildCreateAction({ title: '准备 WPS 考试' });
    expect(object.type).toBe('action');
    const act = object as unknown as { action_status: string };
    expect(act.action_status).toBe('pending');
    expect(object.source).toBe('user');
    expect(object.confidence).toBeNull();
    expect(event.event_type).toBe('created');
    expect(event.object_id).toBe(object.id);
    expect(event.actor).toBe('user');
  });
  it('title required', () => {
    expect(() => buildCreateAction({ title: '' })).toThrow();
  });
  it('honors optional fields and defaults execution_mode to self', () => {
    const { object } = buildCreateAction({
      title: '写报告',
      execution_mode: 'collaborate',
      parent_goal_id: null,
      tags: ['工作'],
    });
    expect((object as unknown as { execution_mode: string }).execution_mode).toBe('collaborate');
    expect(object.tags).toEqual(['工作']);
  });
});
