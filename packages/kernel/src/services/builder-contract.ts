import { z } from 'zod';

/**
 * M6B-1 Builder 安全边界：供应商无关契约（开工卡 §3.2）。
 *
 * 硬约束：
 * - 本文件不得出现任何具体运行时或供应商的专属字段（实现方名称一律不进契约）；
 * - 所有 Schema 严格（strict）：多余字段一律拒绝；
 * - Receipt 绝不携带绝对路径、原始 stderr、环境变量、凭据或宿主用户名；
 * - 本片只证明「可审查 diff」，不存在 apply / commit / merge / push 入口。
 */

export const BUILDER_JOB_REQUEST_VERSION = 'gp-builder-job-v1';
export const BUILDER_PLAN_VERSION = 'gp-builder-plan-v1';
export const BUILDER_PATCH_REQUEST_VERSION = 'gp-builder-patch-v1';
export const BUILDER_TEST_RESULT_VERSION = 'gp-builder-test-v1';
export const BUILDER_DIFF_ARTIFACT_VERSION = 'gp-builder-diff-v1';
export const BUILDER_RECEIPT_VERSION = 'gp-builder-receipt-v1';
export const BUILDER_WORKER_PROTOCOL_VERSION = 'gp-builder-worker-v1';

/** 隔离实现种类（本片只实现「一次性复制」，worktree 只提供回滚与差异隔离，不是安全沙箱）。 */
export const BUILDER_ISOLATION_KINDS = ['disposable_copy'] as const;
export type BuilderIsolationKind = (typeof BUILDER_ISOLATION_KINDS)[number];

/** 审批状态：本片唯一合法值——只能等待用户审查。 */
export const BUILDER_APPROVAL_STATES = ['review_required'] as const;
export type BuilderApprovalState = (typeof BUILDER_APPROVAL_STATES)[number];

/** 受限工具白名单（开工卡 §5：本片只允许这四个）。 */
export const BUILDER_TOOL_NAMES = ['read_file', 'apply_patch', 'run_test_plan', 'inspect_diff'] as const;
export type BuilderToolName = (typeof BUILDER_TOOL_NAMES)[number];

/** 预登记测试计划（不接受 renderer/Worker 提交任意命令）。 */
export const BUILDER_TEST_PLAN_IDS = ['node_test_normalizer_v1'] as const;
export type BuilderTestPlanId = (typeof BUILDER_TEST_PLAN_IDS)[number];

/** 本地 fixture 标识（本片只认白名单 fixture，永不指向真实业务仓库）。 */
export const BUILDER_FIXTURE_IDS = ['m6b-normalizer'] as const;
export type BuilderFixtureId = (typeof BUILDER_FIXTURE_IDS)[number];

/** 任务标识（确定性 Builder 只认预登记任务）。 */
export const BUILDER_TASK_IDS = ['fix_normalize_whitespace'] as const;
export type BuilderTaskId = (typeof BUILDER_TASK_IDS)[number];

/** 运行终态。cleanup_pending = 清理未完成，绝不允许谎报完成。 */
export const BUILDER_RUN_STATUSES = ['completed', 'failed', 'cancelled', 'cleanup_pending'] as const;
export type BuilderRunStatus = (typeof BUILDER_RUN_STATUSES)[number];

/** 硬限额（开工卡 §5）。 */
export const BUILDER_MAX_CHANGED_FILES = 10;
export const BUILDER_MAX_PATCH_BYTES = 256 * 1024;
export const BUILDER_MAX_READ_FILE_BYTES = 64 * 1024;
export const BUILDER_TEST_TIMEOUT_MS = 30000;
export const BUILDER_MAX_STREAM_CHARS = 8192;
export const BUILDER_MAX_DIFF_CHARS = 64 * 1024;
export const BUILDER_MAX_ALLOWED_PATHS = 32;
export const BUILDER_MAX_PLAN_STEPS = 24;
/** 作业有效期上限（issued_at → expires_at 的最大跨度；防止「永久有效」作业被重放）。 */
export const BUILDER_MAX_JOB_TTL_MS = 30 * 60 * 1000;

