'use strict';
/**
 * M6A A1 · Pi AgentRuntime Worker 宿主（安全边界 PoC，A1 closeout 修订）。
 *
 * 仿照 electron/lib/scene/scene-worker-host.cjs 的三重隔离模式：
 * - 引擎验真：spawn 前逐文件 SHA-256 核对 node_modules 内 @earendil-works 运行时
 *   闭包与 electron/vendor/pi-agent-engine-manifest.json（P0-3：不再只看版本号，
 *   宿主自建 engine evidence，不信任 Worker 自报）；
 * - 进程隔离：以 standalone Node（禁止 electron.exe 冒充）+ Node permission model 启动 worker；
 * - 文件隔离：一次性临时目录，worker 只对它有写权限；env 裁剪到最小集；
 * - 授权前置：授权窗口过期在 spawn 前拒绝（P0-1，零 spawn 零模型调用）；
 * - 取消真实化：cancel 可达真实子进程句柄，SIGKILL 后确认 PID 消失，
 *   宽限期未退出如实回报 ERR_AGENT_RUNTIME_TERMINATION_PENDING（P0-2）；
 * - 结果校验：stdout 单帧 JSON 必须通过 kernel 协议 Schema 且绑定 run_id / engine 指纹；
 *   对外只回稳定码与固定脱敏文案，不外传原始异常 / stderr / 路径（P0-4）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const KERNEL = require(path.join(__dirname, '..', '..', 'vendor', 'kernel-main.cjs'));
const PROTO = require('./pi-worker-protocol.cjs');

const WORKER_ENTRY = path.join(__dirname, 'pi-worker-entry.cjs');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const NODE_MODULES_DIR = path.join(REPO_ROOT, 'node_modules');
const VENDOR_DIR = path.join(REPO_ROOT, 'electron', 'vendor');
const AGENT_LIB_DIR = path.dirname(WORKER_ENTRY);
const ENGINE_MANIFEST_PATH = path.join(VENDOR_DIR, 'pi-agent-engine-manifest.json');

const WORKER_STDOUT_LIMIT = 4 * 1024 * 1024;
const NODE_PROBE_TIMEOUT_MS = 10_000;
/** P0-2：SIGKILL 后等待子进程消失的宽限期；超时如实回报 termination pending。 */
const TERMINATION_GRACE_MS = 2_000;
/** P0-4：临时目录删除失败后的后台监督重试上限。 */
const CLEANUP_SUPERVISION_ATTEMPTS = 15;

const NODE_MIN = KERNEL.AGENT_RUNTIME_PINNED.node_min; // '22.19.0'
const PI_PACKAGE_DIR = path.join(NODE_MODULES_DIR, '@earendil-works', 'pi-agent-core');

// ---------------------------------------------------------------------------
// Node 运行时解析与探测（事实卡 §5：不得把 electron.exe 冒充 Node）
// ---------------------------------------------------------------------------

function isWindows() {
  return process.platform === 'win32';
}

function looksLikeElectronBinary(p) {
  const base = path.basename(String(p || '')).toLowerCase();
  return base.startsWith('electron') || base.includes('electron.exe');
}

function resolveNodeExecutablePath() {
  // 显式覆盖（测试/运维）：原样信任操作者指定的路径，探测失败会得到稳定错误码。
  const override = process.env.GP_AGENT_NODE_PATH;
  if (override && override.trim()) return override.trim();
  const candidates = isWindows()
    ? [
        'C:\\Program Files\\nodejs\\node.exe',
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
      ]
    : ['/usr/local/bin/node', '/usr/bin/node', '/opt/homebrew/bin/node'];
  for (const c of candidates) {
    if (c && !looksLikeElectronBinary(c) && fs.existsSync(c)) return c;
  }
  return null;
}

function parseSemver(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function semverAtLeast(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i];
  }
  return true;
}

const probeCache = new Map();

