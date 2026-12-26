import { describe, expect, it } from 'vitest';
import { carryableIds, excerptOf, sensitivityOfObject } from '../evidence-carry';

/**
 * M4 第三次收口 ①：带入证据必须保留原有授权边界。
 *
 * 这些用例锁的是「什么能带进对话」的判定口径：
 * - 默认不勾选（勾选集合由调用方维护，这里验证未勾选的不会进 carry 集合）；
 * - 敏感或来源未确认的材料一律 locked，只能留在出处视图；
 * - 只有 locked=false 的证据才会被落成显式情境对象（context_input）。
 */
describe('evidence-carry：证据能否带入对话', () => {
  it('文档按 privacy_level 判定：public/personal 可带，sensitive/restricted 锁定', () => {
    expect(sensitivityOfObject({ type: 'document', privacy_level: 'public' })).toBe('carryable');
    expect(sensitivityOfObject({ type: 'document', privacy_level: 'personal' })).toBe('carryable');
    expect(sensitivityOfObject({ type: 'document', privacy_level: 'sensitive' })).toBe('locked');
    expect(sensitivityOfObject({ type: 'document', privacy_level: 'restricted' })).toBe('locked');
  });

  it('文档缺省 privacy_level 时回落 sensitivity，再缺省按 personal', () => {
    expect(sensitivityOfObject({ type: 'document', sensitivity: 'sensitive' })).toBe('locked');
    expect(sensitivityOfObject({ type: 'document' })).toBe('carryable');
  });

  it('复盘按 sensitivity_floor 判定，个人反思可带', () => {
    expect(sensitivityOfObject({ type: 'reflection', sensitivity_floor: 'personal-reflection' })).toBe('carryable');
    expect(sensitivityOfObject({ type: 'reflection' })).toBe('carryable');
    expect(sensitivityOfObject({ type: 'reflection', sensitivity_floor: 'sensitive' })).toBe('locked');
  });

  it('其他对象只有 sensitivity=ordinary 可带；读不到对象一律锁定', () => {
    expect(sensitivityOfObject({ type: 'note', sensitivity: 'ordinary' })).toBe('carryable');
    expect(sensitivityOfObject({ type: 'note', sensitivity: 'personal' })).toBe('locked');
    expect(sensitivityOfObject(null)).toBe('locked');
    expect(sensitivityOfObject(undefined)).toBe('locked');
  });

  it('未勾选的证据不进入 carry 集合；勾选但敏感的也被剔除', () => {
    const pool: Record<string, unknown> = {
      'doc-public': { type: 'document', privacy_level: 'public' },
      'doc-secret': { type: 'document', privacy_level: 'sensitive' },
      'ref-1': { type: 'reflection' },
    };
    const read = (id: string) => pool[id] ?? null;
    // 只勾了 doc-public 与 doc-secret：敏感的被剔除，未勾的 ref-1 不在结果里
    expect(carryableIds(['doc-public', 'doc-secret'], read)).toEqual(['doc-public']);
    // 空勾选 → 什么都不带
    expect(carryableIds([], read)).toEqual([]);
    // 读对象抛错时按锁定处理，不崩
    expect(carryableIds(['boom'], () => { throw new Error('read failed'); })).toEqual([]);
  });

  it('摘要取正文并截断到情境对象上限（2000 字），空正文回落 brief', () => {
    expect(excerptOf({ content: '  正文  ' })).toBe('正文');
    expect(excerptOf({ content: '' }, 'brief 摘要')).toBe('brief 摘要');
    expect(excerptOf({ content: 'x'.repeat(2500) }).length).toBe(2000);
  });
});
