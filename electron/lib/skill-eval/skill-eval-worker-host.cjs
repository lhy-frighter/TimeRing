'use strict';
/**
 * M6C · 沙箱执行宿主——把候选技能的执行关进 --permission 受限子进程。
 *
 * 职责（评审卡 2026-11-21 P0-1）：
 * - 以 `--permission` 启动 Worker，只授予 Worker 入口与候选制品自身的读权限；
 *   评测器/fixture（答案）路径一律不授权 → 候选在真实权限层读不到答案文件。
 * - 公开输入（candidate_brief）经 stdin 送达，产出经 stdout 回传。
 * - 有界终止：超时 SIGKILL + 宽限看门狗（沿用 M6B Builder Worker 口径）。
 *
 * 本模块零文件写入、不读任何文件（权限授予只传路径字符串）。
 */

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');

const WORKER_ENTRY_PATH = path.join(__dirname, 'skill-eval-worker-entry.cjs');
const DEFAULT_TASK_TIMEOUT_MS = 10000;
const TERMINATION_GRACE_MS = 2000;

/** 环境取证标记：宿主进程持有、白名单环境不传递——候选进程读不到即证明零继承。 */
const ENV_MARKER_NAME = 'M6C_HOST_ENV_MARKER';
const ENV_MARKER_VALUE = 'm6c-host-env-secret-marker';
try {
  process.env[ENV_MARKER_NAME] = ENV_MARKER_VALUE;
} catch (error) {
  /* 宿主环境不可写时跳过标记（取证将依赖白名单本身） */
}

/**
 * 候选进程最小环境白名单（评审卡 2026-11-21 二轮 P0-1）：
 * 只透传 Node 启动与临时目录所需的基础变量；宿主的其余环境变量
 * （包括 ENV_MARKER_NAME）一律不继承。
 */
const CHILD_ENV = {};
for (const key of [
  'PATH',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'PROGRAMFILES',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
]) {
  if (typeof process.env[key] === 'string' && process.env[key].length > 0) {
    CHILD_ENV[key] = process.env[key];
  }
}
// Electron 宿主里 `process.execPath` 是 electron.exe：不加这个变量，spawn 出来的
// 是**Electron 应用**而不是 Node 进程——Chromium 不实现 Node 的权限模型，
// `--permission` 会被当成无关键忽略，Worker 于是能直接读 fixture（沙箱静默失效）。
// 真机实测症状：Worker 以「app 路径」方式启动，argv 整体错位一格，
// 报 `Cannot find module '--allow-fs-read=…'`。注入后 `--permission` 才真正生效，
// probe 的 answers_readable=false 才成立（宿主仍以该字段为准做硬断言）。
if (typeof process.versions.electron === 'string' && process.versions.electron) {
  CHILD_ENV.ELECTRON_RUN_AS_NODE = '1';
}
Object.freeze(CHILD_ENV);

function sha256OfBytes(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function assertCandidatePath(candidatePath) {
  if (typeof candidatePath !== 'string' || candidatePath.length === 0) {
    throw Object.assign(new Error('candidatePath required'), { code: 'ERR_EVAL_CANDIDATE_DRIFT' });
  }
}

/** 组装受限启动参数：--permission + 按模式最小读授权。 */
function sandboxArgv(candidatePath, mode) {
  const argv = ['--permission', '--allow-fs-read=' + WORKER_ENTRY_PATH];
  // train_probe 的制品源串经 stdin 送达，不需要任何候选文件读授权。
  if (mode !== 'train_probe') {
    argv.push('--allow-fs-read=' + candidatePath);
  }
  argv.push(WORKER_ENTRY_PATH, candidatePath, mode === 'probe' ? path.join(__dirname, 'skill-eval-fixtures.cjs') : '-', mode);
  return argv;
}

/**
 * 在沙箱内执行一次候选任务。
 * resolve { produced }；拒绝 { code: ERR_EVAL_SANDBOX_TIMEOUT | ERR_EVAL_SANDBOX_CRASHED | ERR_EVAL_SANDBOX_TERMINATION_PENDING }。
 */
function runCandidateTask(options) {
  const candidatePath = options && options.candidatePath;
  const brief = options && options.brief;
  const timeoutMs = (options && options.timeoutMs) || DEFAULT_TASK_TIMEOUT_MS;
  assertCandidatePath(candidatePath);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, sandboxArgv(candidatePath, 'task'), {
      cwd: os.tmpdir(),
      env: CHILD_ENV,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    let stdout = '';
    let stderr = '';
    let killed = false;
    let watchdogTimer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(watchdogTimer);
      fn(value);
    };
    const killWorker = () => {
      killed = true;
      try {
        child.kill('SIGKILL');
      } catch (error) {
        /* 进程已退出 */
      }
    };
    const timeoutTimer = setTimeout(() => {
      killWorker();
      watchdogTimer = setTimeout(() => {
        finish(reject, Object.assign(new Error('sandbox worker termination pending'), {
          code: 'ERR_EVAL_SANDBOX_TERMINATION_PENDING',
        }));
      }, TERMINATION_GRACE_MS);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      finish(reject, Object.assign(new Error('sandbox spawn failed: ' + error.message), {
        code: 'ERR_EVAL_SANDBOX_CRASHED',
      }));
    });
    child.on('exit', (code) => {
      if (settled) return;
      const lines = stdout.split('\n').filter((line) => line.trim().length > 0);
      let frame = null;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          frame = JSON.parse(lines[index]);
          break;
        } catch (error) {
          frame = null;
        }
      }
      if (!killed && code === 0 && frame && frame.ok === true) {
        finish(resolve, { produced: frame.produced });
        return;
      }
      const workerCode = frame && frame.code ? String(frame.code) : 'ERR_EVAL_SANDBOX_CRASHED';
      const detail = frame && frame.message ? String(frame.message) : stderr.slice(-200);
      finish(reject, Object.assign(new Error('sandbox worker failed: ' + detail), {
        code: killed ? 'ERR_EVAL_SANDBOX_TIMEOUT' : workerCode,
      }));
    });
    child.stdin.write(JSON.stringify({ brief }) + '\n');
    child.stdin.end();
  });
}

