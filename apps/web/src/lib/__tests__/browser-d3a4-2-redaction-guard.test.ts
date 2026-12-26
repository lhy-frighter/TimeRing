/**
 * D3a-4-2 验收15（Web 侧）：BrowserStorageAdapter 与 MainProcessAdapter 均无
 * redactEventTriples 端口。
 *
 * 设计 v0.2 平台门：JsonFileStorage 是本片唯一生产运行时；Browser 永不进入
 * triple_authoritative（无 safeStorage/密钥方案），shadow 态不得擦三层而保留
 * inline 正文；MainProcessAdapter 是只读/导出通道，也不暴露擦除写通道。
 * 行为（原型与 inline/shadow 两态实例）+ 源码静态双断言。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BrowserStorageAdapter } from '../browser-storage';
import { MainProcessAdapter } from '../mp-storage';
import { createEvent, LedgerEventSchema } from '@growth-partner/kernel';
import type { AnyObject } from '@growth-partner/kernel';

type Store = Record<string, string>;

function makeLocalStorageStub() {
  const store: Store = {};
  const stub = {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => {
      store[k] = String(v);
    },
    removeItem: (k: string) => {
      delete store[k];
    },
    key: (i: number) => Object.keys(store)[i] ?? null,
    get length() {
      return Object.keys(store).length;
    },
    __store: store,
  };
  return stub;
}

let stub: ReturnType<typeof makeLocalStorageStub>;

beforeEach(() => {
  stub = makeLocalStorageStub();
  vi.stubGlobal('localStorage', stub);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const OID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
function makeAction(): AnyObject {
  const now = '2026-09-12T00:00:00.000Z';
  return {
    id: OID,
    type: 'action',
    status: 'active',
    source: 'user',
    title: 't',
    detail: '',
    commitment_id: null,
    tags: [],
    context_refs: [],
    created_at: now,
    updated_at: now,
  } as unknown as AnyObject;
}

describe('D3a-4-2 Web 端 redaction 端口守卫', () => {
  it('BrowserStorageAdapter 原型无 redactEventTriples', () => {
    expect(Object.prototype.hasOwnProperty.call(BrowserStorageAdapter.prototype, 'redactEventTriples')).toBe(false);
    expect((BrowserStorageAdapter.prototype as unknown as Record<string, unknown>).redactEventTriples).toBeUndefined();
  });

  it('inline_only 与 inline_with_validated_shadow 两态实例均无 redactEventTriples（shadow 态不可擦）', () => {
    const inline = new BrowserStorageAdapter();
    expect(inline.recognizeLedgerMode!().mode).toBe('inline_only');
    expect(typeof (inline as unknown as { redactEventTriples?: unknown }).redactEventTriples).toBe('undefined');

    inline.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    inline.appendEvent(
      LedgerEventSchema.parse(createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() })),
    );
    inline.flush();
    expect(inline.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
    expect(typeof (inline as unknown as { redactEventTriples?: unknown }).redactEventTriples).toBe('undefined');

    // 销毁重建（模拟刷新页面）后仍无该端口
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
    expect(typeof (reloaded as unknown as { redactEventTriples?: unknown }).redactEventTriples).toBe('undefined');
  });

  it('MainProcessAdapter 原型无 redactEventTriples（主进程通道不暴露擦除写原语）', () => {
    expect(Object.prototype.hasOwnProperty.call(MainProcessAdapter.prototype, 'redactEventTriples')).toBe(false);
    expect((MainProcessAdapter.prototype as unknown as Record<string, unknown>).redactEventTriples).toBeUndefined();
  });
});
