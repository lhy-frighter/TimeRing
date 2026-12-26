/**
 * P11（2B）：外部 Skill 接入——安装记录与状态的纯状态机 / Schema。
 *
 * 契约：docs/EXTERNAL-SKILL-CONTRACT.md（v1）。
 * - 外部 Skill 的安装记录是**配置**，不是用户产出的事实：不进 kernel 十二类正式对象，
 *   不进领域事件账本，不参与对象擦除归属；独立文件 `growth-data/external-skills.json`。
 * - 制品按版本独立目录保存（`growth-data/external-skills/<skill_id>/<skill_version>/`），
 *   **旧版本不删**——回滚只能指向仍然完整存在的旧版本。
 * - 上游只决定「哪些词该被剔除」；宿主实现确定性规则。制品格式只允许 `string[]`。
 * - 本模块只做纯构造 / 校验 / 转换，不做任何 IO；时间、ID、字节摘要由主进程（可信侧）注入。
 */
import { z } from 'zod';

const isoSchema = z.string().datetime();
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const skillIdSchema = z.string().trim().min(1).max(120);
const commitShaSchema = z.string().regex(/^[0-9a-f]{40}$/);

/* ------------------------------- 常量 ------------------------------- */

/** 安装记录相位。 */
export const EXTERNAL_SKILL_PHASES = [
  'available',
  'fetched',
  'eval_passed',
  'eval_failed',
  'installed',
  'disabled',
  'removed',
] as const;
export type ExternalSkillPhase = (typeof EXTERNAL_SKILL_PHASES)[number];

/**
 * 合法相位迁移。
 * - `installed` 自环表示版本推进（skill_version + 1，旧版本目录保留）。
 * - `removed` 是终态：制品目录与记录条目一并删除，不再有任何迁移。
 */
export const EXTERNAL_SKILL_TRANSITIONS: Record<ExternalSkillPhase, readonly ExternalSkillPhase[]> = {
  available: ['fetched', 'removed'],
  fetched: ['eval_passed', 'eval_failed', 'available', 'removed'],
  eval_passed: ['installed', 'available', 'removed'],
  eval_failed: ['available', 'removed'],
  installed: ['installed', 'disabled', 'removed'],
  disabled: ['installed', 'removed'],
  removed: [],
};

/** 变更意图（写进记录内 change_log）。 */
export const EXTERNAL_SKILL_INTENTS = [
  'fetch',
  'evaluate',
  'approve',
  'install',
  'update',
  'disable',
  'enable',
  'rollback',
  'uninstall',
  'recover',
] as const;
export type ExternalSkillIntent = (typeof EXTERNAL_SKILL_INTENTS)[number];

/** 体积上限：单文件 256 KiB、单版本合计 1 MiB、文件数 4。 */
export const EXTERNAL_SKILL_MAX_FILES = 4;
export const EXTERNAL_SKILL_MAX_FILE_BYTES = 256 * 1024;
export const EXTERNAL_SKILL_MAX_TOTAL_BYTES = 1024 * 1024;

/** 制品项长度上限（一个「词」最多 64 字符）。 */
export const EXTERNAL_SKILL_MAX_TOKEN_LENGTH = 64;

/** 记录条数上限（技能 50、历史安装 200）。 */
export const EXTERNAL_SKILL_MAX_SKILLS = 50;
export const EXTERNAL_SKILL_MAX_INSTALLS = 200;

/** 记录内 change_log 上限。 */
export const EXTERNAL_SKILL_CHANGE_LOG_MAX = 100;