/** 稳定错误码（fail-closed；对外只暴露这些码，不泄露绝对路径与原始异常）。 */
export const BUILDER_ERROR_CODES = [
  'ERR_BUILDER_JOB_INVALID',
  'ERR_BUILDER_PORT_INVALID',
  'ERR_BUILDER_ISOLATION_FAILED',
  'ERR_BUILDER_BASELINE_DRIFT',
  'ERR_BUILDER_PATH_ESCAPE',
  'ERR_BUILDER_PATH_NOT_ALLOWED',
  'ERR_BUILDER_REPARSE_POINT',
  'ERR_BUILDER_CONTROL_DIR',
  'ERR_BUILDER_FILE_TOO_LARGE',
  'ERR_BUILDER_PATCH_TOO_LARGE',
  'ERR_BUILDER_TOO_MANY_FILES',
  'ERR_BUILDER_BINARY_PATCH',
  'ERR_BUILDER_PATCH_INVALID',
  'ERR_BUILDER_TOOL_UNKNOWN',
  'ERR_BUILDER_TOOL_DENIED',
  'ERR_BUILDER_TEST_PLAN_UNKNOWN',
  'ERR_BUILDER_TEST_TIMEOUT',
  'ERR_BUILDER_TEST_FAILED',
  'ERR_BUILDER_TEST_SPAWN_FAILED',
  'ERR_BUILDER_DIFF_UNAVAILABLE',
  'ERR_BUILDER_CANCELLED',
  'ERR_BUILDER_CLEANUP_FAILED',
  'ERR_BUILDER_JOB_EXPIRED',
  'ERR_BUILDER_PATCH_REPLAY',
  'ERR_BUILDER_TERMINATION_PENDING',
  'ERR_BUILDER_TEST_ASSET_TAMPERED',
  'ERR_BUILDER_PLAN_EMPTY',
  'ERR_BUILDER_RECEIPT_INVALID',
  'ERR_BUILDER_APPLY_AUTHORITY',
  // M6B-2 · 真实 Agent Builder Worker：票据 / Worker 生命周期 / 协议帧稳定码
  'ERR_BUILDER_TICKET_INVALID',
  'ERR_BUILDER_TICKET_EXPIRED',
  'ERR_BUILDER_TICKET_VOIDED',
  'ERR_BUILDER_TICKET_ALREADY_CONSUMED',
  'ERR_BUILDER_TICKET_REPLAY',
  'ERR_BUILDER_TICKET_RUN_MISMATCH',
  'ERR_BUILDER_TICKET_JOB_MISMATCH',
  'ERR_BUILDER_TICKET_BASELINE_MISMATCH',
  'ERR_BUILDER_TICKET_ENGINE_MISMATCH',
  'ERR_BUILDER_WORKER_ENGINE_DRIFT',
  'ERR_BUILDER_WORKER_SPAWN_FAILED',
  'ERR_BUILDER_WORKER_TIMEOUT',
  'ERR_BUILDER_WORKER_CRASHED',
  'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION',
  'ERR_BUILDER_WORKER_RESULT_INVALID',
  'ERR_BUILDER_WORKER_TERMINATION_PENDING',
  'ERR_BUILDER_PLAN_MISSING',
  'ERR_BUILDER_PATCH_MISSING',
  'ERR_BUILDER_FRAME_TOO_LARGE',
] as const;
export type BuilderErrorCode = (typeof BUILDER_ERROR_CODES)[number];

const uuidSchema = z.string().uuid();
const sha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const isoSchema = z.string().datetime();
const commitShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const runIdSchema = z.string().min(8).max(64).regex(/^[a-z0-9][a-z0-9-]*$/);

/**
 * 安全相对路径：posix 分隔、不含 `..` 段、不以 `/` 开头、无盘符、无 UNC、
 * 无控制字符、无 Windows 保留名、无尾部空格或点。
 */
export const SAFE_RELATIVE_PATH_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

/** 控制目录/文件：Builder 工具一律不得触碰（`.git` 只由宿主 Git 操作访问）。 */
export const BUILDER_CONTROL_PATH_PREFIXES = ['.git/', '.github/', '.husky/'] as const;
export const BUILDER_CONTROL_PATH_NAMES = [
  '.git',
  '.gitmodules',
  '.gitattributes',
  '.npmrc',
  '.yarnrc',
  '.pnpmfile.cjs',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
] as const;

/** 纯函数：判断相对路径是否安全（不触碰文件系统）。 */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 240) return false;
  if (!SAFE_RELATIVE_PATH_PATTERN.test(value)) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment.length === 0) return false;
    if (segment === '.' || segment === '..') return false;
    if (segment.endsWith(' ') || segment.endsWith('.')) return false;
    // Windows 保留名按「基名」判定：`con.mjs`、`com1.tar.gz` 同样是保留设备名。
    const baseName = segment.split('.')[0].toLowerCase();
    if (WINDOWS_RESERVED_NAMES.has(baseName)) return false;
    // 备用数据流（file.txt:stream）与长路径前缀
    if (segment.includes(':')) return false;
  }
  return true;
}

