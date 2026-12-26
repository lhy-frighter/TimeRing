/**
 * RFC 4122 §4.3 名称型 UUID v5（纯 TypeScript、同步、Node/Web 同构）。
 *
 * 算法（不允许偏离 RFC）：
 *   digest = SHA-1(namespace 的 16 字节 ++ name 的 UTF-8 字节)
 *   取前 16 字节，置 version=5（第 6 字节高 4 位）与 variant=10xx（第 8 字节高 2 位）。
 *
 * 用途：D3a-3 历史迁移身份的唯一确定性派生实现。electron/lib/migration/finalize-cutover.cjs
 * 的 D2 旧路径必须经 bundle 复用本函数，禁止保留第二套 SHA-1/截断 SHA-256 算法
 * （D3a-3-1 hardening P0-1：同命名空间同名称，D2 与 A 类迁移必须得到同一 ID）。
 *
 * 它只是确定性定位符，不是删除凭证、不是内容指纹、不是防篡改边界。
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX_LEN = 4096;

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

/**
 * 纯 TS SHA-1（FIPS 180-4），返回 20 字节摘要。
 * 与 receipt.ts 的纯 TS SHA-256 同构：只用 Uint32 运算与 TextEncoder，
 * 不依赖 Node crypto / webcrypto，保证同步且跨运行时逐字节一致。
 */
export function sha1Bytes(bytes: Uint8Array): Uint8Array {
  const h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  const len = bytes.length;

  // 填充：0x80 + 0... + 64-bit 大端比特长度
  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;
  const withPad = len + 1 + ((56 - ((len + 1) % 64) + 64) % 64) + 8;
  const buf = new Uint8Array(withPad);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(withPad - 8, bitLenHi);
  dv.setUint32(withPad - 4, bitLenLo);

  const w = new Uint32Array(80);
  for (let off = 0; off < withPad; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) {
      w[i] = rotl32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl32(a, 5) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = rotl32(b, 30);
      b = a;
      a = temp;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 5; i++) ov.setUint32(i * 4, h[i]);
  return out;
}

/** 把规范 UUID 字符串解码为 16 字节（RFC 要求命名空间以字节参与摘要） */
function namespaceBytes(namespace: string): Uint8Array {
  if (typeof namespace !== 'string' || !UUID_RE.test(namespace)) {
    throw new Error(`非法命名空间 UUID: ${String(namespace)}`);
  }
  const hex = namespace.replace(/-/g, '');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHexUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * RFC 4122 v5：由 (namespace UUID, name) 确定性派生 UUID。
 * 同输入任意次数/任意进程必得同一结果；不读随机源、不读时钟。
 */
export function uuidV5(namespace: string, name: string): string {
  const ns = namespaceBytes(namespace);
  if (typeof name !== 'string' || name.length === 0 || name.length > NAME_MAX_LEN) {
    throw new Error('uuidV5 的 name 必须是非空且长度受限的字符串');
  }
  const nameBytes = new TextEncoder().encode(name);
  const concat = new Uint8Array(16 + nameBytes.length);
  concat.set(ns, 0);
  concat.set(nameBytes, 16);
  const digest = sha1Bytes(concat);
  digest[6] = (digest[6] & 0x0f) | 0x50; // version 5
  digest[8] = (digest[8] & 0x3f) | 0x80; // variant 10xx
  return bytesToHexUuid(digest);
}
