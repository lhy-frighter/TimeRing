'use strict';
/**
 * M6B-1 受限工具网关（开工卡 §5）。
 *
 * Builder Worker 不接触 Node `fs` / `child_process` / 原始 Shell，只能通过本网关
 * 调用四个受限工具。所有限额、路径闸门与脱敏都在这里执行；Worker 自报的任何结论
 * 都不被采信——测试结论与 diff 由宿主实测生成。
 *
 * 诚实口径（P1）：「只给 context」本身不是安全边界——同进程恶意端口实现仍可自行
 * require('node:fs')。本片的安全性来自：宿主权威工具网关 + 一次性隔离副本 +
 * 受信测试入口的能力拆除 + 结构化契约；未来真实 Agent Builder 必须进入独立受限
 * Worker，不能仅靠 JS context 隐藏权限。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const KERNEL = require('../../vendor/kernel-main.cjs');
const ISO = require('./builder-isolation.cjs');
const REG = require('./builder-task-registry.cjs');

const {
  BUILDER_MAX_CHANGED_FILES,
  BUILDER_MAX_PATCH_BYTES,
  BUILDER_MAX_READ_FILE_BYTES,
  BUILDER_TEST_TIMEOUT_MS,
  BUILDER_MAX_STREAM_CHARS,
  BUILDER_MAX_DIFF_CHARS,
  isSafeRelativePath,
  isControlPath,
  BuilderPatchRequestSchema,
} = KERNEL;

/**
 * 预登记测试计划（不接受任意命令）。
 *
 * 实测事实（M6B-1 探针）：`node --test <dir>` 在 `--permission` 下会因 test runner
 * 需要 spawn 子进程而 ERR_ACCESS_DENIED；但**直接执行测试文件**时 `node:test`
 * 在当前进程内运行，红/绿语义与退出码完全一致。因此这里通过受信测试入口
 * （builder-test-entry.cjs）执行测试文件：入口先做「入口层能力拆除」（拆
 * net/tls/http/https/http2/dgram/dns + 全局 fetch/WebSocket），再导入测试与被测代码；
 * 同时显式启用 permission model（禁 child_process / worker），只放开隔离仓与入口自身的读权限。
 *
 * 诚实口径（P0-1）：Node Permission Model **不覆盖网络**。「测试无网络」由受信
 * 入口的能力拆除 + 宿主 loopback 双探针（fetch 与 node:http/net）证明，
 * 不是由 --permission 提供，也不是 OS 级断网。
 */
const TEST_PLANS = Object.freeze({
  node_test_normalizer_v1: Object.freeze({
    test_plan_id: 'node_test_normalizer_v1',
    argv: Object.freeze([
      '--permission',
      '--allow-fs-read={repo_root}',
      '--allow-fs-read={test_entry}',
      '{test_entry}',
      '{repo_root}',
      'test/normalize.test.mjs',
    ]),
    timeout_ms: BUILDER_TEST_TIMEOUT_MS,
  }),
});

function gatewayError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/**
 * 脱敏：把隔离根、临时目录、宿主用户名、盘符绝对路径替换为符号占位。
 * 绝不把原始 stderr 或环境变量带出网关。
 */