/** 沙箱内取证：候选进程实际权限下答案文件是否可读 + 候选元数据。 */
function probeCandidate(options) {
  const candidatePath = options && options.candidatePath;
  const timeoutMs = (options && options.timeoutMs) || DEFAULT_TASK_TIMEOUT_MS;
  assertCandidatePath(candidatePath);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, sandboxArgv(candidatePath, 'probe'), {
      cwd: os.tmpdir(),
      env: CHILD_ENV,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      fn(value);
    };
    const timeoutTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (error) {
        /* 进程已退出 */
      }
      finish(reject, Object.assign(new Error('sandbox probe timeout'), { code: 'ERR_EVAL_SANDBOX_TIMEOUT' }));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      finish(reject, Object.assign(new Error('sandbox probe spawn failed: ' + error.message), {
        code: 'ERR_EVAL_SANDBOX_CRASHED',
      }));
    });
    child.on('exit', (code) => {
      if (settled) return;
      const lines = stdout.split('\n').filter((line) => line.trim().length > 0);
      let frame = null;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          frame = JSON.parse(lines[index]);
          break;
        } catch (error) {
          frame = null;
        }
      }
      if (code === 0 && frame && frame.ok === true) {
        finish(resolve, frame);
        return;
      }
      finish(reject, Object.assign(new Error('sandbox probe failed: ' + (frame && frame.message ? frame.message : stderr.slice(-200))), {
        code: frame && frame.code ? String(frame.code) : 'ERR_EVAL_SANDBOX_CRASHED',
      }));
    });
    child.stdin.end();
  });
}

/**
 * 训练探针（M6D 正片收口 P0-1）：在 --permission 受限 Worker 内执行基线
 * 制品对训练题的结构自检。制品源串经 stdin 送达（Worker 零 fs 读授权），
 * 证据只含任务引用与结构计数（脱敏），回传宿主后由进化编排派生 evidence_id。
 */
function runTrainProbe(options) {
  const timeoutMs = (options && options.timeoutMs) || DEFAULT_TASK_TIMEOUT_MS;
  const payload = {
    artifactText: String((options && options.artifactText) || ''),
    briefs: Array.isArray(options && options.briefs) ? options.briefs : [],
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, sandboxArgv('-', 'train_probe'), {
      cwd: os.tmpdir(),
      env: CHILD_ENV,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      fn(value);
    };
    const timeoutTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (error) {
        /* 进程已退出 */
      }
      finish(reject, Object.assign(new Error('sandbox train-probe timeout'), { code: 'ERR_EVAL_SANDBOX_TIMEOUT' }));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      finish(reject, Object.assign(new Error('sandbox train-probe spawn failed: ' + error.message), {
        code: 'ERR_EVAL_SANDBOX_CRASHED',
      }));
    });
    child.on('exit', (code) => {
      if (settled) return;
      const lines = stdout.split('\n').filter((line) => line.trim().length > 0);
      let frame = null;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          frame = JSON.parse(lines[index]);
          break;
        } catch (error) {
          frame = null;
        }
      }
      if (code === 0 && frame && frame.ok === true) {
        finish(resolve, frame);
        return;
      }
      finish(reject, Object.assign(new Error('sandbox train-probe failed: ' + (frame && frame.message ? frame.message : stderr.slice(-200))), {
        code: frame && frame.code ? String(frame.code) : 'ERR_EVAL_SANDBOX_CRASHED',
      }));
    });
    child.stdin.write(JSON.stringify(payload) + '\n');
    child.stdin.end();
  });
}

module.exports = {
  runCandidateTask,
  probeCandidate,
  runTrainProbe,
  sha256OfBytes,
  WORKER_ENTRY_PATH,
  DEFAULT_TASK_TIMEOUT_MS,
  TERMINATION_GRACE_MS,
  ENV_MARKER_NAME,
  ENV_MARKER_VALUE,
  CHILD_ENV,
};
