'use strict';
/**
 * 迁移隔离区（M3·D2-2，D2 v0.2 §12）。
 *
 * - 未知字段、非法枚举、无法通过 schema 的片段、损坏 JSON 片段一律进 quarantine，
 *   不进正式对象/事件/模型上下文/普通导出；
 * - 与正式 staging 物理分离；落盘内容必须经注入的 seal 适配器密封（生产在 D2-3 接
 *   Electron safeStorage 的 AEAD；测试/纯 node 用可逆假适配器并显式标记 alg）；
 * - broken-link 不在这里：它仍迁入 staging 但标 integrity_pending（见 legacy-convert/staging-store）。
 *
 * 存储形态：quarantine.json = { schema, migration_id, alg, sealed }，sealed 为 seal(records) 的字符串。
 * 未注入 seal 时禁止落盘（防止误以为明文隔离区是合规终态）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Gate = require('../erasure/persistence-gate.cjs');

const QUARANTINE_REASONS = new Set([
  'unknown_fields', 'invalid_enum', 'schema_invalid', 'parse_fragment', 'oversize', 'duplicate_event',
]);

class QuarantineStore {
  /**
   * @param {string} dir 隔离区目录（独立于 staging/final）
   * @param {{migrationId:string, seal:(records:object[])=>string, open:(s:string)=>object[], alg:string}} opts
   */
  constructor(dir, opts) {
    if (!opts || !opts.migrationId) throw new Error('QuarantineStore 需要 migrationId');
    if (typeof opts.seal !== 'function' || typeof opts.open !== 'function') {
      throw new Error('QuarantineStore 必须注入 seal/open 适配器（生产用 safeStorage AEAD，D2-3 接线）');
    }
    this.dir = dir;
    this.migrationId = opts.migrationId;
    this.seal = opts.seal;
    this.open = opts.open;
    this.alg = opts.alg || 'injected';
    this.file = path.join(dir, 'quarantine.json');
    /** @type {object[]} */
    this.records = [];
    this._load();
  }

  _load() {
    if (!fs.existsSync(this.file)) { this.records = []; return; }
    const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (raw.migration_id !== this.migrationId) {
      throw new Error('quarantine migration_id 不一致（stale 隔离区不得复用）');
    }
    this.records = this.open(raw.sealed);
    this.alg = raw.alg;
  }

  /**
   * 追加一条隔离记录。
   *
   * hardening-5 P0：归属标签**只由本方法在密封时刻生成**——迁移代码此刻能完整看到
   * 被隔离的原始片段，是唯一可信的提取时机；事后任何"再扫一遍"都无法自证没有漏。
   * 调用方传入 attribution 一律拒绝（接口曾允许外部伪造 ids_extracted/empty，
   * 而擦除协调器把它当可信密封期证据——那是伪造通道，不是参数）。
   *
   * @param {object} r {reason, source_key, source_record_id, note, payload(被隔离的原始片段)}
   */
  add(r) {
    if (!QUARANTINE_REASONS.has(r.reason)) throw new Error('未知隔离原因：' + r.reason);
    if (r.attribution !== undefined) {
      throw new Error('attribution 由 QuarantineStore 在密封时刻生成，拒绝外部提供（伪造防护）');
    }
    const rec = {
      quarantine_id: crypto.randomUUID(),
      migration_id: this.migrationId,
      reason: r.reason,
      source_key: r.source_key || null,
      source_record_id: r.source_record_id != null ? String(r.source_record_id) : null,
      note: r.note ? String(r.note).slice(0, 200) : null, // 脱敏短说明
      payload: r.payload === undefined ? null : r.payload, // 仅密封保存，不出现在正式区
      attribution: extractAttribution(r.payload, r.note),
      created_at: r.at || new Date().toISOString(),
    };
    this.records.push(rec);
    return rec;
  }

  get length() { return this.records.length; }
  list() { return this.records.slice(); }
  byReason(reason) { return this.records.filter((r) => r.reason === reason); }

  /** 原子重写（tmp→rename）。密封后磁盘不含明文 payload。 */
  flush() {
    // D3b-6-5b-2 hardening-2：经 PersistenceGate mkdir + 原子写入口（migration_artifacts 组）
    const gate = Gate.getDefaultPersistenceGate();
    gate.mkdirP(Gate.getTarget('migration_artifacts'), this.dir);
    const sealed = this.seal(this.records);
    const body = JSON.stringify({
      schema: 'gp-migration-quarantine-v1',
      migration_id: this.migrationId,
      alg: this.alg,
      count: this.records.length,
      sealed,
    });
    gate.writeAtomic(Gate.getTarget('migration_artifacts'), this.file, body);
  }

  /** 校验磁盘文件确实被密封：给定一个只可能出现在明文 payload 中的标记串，磁盘上不得出现 */
  assertNoPlaintext(marker) {
    const onDisk = fs.readFileSync(this.file, 'utf8');
    if (onDisk.includes(marker)) throw new Error('隔离区磁盘出现未密封明文：' + marker);
  }
}