/** 稳定码。 */
export const EXTERNAL_SKILL_ERROR_CODES = [
  'ERR_EXTERNAL_FETCH_ENDPOINT_DENIED',
  'ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED',
  'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
  'ERR_EXTERNAL_FETCH_LICENSE_MISSING',
  'ERR_EXTERNAL_FETCH_TIMEOUT',
  'ERR_EXTERNAL_FETCH_TOO_LARGE',
  'ERR_EXTERNAL_ARTIFACT_FORMAT',
  'ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH',
  'ERR_EXTERNAL_SKILL_PHASE',
  'ERR_EXTERNAL_SKILL_NOT_ELIGIBLE',
  'ERR_EXTERNAL_SKILL_APPROVAL_REQUIRED',
  'ERR_EXTERNAL_SKILL_APPROVAL_CONSUMED',
  'ERR_EXTERNAL_SKILL_APPROVAL_MISMATCH',
  'ERR_EXTERNAL_SKILL_ARTIFACT_DRIFT',
  'ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT',
  'ERR_EXTERNAL_SKILL_VERSION_CONFLICT',
  'ERR_EXTERNAL_SKILL_ROLLBACK_TARGET_MISSING',
  'ERR_EXTERNAL_SKILL_IN_USE',
  'ERR_EXTERNAL_SKILL_ORPHAN_ARTIFACT',
] as const;
export type ExternalSkillErrorCode = (typeof EXTERNAL_SKILL_ERROR_CODES)[number];

/* ------------------------------- 错误 ------------------------------- */

export class ExternalSkillError extends Error {
  code: ExternalSkillErrorCode | string;
  constructor(code: ExternalSkillErrorCode | string, message: string) {
    super(message);
    this.name = 'ExternalSkillError';
    this.code = code;
  }
}

function fail(code: ExternalSkillErrorCode, message: string): never {
  throw new ExternalSkillError(code, message);
}

/* ------------------------------- Schema ------------------------------- */

/** 单个来源文件的取回证据。 */
export const ExternalSkillSourceFileSchema = z
  .object({
    path: z.string().trim().min(1).max(200),
    bytes: z.number().int().min(0).max(EXTERNAL_SKILL_MAX_FILE_BYTES),
    sha256: sha256Schema,
  })
  .strict();
export type ExternalSkillSourceFile = z.infer<typeof ExternalSkillSourceFileSchema>;

/** 来源记录：固定提交、明确文件、字节摘要、许可、访问日期。 */
export const ExternalSkillSourceRecordSchema = z
  .object({
    repo: z.string().trim().min(1).max(200),
    canonical_repository_url: z.string().trim().url().max(500),
    commit_sha: commitShaSchema,
    file_paths: z.array(z.string().trim().min(1).max(200)).min(1).max(EXTERNAL_SKILL_MAX_FILES),
    file_digests: z.array(ExternalSkillSourceFileSchema).min(1).max(EXTERNAL_SKILL_MAX_FILES),
    license: z.string().trim().min(1).max(80),
    /**
     * 许可名来自这份字节的正文识别；用户手填的那个只是「声明」，单独放。
     * 两者分开的理由：批准页展示的必须是取回物的属性，而不是用户自述。
     */
    license_path: z.string().trim().min(1).max(200).nullable().default(null),
    license_declared: z.string().trim().min(1).max(80).nullable().default(null),
    license_sha256: sha256Schema,
    accessed_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    fetched_from_feed_at: isoSchema.nullable(),
  })
  .strict();
export type ExternalSkillSourceRecord = z.infer<typeof ExternalSkillSourceRecordSchema>;

/** 记录内审计条目。 */
export const ExternalSkillChangeLogEntrySchema = z
  .object({
    seq: z.number().int().min(1),
    at: isoSchema,
    actor: z.enum(['user', 'system']),
    intent: z.enum(EXTERNAL_SKILL_INTENTS),
    fields: z.array(z.string().trim().min(1).max(64)).max(32),
    detail: z.string().max(500),
  })
  .strict();
export type ExternalSkillChangeLogEntry = z.infer<typeof ExternalSkillChangeLogEntrySchema>;

/** 安装记录。 */
export const ExternalSkillInstallSchema = z
  .object({
    skill_id: skillIdSchema,
    skill_version: z.number().int().min(1).max(9999),
    source_record: ExternalSkillSourceRecordSchema,
    artifact_sha256: sha256Schema,
    artifact_bytes: z.number().int().min(0).max(EXTERNAL_SKILL_MAX_FILE_BYTES),
    artifact_token_count: z.number().int().min(0).max(100000),
    eval_report_id: z.string().regex(/^ser-[0-9a-f]{32}$/).nullable(),
    eval_verdict: z.enum([
      'eligible_for_candidate_review',
      'needs_improvement',
      'rejected_overfit',
      'rejected_hard_gate',
    ]).nullable(),
    phase: z.enum(EXTERNAL_SKILL_PHASES),
    approved_at: isoSchema.nullable(),
    approved_by: z.enum(['user', 'system']).nullable(),
    installed_at: isoSchema.nullable(),
    disabled_at: isoSchema.nullable(),
    previous_version: z.number().int().min(1).max(9999).nullable(),
    rollback_to_version: z.number().int().min(1).max(9999).nullable(),
    corrupt_reason: z.string().max(300).nullable(),
    change_log: z.array(ExternalSkillChangeLogEntrySchema).max(EXTERNAL_SKILL_CHANGE_LOG_MAX),
  })
  .strict();
