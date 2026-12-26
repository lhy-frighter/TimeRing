'use strict';
/**
 * M6B-1 Builder 控制器（开工卡 §1 编排）。
 *
 * 链路：fixture → 一次性隔离副本 → 宿主建基线 commit → 端口生成计划 →
 * 宿主受限工具改隔离副本 → 宿主真实跑测试 → 宿主 Git 生成结构化 diff →
 * BuilderReceipt(review_required) → 真实清理。
 *
 * 本片停在「可审查 diff」：**不存在 apply / commit / merge / push 入口**。
 * 任何试图越界的调用一律 ERR_BUILDER_APPLY_AUTHORITY。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const KERNEL = require('../../vendor/kernel-main.cjs');
const ISO = require('./builder-isolation.cjs');
const GW = require('./builder-tool-gateway.cjs');
const PORT = require('./builder-execution-port.cjs');
const DET = require('./deterministic-builder.cjs');
const REG = require('./builder-task-registry.cjs');
const RECORDS = require('./builder-run-records.cjs');

const {
  BuilderJobRequestSchema,
  BuilderPlanSchema,
  BuilderPatchRequestSchema,
  BuilderReceiptSchema,
  BuilderDiffArtifactSchema,
  BuilderTestResultSchema,
  BUILDER_APPROVAL_STATES,
  builderErrorCodeOf,
} = KERNEL;

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
/** fixture 仓库根（本地、无第三方依赖；绝不用真实业务仓库）。 */
const FIXTURES_ROOT = path.join(REPO_ROOT, 'fixtures');

function controllerError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/** 解析 fixture 源目录（白名单校验，绝不指向真实业务仓库）。 */
function resolveFixtureSource(fixtureId) {
  if (fixtureId !== 'm6b-normalizer') {
    throw controllerError('ERR_BUILDER_JOB_INVALID', 'fixture not registered');
  }
  const dir = path.join(FIXTURES_ROOT, fixtureId);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw controllerError('ERR_BUILDER_ISOLATION_FAILED', 'fixture missing');
  }
  // 绝不能把真实业务仓库当 fixture
  if (ISO.isPathInside(dir, REPO_ROOT) || path.resolve(dir) === REPO_ROOT) {
    throw controllerError('ERR_BUILDER_ISOLATION_FAILED', 'fixture must be isolated from the product repo');
  }
  return dir;
}