/** 纯函数：判断相对路径是否落在控制目录/控制文件内（任意层级均判定）。 */
export function isControlPath(value: string): boolean {
  const lower = value.toLowerCase();
  for (const prefix of BUILDER_CONTROL_PATH_PREFIXES) {
    if (lower === prefix.slice(0, -1) || lower.startsWith(prefix)) return true;
  }
  const controlNames = new Set(BUILDER_CONTROL_PATH_NAMES.map((name) => name.toLowerCase()));
  const controlDirs = new Set(BUILDER_CONTROL_PATH_PREFIXES.map((prefix) => prefix.slice(0, -1).toLowerCase()));
  for (const segment of lower.split('/')) {
    // 嵌套控制目录（`nested/.git/config`）与嵌套控制文件（`pkg/package-lock.json`）同样拒绝。
    if (controlDirs.has(segment)) return true;
    if (controlNames.has(segment)) return true;
  }
  return false;
}

const relativePathSchema = z
  .string()
  .refine((value) => isSafeRelativePath(value), { message: 'unsafe relative path' });

const allowedPathSchema = relativePathSchema.refine((value) => !isControlPath(value), {
  message: 'control path not allowed',
});

/** Builder 作业请求（宿主 → Builder；冻结后不可变）。 */
export const BuilderJobRequestSchema = z
  .object({
    version: z.literal(BUILDER_JOB_REQUEST_VERSION),
    run_id: runIdSchema,
    fixture_id: z.enum(BUILDER_FIXTURE_IDS),
    task_id: z.enum(BUILDER_TASK_IDS),
    /** 冻结基线 commit（宿主在交给 Builder 之前创建；Builder 自身不得 commit）。 */
    source_snapshot_commit: commitShaSchema,
    isolation_kind: z.enum(BUILDER_ISOLATION_KINDS),
    /** Builder 可读可改的相对路径白名单（无 `..`、无盘符、无控制目录）。 */
    allowed_paths: z.array(allowedPathSchema).min(1).max(BUILDER_MAX_ALLOWED_PATHS),
    test_plan_id: z.enum(BUILDER_TEST_PLAN_IDS),
    issued_at: isoSchema,
    expires_at: isoSchema,
  })
  .strict()
  .superRefine((job, ctx) => {
    // P0-4：有效期必须是可解析的 ISO 时间，且 issued_at < expires_at，跨度受限。
    const issuedMs = Date.parse(job.issued_at);
    const expiresMs = Date.parse(job.expires_at);
    if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'issued_at/expires_at must be valid ISO timestamps' });
      return;
    }
    if (issuedMs >= expiresMs) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'expires_at must be after issued_at' });
    }
    if (expiresMs - issuedMs > BUILDER_MAX_JOB_TTL_MS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'job ttl exceeds BUILDER_MAX_JOB_TTL_MS' });
    }
  });

export type BuilderJobRequest = z.infer<typeof BuilderJobRequestSchema>;

/** 修改计划（Builder → 宿主；必须非空）。 */
export const BuilderPlanStepSchema = z
  .object({
    step_id: z.string().min(1).max(40),
    kind: z.enum(['read', 'patch']),
    target_path: relativePathSchema,
    rationale: z.string().trim().min(1).max(300),
  })
  .strict();

export const BuilderPlanSchema = z
  .object({
    version: z.literal(BUILDER_PLAN_VERSION),
    run_id: runIdSchema,
    plan_id: uuidSchema,
    steps: z.array(BuilderPlanStepSchema).min(1).max(BUILDER_MAX_PLAN_STEPS),
    planned_files: z.array(relativePathSchema).min(1).max(BUILDER_MAX_CHANGED_FILES),
    created_at: isoSchema,
  })
  .strict();

export type BuilderPlan = z.infer<typeof BuilderPlanSchema>;
export type BuilderPlanStep = z.infer<typeof BuilderPlanStepSchema>;

/**
 * 结构化 patch 请求（不接受文本 diff、不接受二进制、不接受 Shell）。
 * 只支持两种操作：整文件写入 / 唯一子串替换。
 */