export type ExternalSkillInstall = z.infer<typeof ExternalSkillInstallSchema>;

/** 存储信封：唯一合法顶层形状。 */
export const ExternalSkillStoreFileEnvelopeSchema = z
  .object({
    schema_version: z.literal(1),
    installs: z.array(ExternalSkillInstallSchema).max(EXTERNAL_SKILL_MAX_INSTALLS),
  })
  .strict();
export type ExternalSkillStoreFileEnvelope = z.infer<typeof ExternalSkillStoreFileEnvelopeSchema>;

/* --------------------------- 制品格式校验 --------------------------- */

/**
 * 解析并校验制品字节为 `string[]`。
 * - 只接受 JSON 字符串数组；每项 1..64 字符；不得有重复项（重复即拒，不静默去重）。
 * - 字节数超过单文件上限 → `ERR_EXTERNAL_FETCH_TOO_LARGE`。
 * - 其它一律 `ERR_EXTERNAL_ARTIFACT_FORMAT`。
 */
export function parseExternalSkillArtifact(bytes: Buffer | Uint8Array): string[] {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.byteLength > EXTERNAL_SKILL_MAX_FILE_BYTES) {
    fail('ERR_EXTERNAL_FETCH_TOO_LARGE', '制品超过单文件体积上限');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    fail('ERR_EXTERNAL_ARTIFACT_FORMAT', '制品不是合法 JSON');
  }
  if (!Array.isArray(parsed)) fail('ERR_EXTERNAL_ARTIFACT_FORMAT', '制品必须是 JSON 字符串数组');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string') fail('ERR_EXTERNAL_ARTIFACT_FORMAT', '制品数组含非字符串项');
    const token = item.trim();
    if (token.length === 0) fail('ERR_EXTERNAL_ARTIFACT_FORMAT', '制品数组含空字符串项');
    if (token.length > EXTERNAL_SKILL_MAX_TOKEN_LENGTH) {
      fail('ERR_EXTERNAL_ARTIFACT_FORMAT', `制品项超过 ${EXTERNAL_SKILL_MAX_TOKEN_LENGTH} 字符`);
    }
    if (seen.has(token)) fail('ERR_EXTERNAL_ARTIFACT_FORMAT', '制品数组含重复项');
    seen.add(token);
    out.push(token);
  }
  if (out.length === 0) fail('ERR_EXTERNAL_ARTIFACT_FORMAT', '制品数组为空');
  return out;
}

/** 制品形态：`json`（字符串数组）/ `text`（每行一词）。 */
export const EXTERNAL_SKILL_ARTIFACT_FORMATS = ['json', 'text'] as const;
export type ExternalSkillArtifactFormat = (typeof EXTERNAL_SKILL_ARTIFACT_FORMATS)[number];

/** 按仓内路径后缀推断形态；未知后缀返回 null，由调用方决定是否拒。 */
export function inferExternalSkillArtifactFormat(filePath: string): ExternalSkillArtifactFormat | null {
  const name = String(filePath || '').trim().toLowerCase();
  if (name.endsWith('.json')) return 'json';
  if (name.endsWith('.txt')) return 'text';
  return null;
}

/**
 * 解析「每行一词」的纯文本制品（P11 自助装配新增形态）。
 *
 * 为什么不复用 JSON 解析：上游社区词表大量以 `.txt` 每行一词发布（本片验收样本
 * `raw/fixes-zh.txt` 就是这种），把它们一律判成「不是合法 JSON」等于把真实存在的
 * 制品形态挡在门外——那是格式歧视，不是安全检查。
 *
 * 与 JSON 形态的**唯一**语义差别，也是必须写清的一条：
 * - JSON 是**人写的制品**，出现重复项说明作者意图不明，重复即拒；
 * - 文本词表是**多来源合并的产物**，重复项是合并的自然结果（本片样本 809 行里
 *   有 15 处重复），因此这里**按首次出现顺序去重**并接受。去重是确定的、可复算的，
 *   不改变「哪些词会被剔除」这件事。
 *
 * 其余校验与 JSON 形态完全一致：逐项 trim、空行跳过、单行 ≤64 字符、至少一项。
 */
