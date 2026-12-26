'use strict';

/**
 * M5B Scene Worker 宿主（主进程侧，m01421 §五；closeout 收紧见 HANDOVER M5B-1 §十）。
 *
 * - 以 ELECTRON_RUN_AS_NODE=1 生成纯 Node 子进程（无 Electron API）；
 * - 启动前逐文件核验 pinned OpenMAIC 运行产物清单（SHA-256），任何漂移 →
 *   ERR_SCENE_ENGINE_DRIFT，拒绝启动（engine 证据由宿主生成，不采信 Worker 自报）；
 * - 子进程以 Node permission model 运行：FS 读取仅限 vendor 与一次性临时目录、
 *   写入仅限临时目录、child_process/worker 线程默认拒绝；
 * - 子进程 cwd 为一次性临时目录；环境变量裁剪到最小集合（剥离密钥/代理/账户）；
 * - 请求经 stdin 传递（不落盘）；结果只从 stdout 读取（1MB 上限）；
 * - Worker 结果必须通过严格 SceneWorkerResultSchema，并绑定 run_id/scene_session_id/
 *   engine 元数据，任何不符 → ERR_SCENE_WORKER_RESULT_INVALID，零候选放行；
 * - 支持硬取消：cancel() 终止子进程，不是只在 UI 隐藏结果；
 * - 超时由宿主强制执行。
 */

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bundle = require('../../vendor/kernel-main.cjs');
const engineManifest = require('../../vendor/openmaic-engine-manifest.json');

const WORKER_RESULT_VERSION = 'gp-scene-worker-result-v1';
const WORKER_STDOUT_LIMIT = 1024 * 1024;