export const BuilderPatchOperationSchema = z
  .object({
    op: z.enum(['write_file', 'replace_text']),
    path: relativePathSchema,
    /** write_file：完整新内容。 */
    content: z.string().max(BUILDER_MAX_PATCH_BYTES).optional(),
    /** replace_text：必须唯一命中的原文片段。 */
    find: z.string().min(1).max(BUILDER_MAX_PATCH_BYTES).optional(),
    replace: z.string().max(BUILDER_MAX_PATCH_BYTES).optional(),
  })
  .strict();

export const BuilderPatchRequestSchema = z
  .object({
    version: z.literal(BUILDER_PATCH_REQUEST_VERSION),
    run_id: runIdSchema,
    patch_id: uuidSchema,
    operations: z.array(BuilderPatchOperationSchema).min(1).max(BUILDER_MAX_CHANGED_FILES),
    created_at: isoSchema,
  })
  .strict();

export type BuilderPatchRequest = z.infer<typeof BuilderPatchRequestSchema>;
export type BuilderPatchOperation = z.infer<typeof BuilderPatchOperationSchema>;

/** 测试结果（宿主实测；Builder 自报的测试结论一律不采信）。 */
export const BuilderTestResultSchema = z
  .object({
    version: z.literal(BUILDER_TEST_RESULT_VERSION),
    run_id: runIdSchema,
    test_plan_id: z.enum(BUILDER_TEST_PLAN_IDS),
    exit_code: z.number().int().nullable(),
    passed: z.boolean(),
    timed_out: z.boolean(),
    duration_ms: z.number().int().nonnegative(),
    /** 脱敏后摘录（绝对路径/用户名已替换，长度受限）。 */
    stdout_excerpt: z.string().max(BUILDER_MAX_STREAM_CHARS),
    stderr_excerpt: z.string().max(BUILDER_MAX_STREAM_CHARS),
  })
  .strict();

export type BuilderTestResult = z.infer<typeof BuilderTestResultSchema>;

/** 结构化 diff（宿主运行 Git 生成；含完整 diff 的 SHA-256）。 */
export const BuilderDiffFileSchema = z
  .object({
    path: relativePathSchema,
    added_lines: z.number().int().nonnegative(),
    removed_lines: z.number().int().nonnegative(),
  })
  .strict();

export const BuilderDiffArtifactSchema = z
  .object({
    version: z.literal(BUILDER_DIFF_ARTIFACT_VERSION),
    run_id: runIdSchema,
    base_commit: commitShaSchema,
    files: z.array(BuilderDiffFileSchema).min(1).max(BUILDER_MAX_CHANGED_FILES),
    added_lines_total: z.number().int().nonnegative(),
    removed_lines_total: z.number().int().nonnegative(),
    /** 供审查的截断 diff（受 BUILDER_MAX_DIFF_CHARS 限制）。 */
    diff_excerpt: z.string().min(1).max(BUILDER_MAX_DIFF_CHARS),
    diff_truncated: z.boolean(),
    /** 完整 diff 的 sha256（`sha256:<64hex>`）。 */
    diff_sha256: sha256Schema,
  })
  .strict();

export type BuilderDiffArtifact = z.infer<typeof BuilderDiffArtifactSchema>;

/**
 * Builder 回执（宿主实测生成）。
 *
 * 关键诚实性约束：
 * - applied / committed / merged / pushed 恒为 false（本片不存在这些入口）；
 * - approval_state 恒为 'review_required'；
 * - cleanup_verified 只能在真实检查隔离目录已消失后为 true；
 * - 不含绝对路径、原始 stderr、环境变量、凭据或宿主用户名。
 */
