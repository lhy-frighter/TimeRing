'use strict';
/**
 * P11（2B）外部 Skill 安装存储：记录文件 + 制品目录 + 批准令牌 + 启动恢复。
 * 契约 docs/EXTERNAL-SKILL-CONTRACT.md v1 §6/§7/§8/§12。
 *
 * 三条不可让步的纪律
 *   1. **单一写者**：所有函数都必须在 main.cjs 的单写队列内串行调用；本模块不自己加锁。
 *   2. **一次事务**：安装先落制品目录（tmp → fsync → 回读 → rename → 父目录 fsync），
 *      再写记录文件；两段之间崩溃由 `recoverStore` 收敛，绝不出现「记录说装了、字节不在」。
 *   3. **fail-closed**：记录与磁盘字节任何不一致都抛稳定码，不静默修复、不降级成「可用」。
 *
 * 记录形状：`installs[]` **每个 skill_id 一行**（当前版本），历史版本留在制品目录里
 * （`external-skills/<skill_id>/<version>/`，各版本自带 `artifact.meta.json` 声明自己的
 * 摘要）。因此「回滚」不是新记录，而是把同一行的 skill_version 指回更早的版本——
 * 目标版本的字节摘要从它自己的 meta 读，不从当前行读。
 *
 * 写盘原语：业务数据一律走 `writeFileAtomicFsync`（erasure-fs 的耐久原子写）；
 * 目录创建只是目录原语，不含业务数据写点（与 workbench-sessions.cjs 同口径）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const K = require('../../vendor/kernel-main.cjs');
const { erasureError, writeFileAtomicFsync, fsyncDir } = require('../erasure/erasure-fs.cjs');

const EXTERNAL_SKILLS_FILE = 'external-skills.json';
const EXTERNAL_SKILLS_DIR = 'external-skills';
const ARTIFACT_FILE = 'artifact.json';
// v4 自助装配引入了第二种制品形态（每行一词的 `.txt`）。两种形态各自一个固定文件名，
// 由 meta 里的 `artifact_format` 决定读哪一个——旧版本没有这个字段，按 `json` 处理。
const ARTIFACT_FILE_TEXT = 'artifact.txt';
const LICENSE_FILE = 'LICENSE';
const META_FILE = 'artifact.meta.json';

/** 制品形态 → 落盘文件名。 */
function artifactFileName(format) {
  return format === 'text' ? ARTIFACT_FILE_TEXT : ARTIFACT_FILE;
}

/** 批准令牌 TTL（契约 §7：10 分钟）。 */
const APPROVAL_TTL_MS = 10 * 60 * 1000;
/** 目录扫描深度上限（skill_id / version 两级，再多就是被写坏或被塞东西）。 */
const MAX_DIR_DEPTH = 2;

/* ------------------------------- 路径 ------------------------------- */

function assertDir(growthDataDir) {
  if (!growthDataDir || typeof growthDataDir !== 'string') {
    throw erasureError('ERR_EXTERNAL_SKILL_STORAGE_UNAVAILABLE', '缺少 growth-data 目录参数');
  }
}

function storePath(growthDataDir) {
  return path.join(growthDataDir, EXTERNAL_SKILLS_FILE);
}

function skillsRoot(growthDataDir) {
  return path.join(growthDataDir, EXTERNAL_SKILLS_DIR);
}

function skillRoot(growthDataDir, skillId) {
  return path.join(skillsRoot(growthDataDir), skillId);
}

function versionDir(growthDataDir, skillId, version) {
  return path.join(skillRoot(growthDataDir, skillId), String(version));
}

/**
 * 目录原语（不是业务数据写点）：主进程启动时已保证 growth-data 存在，
 * 这里只补建制品目录层级。用 `require('fs')` 内联调用与 workbench-sessions.cjs 同形，
 * 明确表示「仅目录、无字节」。
 */
function ensureDir(dir) {
  require('fs').mkdirSync(dir, { recursive: true });
}

/* ------------------------------ 工具 ------------------------------ */

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function fail(code, message) {
  throw erasureError(code, message);
}

function mapKernelError(err) {
  if (err instanceof K.ExternalSkillError) {
    throw erasureError(err.code, err.message);
  }
  if (err && Array.isArray(err.issues)) {
    const first = err.issues[0];
    fail('ERR_PAYLOAD', '外部 Skill 输入不合法: ' + (first && first.message ? first.message : 'payload invalid'));
  }
  throw err;
}

