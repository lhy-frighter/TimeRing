/**
 * D3b 擦除回执本机真实性凭证：HMAC-SHA256（RFC 2104）纯 TypeScript 实现。
 *
 * 定位（设计 v0.2.1 Q8 / 收口③）：
 * - 仅作"本机真实性凭证"，不是第三方不可否认证明；
 * - 三个域隔离的承诺：scope-v1 / evidence-v1 / receipt-v1，域分隔符防止跨用途重放；
 * - 规范序列化复用 storage/receipt.canonicalJson（键排序、UTF-8、数组保序）；
 * - SHA-256 复用 storage/receipt.sha256Bytes（纯 TS、同步、跨 Node/Web，无 Buffer/atob）；
 * - receipt_hmac 的输入是"未签名回执"（unsigned receipt），明确排除 credential.hmac 自身，
 *   否则会形成自引用无法计算。
 *
 * D3b-0 只提供纯函数与密钥生成；密钥的 safeStorage 包装落盘在 D3b-2，本片零 IO。
 */
import { canonicalJson, sha256Bytes } from '../storage/receipt';

/** 擦除 HMAC 凭证算法标识（与 redaction 旧事件的 hmac-sha256-v1 区分，不复用） */
export const ERASURE_HMAC_ALG = 'gp-erasure-hmac-v1' as const;

/** HMAC 三个承诺域（域分隔，禁止跨域复用同一签名） */
export const ERASURE_HMAC_DOMAINS = {
  scope: 'scope-v1',
  evidence: 'evidence-v1',
  receipt: 'receipt-v1',
} as const;
export type ErasureHmacDomain =
  (typeof ERASURE_HMAC_DOMAINS)[keyof typeof ERASURE_HMAC_DOMAINS];

const BLOCK_SIZE = 64;

/* --------------------------------- 编码工具 -------------------------------- */

/** 小写 hex → 字节（严格：长度偶数、合法 hex） */
export function hexToBytes(hex: string): Uint8Array {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('invalid hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** 字节 → 小写 hex */
export function bytesToHex(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += bytes[i].toString(16).padStart(2, '0');
  }
  return s;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function xorBytes(a: Uint8Array, value: number): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ value;
  return out;
}

/* --------------------------------- HMAC 核心 -------------------------------- */

/**
 * HMAC-SHA256（RFC 2104），返回 32 字节摘要。
 * key 长于 64 字节先做 SHA-256；block=64；ipad=0x36，opad=0x5c。
 */
export function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  let normKey: Uint8Array = key;
  if (key.length > BLOCK_SIZE) {
    normKey = hexToBytes(sha256Bytes(key));
  }
  const blockKey = new Uint8Array(BLOCK_SIZE);
  blockKey.set(normKey, 0);
  const ipad = xorBytes(blockKey, 0x36);
  const opad = xorBytes(blockKey, 0x5c);
  const innerHex = sha256Bytes(concatBytes(ipad, message));
  const innerBytes = hexToBytes(innerHex);
  return hexToBytes(sha256Bytes(concatBytes(opad, innerBytes)));
}

/** HMAC-SHA256，返回 64 位小写 hex */
export function hmacSha256Hex(key: Uint8Array, message: Uint8Array): string {
  return bytesToHex(hmacSha256(key, message));
}

/**
 * 域隔离 HMAC：消息 = UTF8(domain + '\n' + canonicalJson(value))。
 * canonicalJson 对相同语义值（键序不同）产生相同字节，数组保序。
 */
export function domainHmacHex(
  key: Uint8Array,
  domain: ErasureHmacDomain,
  value: unknown,
): string {
  const message = new TextEncoder().encode(`${domain}\n${canonicalJson(value)}`);
  return hmacSha256Hex(key, message);
}

/* -------------------------------- 三域承诺 -------------------------------- */

/** scope 承诺：覆盖 scope 描述符（scope_kind/cutoff/head 等），不含 subject 明文枚举 */
export function computeScopeCommitment(key: Uint8Array, scope: unknown): string {
  return domainHmacHex(key, ERASURE_HMAC_DOMAINS.scope, scope);
}

/** evidence 承诺：覆盖密封 EvidenceBody 的规范内容（目标/解除/备份/归档枚举） */
export function computeEvidenceCommitment(key: Uint8Array, evidence: unknown): string {
  return domainHmacHex(key, ERASURE_HMAC_DOMAINS.evidence, evidence);
}

/** receipt 自签名：覆盖"未签名回执"（不含 credential.hmac / 运行时验证状态 / UI 派生字段） */
export function computeReceiptHmac(key: Uint8Array, unsignedReceipt: unknown): string {
  return domainHmacHex(key, ERASURE_HMAC_DOMAINS.receipt, unsignedReceipt);
}

/* --------------------------------- 密钥生命周期 -------------------------------- */

/** HMAC 密钥记录（wrapped key 的落盘形态由 D3b-2 决定；本片只产明文密钥与记录） */
export interface ErasureHmacKeyRecord {
  alg: typeof ERASURE_HMAC_ALG;
  key_id: string;
  created_at: string;
}

/**
 * 生成一把新的擦除 HMAC 密钥（32 字节随机）。
 * v1 不轮换、不导出；丢失后回执进入稳定 key_unavailable 状态。
 */
export function generateErasureHmacKey(now: () => string = () => new Date().toISOString()): {
  record: ErasureHmacKeyRecord;
  keyBytes: Uint8Array;
} {
  const keyBytes = new Uint8Array(32);
  crypto.getRandomValues(keyBytes);
  return {
    record: { alg: ERASURE_HMAC_ALG, key_id: crypto.randomUUID(), created_at: now() },
    keyBytes,
  };
}

/** 恒定时间比较两个小写 hex（长度不同立即返回 false，但比较本身不提前泄露前缀） */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