function makeSanitizer({ repoRoot, root, extraPaths = [] }) {
  const needles = [
    { value: repoRoot, token: '<repo>' },
    { value: root, token: '<isolation>' },
    { value: path.dirname(root), token: '<isolation-root>' },
    ...extraPaths.map((p) => ({ value: p, token: '<path>' })),
  ]
    .filter((item) => typeof item.value === 'string' && item.value.length > 3)
    .sort((a, b) => b.value.length - a.value.length);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const username = home ? path.basename(home) : '';
  return function sanitize(input) {
    let text = String(input == null ? '' : input);
    for (const { value, token } of needles) {
      text = text.split(value).join(token);
      text = text.split(value.replace(/\\/g, '/')).join(token);
    }
    if (username && username.length >= 3) {
      text = text.split(username).join('<user>');
    }
    // 残余盘符绝对路径（C:\... 或 C:/...）
    text = text.replace(/[A-Za-z]:[\\/][^\s"']*/g, '<path>');
    // UNC
    text = text.replace(/\\\\[^\s"']*/g, '<path>');
    if (text.length > BUILDER_MAX_STREAM_CHARS) {
      text = `${text.slice(0, BUILDER_MAX_STREAM_CHARS)}\n<truncated>`;
    }
    return text;
  };
}

/** 二进制探测：出现 NUL 字节或非法 UTF-8 替换符比例过高即视为二进制。 */
function looksBinary(buffer) {
  if (buffer.includes(0)) return true;
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  let suspicious = 0;
  for (const byte of sample) {
    if (byte < 0x09) suspicious += 1;
  }
  return suspicious > 0;
}

/**
 * 原子应用补丁计划：逐条写入；任一条失败则按 previous 逆序还原。
 *
 * 单独抽成函数有两个目的：
 * 1. 写盘原语集中在一处，便于 D3b 持久化写点审计按「模块 + 函数名」逐行豁免；
 * 2. 回滚语义显式化——不允许留下半应用状态。
 *
 * @param {Array<{abs:string, content:string|Buffer, previous:Buffer|null}>} plan
 */
function applyPlanAtomically(plan) {
  const applied = [];
  try {
    for (const item of plan) {
      fs.writeFileSync(item.abs, item.content, 'utf8');
      applied.push(item);
    }
  } catch (err) {
    for (const item of applied.reverse()) {
      try {
        if (item.previous === null) fs.rmSync(item.abs, { force: true });
        else fs.writeFileSync(item.abs, item.previous);
      } catch {
        /* 回滚尽力而为，最终由 diff/Receipt 与清理兜底 */
      }
    }
    throw gatewayError('ERR_BUILDER_PATCH_INVALID', 'patch apply failed and rolled back');
  }
}

/**
 * 创建工具网关。
 *
 * @param {object} options
 * @param {string} options.runId
 * @param {string} options.repoRoot   隔离仓根（所有路径必须落在其内）
 * @param {string} options.root       隔离目录根（用于脱敏与清理）
 * @param {string[]} options.allowedPaths 冻结的可读可改相对路径白名单
 * @param {() => boolean} [options.isCancelled]
 */
function createBuilderToolGateway({ runId, repoRoot, root, allowedPaths, isCancelled }) {
  const allowed = new Set(allowedPaths || []);
  const counters = { read_file: 0, apply_patch: 0, run_test_plan: 0, inspect_diff: 0 };
  /** P0-4：每个 run 已消费的 patch_id——同一 patch_id 第二次调用必须被拒绝。 */
  const consumedPatchIds = new Set();
  let deniedCalls = 0;
  const sanitize = makeSanitizer({ repoRoot, root });

  /** 路径闸门：语法 + 白名单 + 控制面 + reparse + 包含性。 */
  function guardPath(relativePath, { allowMissing = false } = {}) {
    if (!isSafeRelativePath(relativePath)) {
      throw gatewayError('ERR_BUILDER_PATH_ESCAPE', 'unsafe relative path');
    }
    if (isControlPath(relativePath)) {
      throw gatewayError('ERR_BUILDER_CONTROL_DIR', 'control path denied');
    }
    if (!allowed.has(relativePath)) {
      throw gatewayError('ERR_BUILDER_PATH_NOT_ALLOWED', 'path not in allowlist');
    }
    return ISO.resolveInsideRepo(repoRoot, relativePath, { allowMissing });
  }

  function guard(handler) {
    return async function guarded(args) {
      try {
        return await handler(args || {});
      } catch (err) {
        deniedCalls += 1;
        throw err;
      }
    };
  }

  /** read_file：仅白名单文件，单文件 ≤64 KiB。 */
  const readFile = guard(async (args) => {
    counters.read_file += 1;
    const abs = guardPath(args.path);
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) throw gatewayError('ERR_BUILDER_REPARSE_POINT', 'reparse point');
    if (!st.isFile()) throw gatewayError('ERR_BUILDER_PATH_NOT_ALLOWED', 'not a regular file');
    if (st.size > BUILDER_MAX_READ_FILE_BYTES) {
      throw gatewayError('ERR_BUILDER_FILE_TOO_LARGE', 'file too large');
    }
    const buffer = fs.readFileSync(abs);
    if (looksBinary(buffer)) {
      throw gatewayError('ERR_BUILDER_PATCH_INVALID', 'binary file');
    }
    return { path: args.path, content: buffer.toString('utf8'), bytes: st.size };
  });

  /**
   * apply_patch：只接受结构化 patch。
   * - ≤10 文件、总 patch ≤256 KiB；
   * - 禁二进制、禁控制目录、禁白名单外路径；
   * - 原子：任一操作失败则整体回滚，绝不留半应用 patch。
   */
  const applyPatch = guard(async (args) => {
    counters.apply_patch += 1;
    // 先做路径预检：让路径类拒绝返回精确稳定码（PATH_ESCAPE / CONTROL_DIR），
    // 而不是被 Schema 的通用 PATCH_INVALID 掩盖。
    const rawOps = args && args.patch && Array.isArray(args.patch.operations) ? args.patch.operations : [];
    for (const op of rawOps) {
      const candidate = op && op.path;
      if (!isSafeRelativePath(candidate)) {
        throw gatewayError('ERR_BUILDER_PATH_ESCAPE', 'unsafe relative path');
      }
      if (isControlPath(candidate)) {
        throw gatewayError('ERR_BUILDER_CONTROL_DIR', 'control path denied');
      }
    }
    // 体积预检：先于 Schema 复验，保证超限返回 PATCH_TOO_LARGE 而不是通用 INVALID
    if (args && args.patch && typeof args.patch === 'object') {
      let rawBytes = 0;
      try {
        rawBytes = Buffer.byteLength(JSON.stringify(args.patch), 'utf8');
      } catch {
        rawBytes = 0;
      }
      if (rawBytes > BUILDER_MAX_PATCH_BYTES) {
        throw gatewayError('ERR_BUILDER_PATCH_TOO_LARGE', 'patch too large');
      }
      for (const op of rawOps) {
        if (op && typeof op.content === 'string' && Buffer.byteLength(op.content, 'utf8') > BUILDER_MAX_PATCH_BYTES) {
          throw gatewayError('ERR_BUILDER_PATCH_TOO_LARGE', 'content too large');
        }
        for (const key of ['find', 'replace']) {
          if (op && typeof op[key] === 'string' && Buffer.byteLength(op[key], 'utf8') > BUILDER_MAX_PATCH_BYTES) {
            throw gatewayError('ERR_BUILDER_PATCH_TOO_LARGE', 'operation field too large');
          }
        }
      }
    }
    const parsed = BuilderPatchRequestSchema.safeParse(args.patch);
    if (!parsed.success) {
      throw gatewayError('ERR_BUILDER_PATCH_INVALID', 'patch schema invalid');
    }
    const patch = parsed.data;
    if (patch.run_id !== runId) {
      throw gatewayError('ERR_BUILDER_PATCH_INVALID', 'patch run mismatch');
    }
    if (consumedPatchIds.has(patch.patch_id)) {
      throw gatewayError('ERR_BUILDER_PATCH_REPLAY', 'patch_id already consumed for this run');
    }
    if (patch.operations.length > BUILDER_MAX_CHANGED_FILES) {
      throw gatewayError('ERR_BUILDER_TOO_MANY_FILES', 'too many operations');
    }
    const totalBytes = Buffer.byteLength(JSON.stringify(patch), 'utf8');
    if (totalBytes > BUILDER_MAX_PATCH_BYTES) {
      throw gatewayError('ERR_BUILDER_PATCH_TOO_LARGE', 'patch too large');
    }
    const touched = new Set();
    const plan = [];
    for (const op of patch.operations) {
      const abs = guardPath(op.path, { allowMissing: op.op === 'write_file' });
      if (touched.has(abs)) {
        throw gatewayError('ERR_BUILDER_PATCH_INVALID', 'duplicate target path');
      }
      touched.add(abs);
      if (op.op === 'write_file') {
        if (typeof op.content !== 'string') {
          throw gatewayError('ERR_BUILDER_PATCH_INVALID', 'write_file requires content');
        }
        if (Buffer.byteLength(op.content, 'utf8') > BUILDER_MAX_PATCH_BYTES) {
          throw gatewayError('ERR_BUILDER_PATCH_TOO_LARGE', 'content too large');
        }
        if (op.content.includes('\u0000')) {
          throw gatewayError('ERR_BUILDER_BINARY_PATCH', 'binary content');
        }
        let previous = null;
        if (fs.existsSync(abs)) {
          const st = fs.lstatSync(abs);
          if (st.isSymbolicLink()) throw gatewayError('ERR_BUILDER_REPARSE_POINT', 'reparse point');
          if (st.size > BUILDER_MAX_PATCH_BYTES) {
            throw gatewayError('ERR_BUILDER_FILE_TOO_LARGE', 'existing file too large');
          }
          previous = fs.readFileSync(abs);
          if (looksBinary(previous)) throw gatewayError('ERR_BUILDER_BINARY_PATCH', 'binary target');
        }
        plan.push({ kind: 'write_file', abs, path: op.path, content: op.content, previous });
        continue;
      }
      // replace_text：必须唯一命中
      if (typeof op.find !== 'string' || typeof op.replace !== 'string') {
        throw gatewayError('ERR_BUILDER_PATCH_INVALID', 'replace_text requires find/replace');
      }
      if (!fs.existsSync(abs)) {
        throw gatewayError('ERR_BUILDER_PATH_NOT_ALLOWED', 'replace target missing');
      }
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw gatewayError('ERR_BUILDER_REPARSE_POINT', 'reparse point');
      if (st.size > BUILDER_MAX_PATCH_BYTES) {
        throw gatewayError('ERR_BUILDER_FILE_TOO_LARGE', 'target too large');
      }
      const previous = fs.readFileSync(abs);
      if (looksBinary(previous)) throw gatewayError('ERR_BUILDER_BINARY_PATCH', 'binary target');
      const text = previous.toString('utf8');
      const first = text.indexOf(op.find);
      if (first < 0) {
        throw gatewayError('ERR_BUILDER_PATCH_INVALID', 'find not present');
      }
      if (text.indexOf(op.find, first + op.find.length) >= 0) {
        throw gatewayError('ERR_BUILDER_PATCH_INVALID', 'find not unique');
      }
      const nextText = text.slice(0, first) + op.replace + text.slice(first + op.find.length);
      if (nextText.includes('\u0000')) {
        throw gatewayError('ERR_BUILDER_BINARY_PATCH', 'binary content');
      }
      plan.push({ kind: 'replace_text', abs, path: op.path, content: nextText, previous });
    }
    // 原子应用：逐条写，失败则按 previous 逆序还原
    applyPlanAtomically(plan);
    // 只有真正应用成功才登记 patch_id（失败可换新 patch_id 重试）
    consumedPatchIds.add(patch.patch_id);
    return { patched_paths: plan.map((item) => item.path), operations: plan.length };
  });

  /**
   * run_test_plan：只跑预登记计划；不用 Shell；30s 超时；
   * stdout/stderr 各自限长并脱敏；网络能力由受信测试入口拆除（P0-1）。
   *
   * P0-3：取消必须是实时的——spawn 后持续轮询 isCancelled()（AbortSignal 语义），
   * 一旦取消立即终止真实测试 PID（abort + SIGKILL）并等待 close；宽限期内未退出
   * 返回 ERR_BUILDER_TERMINATION_PENDING；被取消的运行绝不签成 completed。
   */
  const runTestPlan = guard(async (args) => {
    counters.run_test_plan += 1;
    const plan = TEST_PLANS[args.test_plan_id];
    if (!plan) {
      throw gatewayError('ERR_BUILDER_TEST_PLAN_UNKNOWN', 'test plan not registered');
    }
    const argv = plan.argv.map((item) => item.replace('{repo_root}', repoRoot).replace('{test_entry}', REG.TEST_ENTRY_PATH));
    const startedAt = Date.now();
    const abort = new AbortController();
    let cancelRequested = false;
    let cancelledAt = 0;
    let childRef = null;
    const requestCancel = () => {
      if (cancelRequested) return;
      cancelRequested = true;
      cancelledAt = Date.now();
      try {
        abort.abort();
      } catch {
        /* ignore */
      }
      try {
        if (childRef) childRef.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    const poll = setInterval(() => {
      if (cancelRequested) return;
      if (isCancelled && isCancelled()) requestCancel();
    }, 50);
    const result = await new Promise((resolve, reject) => {
      let settled = false;
      let reaper = null;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        if (reaper) clearInterval(reaper);
        fn(value);
      };
      // kill 后宽限 5s 仍未退出 → 终止未决，绝不签 completed
      reaper = setInterval(() => {
        if (cancelRequested && Date.now() - cancelledAt > 5000) {
          settle(reject, gatewayError('ERR_BUILDER_TERMINATION_PENDING', 'test process did not terminate after cancel'));
        }
      }, 100);
      childRef = execFile(
        process.execPath,
        argv,
        {
          cwd: repoRoot,
          env: {
            PATH: process.env.PATH || '',
            SYSTEMROOT: process.env.SYSTEMROOT || '',
            TEMP: process.env.TEMP || '',
            TMP: process.env.TMP || '',
            NODE_OPTIONS: '',
            NO_COLOR: '1',
          },
          timeout: plan.timeout_ms,
          windowsHide: true,
          shell: false,
          maxBuffer: 4 * 1024 * 1024,
          signal: abort.signal,
        },
        (err, stdout, stderr) => {
          settle(resolve, {
            exit_code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
            timed_out: Boolean(err && (err.killed || err.signal === 'SIGTERM')),
            aborted: Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')),
            spawn_failed: Boolean(err && typeof err.code === 'string' && err.code !== 'ABORT_ERR'),
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
          });
        },
      );
      if (isCancelled && isCancelled()) {
        requestCancel();
      }
    }).finally(() => clearInterval(poll));
    const durationMs = Date.now() - startedAt;
    // 签结果前再核验一次取消：防止 resolve 与 cancel 竞态时谎报绿色结果。
    if (cancelRequested || result.aborted || (isCancelled && isCancelled())) {
      throw gatewayError('ERR_BUILDER_CANCELLED', 'test run cancelled');
    }
    if (result.spawn_failed) {
      throw gatewayError('ERR_BUILDER_TEST_SPAWN_FAILED', 'test spawn failed');
    }
    return {
      test_plan_id: plan.test_plan_id,
      exit_code: result.exit_code,
      passed: result.exit_code === 0 && !result.timed_out,
      timed_out: result.timed_out,
      duration_ms: durationMs,
      stdout_excerpt: sanitize(result.stdout),
      stderr_excerpt: sanitize(result.stderr),
    };
  });

  /**
   * inspect_diff：由宿主运行 Git。
   *
   * 关键：`git diff HEAD` **看不到未跟踪的新文件**——若 Builder 偷偷新建文件，
   * 单靠 diff 会漏掉。因此这里先取 `git status --porcelain -uall`（含 `??` 未跟踪），
   * 再对未跟踪文件单独合成 diff 块并计入行数与 SHA，任何路径不安全即 fail-closed。
   */
  const inspectDiff = guard(async () => {
    counters.inspect_diff += 1;
    let statusRaw;
    let diffText;
    try {
      statusRaw = String(ISO.runGit(repoRoot, ['status', '--porcelain=v1', '-uall', '-z']));
      diffText = String(ISO.runGit(repoRoot, ['diff', '--no-color', 'HEAD', '--']));
    } catch {
      throw gatewayError('ERR_BUILDER_DIFF_UNAVAILABLE', 'git diff unavailable');
    }
    const tracked = new Map();
    const untracked = [];
    for (const entry of statusRaw.split('\u0000')) {
      if (!entry) continue;
      const code = entry.slice(0, 2);
      const filePath = entry.slice(3).replace(/\\/g, '/');
      if (!filePath) continue;
      // 重命名/复制会拆成两个 NUL 段，语义复杂：直接 fail-closed
      if (code.includes('R') || code.includes('C')) {
        throw gatewayError('ERR_BUILDER_DIFF_UNAVAILABLE', 'rename or copy not supported');
      }
      if (!isSafeRelativePath(filePath)) {
        throw gatewayError('ERR_BUILDER_DIFF_UNAVAILABLE', 'diff contains unsafe path');
      }
      if (code === '??') {
        untracked.push(filePath);
      } else {
        tracked.set(filePath, code);
      }
    }
    const files = [];
    let addedTotal = 0;
    let removedTotal = 0;
    const pushFile = (filePath, added, removed) => {
      files.push({ path: filePath, added_lines: added, removed_lines: removed });
      addedTotal += added;
      removedTotal += removed;
    };
    // 已跟踪文件的增删行数
    if (tracked.size > 0) {
      let nameStatus;
      try {
        nameStatus = String(ISO.runGit(repoRoot, ['diff', '--numstat', 'HEAD', '--']));
      } catch {
        throw gatewayError('ERR_BUILDER_DIFF_UNAVAILABLE', 'git numstat unavailable');
      }
      for (const line of nameStatus.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split('\t');
        if (parts.length < 3) continue;
        const added = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10);
        const removed = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10);
        const filePath = parts[2].replace(/\\/g, '/');
        if (!isSafeRelativePath(filePath)) {
          throw gatewayError('ERR_BUILDER_DIFF_UNAVAILABLE', 'diff contains unsafe path');
        }
        pushFile(filePath, Number.isFinite(added) ? added : 0, Number.isFinite(removed) ? removed : 0);
      }
    }
    // 未跟踪新文件：自行合成 diff 块（`git diff HEAD` 不包含它们）
    const untrackedBlocks = [];
    for (const filePath of untracked) {
      const abs = ISO.resolveInsideRepo(repoRoot, filePath, { allowMissing: true });
      let buffer;
      try {
        buffer = fs.readFileSync(abs);
      } catch {
        throw gatewayError('ERR_BUILDER_DIFF_UNAVAILABLE', 'untracked file unreadable');
      }
      if (looksBinary(buffer)) {
        throw gatewayError('ERR_BUILDER_BINARY_PATCH', 'untracked binary file');
      }
      const text = buffer.toString('utf8');
      const lines = text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
      pushFile(filePath, lines, 0);
      untrackedBlocks.push(
        [
          `diff --git a/${filePath} b/${filePath}`,
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${filePath}`,
          `@@ -0,0 +1,${lines} @@`,
          ...text.split('\n').filter((_, i, arr) => !(i === arr.length - 1 && arr[i] === '')).map((l) => `+${l}`),
        ].join('\n'),
      );
    }
    if (files.length === 0) {
      throw gatewayError('ERR_BUILDER_DIFF_UNAVAILABLE', 'empty diff');
    }
    if (files.length > BUILDER_MAX_CHANGED_FILES) {
      throw gatewayError('ERR_BUILDER_TOO_MANY_FILES', 'diff touches too many files');
    }
    const combinedText = untrackedBlocks.length > 0 ? `${diffText}${diffText.endsWith('\n') ? '' : '\n'}${untrackedBlocks.join('\n')}\n` : diffText;
    const diffSha = `sha256:${crypto.createHash('sha256').update(combinedText, 'utf8').digest('hex')}`;
    const truncated = combinedText.length > BUILDER_MAX_DIFF_CHARS;
    const excerpt = truncated ? `${combinedText.slice(0, BUILDER_MAX_DIFF_CHARS)}\n<truncated>` : combinedText;
    return {
      files,
      added_lines_total: addedTotal,
      removed_lines_total: removedTotal,
      diff_excerpt: sanitize(excerpt),
      diff_truncated: truncated,
      diff_sha256: diffSha,
    };
  });

  const tools = Object.freeze({ read_file: readFile, apply_patch: applyPatch, run_test_plan: runTestPlan, inspect_diff: inspectDiff });

  return {
    /** 调用工具（未知工具 fail-closed 并计入 denied）。 */
    async call(toolName, args) {
      const handler = tools[toolName];
      if (!handler) {
        deniedCalls += 1;
        throw gatewayError('ERR_BUILDER_TOOL_UNKNOWN', 'tool not registered');
      }
      return handler(args);
    },
    /** 宿主观测计数（Receipt 只采信这里）。 */
    getCounters() {
      return { ...counters, denied: deniedCalls };
    },
    listTools() {
      return Object.keys(tools);
    },
    sanitize,
  };
}

module.exports = { createBuilderToolGateway, TEST_PLANS, makeSanitizer, looksBinary };
