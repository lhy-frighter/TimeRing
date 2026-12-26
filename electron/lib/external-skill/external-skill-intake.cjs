'use strict';
/**
 * P11 取回件台账（in-memory）+ 候选制品物化。
 *
 * 为什么需要台账：
 *  - 取回的字节**不能落业务目录**——未安装的东西不该出现在 `growth-data` 里，
 *    否则「装了没有」这件事就有两个真相；
 *  - 但评测需要真实文件（沙箱 Worker 以 `--permission --allow-fs-read=<候选路径>` 加载），
 *    批准也需要一份**与评测时逐字节相同**的字节作为绑定对象。
 *  于是：取回结果留在主进程内存（`fch-` 前缀、30 分钟 TTL、容量 20），
 *  评测时物化成临时文件交给既有 `runExternalSkillEval`（它自己再冻结一份），
 *  安装时只用台账里的字节——renderer 全程拿不到字节，也就无法「批准 A 装 B」。
 *
 * 台账不是持久化：进程重启即丢，未安装的取回件随之消失（契约 §6「取回中途失败不落任何制品」）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const INTAKE_TTL_MS = 30 * 60 * 1000;
const INTAKE_CAPACITY = 20;
const CANDIDATE_FILE = 'candidate.cjs';

let intakeSeq = 0;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function createIntake() {
  /** @type {Map<string, object>} */
  const entries = new Map();

  function prune(nowMs) {
    for (const [id, entry] of entries) {
      if (nowMs - entry.recorded_at_ms > entry.ttl_ms) entries.delete(id);
    }
    // 超容量时淘汰最旧的（Map 保持插入顺序）。
    while (entries.size > INTAKE_CAPACITY) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
  }

  /**
   * 登记一次取回结果。
   * @param {{source_record:object, artifact_text:string, artifact_sha256:string, tokens:string[],
   *          license_text:string, files:object, feed:object, now?:Date, ttl_ms?:number}} input
   */
  function record(input) {
    const nowDate = input.now instanceof Date ? input.now : new Date();
    const nowMs = nowDate.getTime();
    const ttl = Number.isInteger(input.ttl_ms) ? input.ttl_ms : INTAKE_TTL_MS;
    // 台账 id 必须与字节绑定，同时用单调序号避免同毫秒同字节两次取回撞成同一个 id
    // （撞了会让「上一次的评测结论」被误当成这一次的）。
    intakeSeq += 1;
    const fetchId =
      'fch-' +
      sha256Hex([input.artifact_sha256, input.source_record && input.source_record.commit_sha, String(intakeSeq)].join('#'))
        .slice(0, 32);
    const entry = {
      fetch_id: fetchId,
      source_record: input.source_record,
      artifact_text: input.artifact_text,
      artifact_sha256: input.artifact_sha256,
      artifact_bytes: Buffer.byteLength(input.artifact_text, 'utf8'),
      artifact_token_count: Array.isArray(input.tokens) ? input.tokens.length : 0,
      tokens: Array.isArray(input.tokens) ? input.tokens.slice() : [],
      license_text: input.license_text,
      files: input.files,
      feed: input.feed,
      recorded_at_ms: nowMs,
      ttl_ms: ttl,
      expires_at: new Date(nowMs + ttl).toISOString(),
      evaluated: null,
    };
    entries.set(fetchId, entry);
    prune(nowMs);
    return entry;
  }

  /** 取一条（过期视为不存在）。`options.allowConsumed` 用于重放取证。 */
  function get(fetchId, now, options = {}) {
    const nowMs = (now instanceof Date ? now : new Date()).getTime();
    const entry = typeof fetchId === 'string' ? entries.get(fetchId) : undefined;
    if (!entry) {
      fail('ERR_EXTERNAL_FETCH_NOT_FOUND', '这次取回已经过期或不存在，请重新取回（取回件只在内存里保留 30 分钟）');
    }
    if (nowMs - entry.recorded_at_ms > entry.ttl_ms) {
      entries.delete(fetchId);
      fail('ERR_EXTERNAL_FETCH_NOT_FOUND', '这次取回已经过期，请重新取回');
    }
    if (entry.consumed === true && options.allowConsumed !== true) {
      fail('ERR_EXTERNAL_FETCH_NOT_FOUND', '这次取回已经用掉了（字节已清），请重新取回');
    }
    return entry;
  }

  /**
   * 消费一条：**清字节、留墓碑**。
   *
   * 为什么不是 `drop`：安装成功后若整条删掉，重放同一张批准令牌会撞到
   * 「取回件不存在」，掩盖了真正该报的 `ERR_EXTERNAL_SKILL_APPROVAL_CONSUMED`。
   * 墓碑只保留身份（`fetch_id` / `artifact_sha256` / `consumed`），
   * 字节与词表立即从内存里消失——既不驻留数据，也能给出准确的拒绝码。
   */
  function consume(fetchId) {
    const entry = entries.get(fetchId);
    if (!entry) return false;
    entry.consumed = true;
    entry.artifact_text = null;
    entry.license_text = null;
    entry.tokens = [];
    entry.files = null;
    entry.feed = null;
    // `evaluated` 保留：它只有报告 id 与裁决（不含字节），令牌核验要靠它给出准确码。
    return true;
  }

  /**
   * 记下评测结论（同一取回件可重复评测，以最后一次为准）。
   *
   * 除报告 id 与裁决外还留 `quality`：批准面要同屏展示「三套各过几题」——
   * 只留裁决会让界面把 `eligible` 显示成一个没有依据的结论，用户无法判断
   * 这份评测到底考了什么。`quality` 不含字节、不含敏感令牌（盲测只给
   * `{tasks, passed}`），留在内存里不构成额外泄露面。
   */
  function attachReport(fetchId, report) {
    const entry = get(fetchId);
    entry.evaluated = {
      report_id: report.report_id,
      verdict: report.verdict,
      quality: report.quality ?? null,
      hard_gate_failures: Array.isArray(report.hard_gate_failures) ? report.hard_gate_failures : [],
      stability_reason_codes: Array.isArray(report.stability_reason_codes) ? report.stability_reason_codes : [],
      artifact_sha256: entry.artifact_sha256,
    };
    return entry;
  }

  function drop(fetchId) {
    return entries.delete(fetchId);
  }

  function size() {
    return entries.size;
  }

  function reset() {
    entries.clear();
    intakeSeq = 0;
  }

  return { record, get, consume, attachReport, drop, size, reset, ttlMs: INTAKE_TTL_MS, capacity: INTAKE_CAPACITY };
}

/**
 * 把候选制品物化成临时文件（沙箱 Worker 需要真实路径 + 只读授权）。
 *
 * 写在 `os.tmpdir()` 下的独立目录，返回 `dispose()` 负责删除——**不留残留**。
 * 这是本模块唯一的 fs 写点，已在 `persistence-write-classifier.cjs` 的
 * `PRIMITIVE_WRAPPERS` 里逐行登记（不是整文件放行）。
 *
 * @param {string} artifactText 完全自包含的候选模块源码
 * @returns {{path:string, dir:string, dispose:() => void}}
 */
function materializeCandidate(artifactText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p11-candidate-'));
  const target = path.join(dir, CANDIDATE_FILE);
  fs.writeFileSync(target, artifactText, 'utf8');
  return {
    path: target,
    dir,
    dispose() {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        /* 临时目录清理失败不影响结论：目录在 os.tmpdir() 下，由系统回收 */
      }
    },
  };
}

module.exports = {
  INTAKE_TTL_MS,
  INTAKE_CAPACITY,
  CANDIDATE_FILE,
  createIntake,
  materializeCandidate,
  sha256Hex,
};