export function parseExternalSkillTextArtifact(bytes: Buffer | Uint8Array): string[] {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.byteLength > EXTERNAL_SKILL_MAX_FILE_BYTES) {
    fail('ERR_EXTERNAL_FETCH_TOO_LARGE', '制品超过单文件体积上限');
  }
  const text = buf.toString('utf8');
  if (text.includes('\u0000')) fail('ERR_EXTERNAL_ARTIFACT_FORMAT', '文本制品含二进制内容');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const token = rawLine.trim();
    if (token.length === 0) continue;
    if (token.length > EXTERNAL_SKILL_MAX_TOKEN_LENGTH) {
      fail('ERR_EXTERNAL_ARTIFACT_FORMAT', `制品行超过 ${EXTERNAL_SKILL_MAX_TOKEN_LENGTH} 字符`);
    }
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  if (out.length === 0) fail('ERR_EXTERNAL_ARTIFACT_FORMAT', '文本制品没有任何词条');
  return out;
}

/**
 * 按形态解析制品。`format` 缺省时按内容猜：首个非空白字符是 `[` 视为 JSON，否则文本。
 *
 * 猜形态只在**自助装配**里用（用户只给了仓内路径，没有声明形态）；固定样本仍然
 * 走显式形态，避免「同一份字节因为猜法不同被当成两种制品」。
 */
export function parseExternalSkillArtifactAny(
  bytes: Buffer | Uint8Array,
  format?: ExternalSkillArtifactFormat | null,
): string[] {
  if (format === 'json') return parseExternalSkillArtifact(bytes);
  if (format === 'text') return parseExternalSkillTextArtifact(bytes);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.byteLength > EXTERNAL_SKILL_MAX_FILE_BYTES) {
    fail('ERR_EXTERNAL_FETCH_TOO_LARGE', '制品超过单文件体积上限');
  }
  const head = buf.toString('utf8').trimStart();
  if (head.startsWith('[')) return parseExternalSkillArtifact(bytes);
  return parseExternalSkillTextArtifact(bytes);
}

/* ----------------------------- 纯状态机 ----------------------------- */

function assertTransition(from: ExternalSkillPhase, to: ExternalSkillPhase): void {
  const allowed = EXTERNAL_SKILL_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    fail('ERR_EXTERNAL_SKILL_PHASE', `不允许的状态迁移：${from} → ${to}`);
  }
}

function nextChangeLog(
  log: ExternalSkillChangeLogEntry[],
  entry: Omit<ExternalSkillChangeLogEntry, 'seq'>,
): ExternalSkillChangeLogEntry[] {
  const seq = log.length === 0 ? 1 : log[log.length - 1].seq + 1;
  const next = [...log, { ...entry, seq }];
  // 超出上限时保留尾部（最新的），保证记录仍可读。
  return next.length > EXTERNAL_SKILL_CHANGE_LOG_MAX
    ? next.slice(next.length - EXTERNAL_SKILL_CHANGE_LOG_MAX)
    : next;
}

/** 新建一条 `available` 记录（尚无字节）。 */
export function buildExternalSkillRecord(input: {
  skill_id: string;
  now: string;
}): ExternalSkillInstall {
  const record: ExternalSkillInstall = {
    skill_id: input.skill_id,
    skill_version: 1,
    // 未取回前的占位来源：字段形状必须合法（strict Schema 不接受空串），
    // 但用 `unfetched` / 全 0 摘要明确表示「尚无真实来源」——phase 仍是 available，
    // 任何读取方都必须先过 phase 判据才能使用这些字段。
    source_record: {
      repo: 'unfetched',
      canonical_repository_url: 'https://example.invalid/unfetched',
      commit_sha: '0'.repeat(40),
      file_paths: ['unfetched'],
      file_digests: [{ path: 'unfetched', bytes: 0, sha256: '0'.repeat(64) }],
      license: 'UNSPECIFIED',
      license_path: null,
      license_declared: null,
      license_sha256: '0'.repeat(64),
      accessed_on: '1970-01-01',
      fetched_from_feed_at: null,
    },
    artifact_sha256: '0'.repeat(64),
    artifact_bytes: 0,
    artifact_token_count: 0,
    eval_report_id: null,
    eval_verdict: null,
    phase: 'available',
    approved_at: null,
    approved_by: null,
    installed_at: null,
    disabled_at: null,
    previous_version: null,
    rollback_to_version: null,
    corrupt_reason: null,
    change_log: [],
  };
  return ExternalSkillInstallSchema.parse(record);
}