/**
 * 密封期归属提取（hardening-6 P0：生产唯一实现；测试不得另写一份）。
 *
 * 覆盖范围与判定规则（hardening-6 收紧，评审实证四类漏网）：
 *  - **提取范围 = payload + note 的同一规范投影**：note 是记录的持久字段（进入
 *    canonical 承诺），不进提取就等于 note 里的目标身份可以存活；
 *  - **整段 UUID**（含对象键）→ 记入 embedded_ids；
 *  - **base64 形态串**（≥20 位 [A-Za-z0-9+/=] 且非整段 UUID）→ opaque——一个 UUID 的
 *    base64 只有 24~48 字符，上一版 ≥64 的阈值漏掉了它（实测 ids_extracted+空）；
 *  - **UUID 以子串出现**（任何层级，含顶层字符串）→ opaque——上一版顶层字符串走独立
 *    分支把子串提取成"确定 ID"，与冻结口径"子串→opaque"相矛盾；
 *  - 不可序列化/超深嵌套 → opaque。
 *  - payload 与 note 均为 null/undefined → 'empty'（无正文可判；协调器据此 clean——
 *    上一版 payload=null 时 note 里的目标身份经 'empty' 直接存活，已封死）。
 *
 * 消费端（erasure-coordinator quarantineRecordAttribution）只认本标签：
 * ids_extracted 按 embedded_ids 与 scope 求交（命中 belongs / 不相交 clean），
 * opaque/无标签一律 unknown（阻断）。
 */
const ATTRIBUTION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ATTRIBUTION_UUID_SCAN = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;
// base64 字符集且长度 ≥20：足够容纳 base64(UUID)（24 字符），又不误伤普通短词
const ATTRIBUTION_BASE64ISH_RE = /^[A-Za-z0-9+/=]{20,}$/;

function extractAttribution(payload, note) {
  const ids = [];
  let opaque = false;
  let sawContent = false;
  const scanString = (node) => {
    if (ATTRIBUTION_UUID_RE.test(node)) { ids.push(node); return; }
    if (ATTRIBUTION_BASE64ISH_RE.test(node)) { opaque = true; return; }
    ATTRIBUTION_UUID_SCAN.lastIndex = 0;
    if (ATTRIBUTION_UUID_SCAN.test(node)) { opaque = true; return; } // 子串 → 无法判定整段语义
    // 普通自由文本（无 UUID、非编码形态）：ids_extracted+空。这是"已证明不含目标"的
    // 最弱结论——它依赖"目标身份必然是 UUID"这一立法事实（scope 身份集合只收 UUID）。
    return;
  };
  const visit = (node, key, depth) => {
    if (depth > 12) { opaque = true; return; }
    if (typeof node === 'string') {
      sawContent = true;
      scanString(node);
      return;
    }
    if (node === null || typeof node === 'number' || typeof node === 'boolean') return;
    if (Array.isArray(node)) { for (const it of node) visit(it, key, depth + 1); return; }
    if (typeof node === 'object') {
      sawContent = true;
      for (const k of Object.keys(node)) {
        if (ATTRIBUTION_UUID_RE.test(k)) ids.push(k);
        visit(node[k], k, depth + 1);
      }
      return;
    }
    opaque = true;
  };
  if (payload !== null && payload !== undefined) visit(payload, null, 0);
  if (note !== null && note !== undefined && typeof note === 'string' && note.length > 0) {
    scanString(note);
  }
  if (!sawContent && ids.length === 0 && (payload == null) && !note) {
    return { status: 'empty', embedded_ids: [] };
  }
  return { status: opaque ? 'opaque' : 'ids_extracted', embedded_ids: [...new Set(ids)] };
}

/** 测试/纯 node 用可逆假密封（base64，非加密！alg 显式标 test-base64，禁止生产使用） */
const testSealAdapter = {
  alg: 'test-base64-not-encryption',
  seal(records) { return Buffer.from(JSON.stringify(records), 'utf8').toString('base64'); },
  open(s) { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); },
};

module.exports = { QuarantineStore, QUARANTINE_REASONS, testSealAdapter, extractAttribution };