function buildWorkerEnv(extra = {}) {
  const allow = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TEMP', 'TMP', 'TMPDIR'];
  const env = { ELECTRON_RUN_AS_NODE: '1' };
  for (const key of allow) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

function fallbackResult(runId, sceneSessionId, errorCode) {
  return {
    version: WORKER_RESULT_VERSION,
    run_id: runId,
    scene_session_id: sceneSessionId,
    status: 'failed',
    engine: {
      kind: 'openmaic',
      project_id: engineManifest.project_id,
      commit_sha: engineManifest.commit_sha,
      adapter_version: engineManifest.adapter_version,
      components: [],
    },
    outlines: [],
    error_code: errorCode,
  };
}

function verifiedEngineEvidence() {
  return {
    kind: 'openmaic',
    project_id: engineManifest.project_id,
    commit_sha: engineManifest.commit_sha,
    adapter_version: engineManifest.adapter_version,
    components: ['@openmaic/generation'],
  };
}

/** 逐文件核验 pinned 产物清单；任何缺失/漂移都拒绝启动 Worker。 */
async function verifyEngineArtifacts(vendorRoot) {
  if (!engineManifest || engineManifest.version !== 1 || engineManifest.algorithm !== 'sha256') {
    throw new Error('ERR_SCENE_ENGINE_DRIFT');
  }
  if (engineManifest.commit_sha !== bundle.OPENMAIC_PINNED_COMMIT_SHA) {
    throw new Error('ERR_SCENE_ENGINE_DRIFT');
  }
  if (engineManifest.file_count < 100 || Object.keys(engineManifest.files).length !== engineManifest.file_count) {
    throw new Error('ERR_SCENE_ENGINE_DRIFT');
  }
  const entries = Object.entries(engineManifest.files);
  for (const [rel, expected] of entries) {
    const abs = path.join(vendorRoot, ...rel.split('/'));
    let digest;
    try {
      const data = await fs.promises.readFile(abs);
      digest = crypto.createHash('sha256').update(data).digest('hex');
    } catch {
      throw new Error('ERR_SCENE_ENGINE_DRIFT');
    }
    if (digest !== expected) throw new Error('ERR_SCENE_ENGINE_DRIFT');
  }
  return verifiedEngineEvidence();
}

/**
 * 运行一个 OpenMAIC Worker 子进程。
 *
 * closeout P0-1（第二次短收口）：返回明确的 {promise, cancel, pid} 句柄。
 * 旧实现把 cancel 挂在内层 promise 上、再返回 verifyPromise.then(...) 生成的新
 * Promise——属性不会随 Promise assimilation 传播，导致 cancel 不可达（实证
 * RETURN_CANCEL_TYPE=undefined）。现在 cancel 挂在句柄上，且在引擎验真阶段即可
 * 取消：置位后验真完成也绝不 spawn 子进程。
 *
 * @param {object} opts
 * @param {object} opts.request  发送给 Worker 的请求（含 run_id/scene_session_id/projection）
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.vendorRoot] pinned OpenMAIC 根目录
 * @returns {{promise:Promise<{pid:number, result:object, verifiedEngine:object, timedOut:boolean, cancelled:boolean}>, cancel:Function, pid:number}}
 */
function runSceneWorker({ request, timeoutMs = 120000, vendorRoot }) {
  if (!request || typeof request !== 'object') {
    return { promise: Promise.reject(new Error('ERR_PAYLOAD')), cancel: () => undefined, pid: -1 };
  }
  if (typeof vendorRoot !== 'string' || vendorRoot.length === 0) {
    return { promise: Promise.reject(new Error('ERR_SCENE_ENGINE_UNAVAILABLE')), cancel: () => undefined, pid: -1 };
  }

  const entry = path.join(__dirname, 'openmaic-worker-entry.cjs');
  let cancelled = false; // 验真阶段置位 → 验真完成后不再 spawn；子进程阶段 → 结果改判 cancelled
  let child = null;
  let tempDir = null;

  const cleanup = () => {
    if (!tempDir) return;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* 尽力清理 */
    }
    tempDir = null;
  };

  const cancelledResult = () => ({
    ...fallbackResult(request.run_id, request.scene_session_id, null),
    status: 'cancelled',
    error_code: null,
  });

  const promise = verifyEngineArtifacts(vendorRoot).then((verifiedEngine) => {
    if (cancelled) {
      // 验真期间已被取消：绝不 spawn（closeout P0-1-②），也不创建临时目录（P1）。
      return { pid: -1, result: cancelledResult(), verifiedEngine, timedOut: false, cancelled: true };
    }
    // P1：临时目录在验真成功后才创建——验真失败不遗留 gp-scene-* 目录。
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-scene-'));
    child = spawn(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${vendorRoot}`,
        `--allow-fs-read=${tempDir}`,
        `--allow-fs-write=${tempDir}`,
        entry,
      ],
      {
        cwd: tempDir,
        env: buildWorkerEnv({ GP_OPENMAIC_VENDOR_ROOT: vendorRoot }),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    // 请求经 stdin 传递，不落盘；子进程提前退出时写入失败由 error/close 处理。
    child.stdin.on('error', () => { /* EPIPE 等由 close 分支收敛 */ });
    try {
      child.stdin.write(JSON.stringify(request));
      child.stdin.end();
    } catch {
      /* 同上 */
    }

    let stdout = '';
    let timedOut = false;
    let settled = false;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* 已退出 */
        }
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        if (stdout.length < WORKER_STDOUT_LIMIT) stdout += String(chunk);
        if (stdout.length >= WORKER_STDOUT_LIMIT) {
          try {
            child.kill('SIGKILL');
          } catch {
            /* 已退出 */
          }
        }
      });

      const finish = (fallbackCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        let result = null;
        try {
          const parsed = JSON.parse(stdout);
          const checked = bundle.SceneWorkerResultSchema.safeParse(parsed);
          if (checked.success) {
            result = checked.data;
          }
        } catch {
          result = null;
        }
        // 严格绑定：Worker 结果必须属于本次请求，且 engine 自报与宿主验真结果一致。
        if (result) {
          const bindsOk =
            result.run_id === request.run_id &&
            result.scene_session_id === request.scene_session_id &&
            result.engine.commit_sha === verifiedEngine.commit_sha &&
            result.engine.adapter_version === verifiedEngine.adapter_version &&
            result.engine.project_id === verifiedEngine.project_id;
          if (!bindsOk) result = null;
        }
        if (!result) result = fallbackResult(request.run_id, request.scene_session_id, fallbackCode || 'ERR_SCENE_WORKER_RESULT_INVALID');
        if (timedOut) {
          result = { ...result, status: 'failed', error_code: 'ERR_SCENE_WORKER_TIMEOUT', outlines: [] };
        }
        if (cancelled) {
          result = { ...result, status: 'cancelled', error_code: null, outlines: [] };
        }
        cleanup();
        resolve({ pid: child.pid ?? -1, result, verifiedEngine, timedOut, cancelled });
      };

      child.on('error', () => finish('ERR_SCENE_WORKER_SPAWN'));
      child.on('close', (code) => finish(code === 0 ? null : 'ERR_SCENE_WORKER_FAILED'));
    });
  });

  return {
    promise,
    cancel() {
      cancelled = true;
      if (child) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* 已退出 */
        }
      }
    },
    get pid() {
      return child ? child.pid ?? -1 : -1;
    },
  };
}

module.exports = { runSceneWorker, buildWorkerEnv, verifyEngineArtifacts, WORKER_RESULT_VERSION };