function firstIssue(parsed) {
  const issue = parsed.error && parsed.error.issues && parsed.error.issues[0];
  if (!issue) return 'payload invalid';
  const where = Array.isArray(issue.path) && issue.path.length ? issue.path.join('.') + ': ' : '';
  return where + (issue.message || 'payload invalid');
}

/* ---------------------------- 记录文件 ---------------------------- */

/**
 * 严格只读记录文件（无副作用）。
 * @returns {{present:false,installs:[]}|{present:true,installs:object[]}}
 */
function readStoreStrict(growthDataDir) {
  assertDir(growthDataDir);
  const file = storePath(growthDataDir);
  if (!fs.existsSync(file)) return { present: false, installs: [] };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail('ERR_STORAGE_CORRUPT', 'external-skills.json 无法解析：' + e.message);
  }
  const parsed = K.ExternalSkillStoreFileEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    fail('ERR_STORAGE_CORRUPT', 'external-skills.json 信封不合法：' + firstIssue(parsed));
  }
  const installs = parsed.data.installs;
  const seen = new Set();
  for (const row of installs) {
    if (seen.has(row.skill_id)) {
      fail('ERR_STORAGE_CORRUPT', 'external-skills.json 同一 skill_id 出现多行：' + row.skill_id);
    }
    seen.add(row.skill_id);
  }
  return { present: true, installs };
}

function validateEnvelope(installs) {
  const parsed = K.ExternalSkillStoreFileEnvelopeSchema.safeParse({ schema_version: 1, installs });
  return parsed.success ? null : firstIssue(parsed);
}

function writeStore(growthDataDir, installs) {
  assertDir(growthDataDir);
  const err = validateEnvelope(installs);
  if (err) fail('ERR_STORAGE_CORRUPT', '待写外部 Skill 记录不合法：' + err);
  ensureDir(growthDataDir);
  writeFileAtomicFsync(storePath(growthDataDir), JSON.stringify({ schema_version: 1, installs }, null, 2));
}

function listInstalls(growthDataDir) {
  return readStoreStrict(growthDataDir).installs.slice();
}

function findInstall(growthDataDir, skillId) {
  const row = readStoreStrict(growthDataDir).installs.find((r) => r.skill_id === skillId);
  return row ?? null;
}

/** 只返回对运行可见的行（`installed` 且未损坏）。 */
function listUsableInstalls(growthDataDir) {
  return listInstalls(growthDataDir).filter((r) => K.isExternalSkillUsable(r));
}

/** 把一行的新状态写回（其余行原样保留；不存在则抛）。 */
function persistInstall(growthDataDir, record) {
  const { installs } = readStoreStrict(growthDataDir);
  const idx = installs.findIndex((r) => r.skill_id === record.skill_id);
  if (idx < 0) fail('ERR_EXTERNAL_SKILL_NOT_INSTALLED', '外部 Skill 记录不存在：' + record.skill_id);
  installs[idx] = record;
  writeStore(growthDataDir, installs);
  return record;
}

/* ---------------------------- 制品目录 ---------------------------- */

function metaPath(growthDataDir, skillId, version) {
  return path.join(versionDir(growthDataDir, skillId, version), META_FILE);
}

/**
 * 写一个版本目录（一次事务的**第一段**）。
 *
 * 顺序：artifact.json → LICENSE → artifact.meta.json（meta 最后落，它是「这版齐了」的提交标记）。
 * 每个文件都走耐久原子写；写完立刻回读实算摘要，与声明不符即删目录并抛。
 *
 * meta 里必须自带**这一版的**来源、字节摘要与评测裁决——回滚要靠它把字节身份带回记录，
 * 而不是靠当前行的字段。
 *
 * @param {{skill_id:string, skill_version:number, artifact_text:string, license_text:string,
 *          source_record:object, eval_report_id?:string|null, eval_verdict?:string|null,
 *          approved_at?:string|null, approved_by?:string|null, written_at?:string|null}} input
 */
