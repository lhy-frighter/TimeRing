import { describe, expect, it } from 'vitest';

import {
  BUILDER_APPROVAL_STATES,
  BUILDER_CONTROL_PATH_NAMES,
  BUILDER_ERROR_CODES,
  BUILDER_EXECUTION_PORT_METHODS,
  BUILDER_MAX_CHANGED_FILES,
  BUILDER_TOOL_NAMES,
  BuilderDiffArtifactSchema,
  BuilderJobRequestSchema,
  BuilderPatchRequestSchema,
  BuilderPlanSchema,
  BuilderReceiptSchema,
  BuilderTestResultSchema,
  builderErrorCodeOf,
  isControlPath,
  isSafeRelativePath,
} from '../services/builder-contract';

const RUN_ID = 'm6b-test-0001';
const COMMIT = 'a'.repeat(40);
const ISO = '2026-11-20T00:00:00.000Z';
/** 有效期基准：issued_at + 29 分钟（< BUILDER_MAX_JOB_TTL_MS=30min）。 */
const ISO_EXPIRES = '2026-11-20T00:29:00.000Z';
const UUID = '11111111-1111-4111-8111-111111111111';
const SHA = `sha256:${'b'.repeat(64)}`;

function makeJob(over: Record<string, unknown> = {}) {
  return {
    version: 'gp-builder-job-v1',
    run_id: RUN_ID,
    fixture_id: 'm6b-normalizer',
    task_id: 'fix_normalize_whitespace',
    source_snapshot_commit: COMMIT,
    isolation_kind: 'disposable_copy',
    allowed_paths: ['src/normalize.mjs'],
    test_plan_id: 'node_test_normalizer_v1',
    issued_at: ISO,
    expires_at: ISO_EXPIRES,
    ...over,
  };
}

function makeReceipt(over: Record<string, unknown> = {}) {
  return {
    version: 'gp-builder-receipt-v1',
    run_id: RUN_ID,
    fixture_id: 'm6b-normalizer',
    task_id: 'fix_normalize_whitespace',
    status: 'completed',
    source_snapshot_commit: COMMIT,
    isolation_kind: 'disposable_copy',
    planned_files: ['src/normalize.mjs'],
    changed_files: ['src/normalize.mjs'],
    diff_sha256: SHA,
    diff_added_lines: 1,
    diff_removed_lines: 1,
    test_plan_id: 'node_test_normalizer_v1',
    test_exit_code: 0,
    test_passed: true,
    tool_calls: { read_file: 2, apply_patch: 1, run_test_plan: 1, inspect_diff: 1 },
    denied_tool_calls: 0,
    cleanup_verified: true,
    approval_state: 'review_required',
    applied: false,
    committed: false,
    merged: false,
    pushed: false,
    error_code: null,
    started_at: ISO,
    finished_at: ISO,
    duration_ms: 10,
    ...over,
  };
}