/** 取回成功：`available → fetched`，写入来源记录与制品摘要。 */
export function applyExternalSkillFetched(
  record: ExternalSkillInstall,
  input: {
    source_record: ExternalSkillSourceRecord;
    artifact_sha256: string;
    artifact_bytes: number;
    artifact_token_count: number;
    now: string;
    actor?: 'user' | 'system';
  },
): ExternalSkillInstall {
  assertTransition(record.phase, 'fetched');
  const next: ExternalSkillInstall = {
    ...record,
    phase: 'fetched',
    source_record: ExternalSkillSourceRecordSchema.parse(input.source_record),
    artifact_sha256: input.artifact_sha256,
    artifact_bytes: input.artifact_bytes,
    artifact_token_count: input.artifact_token_count,
    eval_report_id: null,
    eval_verdict: null,
    change_log: nextChangeLog(record.change_log, {
      at: input.now,
      actor: input.actor ?? 'user',
      intent: 'fetch',
      fields: ['source_record', 'artifact_sha256', 'artifact_bytes', 'artifact_token_count'],
      detail: `${input.source_record.commit_sha.slice(0, 12)} · ${input.artifact_bytes} B`,
    }),
  };
  return ExternalSkillInstallSchema.parse(next);
}

/** 评测完成：`fetched → eval_passed | eval_failed`。 */
export function applyExternalSkillEvaluated(
  record: ExternalSkillInstall,
  input: {
    eval_report_id: string;
    verdict: ExternalSkillInstall['eval_verdict'];
    now: string;
    actor?: 'user' | 'system';
  },
): ExternalSkillInstall {
  if (input.verdict === null) fail('ERR_EXTERNAL_SKILL_PHASE', '评测裁决缺失');
  const eligible = input.verdict === 'eligible_for_candidate_review';
  const target: ExternalSkillPhase = eligible ? 'eval_passed' : 'eval_failed';
  assertTransition(record.phase, target);
  const next: ExternalSkillInstall = {
    ...record,
    phase: target,
    eval_report_id: input.eval_report_id,
    eval_verdict: input.verdict,
    change_log: nextChangeLog(record.change_log, {
      at: input.now,
      actor: input.actor ?? 'system',
      intent: 'evaluate',
      fields: ['eval_report_id', 'eval_verdict'],
      detail: `${input.verdict} · ${input.eval_report_id}`,
    }),
  };
  return ExternalSkillInstallSchema.parse(next);
}

/**
 * 安装 / 更新：`eval_passed → installed`，或 `installed → installed`（版本推进）。
 *
 * 两条路径共用这一个函数，差别只在**候选从哪来**：
 * - 首次安装：记录自己走过 `fetched → eval_passed`，`eval_verdict` 就在记录上，
 *   不传 `candidate`。
 * - 版本更新：已安装行保持在 `installed`（契约 §6 的 `installed → installed`），
 *   新版本的取回/评测发生在**候选**上（`available → fetched → eval_passed`），
 *   批准通过后用 `candidate` 把新来源、新字节摘要、新评测裁决一并带进来。
 *
 * 无论哪条路径，安装前都必须看到 `eligible_for_candidate_review`，否则
 * `ERR_EXTERNAL_SKILL_NOT_ELIGIBLE`——不存在「跳过评测装上去」的口子。
 */