function writeVersionDir(growthDataDir, input) {
  assertDir(growthDataDir);
  const skillId = input.skill_id;
  const version = input.skill_version;
  if (typeof skillId !== 'string' || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(skillId)) {
    fail('ERR_PAYLOAD', '非法 skill_id：' + String(skillId));
  }
  if (!Number.isInteger(version) || version < 1 || version > 9999) {
    fail('ERR_PAYLOAD', '非法 skill_version：' + String(version));
  }
  if (typeof input.artifact_text !== 'string' || typeof input.license_text !== 'string') {
    fail('ERR_PAYLOAD', '制品与许可必须是文本');
  }
  const artifactBytes = Buffer.byteLength(input.artifact_text, 'utf8');
  if (artifactBytes > K.EXTERNAL_SKILL_MAX_FILE_BYTES) {
    fail('ERR_EXTERNAL_FETCH_TOO_LARGE', '制品超过单文件体积上限');
  }
  const artifactSha256 = sha256Hex(Buffer.from(input.artifact_text, 'utf8'));
  const licenseSha256 = sha256Hex(Buffer.from(input.license_text, 'utf8'));
  const format = input.artifact_format === 'text' ? 'text' : 'json';
  let tokenCount;
  try {
    tokenCount = K.parseExternalSkillArtifactAny(Buffer.from(input.artifact_text, 'utf8'), format).length;
  } catch (err) {
    mapKernelError(err);
  }
  const dir = versionDir(growthDataDir, skillId, version);

  /**
   * 已落盘的版本**不允许被覆盖**。
   *
   * 真实反例（用户隔离档案实测）：回滚到 v1 之后再安装，旧实现的 `next_version`
   * 只按当前记录算，又算出 2，于是 v2 目录被新字节直接覆盖——历史制品被改写，
   * 而 v2 曾经服务过的场景绑定仍然指向「v2」这个编号，等于指向了另一份字节。
   * 版本号是历史身份，只能新增，不能回收。
   *
   * 目录存在但 meta 缺失 = 上次写到一半（meta 是提交标记），可以清掉重写；
   * 目录与 meta 都在 = 这版已经落成过，拒绝。
   */
  if (fs.existsSync(metaPath(growthDataDir, skillId, version))) {
    fail(
      'ERR_EXTERNAL_SKILL_VERSION_CONFLICT',
      '版本 ' + skillId + '@' + version + ' 已经落盘，不能覆盖（版本号只增不复用）',
    );
  }
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  ensureDir(dir);

  writeFileAtomicFsync(path.join(dir, artifactFileName(format)), input.artifact_text);
  writeFileAtomicFsync(path.join(dir, LICENSE_FILE), input.license_text);

  const reread = fs.readFileSync(path.join(dir, artifactFileName(format)));
  if (sha256Hex(reread) !== artifactSha256) {
    removeVersionDir(growthDataDir, skillId, version);
    fail('ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT', '制品回读摘要与待写内容不一致');
  }

  const meta = {
    skill_id: skillId,
    skill_version: version,
    artifact_sha256: artifactSha256,
    artifact_bytes: artifactBytes,
    artifact_token_count: tokenCount,
    // v4：制品形态。缺省（旧版本 meta）按 json 读——那时只有 JSON 一种形态。
    artifact_format: format,
    license_sha256: licenseSha256,
    source_record: input.source_record,
    eval_report_id: input.eval_report_id ?? null,
    eval_verdict: input.eval_verdict ?? null,
    approved_at: input.approved_at ?? null,
    approved_by: input.approved_by ?? null,
    written_at: input.written_at ?? null,
  };
  writeFileAtomicFsync(metaPath(growthDataDir, skillId, version), JSON.stringify(meta, null, 2));
  fsyncDir(skillRoot(growthDataDir, skillId));
  return { dir, meta, artifact_sha256: artifactSha256, artifact_bytes: artifactBytes };
}

/** 读一个版本的 meta（不存在 → null）。 */
function readVersionMeta(growthDataDir, skillId, version) {
  const file = metaPath(growthDataDir, skillId, version);
  if (!fs.existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail('ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT', '版本 meta 无法解析：' + e.message);
  }
  if (!raw || typeof raw !== 'object' || raw.skill_id !== skillId || raw.skill_version !== version) {
    fail('ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT', '版本 meta 与目录身份不符：' + skillId + '@' + version);
  }
  if (typeof raw.artifact_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.artifact_sha256)) {
    fail('ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT', '版本 meta 的 artifact_sha256 非法');
  }
  return raw;
}

/**
 * 读并校验一个版本的制品字节。
 * 目录缺、meta 缺、字节摘要与 meta 不符 → `ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT`（fail-closed）。
 */