function probeNodeRuntime(nodePath) {
  if (!nodePath) {
    return Promise.resolve({ ok: false, reason: 'ERR_AGENT_RUNTIME_NODE_UNSUPPORTED', message: 'no standalone Node executable found', version: null });
  }
  const cached = probeCache.get(nodePath);
  if (cached) return cached;
  const promise = new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (!settled) {
        settled = true;
        probeCache.set(nodePath, res);
        resolve(res);
      }
    };
    let child;
    try {
      child = spawn(nodePath, ['-p', 'process.version'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (_err) {
      finish({ ok: false, reason: 'ERR_AGENT_RUNTIME_NODE_UNSUPPORTED', message: 'node probe spawn failed', version: null });
      return;
    }
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok: false, reason: 'ERR_AGENT_RUNTIME_NODE_UNSUPPORTED', message: 'node probe timed out', version: null });
    }, NODE_PROBE_TIMEOUT_MS);
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
      if (stdout.length > 1024) child.kill('SIGKILL');
    });
    child.on('error', (_err) => {
      clearTimeout(timer);
      finish({ ok: false, reason: 'ERR_AGENT_RUNTIME_NODE_UNSUPPORTED', message: 'node probe failed', version: null });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const version = stdout.trim().split('\n')[0] || '';
      if (!semverAtLeast(version, NODE_MIN)) {
        finish({ ok: false, reason: 'ERR_AGENT_RUNTIME_NODE_UNSUPPORTED', message: `Node ${version || 'unknown'} below pinned minimum ${NODE_MIN}`, version });
        return;
      }
      finish({ ok: true, version });
    });
  });
  probeCache.set(nodePath, promise);
  return promise;
}

// ---------------------------------------------------------------------------
// 引擎验真（P0-3：manifest 逐文件 SHA-256，每次 spawn 前执行，不缓存）
// ---------------------------------------------------------------------------

function sha256File(absPath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(absPath);
    stream.on('data', (c) => hash.update(c));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function driftError(reason) {
  return codeError('ERR_AGENT_RUNTIME_ENGINE_DRIFT', reason);
}

/** 宿主自建 engine evidence（不信任 Worker 自报）；同时校验 Worker 回执中的 engine 块。 */
async function verifyEngine() {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(ENGINE_MANIFEST_PATH, 'utf8'));
  } catch (_err) {
    throw driftError('pi engine manifest missing or unreadable');
  }
  const pinned = KERNEL.AGENT_RUNTIME_PINNED;
  const mp = manifest.pinned || {};
  if (
    mp.package_version !== pinned.package_version
    || mp.commit_sha !== pinned.commit_sha
    || mp.integrity !== pinned.integrity
    || mp.adapter_version !== pinned.adapter_version
  ) {
    throw driftError('engine manifest pinned block does not match kernel AGENT_RUNTIME_PINNED');
  }
  const files = Array.isArray(manifest.runtime_files) ? manifest.runtime_files : [];
  if (files.length === 0) {
    throw driftError('engine manifest carries no runtime_files closure');
  }
  for (const f of files) {
    if (!f || typeof f.path !== 'string' || typeof f.sha256 !== 'string' || f.sha256.length !== 64) {
      throw driftError('engine manifest file entry malformed');
    }
    const abs = path.join(REPO_ROOT, f.path);
    let actual;
    try {
      actual = await sha256File(abs);
    } catch (_err) {
      throw driftError('pinned engine file is missing');
    }
    if (actual !== f.sha256) {
      throw driftError('pinned engine file content drifted');
    }
  }
  // 版本号仍单独复核（防 manifest 生成后被降级覆盖）。
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PI_PACKAGE_DIR, 'package.json'), 'utf8'));
    if (pkg.version !== pinned.package_version) {
      throw driftError('pi-agent-core package version does not match pinned version');
    }
  } catch (err) {
    if (err && err.code === 'ERR_AGENT_RUNTIME_ENGINE_DRIFT') throw err;
    throw driftError('pi-agent-core package.json unreadable');
  }
  return {
    files_verified: files.length,
    generated_at: manifest.generated_at || null,
    pinned: {
      package_version: pinned.package_version,
      commit_sha: pinned.commit_sha,
      integrity: pinned.integrity,
      adapter_version: pinned.adapter_version,
    },
  };
}

// ---------------------------------------------------------------------------
// Worker 启动
// ---------------------------------------------------------------------------