export function applyExternalSkillInstalled(
  record: ExternalSkillInstall,
  input: {
    approved_at: string;
    approved_by?: 'user' | 'system';
    now: string;
    next_version?: number;
    actor?: 'user' | 'system';
    candidate?: {
      source_record: ExternalSkillSourceRecord;
      artifact_sha256: string;
      artifact_bytes: number;
      artifact_token_count: number;
      eval_report_id: string;
      eval_verdict: NonNullable<ExternalSkillInstall['eval_verdict']>;
    };
  },
): ExternalSkillInstall {
  const verdict = input.candidate ? input.candidate.eval_verdict : record.eval_verdict;
  if (verdict !== 'eligible_for_candidate_review') {
    fail('ERR_EXTERNAL_SKILL_NOT_ELIGIBLE', '评测裁决不允许安装');
  }
  assertTransition(record.phase, 'installed');
  const isUpdate = record.phase === 'installed';
  const targetVersion = input.next_version ?? (isUpdate ? record.skill_version + 1 : 1);
  if (isUpdate && targetVersion <= record.skill_version) {
    fail('ERR_EXTERNAL_SKILL_VERSION_CONFLICT', '版本推进必须严格递增');
  }
  if (!isUpdate && input.next_version !== undefined && targetVersion < 1) {
    fail('ERR_EXTERNAL_SKILL_VERSION_CONFLICT', '首个版本号必须 ≥ 1');
  }
  const next: ExternalSkillInstall = {
    ...record,
    phase: 'installed',
    skill_version: targetVersion,
    source_record: input.candidate
      ? ExternalSkillSourceRecordSchema.parse(input.candidate.source_record)
      : record.source_record,
    artifact_sha256: input.candidate ? input.candidate.artifact_sha256 : record.artifact_sha256,
    artifact_bytes: input.candidate ? input.candidate.artifact_bytes : record.artifact_bytes,
    artifact_token_count: input.candidate
      ? input.candidate.artifact_token_count
      : record.artifact_token_count,
    eval_report_id: input.candidate ? input.candidate.eval_report_id : record.eval_report_id,
    eval_verdict: verdict,
    approved_at: input.approved_at,
    approved_by: input.approved_by ?? 'user',
    installed_at: input.now,
    disabled_at: null,
    previous_version: isUpdate ? record.skill_version : record.previous_version,
    rollback_to_version: null,
    corrupt_reason: null,
    change_log: nextChangeLog(record.change_log, {
      at: input.now,
      actor: input.actor ?? 'user',
      intent: isUpdate ? 'update' : 'install',
      fields: ['phase', 'skill_version', 'approved_at', 'installed_at'],
      detail: `v${targetVersion}${isUpdate ? `（原 v${record.skill_version}）` : ''}`,
    }),
  };
  return ExternalSkillInstallSchema.parse(next);
}

/** 停用：`installed → disabled`。 */
export function applyExternalSkillDisabled(
  record: ExternalSkillInstall,
  input: { now: string; actor?: 'user' | 'system'; reason?: string },
): ExternalSkillInstall {
  assertTransition(record.phase, 'disabled');
  const next: ExternalSkillInstall = {
    ...record,
    phase: 'disabled',
    disabled_at: input.now,
    change_log: nextChangeLog(record.change_log, {
      at: input.now,
      actor: input.actor ?? 'user',
      intent: 'disable',
      fields: ['phase', 'disabled_at'],
      detail: input.reason ?? '停用后新增运行与旧预览启动一律被拒',
    }),
  };
  return ExternalSkillInstallSchema.parse(next);
}

/** 重新启用：`disabled → installed`（版本不变）。 */
export function applyExternalSkillEnabled(
  record: ExternalSkillInstall,
  input: { now: string; actor?: 'user' | 'system' },
): ExternalSkillInstall {
  assertTransition(record.phase, 'installed');
  const next: ExternalSkillInstall = {
    ...record,
    phase: 'installed',
    disabled_at: null,
    change_log: nextChangeLog(record.change_log, {
      at: input.now,
      actor: input.actor ?? 'user',
      intent: 'enable',
      fields: ['phase', 'disabled_at'],
      detail: `重新启用 v${record.skill_version}`,
    }),
  };
  return ExternalSkillInstallSchema.parse(next);
}