function readVersionArtifact(growthDataDir, skillId, version) {
  const meta = readVersionMeta(growthDataDir, skillId, version);
  if (!meta) {
    fail('ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT', '制品目录或 meta 缺失：' + skillId + '@' + version);
  }
  const format = meta.artifact_format === 'text' ? 'text' : 'json';
  const file = path.join(versionDir(growthDataDir, skillId, version), artifactFileName(format));
  if (!fs.existsSync(file)) {
    fail('ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT', '制品文件缺失：' + skillId + '@' + version);
  }
  const buf = fs.readFileSync(file);
  const actual = sha256Hex(buf);
  if (actual !== meta.artifact_sha256) {
    fail('ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT', '制品字节摘要与声明不符：' + skillId + '@' + version);
  }
  const text = buf.toString('utf8');
  let tokens;
  try {
    tokens = K.parseExternalSkillArtifactAny(buf, format);
  } catch (err) {
    mapKernelError(err);
  }
  return { meta, text, bytes: buf.byteLength, sha256: actual, tokens, artifact_format: format };
}

/** 删除一个版本目录（递归）。不存在视为成功。 */
function removeVersionDir(growthDataDir, skillId, version) {
  const dir = versionDir(growthDataDir, skillId, version);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  const parent = skillRoot(growthDataDir, skillId);
  if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
    fs.rmSync(parent, { recursive: true, force: true });
  }
  if (fs.existsSync(skillsRoot(growthDataDir))) fsyncDir(skillsRoot(growthDataDir));
  return true;
}

/** 列出一个 skill 的已落盘版本号（升序）。 */
function listVersionDirs(growthDataDir, skillId) {
  const dir = skillRoot(growthDataDir, skillId);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
    .map((d) => Number(d.name))
    .sort((a, b) => a - b);
}

/** 列出所有已落盘版本目录（`[{skill_id, skill_version}]`）。 */
function listAllVersionDirs(growthDataDir) {
  const root = skillsRoot(growthDataDir);
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const skillEntry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!skillEntry.isDirectory()) continue;
    const skillDir = path.join(root, skillEntry.name);
    for (const verEntry of fs.readdirSync(skillDir, { withFileTypes: true })) {
      if (!verEntry.isDirectory() || !/^\d+$/.test(verEntry.name)) continue;
      out.push({ skill_id: skillEntry.name, skill_version: Number(verEntry.name) });
    }
  }
  return out;
}

/* --------------------------- 批准令牌 --------------------------- */

/**
 * `apr-` 一次性令牌（契约 §7）。
 *
 * 闭包单调 `seq` 参与哈希：同毫秒内两次签发若只哈希事实会得到同一个 id，
 * 新条目覆盖旧条目后旧令牌反而继续可用（P2-2 预览依据踩过的真实缺陷）。
 */
const APPROVALS = new Map();
let approvalSeq = 0;

function canonicalApprovalFacts(facts) {
  return JSON.stringify([
    facts.skill_id,
    facts.skill_version,
    facts.artifact_sha256,
    facts.eval_report_id,
  ]);
}

function pruneApprovals(nowMs) {
  for (const [token, entry] of APPROVALS) {
    if (nowMs - entry.issued_at_ms > entry.ttl_ms) APPROVALS.delete(token);
  }
}

/**
 * 签发批准令牌。
 * @param {{skill_id:string, skill_version:number, artifact_sha256:string, eval_report_id:string,
 *          now?:Date, ttl_ms?:number}} input
 */
function issueApproval(input) {
  const nowMs = (input.now instanceof Date ? input.now : new Date()).getTime();
  const ttl = Number.isInteger(input.ttl_ms) ? input.ttl_ms : APPROVAL_TTL_MS;
  const facts = {
    skill_id: input.skill_id,
    skill_version: input.skill_version,
    artifact_sha256: input.artifact_sha256,
    eval_report_id: input.eval_report_id,
  };
  approvalSeq += 1;
  const token =
    'apr-' + sha256Hex(Buffer.from(canonicalApprovalFacts(facts) + '#' + approvalSeq, 'utf8')).slice(0, 32);
  pruneApprovals(nowMs);
  APPROVALS.set(token, { facts, issued_at_ms: nowMs, ttl_ms: ttl, consumed: false });
  return { approval_id: token, facts, expires_at: new Date(nowMs + ttl).toISOString() };
}

function approvalError(code, message) {
  fail(code, message);
}