function codeError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

function buildWorkerEnv() {
  const env = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function collect(stream, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    stream.on('data', (c) => {
      total += c.length;
      if (total <= limit) chunks.push(c);
    });
    stream.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), truncated: total > limit }));
  });
}

function validateEngineBlock(receipt) {
  const p = KERNEL.AGENT_RUNTIME_PINNED;
  const e = receipt && receipt.engine;
  return !!e
    && e.package_version === p.package_version
    && e.commit_sha === p.commit_sha
    && e.integrity === p.integrity
    && e.adapter_version === p.adapter_version;
}

/** P0-4：对外固定脱敏文案（按稳定码映射），原始异常/路径不进入任何对外帧。 */
function sanitizedFailureMessage(code) {
  const map = {
    ERR_AGENT_RUNTIME_WORKER_TIMEOUT: 'worker exceeded time budget',
    ERR_AGENT_RUNTIME_WORKER_OUTPUT_OVERFLOW: 'worker output exceeded cap',
    ERR_AGENT_RUNTIME_WORKER_SPAWN_FAILED: 'worker spawn failed',
    ERR_AGENT_RUNTIME_TERMINATION_PENDING: 'worker did not terminate within grace period',
  };
  return map[code] || 'worker execution failed (details withheld; see stable error_code)';
}

function emptyPayload() {
  return { result: null, candidates: [], receipt: null, events: [], gate_log: [], probe: null };
}

function baseFrame(pid, nodeVersion, tempDirCleaned) {
  return { pid: pid ?? null, node_version: nodeVersion ?? null, temp_dir_cleaned: tempDirCleaned };
}

function failedFrame(pid, nodeVersion, tempDirCleaned, code) {
  return {
    ...baseFrame(pid, nodeVersion, tempDirCleaned),
    status: 'failed',
    error_code: code,
    error_message: sanitizedFailureMessage(code),
    ...emptyPayload(),
  };
}

/**
 * 运行一次 Pi worker。
 * @param {object} opts
 * @param {object} opts.request  AgentWorkerRequest（kernel Schema 形状，含 tool_allowlist）
 * @param {string} [opts.mode]   内部测试模式：'hang' | 'permission_probe'（不进 A0 Schema，由宿主注入）
 * @param {number} [opts.timeoutMs]
 * @param {object} [opts.modelBridge] A2 父进程模型桥：提供 handleRequest(frame)->Promise<response> 时
 *   走 duplex framed protocol（init/ready/model_request/model_response/result）；
 *   缺省保持 A1 legacy 单帧协议。
 * @returns {{promise: Promise<object>, cancel: Function, pid: (number|null)}}
 */
