'use strict';

/**
 * M6B-2 · 真实 Agent Builder Worker 宿主（主进程侧会话管理）。
 *
 * 职责（全部宿主重算，不采信 Worker 自报）：
 * - spawn 前：消费一次性运行票据（错 run/job/baseline/engine/window/重放 → 零 spawn）；
 * - 引擎验真：pi-agent-core 固定版本清单 + Worker 侧文件承诺（漂移 → 零 spawn）；
 * - Node 运行时探针（版本下限）；
 * - 以最小环境 + --permission 白名单读 spawn 独立 Node 进程；
 * - duplex 分帧协议 + 单调序号 + strict 帧校验（超尺寸/未知帧/坏 JSON/重复序号 fail-closed）；
 * - 宿主帧入口逐帧复核三工具白名单（不信任 Worker 内层门）；
 * - read_file 请求转交注入的受限处理器（ctx.read_file）；
 * - 收集 emit_builder_plan / emit_builder_patch 帧；
 * - 取消（SIGKILL + 宽限监督）、超时、崩溃检测；临时目录清理并核验。
 *
 * 诚实口径：本宿主不信任 Worker 的任何自报事实；Receipt 的测试/diff/清理字段
 * 全部来自 M6B-1 宿主实测链路。
 */

const os = require('node:os');
const nodeFs = require('node:fs');
const nodePath = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');

const KERNEL = require('../../vendor/kernel-main.cjs');
const AGENT = require('../agent/pi-worker-host.cjs');
const PROTO = require('./agent-builder-protocol.cjs');

const REPO_ROOT = AGENT.REPO_ROOT;
const NODE_MODULES_DIR = nodePath.join(REPO_ROOT, 'node_modules');
const VENDOR_DIR = nodePath.join(REPO_ROOT, 'electron', 'vendor');
const BUILDER_LIB_DIR = __dirname;
const AGENT_LIB_DIR = nodePath.join(REPO_ROOT, 'electron', 'lib', 'agent');

const WORKER_ENTRY = nodePath.join(BUILDER_LIB_DIR, 'pi-builder-worker-entry.cjs');

/** 取消后等待进程退出的宽限时长；超时判 ERR_BUILDER_WORKER_TERMINATION_PENDING。 */
const TERMINATION_GRACE_MS = 2_000;
/** 默认会话超时（真实编排循环 + 3 次模型轮 + 读文件 RPC）。 */
const DEFAULT_SESSION_TIMEOUT_MS = 120_000;

function codeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function sha256File(absPath) {
  return crypto.createHash('sha256').update(nodeFs.readFileSync(absPath)).digest('hex');
}

/** Worker 侧引擎文件承诺：入口 + 协议两个文件的内容决定承诺值。 */
function computeLocalWorkerEngineCommitment() {
  const files = [
    { path: 'electron/lib/builder/pi-builder-worker-entry.cjs', sha256: sha256File(WORKER_ENTRY) },
    { path: 'electron/lib/builder/agent-builder-protocol.cjs', sha256: sha256File(nodePath.join(BUILDER_LIB_DIR, 'agent-builder-protocol.cjs')) },
  ];
  return KERNEL.computeWorkerEngineCommitment(files);
}