/**
 * 消费批准令牌：不存在/过期 → `REQUIRED`；已用 → `CONSUMED`；事实不符 → `MISMATCH`。
 * 不符的误试**不消费**（否则一次点错就作废了正确的令牌）。
 */
function consumeApproval(token, facts, options = {}) {
  const nowMs = (options.now instanceof Date ? options.now : new Date()).getTime();
  const entry = typeof token === 'string' ? APPROVALS.get(token) : undefined;
  if (!entry || nowMs - entry.issued_at_ms > entry.ttl_ms) {
    approvalError('ERR_EXTERNAL_SKILL_APPROVAL_REQUIRED', '没有可用的批准令牌，请重新发起批准');
  }
  if (entry.consumed) {
    approvalError('ERR_EXTERNAL_SKILL_APPROVAL_CONSUMED', '这张批准令牌已经用过了');
  }
  const expected = entry.facts;
  const mismatch =
    String(facts.skill_id) !== expected.skill_id ||
    Number(facts.skill_version) !== Number(expected.skill_version) ||
    String(facts.artifact_sha256) !== expected.artifact_sha256 ||
    String(facts.eval_report_id) !== expected.eval_report_id;
  if (mismatch) {
    approvalError('ERR_EXTERNAL_SKILL_APPROVAL_MISMATCH', '这张批准令牌不属于当前版本或字节，不能用于本次安装');
  }
  entry.consumed = true;
  return entry.facts;
}

/** 作废一张未用的令牌（如用户取消批准）。不存在/已用视为成功。 */
function discardApproval(token) {
  const entry = APPROVALS.get(token);
  if (!entry) return false;
  entry.consumed = true;
  return true;
}

function approvalCount() {
  return APPROVALS.size;
}

/** 仅测试用：清空令牌表。 */
function resetApprovals() {
  APPROVALS.clear();
  approvalSeq = 0;
}

/* --------------------------- 安装事务 --------------------------- */

/**
 * 安装 / 更新（一次事务）。
 *
 * 调用方（main.cjs）负责：取回 → 评测 → 批准 → 用 kernel 纯函数算出目标记录。
 * 本函数只做「落字节 + 落记录」两段，并在落记录前复核字节摘要。
 *
 * @param {{growthDataDir:string, record:object, artifact_text:string, license_text:string,
 *          now?:string}} input
 */
function commitInstall(input) {
  const { growthDataDir, record } = input;
  assertDir(growthDataDir);
  const parsed = K.ExternalSkillInstallSchema.safeParse(record);
  if (!parsed.success) {
    fail('ERR_STORAGE_CORRUPT', '待安装记录不合法：' + firstIssue(parsed));
  }
  const row = parsed.data;
  if (row.phase !== 'installed') {
    fail('ERR_EXTERNAL_SKILL_PHASE', '只有 installed 记录可以提交安装，当前：' + row.phase);
  }
  if (!K.isExternalSkillUsable(row)) {
    fail('ERR_EXTERNAL_SKILL_NOT_ELIGIBLE', '损坏记录不允许提交安装');
  }
  const artifactBytes = Buffer.byteLength(input.artifact_text, 'utf8');
  const artifactSha256 = sha256Hex(Buffer.from(input.artifact_text, 'utf8'));
  if (artifactSha256 !== row.artifact_sha256 || artifactBytes !== row.artifact_bytes) {
    fail('ERR_EXTERNAL_SKILL_ARTIFACT_DRIFT', '待安装字节与记录里的摘要/体积不符，拒绝落盘');
  }
  // 制品形态：优先按来源记录里的制品路径后缀判定（`.txt` → text，其余 → json），
  // 判不出来再看内容首个非空白字符（`[` → json）。两条都是确定性判定，不做猜测。
  const artifactPath = Array.isArray(row.source_record.file_paths) ? String(row.source_record.file_paths[0] || '') : '';
  let format = artifactPath ? K.inferExternalSkillArtifactFormat(artifactPath) : null;
  if (!format) {
    const head = String(input.artifact_text || '').trimStart().slice(0, 1);
    format = head === '[' ? 'json' : 'text';
  }
  // 第一段：制品目录（meta 最后写，作为「这版齐了」的提交标记）
  writeVersionDir(growthDataDir, {
    skill_id: row.skill_id,
    skill_version: row.skill_version,
    artifact_text: input.artifact_text,
    artifact_format: format,
    license_text: input.license_text,
    source_record: row.source_record,
    eval_report_id: row.eval_report_id,
    eval_verdict: row.eval_verdict,
    approved_at: row.approved_at,
    approved_by: row.approved_by,
    written_at: input.now ?? null,
  });
  // 第二段：记录文件（读回校验，防两段之间被换）
  const readback = readVersionArtifact(growthDataDir, row.skill_id, row.skill_version);
  if (readback.sha256 !== row.artifact_sha256) {
    removeVersionDir(growthDataDir, row.skill_id, row.skill_version);
    fail('ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT', '制品落盘后读回摘要与记录不符，已回滚目录');
  }
  const { installs } = readStoreStrict(growthDataDir);
  const idx = installs.findIndex((r) => r.skill_id === row.skill_id);
  if (idx >= 0) installs[idx] = row;
  else installs.push(row);
  writeStore(growthDataDir, installs);
  return { record: row, artifact_dir: versionDir(growthDataDir, row.skill_id, row.skill_version) };
}

