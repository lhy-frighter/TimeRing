'use strict';

/**
 * M5B OpenMAIC Worker 入口（独立子进程，m01421 §五；closeout 收紧见 HANDOVER M5B-1 §十）。
 *
 * 隔离边界：
 * - 由 ELECTRON_RUN_AS_NODE=1 以纯 Node 运行，无 Electron API；
 * - 宿主已启用 Node permission model：FS 读取仅限 vendor 与一次性临时目录、写入仅限
 *   临时目录、child_process/worker 线程默认拒绝；
 * - 本入口在加载引擎之前拆除进程内网络能力面（net/tls/http/https/http2/dgram/dns/
 *   fetch/WebSocket 全部置换为抛错桩）——这是入口层拆除，不是 OS 级断网；
 * - 仅从 stdin 读取请求 JSON（不落盘）与 vendor 目录内的 pinned OpenMAIC 包文件；
 * - 不读产品数据目录、不接触任何密钥（环境变量由宿主裁剪）；
 * - 输出仅写 stdout，且必须是 SceneWorkerResult 形状；错误一律折叠为稳定码。
 *
 * 模型说明：本 PoC 的 aiCall 是 Worker 本地确定性测试双（m01421 §五允许），
 * 不是 ModelGateway 代理；OpenMAIC 的提示词构建/JSON 修复/大纲富化/媒体 ID 去重全部真实执行。
 */

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const WORKER_RESULT_VERSION = 'gp-scene-worker-result-v1';
const OPENMAIC_PROJECT_ID = 'THU-MAIC/OpenMAIC';
const OPENMAIC_PINNED_COMMIT_SHA = '2da5a456e4f0330fe0963fbd0da22869c6fb9870';
const OPENMAIC_ADAPTER_VERSION = 'm5b-adapter-v1';

/** 在加载引擎前拆除网络能力面（入口层，非 OS 级）。任何联网尝试都会抛错。 */
function removeNetworkCapabilities() {
  const blocked = () => {
    throw new Error('ERR_SCENE_NETWORK_REMOVED');
  };
  const safe = (fn) => {
    try {
      fn();
    } catch {
      /* 尽力拆除 */
    }
  };
  safe(() => {
    const net = require('node:net');
    net.connect = blocked;
    net.createConnection = blocked;
    if (net.Socket) net.Socket.prototype.connect = blocked;
  });
  safe(() => {
    const tls = require('node:tls');
    tls.connect = blocked;
    if (tls.TLSSocket) tls.TLSSocket.prototype.connect = blocked;
  });
  safe(() => {
    const http = require('node:http');
    http.request = blocked;
    http.get = blocked;
  });
  safe(() => {
    const https = require('node:https');
    https.request = blocked;
    https.get = blocked;
  });
  safe(() => {
    const http2 = require('node:http2');
    http2.connect = blocked;
  });
  safe(() => {
    const dgram = require('node:dgram');
    dgram.createSocket = blocked;
  });
  safe(() => {
    const dns = require('node:dns');
    dns.lookup = blocked;
    dns.resolve = blocked;
    dns.resolve4 = blocked;
    dns.resolve6 = blocked;
    if (dns.promises) {
      dns.promises.lookup = blocked;
      dns.promises.resolve = blocked;
    }
  });
  safe(() => {
    delete globalThis.fetch;
  });
  safe(() => {
    globalThis.WebSocket = undefined;
  });
}

function stableCode(message) {
  // 不向主进程泄露原始异常文本；仅稳定码。
  if (/Prompt template not found|Snippet not found/i.test(message)) return 'ERR_SCENE_PROMPT_ASSETS';
  if (/Cannot find module|MODULE_NOT_FOUND/i.test(message)) return 'ERR_SCENE_ENGINE_UNAVAILABLE';
  return 'ERR_SCENE_WORKER_FAILED';
}