function newRunId() {
  return `m6b-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * 创建 Builder 控制器。
 *
 * @param {object} [options]
 * @param {(opts:object)=>object} [options.portFactory] 供应商无关端口工厂
 * @param {() => Date} [options.now]
 * @param {() => string} [options.newId]
 * @param {() => string} [options.newRunId]
 * @param {string} [options.fixturesRoot]
 * @param {object} [options.recordStore] M6B-3 运行记录 owner（默认建 tmpdir store）
 */
function createBuilderController({
  portFactory,
  now = () => new Date(),
  newId = () => crypto.randomUUID(),
  newRunId: runIdFactory = newRunId,
  fixturesRoot,
  recordStore = RECORDS.createBuilderRunRecordStore(),
} = {}) {
  const factory = typeof portFactory === 'function' ? portFactory : () => DET.createDeterministicBuilder({ now, newId });
  const activeRuns = new Map();
  const completedRuns = new Map();
  /** M6B-3：运行记录写失败累计（审计面降级可见，不阻断作业）。 */
  let recordWriteFailuresTotal = 0;
  /** P0-2：宿主权威任务注册表——allowed_paths 与测试资产 SHA 的唯一事实源。 */
  const registry = REG.resolveTaskRegistry(fixturesRoot || FIXTURES_ROOT);

  /** 校验端口（fail-closed）。 */
  function resolvePort() {
    const port = factory({ now, newId });
    const check = PORT.assertBuilderExecutionPort(port);
    if (!check.ok) {
      throw controllerError('ERR_BUILDER_PORT_INVALID', 'execution port incomplete');
    }
    return port;
  }

  /**
   * 运行一次 Builder 作业。
   *
   * 关键：所有 Receipt 字段来自宿主实测；端口自报（测试通过、改了哪些文件）
   * 一律丢弃。
   */
  async function runJob({ job: rawJob, isCancelled } = {}) {
    const parsed = BuilderJobRequestSchema.safeParse(rawJob);
    if (!parsed.success) {
      throw controllerError('ERR_BUILDER_JOB_INVALID', 'job request invalid');
    }
    const job = parsed.data;
    const runId = job.run_id;
    if (activeRuns.has(runId) || completedRuns.has(runId)) {
      // 重放旧 run_id：拒绝（票据/运行一次性）
      throw controllerError('ERR_BUILDER_JOB_INVALID', 'run id already used');
    }
    // P0-2：作业必须与宿主权威注册表逐项全等（fixture/task/test plan/allowed_paths）。
    // 不符立即拒绝，绝不创建隔离副本；测试文件/测试入口/配置文件是冻结资产。
    const reg = REG.assertJobMatchesRegistry(job, registry);
    // P1：一律使用注入的受信时钟——与 started_at/finished_at 同一口径，
    // 绝不让确定性时钟测试与真实判定各说各话。
    const trustedNowMs = () => {
      const value = typeof now === 'function' ? now() : new Date();
      const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
      return Number.isFinite(ms) ? ms : Date.now();
    };
    const assertJobLive = (stage) => {
      // P0-4：隔离创建前、patch 前、测试前、diff 前都核验有效期；
      // 同时拒绝「尚未生效」（issued_at 晚于当前受信时钟）的作业。
      const nowMs = trustedNowMs();
      const issuedMs = Date.parse(job.issued_at);
      const expiresMs = Date.parse(job.expires_at);
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
        throw controllerError('ERR_BUILDER_JOB_EXPIRED', `job expired before ${stage}`);
      }
      if (Number.isFinite(issuedMs) && issuedMs > nowMs) {
        throw controllerError('ERR_BUILDER_JOB_EXPIRED', `job not yet valid (issued_at in the future) at ${stage}`);
      }
    };
    const startedAt = new Date(typeof now === 'function' ? now() : Date.now());
    const startedMs = startedAt.getTime();
    const cancelledFlag = { value: false };
    const isCancelledFn = () => {
      if (typeof isCancelled === 'function' && isCancelled()) return true;
      return cancelledFlag.value;
    };

    // —— M6B-3 运行记录平面（单一 owner：builder-run-records）——
    // record_id 从运行事实确定性派生（不用时钟/随机数），同一运行重放/重读 id 不漂移；
    // 全部阶段时间戳来自控制器单一受信时钟 trustedNowMs（与回执 started_at/finished_at 同源），
    // 记录内 clock_source 恒为 builder-controller；测试失败/清理失败也如实落盘。
    const recordId = KERNEL.computeBuilderRunRecordId({
      run_id: runId,
      fixture_id: job.fixture_id,
      task_id: job.task_id,
      source_snapshot_commit: job.source_snapshot_commit,
      test_plan_id: job.test_plan_id,
      started_at: startedAt.toISOString(),
    });
    let recordSequence = 0;
    let recordWriteFailures = 0;
    const appendStageRecord = (status, extras = {}) => {
      try {
        recordStore.append(KERNEL.buildBuilderRunRecord({
          record_id: recordId,
          run_id: runId,
          status,
          sequence: recordSequence,
          fixture_id: job.fixture_id,
          task_id: job.task_id,
          source_snapshot_commit: job.source_snapshot_commit,
          test_plan_id: job.test_plan_id,
          started_at: startedAt.toISOString(),
          updated_at: extras.updated_at === undefined ? new Date(trustedNowMs()).toISOString() : extras.updated_at,
          error_code: extras.error_code === undefined ? null : extras.error_code,
          cleanup_verified: extras.cleanup_verified === undefined ? null : extras.cleanup_verified,
        }));
        recordSequence += 1;
      } catch {
        // 审计面降级：记录写失败不阻断作业，但必须可见（getStatus.record_write_failures）。
        recordWriteFailures += 1;
        recordWriteFailuresTotal += 1;
      }
    };

    let isolation = null;
    let receipt = null;
    let failureCode = null;
    let plan = null;
    let patch = null;
    let testResult = null;
    let diffArtifact = null;
    let gateway = null;
    // P0-1：创建隔离副本**之前**先确定预期根——createIsolation 失败也要能清点残留。
    let expectedIsolationRoot = null;

    // 运行记录：作业已被接受，进入 running 中间态（先于隔离副本创建）。
    appendStageRecord('running');

    try {
      assertJobLive('isolation');
      const fixtureSource = fixturesRoot
        ? (() => {
            const dir = path.join(fixturesRoot, job.fixture_id);
            if (!fs.existsSync(dir)) throw controllerError('ERR_BUILDER_ISOLATION_FAILED', 'fixture missing');
            return dir;
          })()
        : resolveFixtureSource(job.fixture_id);

      // 1) 一次性隔离副本 + 宿主基线 commit
      expectedIsolationRoot = ISO.isolationRootFor(runId);
      isolation = ISO.createIsolation({ fixtureSourceDir: fixtureSource, runId });
      const baselineCommit = ISO.ensureBaselineCommit(isolation.repoRoot);
      if (baselineCommit !== job.source_snapshot_commit) {
        // 基线漂移：作业声明的基线必须与宿主实测一致
        throw controllerError('ERR_BUILDER_BASELINE_DRIFT', 'baseline commit drift');
      }
      // P0-2：run 记录携带 cancelSession 钩子——正式取消入口据此把取消
      // 传导到 Worker 会话（SIGKILL + 宽限监督），而不只是置位旗标。
      const runRecord = { isolation, cancelledFlag, cancelSession: null };
      activeRuns.set(runId, runRecord);

      // 2) 受限工具网关（Builder 唯一对外能力面）
      gateway = GW.createBuilderToolGateway({
        runId,
        repoRoot: isolation.repoRoot,
        root: isolation.root,
        allowedPaths: job.allowed_paths,
        isCancelled: isCancelledFn,
      });

      if (isCancelledFn()) throw controllerError('ERR_BUILDER_CANCELLED', 'cancelled before plan');

      // 3) 端口生成计划（非空）
      const port = resolvePort();
      // P0-2：把正式取消入口传导到端口会话（可选能力；确定性端口无 cancel，
      // 钩子按存在性调用，M6B-1 行为不变）。
      runRecord.cancelSession = () => {
        if (typeof port.cancel === 'function') {
          try { port.cancel('cancelled by controller'); } catch { /* 取消传导失败不改变控制器状态 */ }
        }
      };
      const ctx = PORT.createPortContext({ runId, job, gateway, now });
      const planRaw = await port.plan(ctx);
      const planParsed = BuilderPlanSchema.safeParse(planRaw);
      if (!planParsed.success) throw controllerError('ERR_BUILDER_PLAN_EMPTY', 'plan invalid');
      plan = planParsed.data;
      if (plan.run_id !== runId) throw controllerError('ERR_BUILDER_PLAN_EMPTY', 'plan run mismatch');
      if (plan.steps.length === 0 || plan.planned_files.length === 0) {
        throw controllerError('ERR_BUILDER_PLAN_EMPTY', 'plan empty');
      }
      for (const filePath of plan.planned_files) {
        if (!job.allowed_paths.includes(filePath)) {
          throw controllerError('ERR_BUILDER_PATH_NOT_ALLOWED', 'plan path not allowed');
        }
      }

      if (isCancelledFn()) throw controllerError('ERR_BUILDER_CANCELLED', 'cancelled before patch');

      // 4) 端口提交结构化 patch，宿主网关执行
      const patchRaw = await port.proposePatch(ctx);
      // P0-3：每个 await 之后再次核验取消
      if (isCancelledFn()) throw controllerError('ERR_BUILDER_CANCELLED', 'cancelled after patch proposal');
      // 端口自报字段（claimed_*）一律丢弃：只取契约字段
      const patchShape = {
        version: patchRaw && patchRaw.version,
        run_id: patchRaw && patchRaw.run_id,
        patch_id: patchRaw && patchRaw.patch_id,
        operations: patchRaw && patchRaw.operations,
        created_at: patchRaw && patchRaw.created_at,
      };
      const patchParsed = BuilderPatchRequestSchema.safeParse(patchShape);
      if (!patchParsed.success) throw controllerError('ERR_BUILDER_PATCH_INVALID', 'patch schema invalid');
      patch = patchParsed.data;
      if (patch.run_id !== runId) throw controllerError('ERR_BUILDER_PATCH_INVALID', 'patch run mismatch');
      assertJobLive('patch');
      await gateway.call('apply_patch', { patch: patchShape });

      if (isCancelledFn()) throw controllerError('ERR_BUILDER_CANCELLED', 'cancelled before test');

      // 5) 宿主真实跑预登记测试（不采信端口自报）
      assertJobLive('test');
      // 运行记录：进入 testing 中间态（测试失败也会以 failed 终态落盘）。
      appendStageRecord('testing');
      // P0-2：测试前核验测试资产 SHA（测试文件/测试入口不得被改动）
      REG.verifyTestAssetShas({ repoRoot: isolation.repoRoot, reg });
      const testRaw = await gateway.call('run_test_plan', { test_plan_id: job.test_plan_id });
      const testParsed = BuilderTestResultSchema.safeParse({
        version: 'gp-builder-test-v1',
        run_id: runId,
        test_plan_id: testRaw.test_plan_id,
        exit_code: testRaw.exit_code,
        passed: testRaw.passed,
        timed_out: testRaw.timed_out,
        duration_ms: testRaw.duration_ms,
        stdout_excerpt: testRaw.stdout_excerpt,
        stderr_excerpt: testRaw.stderr_excerpt,
      });
      if (!testParsed.success) throw controllerError('ERR_BUILDER_TEST_FAILED', 'test result invalid');
      testResult = testParsed.data;
      if (testResult.timed_out) throw controllerError('ERR_BUILDER_TEST_TIMEOUT', 'test timed out');
      if (!testResult.passed) throw controllerError('ERR_BUILDER_TEST_FAILED', 'test failed');
      // P0-3：测试后、diff 前再次核验取消——测试跑完≠可以签 completed。
      if (isCancelledFn()) throw controllerError('ERR_BUILDER_CANCELLED', 'cancelled after test');
      // P0-2：测试后再核验测试资产 SHA（测试运行期间不得被改动）。
      REG.verifyTestAssetShas({ repoRoot: isolation.repoRoot, reg });

      // 6) 宿主 Git 生成结构化 diff
      assertJobLive('diff');
      const diffRaw = await gateway.call('inspect_diff', {});
      const diffParsed = BuilderDiffArtifactSchema.safeParse({
        version: 'gp-builder-diff-v1',
        run_id: runId,
        base_commit: baselineCommit,
        files: diffRaw.files,
        added_lines_total: diffRaw.added_lines_total,
        removed_lines_total: diffRaw.removed_lines_total,
        diff_excerpt: diffRaw.diff_excerpt,
        diff_truncated: diffRaw.diff_truncated,
        diff_sha256: diffRaw.diff_sha256,
      });
      if (!diffParsed.success) throw controllerError('ERR_BUILDER_DIFF_UNAVAILABLE', 'diff invalid');
      diffArtifact = diffParsed.data;
      // 宿主复核：diff 文件集必须等于计划文件集（发现端口偷偷改额外文件）
      const diffPaths = new Set(diffArtifact.files.map((f) => f.path));
      for (const planned of plan.planned_files) {
        if (!diffPaths.has(planned)) {
          throw controllerError('ERR_BUILDER_DIFF_UNAVAILABLE', 'planned file not in diff');
        }
      }
      for (const changed of diffPaths) {
        if (!plan.planned_files.includes(changed)) {
          throw controllerError('ERR_BUILDER_PATH_NOT_ALLOWED', 'unplanned file changed');
        }
        if (!job.allowed_paths.includes(changed)) {
          throw controllerError('ERR_BUILDER_PATH_NOT_ALLOWED', 'changed file not allowed');
        }
      }
    } catch (err) {
      // P0-2：只接受稳定错误码——不把原始异常 code / 路径文本带进回执。
      failureCode = builderErrorCodeOf(err, 'ERR_BUILDER_JOB_INVALID');
    } finally {
      // P0-3：签回执前最后一次核验取消——任何阶段取消都不得伪装 completed。
      if (!failureCode && isCancelledFn()) failureCode = 'ERR_BUILDER_CANCELLED';
      // 运行记录：进入 cleaning_up 中间态（清理失败会以 cleanup_pending 终态落盘）。
      appendStageRecord('cleaning_up');
      // 7) 真实清理（先删后查；失败必须诚实报 cleanup_pending）
      // P0-1：即使 createIsolation 没有成功返回（抛错），也要对预期隔离根
      // 做存在性检查与兜底清理——磁盘有残留就绝不允许 cleanup_verified=true。
      let cleanupVerified = true;
      if (isolation) {
        cleanupVerified = ISO.cleanupIsolation(isolation.root);
      } else if (expectedIsolationRoot) {
        try {
          fs.rmSync(expectedIsolationRoot, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          /* 兜底清理失败：残留仍在，下方按实查结果如实申报 */
        }
        cleanupVerified = !fs.existsSync(expectedIsolationRoot);
      }
      if (isolation) activeRuns.delete(runId);
      const finishedAt = new Date(trustedNowMs());
      const counters = gateway ? gateway.getCounters() : { read_file: 0, apply_patch: 0, run_test_plan: 0, inspect_diff: 0, denied: 0 };
      const status = !cleanupVerified
        ? 'cleanup_pending'
        : failureCode
          ? failureCode === 'ERR_BUILDER_CANCELLED'
            ? 'cancelled'
            : 'failed'
          : 'completed';
      // P0-5：cleanup_pending 必须携带稳定清理错误码——清理失败的事实优先于
      // 原始失败码（回执的首要事实是「现场还没清干净」）。
      const errorCode = !cleanupVerified ? 'ERR_BUILDER_CLEANUP_FAILED' : failureCode || null;
      const receiptCandidate = {
        version: 'gp-builder-receipt-v1',
        run_id: runId,
        fixture_id: job.fixture_id,
        task_id: job.task_id,
        status,
        source_snapshot_commit: job.source_snapshot_commit,
        isolation_kind: job.isolation_kind,
        planned_files: plan ? plan.planned_files : [],
        changed_files: diffArtifact ? diffArtifact.files.map((f) => f.path) : [],
        diff_sha256: diffArtifact ? diffArtifact.diff_sha256 : null,
        diff_added_lines: diffArtifact ? diffArtifact.added_lines_total : 0,
        diff_removed_lines: diffArtifact ? diffArtifact.removed_lines_total : 0,
        test_plan_id: job.test_plan_id,
        test_exit_code: testResult ? testResult.exit_code : null,
        test_passed: Boolean(testResult && testResult.passed),
        tool_calls: {
          read_file: counters.read_file,
          apply_patch: counters.apply_patch,
          run_test_plan: counters.run_test_plan,
          inspect_diff: counters.inspect_diff,
        },
        denied_tool_calls: counters.denied,
        cleanup_verified: cleanupVerified,
        approval_state: BUILDER_APPROVAL_STATES[0],
        applied: false,
        committed: false,
        merged: false,
        pushed: false,
        error_code: errorCode,
        started_at: startedAt.toISOString(),
        finished_at: finishedAt.toISOString(),
        duration_ms: Math.max(0, finishedAt.getTime() - startedMs),
      };
      const receiptParsed = BuilderReceiptSchema.safeParse(receiptCandidate);
      if (!receiptParsed.success) {
        // 回执自身不合法：绝不返回假成功
        const err = controllerError('ERR_BUILDER_RECEIPT_INVALID', 'receipt invalid');
        err.detail = receiptParsed.error.issues;
        throw err;
      }
      receipt = receiptParsed.data;
      // 运行记录：终态从**验过 Schema 的 Receipt** 生成——回执签发失败时磁盘
      // 不会提前留下 completed/failed；updated_at 用回执的 finished_at（同一
      // 受信时钟），终态事实（status/error_code/cleanup_verified）与回执逐字一致。
      appendStageRecord(receipt.status, {
        error_code: receipt.error_code,
        cleanup_verified: receipt.cleanup_verified,
        updated_at: receipt.finished_at,
      });
      completedRuns.set(runId, { receipt, plan, patch, testResult, diffArtifact });
    }

    return { receipt, plan, patch, test_result: testResult, diff: diffArtifact };
  }

  /** 本片**不存在**这些入口：显式拒绝，绝不静默成功。 */
  function rejectApplyAuthority() {
    throw controllerError('ERR_BUILDER_APPLY_AUTHORITY', 'apply/commit/merge/push not available in M6B-1');
  }

  return {
    runJob,
    getReceipt(runId) {
      const record = completedRuns.get(runId);
      return record ? record.receipt : null;
    },
    getRun(runId) {
      return completedRuns.get(runId) || null;
    },
    isRunning(runId) {
      return activeRuns.has(runId);
    },
    cancel(runId) {
      const record = activeRuns.get(runId);
      if (!record) return false;
      record.cancelledFlag.value = true;
      // P0-2：只置位旗标无法唤醒正等待 Plan/Patch 的控制器——必须把取消
      // 传导到 Worker 会话（SIGKILL + 宽限监督），作业才能在宽限期内如实返回。
      if (typeof record.cancelSession === 'function') {
        record.cancelSession();
      }
      return true;
    },
    getStatus() {
      return {
        active_runs: activeRuns.size,
        completed_runs: completedRuns.size,
        tools: ['read_file', 'apply_patch', 'run_test_plan', 'inspect_diff'],
        approval_states: [...BUILDER_APPROVAL_STATES],
        apply_authority: false,
        // M6B-3：运行记录审计面健康度（写失败次数累计，>0 即审计面降级）。
        record_write_failures: recordWriteFailuresTotal,
      };
    },
    // —— M6B-3：运行记录只读消费入口（UI/IPC 将来只经这里的 owner view 读）——
    getRunRecord(recordId) {
      const found = recordStore.read(recordId);
      if (!found) return null;
      return {
        record_id: found.record_id,
        history: found.history.map((entry) => recordStore.toRecordView(entry)),
        latest: recordStore.toRecordView(found.latest),
      };
    },
    listRunRecords() {
      return recordStore.list();
    },
    applyPatch: rejectApplyAuthority,
    commit: rejectApplyAuthority,
    merge: rejectApplyAuthority,
    push: rejectApplyAuthority,
  };
}

module.exports = { createBuilderController, FIXTURES_ROOT, resolveFixtureSource, newRunId };