/**
 * 回滚到更早版本：目标目录必须存在且字节摘要等于它自己 meta 里的声明。
 *
 * 关键：回滚**必须把字节身份一起带回来**。只改 `skill_version` 会让记录自称 v1
 * 却携带 v2 的 `artifact_sha256`，启动恢复立刻判 `ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT`。
 * 因此这里从目标版本的 `artifact.meta.json` 读真实来源/摘要/体积/评测裁决，一并写回。
 */
function rollbackTo(growthDataDir, input) {
  assertDir(growthDataDir);
  const row = findInstall(growthDataDir, input.skill_id);
  if (!row) fail('ERR_EXTERNAL_SKILL_NOT_INSTALLED', '外部 Skill 记录不存在：' + input.skill_id);
  const target = Number(input.target_version);
  const available = listVersionDirs(growthDataDir, input.skill_id);
  if (!available.includes(target)) {
    fail(
      'ERR_EXTERNAL_SKILL_ROLLBACK_TARGET_MISSING',
      '回滚目标版本目录不存在：v' + target + '（已落盘版本：' + (available.join(', ') || '无') + '）',
    );
  }
  const art = readVersionArtifact(growthDataDir, input.skill_id, target);
  const meta = art.meta;
  let next;
  try {
    next = K.applyExternalSkillRolledBack(row, {
      target_version: target,
      now: input.now,
      target: {
        source_record: meta.source_record,
        artifact_sha256: meta.artifact_sha256,
        artifact_bytes: meta.artifact_bytes,
        artifact_token_count: meta.artifact_token_count,
        eval_report_id: meta.eval_report_id ?? null,
        eval_verdict: meta.eval_verdict ?? null,
      },
    });
  } catch (err) {
    mapKernelError(err);
  }
  persistInstall(growthDataDir, next);
  return next;
}

/** 停用：能力目录立即剔除，新增运行与旧预览启动被既有判据拒。 */
function disableInstall(growthDataDir, input) {
  const row = findInstall(growthDataDir, input.skill_id);
  if (!row) fail('ERR_EXTERNAL_SKILL_NOT_INSTALLED', '外部 Skill 记录不存在：' + input.skill_id);
  let next;
  try {
    next = K.applyExternalSkillDisabled(row, { now: input.now, reason: input.reason });
  } catch (err) {
    mapKernelError(err);
  }
  persistInstall(growthDataDir, next);
  return next;
}

/** 重新启用（版本不变）。 */
function enableInstall(growthDataDir, input) {
  const row = findInstall(growthDataDir, input.skill_id);
  if (!row) fail('ERR_EXTERNAL_SKILL_NOT_INSTALLED', '外部 Skill 记录不存在：' + input.skill_id);
  let next;
  try {
    next = K.applyExternalSkillEnabled(row, { now: input.now });
  } catch (err) {
    mapKernelError(err);
  }
  persistInstall(growthDataDir, next);
  return next;
}

/**
 * 卸载：删**全部**版本目录 + 记录行。
 * 活动运行引用由调用方（main.cjs）先行判定并给 `ERR_EXTERNAL_SKILL_IN_USE`。
 */