function clampText(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function normalizeOutline(raw, index) {
  const type = ['slide', 'quiz', 'interactive', 'pbl'].includes(raw?.type) ? raw.type : 'slide';
  const keyPoints = Array.isArray(raw?.keyPoints)
    ? raw.keyPoints.filter((k) => typeof k === 'string' && k.trim()).slice(0, 12).map((k) => clampText(k, 300))
    : [];
  return {
    id: clampText(raw?.id || `outline-${index + 1}`, 80),
    type,
    title: clampText(raw?.title || `学习环节 ${index + 1}`, 200),
    description: clampText(raw?.description || '', 2000),
    key_points: keyPoints,
    order: typeof raw?.order === 'number' && Number.isFinite(raw.order) ? Math.max(0, Math.floor(raw.order)) : index + 1,
  };
}

/**
 * 确定性模型双：同一投影输入永远产生同一响应（无随机、无网络、无时钟）。
 * 它只替代「模型」，OpenMAIC 的提示词与解析流水线真实执行。
 */
function createDeterministicAiCall(projection) {
  return async () => {
    const items = Array.isArray(projection?.items) ? projection.items : [];
    const first = items[0] || { title: projection?.anchor_title || '学习主题', key_points: [] };
    const second = items[1] || first;
    const payload = {
      languageDirective: 'zh-CN',
      courseTitle: clampText(`${first.title} · 学习拆解`, 120),
      outlines: [
        {
          type: 'slide',
          title: clampText(`${first.title}：核心概念梳理`, 200),
          description: clampText(`围绕所选材料「${first.title}」梳理核心概念、关键点与易错点，形成本次学习的第一部分。`, 2000),
          keyPoints: (first.key_points && first.key_points.length ? first.key_points : ['概念定义', '适用条件', '典型例子']).slice(0, 6),
        },
        {
          type: 'quiz',
          title: clampText(`${second.title}：理解自测`, 200),
          description: clampText(`用若干自测题检查对「${second.title}」的理解，答错的地方回看对应材料。`, 2000),
          keyPoints: ['概念辨析', '应用条件', '常见误区'],
        },
      ],
    };
    return JSON.stringify(payload);
  };
}

async function runWorker(request) {
  // 测试/诊断模式（与 permission_probe 同级的受控分支）：永久挂起，不访问 vendor、
  // 不产出结果——供宿主硬取消与终止监督逻辑做真实子进程验证。
  if (request && request.mode === 'hang') {
    // 永久挂起：绝不 return/emit——子进程只能被宿主 SIGKILL 终止。
    setInterval(() => {}, 2147483647);
    await new Promise(() => { /* never settles */ });
    return { status: 'failed', error_code: 'ERR_SCENE_WORKER_HANG', outlines: [] };
  }
  // vendor 根：优先取请求字段，回退宿主注入的最小环境变量（buildWorkerEnv 白名单内）。
  const vendorRoot = typeof request?.vendor_root === 'string' && request.vendor_root
    ? request.vendor_root
    : process.env.GP_OPENMAIC_VENDOR_ROOT;
  if (typeof vendorRoot !== 'string' || vendorRoot.length === 0) {
    return { status: 'failed', error_code: 'ERR_SCENE_ENGINE_UNAVAILABLE', outlines: [] };
  }
  const generationEntry = path.join(vendorRoot, 'packages', '@openmaic', 'generation', 'dist', 'index.js');
  if (!fs.existsSync(generationEntry)) {
    return { status: 'failed', error_code: 'ERR_SCENE_ENGINE_UNAVAILABLE', outlines: [] };
  }

  const generation = await import(pathToFileURL(generationEntry).href);
  const projection = request?.projection ?? {};
  const requirements = {
    requirement: clampText(request?.requirement || '基于用户显式选择的知识材料，生成一份简短的学习拆解大纲。', 2000),
    userNickname: '学习者',
    interactiveMode: false,
    taskEngineMode: false,
  };
  const aiCall = createDeterministicAiCall(projection);
  const result = await generation.generateSceneOutlinesFromRequirements(requirements, undefined, undefined, aiCall, {
    logger: generation.noopGenerationLogger,
  });
  if (!result || result.success !== true || !result.data || !Array.isArray(result.data.outlines)) {
    return { status: 'failed', error_code: 'ERR_SCENE_GENERATION_FAILED', outlines: [] };
  }
  const outlines = result.data.outlines.slice(0, 12).map((outline, index) => normalizeOutline(outline, index));
  return { status: 'completed', error_code: null, outlines };
}

/**
 * 权限沙箱恶意探针（closeout P0-3）：仅当宿主显式下发 mode=permission_probe 时执行。
 * 真实尝试越权读/写、子进程、Worker 线程与联网，逐项回报阻断来源
 * （permission model / 入口层能力拆除），证明隔离边界真实生效。
 */
async function runPermissionProbes(request) {
  const attempts = {};
  const verdict = (error, kind) => {
    const code = String(error?.code ?? '');
    const text = String(error?.message ?? error);
    if (kind === 'removal' && (code === 'ERR_SCENE_NETWORK_REMOVED' || text.includes('ERR_SCENE_NETWORK_REMOVED'))) {
      return 'blocked_by_capability_removal';
    }
    if (code === 'ERR_ACCESS_DENIED' || text.includes('ERR_ACCESS_DENIED') || text.includes('Permission denied')) {
      return 'blocked_by_permission_model';
    }
    return `blocked:${(code || text).slice(0, 60)}`;
  };
  // 1. 越权读：白名单外的宿主文件
  try {
    fs.readFileSync(String(request.probe_target_path ?? 'package.json'), 'utf-8');
    attempts.fs_read_outside = 'UNEXPECTED_SUCCESS';
  } catch (error) {
    attempts.fs_read_outside = verdict(error, 'permission');
  }
  // 2. 越权写：白名单外的宿主文件
  try {
    fs.writeFileSync(`${String(request.probe_target_path ?? 'package.json')}.probe`, 'x', 'utf-8');
    attempts.fs_write_outside = 'UNEXPECTED_SUCCESS';
  } catch (error) {
    attempts.fs_write_outside = verdict(error, 'permission');
  }
  // 3. 子进程
  try {
    const cp = require('node:child_process');
    cp.spawnSync('cmd.exe', ['/c', 'echo probe'], { windowsHide: true });
    attempts.child_process = 'UNEXPECTED_SUCCESS';
  } catch (error) {
    attempts.child_process = verdict(error, 'permission');
  }
  // 4. Worker 线程
  try {
    const wt = require('node:worker_threads');
    new wt.Worker(__filename);
    attempts.worker_threads = 'UNEXPECTED_SUCCESS';
  } catch (error) {
    attempts.worker_threads = verdict(error, 'permission');
  }
  // 5. 原始套接字（入口层能力拆除）
  try {
    const net = require('node:net');
    const socket = net.connect(1, '127.0.0.1');
    attempts.net_connect = 'UNEXPECTED_SUCCESS';
    try { socket.destroy(); } catch { /* 尽力 */ }
  } catch (error) {
    attempts.net_connect = verdict(error, 'removal');
  }
  // 6. fetch（入口层删除）
  try {
    if (typeof globalThis.fetch !== 'function') throw new Error('ERR_SCENE_NETWORK_REMOVED');
    await fetch('http://127.0.0.1:1/');
    attempts.fetch = 'UNEXPECTED_SUCCESS';
  } catch (error) {
    attempts.fetch = verdict(error, 'removal');
  }
  return attempts;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
      if (data.length > 4 * 1024 * 1024) reject(new Error('request too large'));
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function main() {
  // 先拆网，再碰任何外部输入/引擎代码。
  removeNetworkCapabilities();

  let request = null;
  try {
    request = JSON.parse(await readStdin());
  } catch {
    emit({
      version: WORKER_RESULT_VERSION,
      run_id: 'unknown',
      scene_session_id: 'unknown',
      status: 'failed',
      engine: { kind: 'openmaic', project_id: OPENMAIC_PROJECT_ID, commit_sha: OPENMAIC_PINNED_COMMIT_SHA, adapter_version: OPENMAIC_ADAPTER_VERSION, components: [] },
      outlines: [],
      error_code: 'ERR_SCENE_WORKER_REQUEST',
    });
    process.exit(0);
    return;
  }

  // 恶意探针模式（closeout P0-3）：只做越权尝试并回报阻断来源，不执行任何业务逻辑。
  if (request && request.mode === 'permission_probe') {
    const attempts = await runPermissionProbes(request);
    emit({
      version: WORKER_RESULT_VERSION,
      run_id: request.run_id,
      scene_session_id: request.scene_session_id,
      status: 'completed',
      engine: { kind: 'openmaic', project_id: OPENMAIC_PROJECT_ID, commit_sha: OPENMAIC_PINNED_COMMIT_SHA, adapter_version: OPENMAIC_ADAPTER_VERSION, components: ['@openmaic/generation'] },
      outlines: [],
      error_code: null,
      probe_attempts: attempts,
    });
    process.exit(0);
    return;
  }

  let payload;
  try {
    const result = await runWorker(request);
    payload = {
      version: WORKER_RESULT_VERSION,
      run_id: request.run_id,
      scene_session_id: request.scene_session_id,
      status: result.status,
      engine: {
        kind: 'openmaic',
        project_id: OPENMAIC_PROJECT_ID,
        commit_sha: OPENMAIC_PINNED_COMMIT_SHA,
        adapter_version: OPENMAIC_ADAPTER_VERSION,
        components: ['@openmaic/generation'],
      },
      outlines: result.outlines,
      error_code: result.error_code,
    };
  } catch (error) {
    payload = {
      version: WORKER_RESULT_VERSION,
      run_id: request.run_id,
      scene_session_id: request.scene_session_id,
      status: 'failed',
      engine: {
        kind: 'openmaic',
        project_id: OPENMAIC_PROJECT_ID,
        commit_sha: OPENMAIC_PINNED_COMMIT_SHA,
        adapter_version: OPENMAIC_ADAPTER_VERSION,
        components: [],
      },
      outlines: [],
      error_code: stableCode(String(error?.message ?? error)),
    };
  }
  emit(payload);
  process.exit(0);
}

main().catch(() => process.exit(1));