function runPiWorker({ request, mode, timeoutMs, modelBridge } = {}) {
  const parsed = KERNEL.AgentWorkerRequestSchema.safeParse(request);
  if (!parsed.success) {
    throw codeError('ERR_AGENT_RUNTIME_REQUEST_INVALID', 'AgentWorkerRequest failed schema validation');
  }
  const wireRequest = { ...parsed.data };
  if (mode) wireRequest.mode = mode;
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : wireRequest.limits.timeout_ms;

  // P0-2：child / cancelled 提升到 runPiWorker 共享作用域，cancel 句柄必须可达真实子进程。
  let cancelled = false;
  let child = null;
  let settled = false;
  let timedOut = false;
  let settleFns = null;
  const promise = new Promise((resolve, reject) => {
    settleFns = { resolve, reject };
  });
  const resolveFrame = (frame) => {
    if (!settled) {
      settled = true;
      settleFns.resolve(frame);
    }
  };
  const rejectWith = (err) => {
    if (!settled) {
      settled = true;
      settleFns.reject(err);
    }
  };
  // A2 closeout P0-2：run_started 事件必须等真实 spawn 完成后再发，否则 worker_pid 恒为 null。
  let markSpawned;
  const whenSpawned = new Promise((resolve) => {
    markSpawned = resolve;
  });

  const cancel = () => {
    cancelled = true;
    const c = child;
    if (c && c.exitCode === null && c.signalCode === null) {
      try {
        c.kill('SIGKILL');
      } catch (_err) {
        // 进程已退出时忽略。
      }
      const pid = c.pid;
      if (pid) {
        // P0-2：宽限期内 PID 必须消失；否则如实回报 termination pending，不伪报 cancelled。
        const watchdog = setTimeout(() => {
          if (settled) return;
          let alive = false;
          try {
            process.kill(pid, 0);
            alive = true;
          } catch (_err) {
            alive = false;
          }
          if (alive) {
            resolveFrame(failedFrame(pid, null, false, 'ERR_AGENT_RUNTIME_TERMINATION_PENDING'));
          }
        }, TERMINATION_GRACE_MS);
        watchdog.unref();
      }
    }
  };

  (async () => {
    try {
      if (cancelled) {
        markSpawned();
        resolveFrame({ ...baseFrame(null, null, false), status: 'cancelled', error_code: null, error_message: null, ...emptyPayload() });
        return;
      }
      const nodePath = resolveNodeExecutablePath();
      const probe = await probeNodeRuntime(nodePath);
      if (!probe.ok) {
        throw codeError(probe.reason, 'node runtime probe failed');
      }
      if (cancelled) {
        markSpawned();
        resolveFrame({ ...baseFrame(null, probe.version, false), status: 'cancelled', error_code: null, error_message: null, ...emptyPayload() });
        return;
      }
      // P0-1：授权窗口过期必须在 spawn 前拒绝（零 spawn、零模型调用）。
      const expiresAtMs = Date.parse(wireRequest.expires_at);
      if (Number.isFinite(expiresAtMs) && Date.now() > expiresAtMs) {
        throw codeError('ERR_AGENT_RUNTIME_AUTHORIZATION_EXPIRED', 'authorization window expired before worker spawn');
      }
      // P0-3：manifest 逐文件验真，失败即 drift、零 spawn。
      const engineEvidence = await verifyEngine();
      if (cancelled) {
        markSpawned();
        resolveFrame({ ...baseFrame(null, probe.version, false), status: 'cancelled', error_code: null, error_message: null, ...emptyPayload() });
        return;
      }

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-agent-'));
      // P0-4：删除后以存在性检查为准，只有目录确实消失才允许 temp_dir_cleaned=true。
      const cleanup = () => {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch (_err) {
          // 删除失败交由后台监督器重试；结果以 existsSync 为准。
        }
        return !fs.existsSync(tempDir);
      };
      const superviseCleanup = () => {
        if (!fs.existsSync(tempDir)) return;
        let attempts = 0;
        const supervisor = setInterval(() => {
          attempts += 1;
          try {
            fs.rmSync(tempDir, { recursive: true, force: true });
          } catch (_err) {
            // 继续重试直至上限。
          }
          if (!fs.existsSync(tempDir) || attempts >= CLEANUP_SUPERVISION_ATTEMPTS) {
            clearInterval(supervisor);
          }
        }, 2_000);
        supervisor.unref();
      };

      const args = [
        '--permission',
        `--allow-fs-read=${NODE_MODULES_DIR}`,
        `--allow-fs-read=${VENDOR_DIR}`,
        `--allow-fs-read=${AGENT_LIB_DIR}`,
        `--allow-fs-read=${tempDir}`,
        `--allow-fs-write=${tempDir}`,
        WORKER_ENTRY,
      ];
      try {
        child = spawn(nodePath, args, {
          cwd: tempDir,
          env: buildWorkerEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (_err) {
        const cleaned = cleanup();
        if (!cleaned) superviseCleanup();
        throw codeError('ERR_AGENT_RUNTIME_WORKER_SPAWN_FAILED', 'worker spawn failed');
      }
      markSpawned();

      const isBrokered = modelBridge !== undefined && modelBridge !== null;
      const stderrPromise = collect(child.stderr, 64 * 1024);
      let stdoutPromise = null;
      let finalFrame = null;
      let protocolErrorCode = null;

      if (isBrokered) {
        // A2：duplex framed protocol。首行发 init 帧，此后按帧收发；
        // 模型请求经 modelBridge.handleRequest 回填 model_response。
        const reader = PROTO.createFrameReader(child.stdout);
        child.stdin.on('error', () => {
          // worker 侧退出导致的 EPIPE 由 close 路径统一收口。
        });
        child.stdin.write(PROTO.encodeFrame({ f: 'init', request: wireRequest }));
        (async () => {
          try {
            for (;;) {
              // eslint-disable-next-line no-await-in-loop
              const next = await reader[Symbol.asyncIterator]().next();
              if (next.done) return;
              const parsedFrame = PROTO.AgentWorkerFrameSchema.safeParse(next.value);
              if (!parsedFrame.success) {
                protocolErrorCode = 'ERR_AGENT_FRAME_PROTOCOL_VIOLATION';
                try { child.kill('SIGKILL'); } catch (_err) { /* 已退出 */ }
                return;
              }
              const f = parsedFrame.data;
              if (f.f === 'ready') {
                if (f.protocol !== KERNEL.AGENT_WORKER_PROTOCOL_VERSION || f.run_id !== wireRequest.run_id || f.pid !== child.pid) {
                  protocolErrorCode = 'ERR_AGENT_RUNTIME_WORKER_RESULT_INVALID';
                  try { child.kill('SIGKILL'); } catch (_err) { /* 已退出 */ }
                  return;
                }
              } else if (f.f === 'model_request') {
                let response;
                try {
                  response = await modelBridge.handleRequest(f);
                } catch (err) {
                  response = { ok: false, error_code: (err && err.code) || 'ERR_AGENT_MODEL_BRIDGE_FAILED' };
                }
                try {
                  const ok = response && response.ok !== false;
                  child.stdin.write(PROTO.encodeFrame({
                    f: 'model_response',
                    request_id: f.request_id,
                    ok,
                    content: ok ? response.content || [] : undefined,
                    stop_reason: ok ? response.stop_reason || 'stop' : undefined,
                    error_code: ok ? undefined : ((response && response.error_code) || 'ERR_AGENT_MODEL_BRIDGE_FAILED'),
                  }));
                } catch (_err) {
                  // stdin 已死：由 close 路径收口。
                }
              } else if (f.f === 'result') {
                finalFrame = f;
                return;
              }
              // progress 帧：审计事件随 result 帧整体回传，此处无需暂存。
            }
          } catch (err) {
            protocolErrorCode = (err && err.code) || 'ERR_AGENT_FRAME_INVALID';
            try { child.kill('SIGKILL'); } catch (_inner) { /* 已退出 */ }
          }
        })();
      } else {
        // A1 legacy：单帧请求 + 最终单帧结果。
        stdoutPromise = collect(child.stdout, WORKER_STDOUT_LIMIT);
        child.stdin.on('error', () => {
          // stdin EPIPE 由 close 路径统一折叠为稳定错误码。
        });
        child.stdin.end(`${JSON.stringify(wireRequest)}\n`);
      }

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch (_err) {
          // 已退出。
        }
      }, timeout);

      child.on('close', () => {
        clearTimeout(timer);
        (async () => {
          const tempDirCleaned = cleanup();
          if (!tempDirCleaned) superviseCleanup();
          const stdoutResult = stdoutPromise
            ? await stdoutPromise
            : { text: '', truncated: false };
          const { text: stdoutText, truncated: stdoutTruncated } = stdoutResult;
          await stderrPromise; // 仅用于管道排空，原始 stderr 不对外回传（P0-4）。

          if (cancelled) {
            resolveFrame({ ...baseFrame(child.pid, probe.version, tempDirCleaned), status: 'cancelled', error_code: null, error_message: null, ...emptyPayload() });
            return;
          }
          if (timedOut) {
            resolveFrame(failedFrame(child.pid, probe.version, tempDirCleaned, 'ERR_AGENT_RUNTIME_WORKER_TIMEOUT'));
            return;
          }
          if (protocolErrorCode) {
            // A2：协议破坏（未知帧/坏 JSON/超尺寸/run_id 不符）一律 fail-closed。
            resolveFrame(failedFrame(child.pid, probe.version, tempDirCleaned, protocolErrorCode));
            return;
          }
          if (!isBrokered && stdoutTruncated) {
            resolveFrame(failedFrame(child.pid, probe.version, tempDirCleaned, 'ERR_AGENT_RUNTIME_WORKER_OUTPUT_OVERFLOW'));
            return;
          }

          let frame;
          if (isBrokered) {
            if (!finalFrame) {
              resolveFrame(failedFrame(child.pid, probe.version, tempDirCleaned, 'ERR_AGENT_RUNTIME_WORKER_FAILED'));
              return;
            }
            frame = finalFrame;
          } else {
            try {
              frame = JSON.parse(stdoutText);
            } catch (_err) {
              resolveFrame(failedFrame(child.pid, probe.version, tempDirCleaned, 'ERR_AGENT_RUNTIME_WORKER_FAILED'));
              return;
            }
          }

          if (!frame || frame.protocol !== KERNEL.AGENT_WORKER_PROTOCOL_VERSION || frame.run_id !== wireRequest.run_id) {
            resolveFrame(failedFrame(child.pid, probe.version, tempDirCleaned, 'ERR_AGENT_RUNTIME_WORKER_RESULT_INVALID'));
            return;
          }

          if (mode === 'permission_probe') {
            if (!frame.probe || !Array.isArray(frame.probe.attempts)) {
              resolveFrame(failedFrame(child.pid, probe.version, tempDirCleaned, 'ERR_AGENT_RUNTIME_WORKER_RESULT_INVALID'));
              return;
            }
            resolveFrame({
              ...baseFrame(child.pid, probe.version, tempDirCleaned),
              status: 'completed',
              error_code: null,
              error_message: null,
              ...emptyPayload(),
              probe: frame.probe,
            });
            return;
          }

          const resultParsed = KERNEL.AgentWorkerResultSchema.safeParse(frame.result);
          if (!resultParsed.success) {
            resolveFrame(failedFrame(child.pid, probe.version, tempDirCleaned, 'ERR_AGENT_RUNTIME_WORKER_RESULT_INVALID'));
            return;
          }
          const candidates = [];
          for (const c of Array.isArray(frame.candidates) ? frame.candidates : []) {
            const cp = KERNEL.AgentCandidateEnvelopeSchema.safeParse(c);
            if (!cp.success) {
              resolveFrame(failedFrame(child.pid, probe.version, tempDirCleaned, 'ERR_AGENT_RUNTIME_WORKER_RESULT_INVALID'));
              return;
            }
            candidates.push(cp.data);
          }
          let receipt = null;
          if (frame.receipt !== null && frame.receipt !== undefined) {
            const rp = KERNEL.AgentRunReceiptSchema.safeParse(frame.receipt);
            if (!rp.success || !validateEngineBlock(rp.data)) {
              resolveFrame(failedFrame(child.pid, probe.version, tempDirCleaned, 'ERR_AGENT_RUNTIME_WORKER_RESULT_INVALID'));
              return;
            }
            // P0-3：engine evidence 由宿主自己的验真结果构造，不信任 Worker 自报。
            receipt = { ...rp.data, engine: engineEvidence.pinned, temp_dir_cleaned: tempDirCleaned, worker_pid: child.pid };
          }

          resolveFrame({
            ...baseFrame(child.pid, probe.version, tempDirCleaned),
            status: resultParsed.data.status,
            error_code: resultParsed.data.error_code,
            error_message: frame.error_message ? String(frame.error_message).slice(0, 200) : null,
            result: resultParsed.data,
            candidates,
            receipt,
            events: Array.isArray(frame.events) ? frame.events : [],
            gate_log: Array.isArray(frame.gate_log) ? frame.gate_log : [],
            probe: null,
          });
        })().catch((err) => {
          rejectWith(err);
        });
      });
    } catch (err) {
      markSpawned();
      rejectWith(err);
    }
  })();

  return {
    promise,
    cancel,
    whenSpawned,
    get pid() {
      return child ? child.pid : null;
    },
  };
}

module.exports = {
  resolveNodeExecutablePath,
  probeNodeRuntime,
  verifyEngine,
  runPiWorker,
  semverAtLeast,
  parseSemver,
  NODE_MIN,
  WORKER_ENTRY,
  REPO_ROOT,
};