/**
 * 回滚：`installed | disabled → installed`，版本退回目标值。
 *
 * 目标版本必须严格小于当前版本。**字节身份必须随版本一起回退**——只改
 * `skill_version` 而把新版的 `artifact_sha256` 留在记录上，会让记录自称 v1 却携带
 * v2 的摘要，启动恢复立刻判为 `ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT`。因此回滚同样
 * 走 `target` 载荷（与安装的 `candidate` 同形），由主进程从目标版本目录自己的 meta
 * 读出真实字节身份再传进来；不传则该行保持原摘要，只由调用方在字节确实未变时使用。
 */
export function applyExternalSkillRolledBack(
  record: ExternalSkillInstall,
  input: {
    target_version: number;
    now: string;
    actor?: 'user' | 'system';
    target?: {
      source_record: ExternalSkillSourceRecord;
      artifact_sha256: string;
      artifact_bytes: number;
      artifact_token_count: number;
      eval_report_id: string | null;
      eval_verdict: ExternalSkillInstall['eval_verdict'];
    };
  },
): ExternalSkillInstall {
  assertTransition(record.phase, 'installed');
  if (input.target_version >= record.skill_version || input.target_version < 1) {
    fail('ERR_EXTERNAL_SKILL_ROLLBACK_TARGET_MISSING', '回滚目标版本必须是更早的版本');
  }
  const next: ExternalSkillInstall = {
    ...record,
    phase: 'installed',
    skill_version: input.target_version,
    source_record: input.target
      ? ExternalSkillSourceRecordSchema.parse(input.target.source_record)
      : record.source_record,
    artifact_sha256: input.target ? input.target.artifact_sha256 : record.artifact_sha256,
    artifact_bytes: input.target ? input.target.artifact_bytes : record.artifact_bytes,
    artifact_token_count: input.target ? input.target.artifact_token_count : record.artifact_token_count,
    eval_report_id: input.target ? input.target.eval_report_id : record.eval_report_id,
    eval_verdict: input.target ? input.target.eval_verdict : record.eval_verdict,
    previous_version: record.skill_version,
    rollback_to_version: input.target_version,
    disabled_at: null,
    corrupt_reason: null,
    change_log: nextChangeLog(record.change_log, {
      at: input.now,
      actor: input.actor ?? 'user',
      intent: 'rollback',
      fields: ['phase', 'skill_version', 'previous_version', 'rollback_to_version'],
      detail: `v${record.skill_version} → v${input.target_version}（回滚后必须重新预览）`,
    }),
  };
  return ExternalSkillInstallSchema.parse(next);
}

/** 卸载：任意非终态 → `removed`（制品目录由主进程删除）。 */
export function applyExternalSkillRemoved(
  record: ExternalSkillInstall,
  input: { now: string; actor?: 'user' | 'system'; reason?: string },
): ExternalSkillInstall {
  assertTransition(record.phase, 'removed');
  const next: ExternalSkillInstall = {
    ...record,
    phase: 'removed',
    change_log: nextChangeLog(record.change_log, {
      at: input.now,
      actor: input.actor ?? 'user',
      intent: 'uninstall',
      fields: ['phase'],
      detail: input.reason ?? '卸载并删除制品目录',
    }),
  };
  return ExternalSkillInstallSchema.parse(next);
}

/** 启动恢复把记录标为损坏（记录在、字节缺或哈希不符）。 */
export function applyExternalSkillCorrupted(
  record: ExternalSkillInstall,
  input: { reason: string; now: string },
): ExternalSkillInstall {
  const next: ExternalSkillInstall = {
    ...record,
    corrupt_reason: input.reason.slice(0, 300),
    change_log: nextChangeLog(record.change_log, {
      at: input.now,
      actor: 'system',
      intent: 'recover',
      fields: ['corrupt_reason'],
      detail: input.reason.slice(0, 200),
    }),
  };
  return ExternalSkillInstallSchema.parse(next);
}

/** 记录是否对运行可见（可用于能力目录 / 启动复核）。 */
export function isExternalSkillUsable(record: ExternalSkillInstall): boolean {
  return record.phase === 'installed' && record.corrupt_reason === null;
}

/** 制品目录相对路径（在 `growth-data/external-skills/` 之下）。 */
export function externalSkillArtifactRelativeDir(skillId: string, version: number): string {
  return `${skillId}/${version}`;
}