function uninstall(growthDataDir, input) {
  const row = findInstall(growthDataDir, input.skill_id);
  if (!row) fail('ERR_EXTERNAL_SKILL_NOT_INSTALLED', '外部 Skill 记录不存在：' + input.skill_id);
  let next;
  try {
    next = K.applyExternalSkillRemoved(row, { now: input.now, reason: input.reason });
  } catch (err) {
    mapKernelError(err);
  }
  for (const version of listVersionDirs(growthDataDir, input.skill_id)) {
    removeVersionDir(growthDataDir, input.skill_id, version);
  }
  const { installs } = readStoreStrict(growthDataDir);
  const remaining = installs.filter((r) => r.skill_id !== input.skill_id);
  writeStore(growthDataDir, remaining);
  return next;
}

/* --------------------------- 启动恢复 --------------------------- */

/**
 * 启动恢复（契约 §6 中断恢复 / §12）。
 *
 * - 有记录、`installed|disabled`，但当前版本目录/meta/字节摘要对不上 → 记录标 `corrupt`
 *   （`corrupt_reason` 写明原因），并从能力目录剔除（`isExternalSkillUsable` 返 false）。
 * - 有目录、无对应记录（或版本号不在记录允许的回滚范围内）→ 删目录，计入
 *   `orphan_removed`（`ERR_EXTERNAL_SKILL_ORPHAN_ARTIFACT` 进启动报告）。
 *
 * 只读一遍、只写一次记录文件；没有任何变化时不写盘。
 */
function recoverStore(growthDataDir, options = {}) {
  assertDir(growthDataDir);
  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const { present, installs } = readStoreStrict(growthDataDir);
  const report = { present, corrupted: [], orphan_removed: [], verified: [], changed: false };
  if (!present && !fs.existsSync(skillsRoot(growthDataDir))) return report;

  // 1. 记录侧：usable 行的当前版本必须字节完整
  let dirty = false;
  const nextInstalls = installs.map((row) => {
    if (row.phase !== 'installed' && row.phase !== 'disabled') return row;
    let ok = true;
    let reason = '';
    try {
      const art = readVersionArtifact(growthDataDir, row.skill_id, row.skill_version);
      if (art.sha256 !== row.artifact_sha256) {
        ok = false;
        reason = '当前版本字节摘要与记录不符';
      }
    } catch (err) {
      ok = false;
      reason = '当前版本制品不可读：' + (err && err.code ? err.code : 'unknown');
    }
    if (ok) {
      report.verified.push({ skill_id: row.skill_id, skill_version: row.skill_version });
      return row;
    }
    if (row.corrupt_reason) return row; // 已标过，不重复写
    dirty = true;
    report.corrupted.push({ skill_id: row.skill_id, skill_version: row.skill_version, reason });
    try {
      return K.applyExternalSkillCorrupted(row, { reason, now: nowIso });
    } catch {
      return row;
    }
  });

  // 2. 目录侧：没有记录认领的版本目录一律删
  const claimed = new Set();
  for (const row of nextInstalls) {
    if (row.phase === 'removed') continue;
    claimed.add(row.skill_id + '@' + row.skill_version);
  }
  for (const entry of listAllVersionDirs(growthDataDir)) {
    const key = entry.skill_id + '@' + entry.skill_version;
    if (claimed.has(key)) continue;
    const row = nextInstalls.find((r) => r.skill_id === entry.skill_id);
    // 同一 skill 的更早版本目录是合法的回滚目标——只有「记录里根本没这个 skill」才删
    if (row && row.phase !== 'removed') continue;
    removeVersionDir(growthDataDir, entry.skill_id, entry.skill_version);
    report.orphan_removed.push(entry);
    dirty = true;
  }

  if (dirty) {
    report.changed = true;
    writeStore(growthDataDir, nextInstalls);
  }
  return report;
}

module.exports = {
  EXTERNAL_SKILLS_FILE,
  EXTERNAL_SKILLS_DIR,
  ARTIFACT_FILE,
  LICENSE_FILE,
  META_FILE,
  APPROVAL_TTL_MS,
  MAX_DIR_DEPTH,
  storePath,
  skillsRoot,
  skillRoot,
  versionDir,
  readStoreStrict,
  validateEnvelope,
  writeStore,
  listInstalls,
  findInstall,
  listUsableInstalls,
  persistInstall,
  writeVersionDir,
  readVersionMeta,
  readVersionArtifact,
  removeVersionDir,
  listVersionDirs,
  listAllVersionDirs,
  issueApproval,
  consumeApproval,
  discardApproval,
  approvalCount,
  resetApprovals,
  commitInstall,
  rollbackTo,
  disableInstall,
  enableInstall,
  uninstall,
  recoverStore,
  sha256Hex,
};