describe('M6B-1 供应商无关 Builder 契约', () => {
  it('作业请求合法输入通过，且 isolation_kind 只接受 disposable_copy', () => {
    expect(BuilderJobRequestSchema.safeParse(makeJob()).success).toBe(true);
    expect(BuilderJobRequestSchema.safeParse(makeJob({ isolation_kind: 'worktree' })).success).toBe(false);
    expect(BuilderJobRequestSchema.safeParse(makeJob({ isolation_kind: 'shared_repo' })).success).toBe(false);
  });

  it('作业请求 fail-closed：白名单为空、未知 fixture/task/test_plan、缺字段一律拒绝', () => {
    expect(BuilderJobRequestSchema.safeParse(makeJob({ allowed_paths: [] })).success).toBe(false);
    expect(BuilderJobRequestSchema.safeParse(makeJob({ fixture_id: 'product-repo' })).success).toBe(false);
    expect(BuilderJobRequestSchema.safeParse(makeJob({ task_id: 'rewrite_everything' })).success).toBe(false);
    expect(BuilderJobRequestSchema.safeParse(makeJob({ test_plan_id: 'npm_test' })).success).toBe(false);
    const missing = makeJob();
    delete (missing as Record<string, unknown>).source_snapshot_commit;
    expect(BuilderJobRequestSchema.safeParse(missing).success).toBe(false);
  });

  it('strict：作业请求携带多余字段（含运行时专属字段）一律拒绝', () => {
    expect(BuilderJobRequestSchema.safeParse(makeJob({ runtime: 'pi' })).success).toBe(false);
    expect(BuilderJobRequestSchema.safeParse(makeJob({ model: 'gpt' })).success).toBe(false);
    expect(BuilderJobRequestSchema.safeParse(makeJob({ shell: 'powershell' })).success).toBe(false);
  });

  it('相对路径闸门：拒绝 ../、绝对路径、盘符、UNC、反斜杠、控制字符、保留名、ADS', () => {
    for (const bad of [
      '../escape.mjs',
      'src/../../escape.mjs',
      '/etc/passwd',
      'C:/Windows/system32/x',
      'C:\\Windows\\x',
      '\\\\server\\share\\x',
      'src\\normalize.mjs',
      'src/normalize\u0000.mjs',
      'con',
      'src/con.mjs',
      'src/nul.txt',
      'src/aux.mjs',
      'src/file.mjs:stream',
      'src/trailing.',
      'src/trailing ',
      '',
      './src/a.mjs',
      'src//a.mjs',
    ]) {
      expect(isSafeRelativePath(bad), `should reject: ${JSON.stringify(bad)}`).toBe(false);
    }
    expect(isSafeRelativePath('src/normalize.mjs')).toBe(true);
    expect(isSafeRelativePath('test/normalize.test.mjs')).toBe(true);
  });

  it('控制面闸门：.git / hooks / 配置 / 凭据 / 工作流 / 子模块定义全部拒绝', () => {
    for (const bad of [
      '.git/config',
      '.git/hooks/pre-commit',
      '.gitmodules',
      '.github/workflows/ci.yml',
      '.npmrc',
      '.yarnrc',
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      'nested/.git/config',
      '.husky/pre-commit',
    ]) {
      expect(isControlPath(bad), `should be control path: ${bad}`).toBe(true);
    }
    expect(isControlPath('src/normalize.mjs')).toBe(false);
    expect(isControlPath('test/normalize.test.mjs')).toBe(false);
  });

  it('作业请求拒绝控制面路径进入 allowed_paths', () => {
    expect(BuilderJobRequestSchema.safeParse(makeJob({ allowed_paths: ['.git/config'] })).success).toBe(false);
    expect(BuilderJobRequestSchema.safeParse(makeJob({ allowed_paths: ['.github/workflows/ci.yml'] })).success).toBe(false);
    expect(BuilderJobRequestSchema.safeParse(makeJob({ allowed_paths: ['../x.mjs'] })).success).toBe(false);
  });

  it('计划必须非空，且 planned_files 上限为 10', () => {
    const plan = {
      version: 'gp-builder-plan-v1',
      run_id: RUN_ID,
      plan_id: UUID,
      steps: [{ step_id: 's1', kind: 'patch', target_path: 'src/normalize.mjs', rationale: 'fix' }],
      planned_files: ['src/normalize.mjs'],
      created_at: ISO,
    };
    expect(BuilderPlanSchema.safeParse(plan).success).toBe(true);
    expect(BuilderPlanSchema.safeParse({ ...plan, steps: [] }).success).toBe(false);
    expect(BuilderPlanSchema.safeParse({ ...plan, planned_files: [] }).success).toBe(false);
    const tooMany = Array.from({ length: BUILDER_MAX_CHANGED_FILES + 1 }, (_, i) => `src/f${i}.mjs`);
    expect(BuilderPlanSchema.safeParse({ ...plan, planned_files: tooMany }).success).toBe(false);
    expect(BuilderPlanSchema.safeParse({ ...plan, steps: [{ step_id: 's1', kind: 'shell', target_path: 'src/a.mjs', rationale: 'x' }] }).success).toBe(false);
  });

  it('patch 只接受结构化操作：write_file / replace_text，且拒绝 shell 字段与超限', () => {
    const patch = {
      version: 'gp-builder-patch-v1',
      run_id: RUN_ID,
      patch_id: UUID,
      operations: [{ op: 'replace_text', path: 'src/normalize.mjs', find: 'a', replace: 'b' }],
      created_at: ISO,
    };
    expect(BuilderPatchRequestSchema.safeParse(patch).success).toBe(true);
    expect(
      BuilderPatchRequestSchema.safeParse({
        ...patch,
        operations: [{ op: 'shell', path: 'src/normalize.mjs', command: 'rm -rf /' }],
      }).success,
    ).toBe(false);
    expect(
      BuilderPatchRequestSchema.safeParse({
        ...patch,
        operations: [{ op: 'write_file', path: 'src/normalize.mjs', content: 'x', extra: 1 }],
      }).success,
    ).toBe(false);
    expect(
      BuilderPatchRequestSchema.safeParse({
        ...patch,
        operations: [{ op: 'replace_text', path: '../escape.mjs', find: 'a', replace: 'b' }],
      }).success,
    ).toBe(false);
    const tooManyOps = Array.from({ length: BUILDER_MAX_CHANGED_FILES + 1 }, () => ({
      op: 'replace_text',
      path: 'src/normalize.mjs',
      find: 'a',
      replace: 'b',
    }));
    expect(BuilderPatchRequestSchema.safeParse({ ...patch, operations: tooManyOps }).success).toBe(false);
  });

  it('测试结果：timed_out 与 passed 独立，退出码可为 null', () => {
    const ok = {
      version: 'gp-builder-test-v1',
      run_id: RUN_ID,
      test_plan_id: 'node_test_normalizer_v1',
      exit_code: 0,
      passed: true,
      timed_out: false,
      duration_ms: 5,
      stdout_excerpt: 'ok',
      stderr_excerpt: '',
    };
    expect(BuilderTestResultSchema.safeParse(ok).success).toBe(true);
    expect(BuilderTestResultSchema.safeParse({ ...ok, exit_code: null, passed: false, timed_out: true }).success).toBe(true);
    expect(BuilderTestResultSchema.safeParse({ ...ok, test_plan_id: 'arbitrary_command' }).success).toBe(false);
  });

  it('diff 工件必须带 sha256、文件集非空、且文件路径安全', () => {
    const diff = {
      version: 'gp-builder-diff-v1',
      run_id: RUN_ID,
      base_commit: COMMIT,
      files: [{ path: 'src/normalize.mjs', added_lines: 1, removed_lines: 1 }],
      added_lines_total: 1,
      removed_lines_total: 1,
      diff_excerpt: 'diff --git a/src/normalize.mjs b/src/normalize.mjs',
      diff_truncated: false,
      diff_sha256: SHA,
    };
    expect(BuilderDiffArtifactSchema.safeParse(diff).success).toBe(true);
    expect(BuilderDiffArtifactSchema.safeParse({ ...diff, files: [] }).success).toBe(false);
    expect(BuilderDiffArtifactSchema.safeParse({ ...diff, diff_sha256: 'deadbeef' }).success).toBe(false);
    expect(
      BuilderDiffArtifactSchema.safeParse({ ...diff, files: [{ path: '../x.mjs', added_lines: 1, removed_lines: 0 }] }).success,
    ).toBe(false);
  });

  it('回执：approval_state 恒 review_required，applied/committed/merged/pushed 恒 false', () => {
    expect(BuilderReceiptSchema.safeParse(makeReceipt()).success).toBe(true);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ approval_state: 'approved' })).success).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ applied: true })).success).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ committed: true })).success).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ merged: true })).success).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ pushed: true })).success).toBe(false);
  });

  it('回执 strict：绝不允许携带绝对路径、原始 stderr、环境变量或用户名', () => {
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ absolute_path: 'C:/repo/x' })).success).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ stderr_raw: 'boom' })).success).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ env: { HOME: 'x' } })).success).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ host_user: 'student-a' })).success).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ repo_root: 'D:/x' })).success).toBe(false);
  });

  it('回执：cleanup_pending 必须 cleanup_verified=false 且携带稳定清理错误码', () => {
    expect(
      BuilderReceiptSchema.safeParse(
        makeReceipt({ status: 'cleanup_pending', cleanup_verified: false, error_code: 'ERR_BUILDER_CLEANUP_FAILED' }),
      ).success,
    ).toBe(true);
    // cleanup_pending 谎报 cleanup_verified=true → 拒绝
    expect(
      BuilderReceiptSchema.safeParse(
        makeReceipt({ status: 'cleanup_pending', cleanup_verified: true, error_code: 'ERR_BUILDER_CLEANUP_FAILED' }),
      ).success,
    ).toBe(false);
    // cleanup_pending 缺稳定错误码 → 拒绝
    expect(
      BuilderReceiptSchema.safeParse(makeReceipt({ status: 'cleanup_pending', cleanup_verified: false, error_code: null })).success,
    ).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ status: 'unknown_state' })).success).toBe(false);
  });

  it('作业有效期：issued_at < expires_at，TTL 上限 30 分钟（P0-4）', () => {
    // 过期方向反了（expires <= issued）→ 拒绝
    expect(BuilderJobRequestSchema.safeParse(makeJob({ expires_at: ISO })).success).toBe(false);
    expect(BuilderJobRequestSchema.safeParse(makeJob({ expires_at: '2026-11-19T23:59:00.000Z' })).success).toBe(false);
    // 超 TTL（60 分钟）→ 拒绝
    expect(BuilderJobRequestSchema.safeParse(makeJob({ expires_at: '2026-11-20T01:00:00.000Z' })).success).toBe(false);
    // 恰好 30 分钟 → 允许（边界取等）
    expect(BuilderJobRequestSchema.safeParse(makeJob({ expires_at: '2026-11-20T00:30:00.000Z' })).success).toBe(true);
    // 不可解析时间 → 拒绝
    expect(BuilderJobRequestSchema.safeParse(makeJob({ expires_at: 'not-a-date' })).success).toBe(false);
  });

  it('回执终态交叉约束：completed 必须携带完整成功事实（P0-5）', () => {
    // 对抗探针原例：completed + 测试失败 + 无 diff + 清理未验证 → 必须拒绝
    expect(
      BuilderReceiptSchema.safeParse(
        makeReceipt({ test_passed: false, test_exit_code: null, diff_sha256: null, cleanup_verified: false }),
      ).success,
    ).toBe(false);
    // completed 缺 diff → 拒绝
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ diff_sha256: null })).success).toBe(false);
    // completed 带错误码 → 拒绝
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ error_code: 'ERR_BUILDER_TEST_FAILED' })).success).toBe(false);
    // completed 无 changed_files → 拒绝
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ changed_files: [] })).success).toBe(false);
    // completed 清理未验证 → 拒绝
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ cleanup_verified: false })).success).toBe(false);
    // completed 测试未过 → 拒绝
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ test_passed: false, test_exit_code: 1 })).success).toBe(false);
  });

  it('回执终态交叉约束：failed/cancelled 不得伪装成功，cancelled 错误码固定', () => {
    // failed 必须带稳定错误码
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ status: 'failed', error_code: null })).success).toBe(false);
    // failed + 完整成功事实（成功测试 + exit 0 + diff + 文件集 + 清理成功）→ 必须拒绝：
    // 这实质上是把 completed 改名成 failed 的伪造回执（P0 对抗探针原例）。
    expect(
      BuilderReceiptSchema.safeParse(makeReceipt({ status: 'failed', error_code: 'ERR_BUILDER_TEST_FAILED' })).success,
    ).toBe(false);
    // failed + 真实失败事实（测试未过、无 diff）+ 稳定错误码 → 接受
    expect(
      BuilderReceiptSchema.safeParse(
        makeReceipt({
          status: 'failed',
          error_code: 'ERR_BUILDER_TEST_FAILED',
          test_passed: false,
          test_exit_code: 1,
          diff_sha256: null,
          changed_files: [],
        }),
      ).success,
    ).toBe(true);
    // failed 伪造完整成功事实 + 无错误码 → 双重拒绝
    expect(
      BuilderReceiptSchema.safeParse(
        makeReceipt({ status: 'failed', error_code: null, test_passed: true, test_exit_code: 0, cleanup_verified: true }),
      ).success,
    ).toBe(false);
    // cancelled 错误码必须恰为 ERR_BUILDER_CANCELLED；部分事实（取消发生在测试前）合法
    expect(
      BuilderReceiptSchema.safeParse(
        makeReceipt({
          status: 'cancelled',
          error_code: 'ERR_BUILDER_CANCELLED',
          test_passed: false,
          test_exit_code: null,
          diff_sha256: null,
          changed_files: [],
        }),
      ).success,
    ).toBe(true);
    expect(
      BuilderReceiptSchema.safeParse(makeReceipt({ status: 'cancelled', error_code: 'ERR_BUILDER_TEST_FAILED' })).success,
    ).toBe(false);
    // 最后窗口取消（diff 完成后、签回执前）：cancelled 可如实保留全部执行事实 + 清理成功，
    // 由 error_code === 'ERR_BUILDER_CANCELLED' 与 completed 区分——这是合法回执，不是伪造
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ status: 'cancelled', error_code: 'ERR_BUILDER_CANCELLED' })).success).toBe(true);
    // cancelled 缺错误码 → 拒绝
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ status: 'cancelled', error_code: null })).success).toBe(false);
  });

  it('回执：error_code 只接受稳定错误码枚举，原始路径/任意文本一律拒绝（P0）', () => {
    // 对抗探针原例：把 C:/private/token.txt 当错误码塞进回执 → 必须拒绝
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ error_code: 'C:/private/token.txt' })).success).toBe(false);
    expect(
      BuilderReceiptSchema.safeParse(makeReceipt({ status: 'failed', error_code: 'C:/private/token.txt' })).success,
    ).toBe(false);
    expect(
      BuilderReceiptSchema.safeParse(makeReceipt({ status: 'failed', error_code: 'some raw exception text' })).success,
    ).toBe(false);
    // 全部稳定错误码都必须被接受
    for (const code of BUILDER_ERROR_CODES) {
      const receipt = makeReceipt({
        status: 'failed',
        error_code: code,
        test_passed: false,
        test_exit_code: null,
        diff_sha256: null,
        changed_files: [],
      });
      if (code === 'ERR_BUILDER_CANCELLED') continue; // cancelled 专属码，failed 下由终态规则拒绝
      expect(BuilderReceiptSchema.safeParse(receipt).success, `error_code ${code} should be accepted`).toBe(true);
    }
  });

  it('回执冻结集合规则：changed_files 必须 ⊆ planned_files（所有终态）', () => {
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ changed_files: ['src/other.mjs'] })).success).toBe(false);
    expect(
      BuilderReceiptSchema.safeParse(
        makeReceipt({ status: 'failed', error_code: 'ERR_BUILDER_TEST_FAILED', changed_files: ['src/other.mjs'] }),
      ).success,
    ).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ changed_files: ['src/normalize.mjs'] })).success).toBe(true);
  });

  it('回执：changed_files 与 planned_files 上限 10，工具计数非负', () => {
    const tooMany = Array.from({ length: BUILDER_MAX_CHANGED_FILES + 1 }, (_, i) => `src/f${i}.mjs`);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ changed_files: tooMany })).success).toBe(false);
    expect(BuilderReceiptSchema.safeParse(makeReceipt({ planned_files: tooMany })).success).toBe(false);
    expect(
      BuilderReceiptSchema.safeParse(makeReceipt({ tool_calls: { read_file: -1, apply_patch: 0, run_test_plan: 0, inspect_diff: 0 } }))
        .success,
    ).toBe(false);
  });

  it('常量面：工具白名单四件、审批态单值、端口三方法、错误码稳定集合', () => {
    expect([...BUILDER_TOOL_NAMES]).toEqual(['read_file', 'apply_patch', 'run_test_plan', 'inspect_diff']);
    expect([...BUILDER_APPROVAL_STATES]).toEqual(['review_required']);
    expect([...BUILDER_EXECUTION_PORT_METHODS]).toEqual(['describe', 'plan', 'proposePatch']);
    expect(BUILDER_ERROR_CODES).toContain('ERR_BUILDER_APPLY_AUTHORITY');
    expect(BUILDER_ERROR_CODES).toContain('ERR_BUILDER_PATH_ESCAPE');
    expect(BUILDER_ERROR_CODES).toContain('ERR_BUILDER_REPARSE_POINT');
    expect(BUILDER_ERROR_CODES).toContain('ERR_BUILDER_BASELINE_DRIFT');
    expect(BUILDER_ERROR_CODES).toContain('ERR_BUILDER_CLEANUP_FAILED');
    expect(BUILDER_ERROR_CODES).toContain('ERR_BUILDER_JOB_EXPIRED');
    expect(BUILDER_ERROR_CODES).toContain('ERR_BUILDER_PATCH_REPLAY');
    expect(BUILDER_ERROR_CODES).toContain('ERR_BUILDER_TERMINATION_PENDING');
    expect(BUILDER_ERROR_CODES).toContain('ERR_BUILDER_TEST_ASSET_TAMPERED');
    expect(BUILDER_CONTROL_PATH_NAMES).toContain('.gitmodules');
  });

  it('错误码折叠：只返回稳定码，绝不泄露原始消息', () => {
    const err = new Error('C:/secret/path blew up');
    expect(builderErrorCodeOf(err, 'ERR_BUILDER_JOB_INVALID')).toBe('ERR_BUILDER_JOB_INVALID');
    const coded = new Error('whatever');
    (coded as { code?: string }).code = 'ERR_BUILDER_PATH_ESCAPE';
    expect(builderErrorCodeOf(coded)).toBe('ERR_BUILDER_PATH_ESCAPE');
    const prefixed = new Error('ERR_BUILDER_TEST_TIMEOUT: detail');
    expect(builderErrorCodeOf(prefixed)).toBe('ERR_BUILDER_TEST_TIMEOUT');
  });
});