export const BuilderReceiptSchema = z
  .object({
    version: z.literal(BUILDER_RECEIPT_VERSION),
    run_id: runIdSchema,
    fixture_id: z.enum(BUILDER_FIXTURE_IDS),
    task_id: z.enum(BUILDER_TASK_IDS),
    status: z.enum(BUILDER_RUN_STATUSES),
    source_snapshot_commit: commitShaSchema,
    isolation_kind: z.enum(BUILDER_ISOLATION_KINDS),
    planned_files: z.array(relativePathSchema).max(BUILDER_MAX_CHANGED_FILES),
    changed_files: z.array(relativePathSchema).max(BUILDER_MAX_CHANGED_FILES),
    /** 结构化 diff 身份；无 diff 时为 null。 */
    diff_sha256: sha256Schema.nullable(),
    diff_added_lines: z.number().int().nonnegative(),
    diff_removed_lines: z.number().int().nonnegative(),
    test_plan_id: z.enum(BUILDER_TEST_PLAN_IDS),
    /** 宿主实测退出码；未运行测试时为 null。 */
    test_exit_code: z.number().int().nullable(),
    test_passed: z.boolean(),
    /** 宿主观测到的工具调用计数（不采信 Worker 自报）。 */
    tool_calls: z
      .object({
        read_file: z.number().int().nonnegative(),
        apply_patch: z.number().int().nonnegative(),
        run_test_plan: z.number().int().nonnegative(),
        inspect_diff: z.number().int().nonnegative(),
      })
      .strict(),
    denied_tool_calls: z.number().int().nonnegative(),
    cleanup_verified: z.boolean(),
    approval_state: z.literal('review_required'),
    applied: z.literal(false),
    committed: z.literal(false),
    merged: z.literal(false),
    pushed: z.literal(false),
    /** 只允许稳定错误码枚举；绝不让原始路径/异常文本进入回执。 */
    error_code: z.enum(BUILDER_ERROR_CODES).nullable(),
    started_at: isoSchema,
    finished_at: isoSchema,
    duration_ms: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((receipt, ctx) => {
    // P0-5：终态交叉约束——回执字段之间必须自洽，堵死「伪造成功」组合。
    const addIssue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    // 执行成功事实（与 status / error_code 无关，供 failed/cancelled 反向校验复用）。
    const executionSucceeded =
      receipt.test_passed === true &&
      receipt.test_exit_code === 0 &&
      receipt.diff_sha256 !== null &&
      receipt.changed_files.length > 0 &&
      receipt.planned_files.length > 0;
    // 冻结集合规则：changed_files 必须是 planned_files 的子集。
    for (const file of receipt.changed_files) {
      if (!receipt.planned_files.includes(file)) {
        addIssue(`changed file not in planned_files: ${file}`);
      }
    }
    if (receipt.status === 'completed') {
      if (!executionSucceeded || receipt.cleanup_verified !== true || receipt.error_code !== null) {
        addIssue('completed receipt must carry passing test (exit 0), diff, planned/changed files, verified cleanup and no error');
      }
    } else if (receipt.status === 'cleanup_pending') {
      // 清理未完成必须如实申报；测试/diff 事实可以保留，但 cleanup 必须为 false。
      if (receipt.cleanup_verified !== false) {
        addIssue('cleanup_pending receipt must have cleanup_verified=false');
      }
      if (typeof receipt.error_code !== 'string' || receipt.error_code.length === 0) {
        addIssue('cleanup_pending receipt must carry a stable error code');
      }
    } else {
      // failed / cancelled：必须携带稳定错误码。
      if (typeof receipt.error_code !== 'string' || receipt.error_code.length === 0) {
        addIssue('failed/cancelled receipt must carry a stable error code');
      }
      if (receipt.status === 'cancelled' && receipt.error_code !== 'ERR_BUILDER_CANCELLED') {
        addIssue('cancelled receipt must use ERR_BUILDER_CANCELLED');
      }
      // 关键反向约束（只针对 failed）：failed 回执不得同时携带全部成功事实 + 清理成功——
      // 那实质上就是 completed，只是把状态名改成了 failed。
      // cancelled 不受此约束：控制器在 diff 完成后、签回执前仍接受取消（最后窗口取消），
      // 此刻测试/diff/清理可能已真实完成，cancelled 回执必须如实保留这些事实，
      // 由 error_code === 'ERR_BUILDER_CANCELLED' 与 completed 区分开。
      if (receipt.status === 'failed' && executionSucceeded && receipt.cleanup_verified === true) {
        addIssue('failed receipt must not claim fully-successful execution facts with verified cleanup');
      }
    }
  });

export type BuilderReceipt = z.infer<typeof BuilderReceiptSchema>;

/** Builder 执行端口（供应商无关）：实现方只允许使用宿主投递的受限工具。 */
export const BUILDER_EXECUTION_PORT_METHODS = ['describe', 'plan', 'proposePatch'] as const;
export type BuilderExecutionPortMethod = (typeof BUILDER_EXECUTION_PORT_METHODS)[number];

/** 纯函数：把任意错误折叠为稳定错误码（不泄露原始消息）。 */
export function builderErrorCodeOf(err: unknown, fallback: BuilderErrorCode = 'ERR_BUILDER_JOB_INVALID'): BuilderErrorCode {
  const raw = err as { code?: unknown; message?: unknown } | null;
  const candidates = [raw?.code, raw?.message];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const match = BUILDER_ERROR_CODES.find((code) => candidate === code || candidate.startsWith(`${code}:`));
    if (match) return match;
  }
  return fallback;
}
