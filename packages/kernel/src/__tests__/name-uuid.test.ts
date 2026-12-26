/**
 * D3a-3-1 hardening P0-1：RFC4122 v5 唯一实现的契约测试。
 *  - 纯 TS SHA-1 必须命中 FIPS 180-4 标准向量（空串、abc、长消息）；
 *  - uuidV5 必须命中 RFC 4122 附录公认向量（DNS namespace + python.org）；
 *  - 确定性、跨调用逐字节一致；非法命名空间/name fail-closed。
 */
import { describe, it, expect } from 'vitest';
import { uuidV5, sha1Bytes } from '../schema/name-uuid';

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const RFC_DNS_NAMESPACE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const RFC_URL_NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

describe('纯 TS SHA-1 标准向量', () => {
  it('命中 FIPS 180-4 三个标准向量', () => {
    const enc = new TextEncoder();
    expect(hex(sha1Bytes(enc.encode('')))).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
    expect(hex(sha1Bytes(enc.encode('abc')))).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    expect(hex(sha1Bytes(enc.encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe(
      '84983e441c3bd26ebaae4aa1f95129e5e54670f1',
    );
  });

  it('跨 512bit 分块边界的长消息稳定', () => {
    const enc = new TextEncoder();
    const a = sha1Bytes(enc.encode('a'.repeat(55)));
    const b = sha1Bytes(enc.encode('a'.repeat(56)));
    const c = sha1Bytes(enc.encode('a'.repeat(64)));
    const d = sha1Bytes(enc.encode('a'.repeat(120)));
    expect([a, b, c, d].map(hex).every((h) => h.length === 40)).toBe(true);
    expect(hex(a)).not.toBe(hex(b));
    expect(hex(b)).not.toBe(hex(c));
    expect(hex(c)).not.toBe(hex(d));
  });
});

describe('uuidV5 RFC4122 公认向量', () => {
  it('DNS namespace + python.org = RFC 附录示例值', () => {
    expect(uuidV5(RFC_DNS_NAMESPACE, 'python.org')).toBe('886313e1-3b8a-5372-9b90-0c9aee199e5d');
  });

  it('URL namespace + 示例 URL 命中 Node crypto 对照向量', () => {
    expect(uuidV5(RFC_URL_NAMESPACE, 'https://www.example.org/')).toBe('84f5ec25-93a7-5271-bfbb-77d0e0a15d7b');
  });

  it('同输入逐字节确定、不同 name/namespace 分离', () => {
    const a = uuidV5(RFC_DNS_NAMESPACE, 'example');
    expect(a).toBe(uuidV5(RFC_DNS_NAMESPACE, 'example'));
    expect(a).not.toBe(uuidV5(RFC_DNS_NAMESPACE, 'example2'));
    expect(a).not.toBe(uuidV5(RFC_URL_NAMESPACE, 'example'));
    // version=5、variant=10xx
    expect(a[14]).toBe('5');
    expect(['8', '9', 'a', 'b']).toContain(a[19]);
  });

  it('非法 namespace / 空或超长 name fail-closed', () => {
    expect(() => uuidV5('not-a-uuid', 'x')).toThrow();
    expect(() => uuidV5(RFC_DNS_NAMESPACE, '')).toThrow();
    expect(() => uuidV5(RFC_DNS_NAMESPACE, 'x'.repeat(4097))).toThrow();
  });
});