/** 最小环境：只保留运行所需变量（无代理、无凭据、无仓库路径泄漏）。 */
function buildWorkerEnv() {
  const env = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TEMP', 'TMP', 'TMPDIR', 'SYSTEMROOT']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/**
 * 创建 Worker 宿主。
 * @param {object} [options]
 * @param {() => Date|number|string} [options.now] 注入时钟。
 * @param {object} [options.broker] 运行票据 broker（createBuilderRunBroker）。
 * @param {typeof cp.spawn} [options.spawnImpl] 可注入 spawn（验证门用；默认真实 spawn）。
 * @param {string} [options.nodePathOverride] 覆盖 Node 可执行文件路径（验证门用）。
 */
function createPiBuilderWorkerHost({ now = () => new Date(), broker = null, spawnImpl = null, nodePathOverride = null } = {}) {
  if (!broker) {
    throw codeError('ERR_BUILDER_TICKET_INVALID', 'builder run broker is required');
  }
  const actualSpawn = spawnImpl || cp.spawn;

  /**
   * 发起一次 Worker 会话。
   * @param {object} params
   * @param {object} params.ticket 已签发票据（原文只在主进程）。
   * @param {object} params.job 与票据绑定的作业请求。
   * @param {string} [params.mode] Worker 测试模式（normal/hang/forge/...）。
   * @param {(relativePath: string) => Promise<string>} params.readFile 受限读处理器（来自 port ctx）。
   * @param {number} [params.timeoutMs] 会话超时。
   */
  function runSession({ ticket, job, mode = 'normal', readFile, timeoutMs = DEFAULT_SESSION_TIMEOUT_MS }) {
    const spawnCalls = [];
    if (!ticket || !job || typeof readFile !== 'function') {
      return failingSession(codeError('ERR_BUILDER_TICKET_INVALID', 'ticket, job and readFile are required'));
    }

    // P0-4：宿主帧入口的三工具白名单（独立于 Worker 内层门；空白名单 → 零读取零接收）。
    const toolAllowlist = new Set(Array.isArray(ticket.tool_allowlist) ? ticket.tool_allowlist : []);

    let child = null;
    let pid = null;
    let settled = false;
    let cancelled = false;
    let timedOut = false;
    let violation = null;
    let capturedSummary = null;
    let planPending = true;
    let patchPending = true;
    // 会话级计时器与临时目录清理器（cancel 的宽限看门狗也要用到）。
    const timers = [];
    let cleanupTemp = () => true;

    let resolvePlan;
    let rejectPlan;
    let resolvePatch;
    let rejectPatch;
    let resolveDone;
    let rejectDone;
    let resolveSpawned;
    let rejectSpawned;
    const planPromise = new Promise((resolve, reject) => { resolvePlan = resolve; rejectPlan = reject; });
    const patchPromise = new Promise((resolve, reject) => { resolvePatch = resolve; rejectPatch = reject; });
    const donePromise = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    const whenSpawned = new Promise((resolve, reject) => { resolveSpawned = resolve; rejectSpawned = reject; });
    // 防未处理拒绝：调用方只 await 它需要的子集。
    planPromise.catch(() => {});
    patchPromise.catch(() => {});
    donePromise.catch(() => {});
    whenSpawned.catch(() => {});

    function failAll(err) {
      if (settled) return;
      settled = true;
      rejectPlan(err);
      rejectPatch(err);
      rejectDone(err);
      // P0-1：启动前失败也必须唤醒 whenSpawned 的等待方（若有）。
      rejectSpawned(err);
    }

    const killWorker = () => {
      if (!child) return;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };

    // P0：有界终止流程（超时与取消共用）——SIGKILL 后宽限期内仍未确认退出，
    // 就让全部等待方收到 ERR_BUILDER_WORKER_TERMINATION_PENDING，绝不悬挂；
    // 清理责任保留（看门狗与退出路径都会清理临时目录）。
    let terminationWatchdog = null;
    const enforceBoundedTermination = () => {
      killWorker();
      if (terminationWatchdog) return;
      terminationWatchdog = setTimeout(() => {
        if (settled) return;
        violation = violation || codeError('ERR_BUILDER_WORKER_TERMINATION_PENDING', 'worker did not terminate within grace period');
        failAll(violation);
        for (const t of timers) clearTimeout(t);
        cleanupTemp();
      }, TERMINATION_GRACE_MS);
      terminationWatchdog.unref();
      timers.push(terminationWatchdog);
    };

    function failingSession(err) {
      const p = Promise.reject(err);
      p.catch(() => {});
      return {
        promise: p,
        planPromise: p,
        patchPromise: p,
        donePromise: p,
        whenSpawned: Promise.resolve(),
        cancel: () => {},
        pid: () => null,
        spawnCalls,
        ticketId: ticket && ticket.ticket_id ? ticket.ticket_id : null,
      };
    }

    // ---- 1) 引擎验真（同步部分：Worker 文件承诺；漂移 → 零 spawn）----
    let engineCommitment;
    try {
      engineCommitment = computeLocalWorkerEngineCommitment();
      if (engineCommitment !== ticket.worker_engine_commitment) {
        throw codeError('ERR_BUILDER_WORKER_ENGINE_DRIFT', 'worker file commitment drifted from ticket binding');
      }
    } catch (err) {
      return failingSession(err);
    }

    // ---- 2) 消费一次性票据（错 run/job/baseline/engine/window/重放 → 拒绝且零 spawn）----
    let consumedTicket;
    try {
      const proof = {
        run_id: job.run_id,
        job_commitment: KERNEL.computeBuilderJobCommitment(job),
        source_snapshot_commit: job.source_snapshot_commit,
        worker_engine_commitment: engineCommitment,
        allowed_paths: [...job.allowed_paths],
        tool_allowlist: [...ticket.tool_allowlist],
      };
      consumedTicket = broker.consume(ticket.ticket_id, proof).ticket;
    } catch (err) {
      return failingSession(codeError(err.code || 'ERR_BUILDER_TICKET_INVALID', err.message));
    }

    // ---- 3) 会话主链：引擎清单验真 → Node 探针 → spawn → duplex 泵 ----
    // P0-1：整条启动链包进同一个 try——任何一步失败（引擎漂移 / Node 探针 /
    // spawn 失败 / 启动前取消）都让 plan/patch/done 三个等待方收到稳定错误，
    // 绝不悬挂；同时清理临时目录并杀掉半启动进程。
    const promise = (async () => {
      try {
        // pi-agent-core 固定版本清单校验（复用 M6A 已验真逻辑；漂移 → 零 spawn）。
        try {
          const maybe = AGENT.verifyEngine();
          if (maybe && typeof maybe.then === 'function') await maybe;
        } catch (err) {
          throw codeError('ERR_BUILDER_WORKER_ENGINE_DRIFT', `pi engine verification failed: ${err && err.code ? err.code : 'drift'}`);
        }
        // P0-1/P0-2：启动链每个 await 之后复核取消/失败——绝不带着已终止状态继续 spawn。
        if (settled || cancelled) {
          throw codeError('ERR_BUILDER_CANCELLED', 'builder worker session cancelled before start');
        }

        const nodeExe = nodePathOverride || AGENT.resolveNodeExecutablePath();
        const probe = await AGENT.probeNodeRuntime(nodeExe);
        if (!probe || probe.ok === false) {
          throw codeError('ERR_BUILDER_WORKER_SPAWN_FAILED', `node runtime probe failed: ${probe && probe.error_code ? probe.error_code : 'unknown'}`);
        }
        if (settled || cancelled) {
          throw codeError('ERR_BUILDER_CANCELLED', 'builder worker session cancelled before start');
        }

        const tempDir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'gp-builder-worker-'));
        let tempCleaned = false;
        cleanupTemp = () => {
          try {
            nodeFs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
          } catch {
            /* 清理失败不影响判定；existsSync 复核 */
          }
          tempCleaned = !nodeFs.existsSync(tempDir);
          return tempCleaned;
        };

        const args = [
          '--permission',
          `--allow-fs-read=${NODE_MODULES_DIR}`,
          `--allow-fs-read=${VENDOR_DIR}`,
          `--allow-fs-read=${BUILDER_LIB_DIR}`,
          `--allow-fs-read=${AGENT_LIB_DIR}`,
          WORKER_ENTRY,
        ];
        child = actualSpawn(nodeExe, args, {
          cwd: tempDir,
          env: buildWorkerEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        spawnCalls.push({ node: nodeExe, entry: WORKER_ENTRY });
        pid = child.pid;
        // Worker 提前退出（crash/SIGKILL）时 stdin 可能 EPIPE：
        // 宿主侧必须吞掉该错误，交给 exit/timeout/violation 收口，不允许炸掉主进程。
        if (child.stdin) child.stdin.on('error', () => {});
        if (child.stdout) child.stdout.on('error', () => {});
        if (child.stderr) child.stderr.on('error', () => {});

        let hostSeq = 0;
        const writeHostFrame = (frame) => {
          if (!child || !child.stdin || child.stdin.destroyed) return;
          hostSeq += 1;
          try {
            child.stdin.write(JSON.stringify({ ...frame, seq: hostSeq }) + '\n', () => {});
          } catch {
            /* 写失败交由 exit/violation 收口 */
          }
        };

        // init 帧（宿主→Worker 第 1 帧）。
        writeHostFrame({
          f: 'init',
          protocol: PROTO.BUILDER_WORKER_PROTOCOL_VERSION,
          run_id: job.run_id,
          ticket_id: ticket.ticket_id,
          mode,
          task_brief: {
            fixture_id: job.fixture_id,
            task_id: job.task_id,
            test_plan_id: job.test_plan_id,
            allowed_paths: [...job.allowed_paths],
            tool_allowlist: [...ticket.tool_allowlist],
            max_read_bytes: KERNEL.BUILDER_MAX_READ_FILE_BYTES,
            expires_at: consumedTicket.expires_at,
            limits: {
              max_model_rounds: 8,
              max_read_calls: 8,
              max_plan_frames: 2,
              max_patch_frames: 2,
            },
          },
        });
        resolveSpawned();

        const timeoutTimer = setTimeout(() => {
          if (settled || cancelled) return;
          timedOut = true;
          broker.voidTicket(ticket.ticket_id, 'session timeout');
          // P0：超时走与取消同一套有界终止流程（SIGKILL + 宽限监督）。
          enforceBoundedTermination();
        }, timeoutMs);
        timers.push(timeoutTimer);

        // P0-3：donePromise 等待「协议流结束」与「子进程退出」双条件齐备才落定，
        // 避免 exit 先于末帧处理造成的归属/清理误判。
        let streamDone = false;
        let exitSeen = false;
        // P0：result 终帧门 + 流错误记录（先记录再判定成功）。
        let resultSeen = false;
        let streamError = null;
        const settleExit = () => {
          if (settled || !streamDone || !exitSeen) return;
          settled = true;
          if (cancelled) {
            const err = codeError(
              violation && violation.code === 'ERR_BUILDER_WORKER_TERMINATION_PENDING' ? 'ERR_BUILDER_WORKER_TERMINATION_PENDING' : 'ERR_BUILDER_CANCELLED',
              'builder worker session cancelled',
            );
            rejectPlan(err); rejectPatch(err); rejectDone(err);
            return;
          }
          if (timedOut) {
            const err = codeError('ERR_BUILDER_WORKER_TIMEOUT', 'builder worker session timed out');
            rejectPlan(err); rejectPatch(err); rejectDone(err);
            return;
          }
          if (violation || streamError) {
            const err = violation || streamError;
            rejectPlan(err); rejectPatch(err); rejectDone(err);
            return;
          }
          if (!capturedSummary) {
            const err = codeError('ERR_BUILDER_WORKER_CRASHED', `worker exited (code=${child ? child.exitCode : null}) before emitting a result frame`);
            rejectPlan(err); rejectPatch(err); rejectDone(err);
            return;
          }
          const outcome = {
            run_id: job.run_id,
            ticket_id: ticket.ticket_id,
            summary: capturedSummary,
            exit_code: child ? child.exitCode : null,
            pid,
            temp_dir_cleaned: tempCleaned,
          };
          if (planPending) rejectPlan(codeError('ERR_BUILDER_PLAN_MISSING', 'worker finished without emitting a plan'));
          if (patchPending) rejectPatch(codeError('ERR_BUILDER_PATCH_MISSING', 'worker finished without emitting a patch'));
          resolveDone(outcome);
        };

        // stdout 分帧泵：strict 校验 + 单调序号 + 宿主帧入口工具白名单，违规即 fail-closed。
        const reader = PROTO.createFrameReader(child.stdout, { maxBytes: PROTO.BUILDER_FRAME_MAX_BYTES });
        const validateWorkerSeq = PROTO.createSeqValidator();
        (async () => {
          try {
            for await (const raw of reader) {
              const verdict = PROTO.BuilderWorkerFrameSchema.safeParse(raw);
              if (!verdict.success) {
                violation = violation || codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', `worker frame rejected by strict schema: ${raw && raw.f ? raw.f : 'unknown'}`);
                broker.voidTicket(ticket.ticket_id, 'protocol violation');
                killWorker();
                failAll(violation);
                return;
              }
              const frame = verdict.data;
              try {
                validateWorkerSeq(frame);
              } catch (err) {
                violation = violation || err;
                broker.voidTicket(ticket.ticket_id, 'frame sequence violation');
                killWorker();
                failAll(err);
                return;
              }
              // P0：result 是真正的终帧——其后任何帧（工具/Plan/Patch/重复 result）
              // 都按协议违规处理，宿主零后续工具调用、零补丁交付。
              if (resultSeen) {
                violation = violation || codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', 'frame after terminal result frame');
                broker.voidTicket(ticket.ticket_id, 'frame after terminal result');
                killWorker();
                failAll(violation);
                return;
              }
              // P0-4：宿主帧入口三工具白名单复核（read_file_request 对应工具 read_file）。
              const requestedTool = frame.f === 'read_file_request' ? 'read_file' : frame.f;
              if (
                (frame.f === 'read_file_request' || frame.f === 'emit_builder_plan' || frame.f === 'emit_builder_patch')
                && !toolAllowlist.has(requestedTool)
              ) {
                violation = violation || codeError('ERR_BUILDER_TOOL_DENIED', `tool "${requestedTool}" is not in the ticket tool allowlist`);
                broker.voidTicket(ticket.ticket_id, 'host tool allowlist violation');
                killWorker();
                failAll(violation);
                return;
              }
              if (frame.f === 'ready') {
                if (frame.protocol !== PROTO.BUILDER_WORKER_PROTOCOL_VERSION || frame.run_id !== job.run_id) {
                  violation = violation || codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', 'ready frame identity mismatch');
                  killWorker();
                  failAll(violation);
                  return;
                }
                continue;
              }
              if (frame.f === 'read_file_request') {
                // 受限读：转交注入处理器；结果（含稳定拒绝码）原样回帧。
                let ok = true;
                let content;
                let errorCode;
                try {
                  content = await readFile(frame.path);
                } catch (err) {
                  ok = false;
                  errorCode = err && err.code ? String(err.code).slice(0, 80) : 'ERR_BUILDER_TOOL_DENIED';
                }
                const response = { f: 'read_file_response', request_id: frame.request_id, ok };
                if (ok) response.content = String(content).slice(0, KERNEL.BUILDER_MAX_READ_FILE_BYTES);
                else response.error_code = errorCode;
                writeHostFrame(response);
                continue;
              }
              if (frame.f === 'emit_builder_plan') {
                if (!planPending) {
                  violation = violation || codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', 'duplicate plan frame');
                  killWorker();
                  failAll(violation);
                  return;
                }
                planPending = false;
                resolvePlan(frame.plan);
                continue;
              }
              if (frame.f === 'emit_builder_patch') {
                if (!patchPending) {
                  violation = violation || codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', 'duplicate patch frame');
                  killWorker();
                  failAll(violation);
                  return;
                }
                patchPending = false;
                resolvePatch(frame.patch);
                continue;
              }
              if (frame.f === 'result') {
                // P0-3：结果归属核验；唯一终帧约束由泵顶部的 resultSeen 终帧门统一执行。
                if (frame.run_id !== job.run_id) {
                  violation = violation || codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', 'result frame run identity mismatch');
                  broker.voidTicket(ticket.ticket_id, 'result frame identity violation');
                  killWorker();
                  failAll(violation);
                  return;
                }
                capturedSummary = frame.summary;
                resultSeen = true;
                continue;
              }
            }
          } catch (err) {
            // P0：终态竞态封死——流错误必须在同一 try/catch/finally 内先记录、
            // 再标记流结束并结算。若进程已退出且已收到成功 result 摘要，
            // 读流随后报错时 settleExit 也会看到 streamError，绝不放行补丁。
            streamError = streamError || (err && err.code === 'ERR_AGENT_FRAME_TOO_LARGE'
              ? codeError('ERR_BUILDER_FRAME_TOO_LARGE', 'worker frame exceeded hard limit')
              : err);
            if (!settled) {
              broker.voidTicket(ticket.ticket_id, 'frame stream failure');
              failAll(violation || streamError);
            }
          } finally {
            streamDone = true;
            settleExit();
          }
        })();

        // 进程退出：先做无条件清理（清理与落定解耦，违规路径也要清现场），
        // 再尝试落定（等协议流结束）。
        child.on('exit', () => {
          exitSeen = true;
          for (const t of timers) clearTimeout(t);
          cleanupTemp();
          settleExit();
        });
        child.on('error', (err) => {
          violation = violation || codeError('ERR_BUILDER_WORKER_SPAWN_FAILED', `worker spawn failed: ${err.message}`);
          failAll(violation);
        });
      } catch (err) {
        // P0-1：启动失败统一收口——杀掉半启动进程、清理临时目录、清计时器，
        // 并让 plan/patch/done 全部收到稳定错误（释放运行槽由控制器 finally 完成）。
        if (child) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        cleanupTemp();
        for (const t of timers) clearTimeout(t);
        const wrapped = codeError(err && err.code ? err.code : 'ERR_BUILDER_WORKER_SPAWN_FAILED', err && err.message ? err.message : String(err));
        failAll(wrapped);
        throw wrapped;
      }
    })();

    // 主链拒绝不允许变成 unhandled rejection（调用方按需 await 子 promise）。
    promise.catch(() => {});

    return {
      promise,
      planPromise,
      patchPromise,
      donePromise,
      whenSpawned,
      /** 取消：作废票据 + SIGKILL + 宽限监督（宽限内不退出 → TERMINATION_PENDING）。 */
      cancel(reason) {
        if (settled || cancelled) return;
        cancelled = true;
        broker.voidTicket(ticket.ticket_id, typeof reason === 'string' ? reason : 'cancelled by host');
        if (!child) {
          // P0-2：启动前取消 → 零 spawn，所有等待方立即收到 ERR_BUILDER_CANCELLED。
          failAll(codeError('ERR_BUILDER_CANCELLED', 'builder worker session cancelled'));
          return;
        }
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        // P0-2：与超时共用同一套有界终止流程（SIGKILL + 宽限监督），
        // 宽限内未确认退出也让所有等待方返回（不悬挂）。
        enforceBoundedTermination();
      },
      pid: () => pid,
      spawnCalls,
      ticketId: ticket.ticket_id,
    };
  }

  return { runSession, computeLocalWorkerEngineCommitment, WORKER_ENTRY };
}

module.exports = {
  createPiBuilderWorkerHost,
  computeLocalWorkerEngineCommitment,
  WORKER_ENTRY,
  TERMINATION_GRACE_MS,
  DEFAULT_SESSION_TIMEOUT_MS,
};
