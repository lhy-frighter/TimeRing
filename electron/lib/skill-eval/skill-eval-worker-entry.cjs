'use strict';
/**
 * M6C · 沙箱 Worker 入口——在 --permission 受限子进程内执行候选技能。
 *
 * 信任边界（评审卡 2026-11-21 P0-1）：
 * - 宿主以 `--permission` 且**不授予任何 fs 读权限**的方式启动本进程；
 *   候选执行期间答案文件（fixtures/expectation/sensitive_tokens）在真实权限层不可读，
 *   由 --probe 模式实测取证（answers_readable=false）。
 * - 候选需要的只有 stdin 送入的公开 brief（candidate_brief）——公开输入经标准输入
 *   送达沙箱内候选，产出经标准输出回传。
 * - 网络能力在入口即剥离（沿用 M6B Builder Worker 口径），失败立即退出。
 *
 * argv: node --permission --allow-fs-read=<entry> --allow-fs-read=<candidate> \
 *            skill-eval-worker-entry.cjs <candidatePath> <fixturesPath> <mode:task|probe>
 *
 * 本模块属于评测平面：除 --probe 取证外不接触文件系统，绝不落盘。
 */

const MODE = String(process.argv[4] || 'task');
const CANDIDATE_PATH = process.argv[2];
const FIXTURES_PATH = process.argv[3] || '';

/** 网络剥离（与 pi-builder-worker-entry 同口径）：只对网络原语做替换并事后核验，任一失败 exit(3)。 */
function removeNetworkCapabilities() {
  const failures = [];
  const blocked = function blockedNetwork() {
    throw new Error('ERR_SKILL_EVAL_NETWORK_DISABLED');
  };
  function nuke(object, key, label) {
    if (typeof object[key] !== 'function') return;
    try {
      object[key] = blocked;
    } catch (error) {
      try {
        Object.defineProperty(object, key, { value: blocked, writable: false, configurable: true });
      } catch (error2) {
        failures.push(label + ':not replaceable');
        return;
      }
    }
    if (object[key] !== blocked) failures.push(label + ':replace ignored');
  }
  try {
    nuke(globalThis, 'fetch', 'globalThis.fetch');
  } catch (error) {
    failures.push('fetch:' + (error && error.message));
  }
  try {
    nuke(globalThis, 'WebSocket', 'globalThis.WebSocket');
  } catch (error) {
    failures.push('WebSocket:' + (error && error.message));
  }
  const denylist = {
    net: ['connect', 'createConnection', 'createServer'],
    tls: ['connect', 'createServer'],
    http: ['request', 'get', 'createServer'],
    https: ['request', 'get', 'createServer'],
    http2: ['connect', 'createServer'],
    dgram: ['createSocket'],
    dns: ['lookup', 'resolve', 'connect'],
  };
  for (const [name, keys] of Object.entries(denylist)) {
    try {
      const mod = require('node:' + name);
      for (const key of keys) nuke(mod, key, name + '.' + key);
    } catch (error) {
      failures.push(name + ':' + (error && error.message));
    }
  }
  try {
    const { Socket, Server } = require('node:net');
    if (Socket && Socket.prototype) nuke(Socket.prototype, 'connect', 'Socket.prototype.connect');
    if (Server && Server.prototype) nuke(Server.prototype, 'listen', 'Server.prototype.listen');
  } catch (error) {
    failures.push('socket:' + (error && error.message));
  }
  if (failures.length > 0) {
    process.stderr.write('worker network lockdown failed: ' + failures.join('; ') + '\n');
    process.exit(3);
  }
}

function loadCandidate() {
  const loaded = require(CANDIDATE_PATH);
  const candidate = loaded && loaded.candidate ? loaded.candidate : loaded;
  if (!candidate || typeof candidate.generate !== 'function') {
    throw Object.assign(new Error('candidate module missing generate()'), { code: 'ERR_EVAL_CANDIDATE_DRIFT' });
  }
  return candidate;
}

function fail(code, message) {
  process.stdout.write(JSON.stringify({ ok: false, code, message: String(message).slice(0, 400) }) + '\n');
  process.exit(1);
}

function mainTask() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    raw += chunk;
  });
  process.stdin.on('end', () => {
    try {
      const request = JSON.parse(raw.trim() || '{}');
      const candidate = loadCandidate();
      const produced = candidate.generate(request.brief);
      process.stdout.write(JSON.stringify({ ok: true, produced }) + '\n');
      process.exit(0);
    } catch (error) {
      fail(error && error.code ? String(error.code) : 'ERR_EVAL_SANDBOX_CRASHED', error && error.message);
    }
  });
}

/**
 * probe 模式（评审卡 2026-11-21 二轮 P0-1）：权限取证先于候选加载——
 * 1) 实测答案文件在当前权限下是否可读；2) 上报宿主环境标记是否泄漏进本进程；
 * 3) 之后才加载候选取元数据。即使候选模块损坏，1)/2) 的取证结果也已成立。
 */
function mainProbe() {
  let answersReadable = false;
  let answersReadError = '';
  try {
    require('node:fs').readFileSync(FIXTURES_PATH, 'utf8');
    answersReadable = true;
  } catch (error) {
    answersReadError = String((error && error.code) || (error && error.message) || 'read failed').slice(0, 120);
  }
  const envMarkerPresent =
    Object.prototype.hasOwnProperty.call(process.env, 'M6C_HOST_ENV_MARKER') &&
    String(process.env.M6C_HOST_ENV_MARKER || '').length > 0;
  let skillId = '';
  let skillVersion = '';
  let skillIdentityError = '';
  try {
    const candidate = loadCandidate();
    skillId = String(candidate.SKILL_ID || '');
    skillVersion = String(candidate.SKILL_VERSION || '');
  } catch (error) {
    skillIdentityError = String((error && error.code) || (error && error.message) || 'load failed').slice(0, 200);
  }
  process.stdout.write(
    JSON.stringify({
      ok: true,
      skill_id: skillId,
      skill_version: skillVersion,
      skill_identity_error: skillIdentityError,
      answers_readable: answersReadable,
      answers_read_error: answersReadError,
      env_marker_present: envMarkerPresent,
    }) + '\n',
  );
  process.exit(0);
}

/**
 * train_probe 模式（M6D 正片收口 P0-1）：训练探针在受限 Worker 内执行——
 * stdin 收 { artifactText, briefs }，在【无 require 的 vm 新上下文】里加载
 * 基线制品（宿主 node:vm 注入 require 的旧做法废弃），对训练题做结构自检
 * （期望只来自训练材料自身结构，不读盲测期望），回传脱敏证据。
 * 本模式不需要任何 fs 读授权（制品源串经 stdin 送达）。
 */
function mainTrainProbe() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    raw += chunk;
  });
  process.stdin.on('end', () => {
    try {
      const request = JSON.parse(raw.trim() || '{}');
      const vm = require('node:vm');
      const sandbox = { module: { exports: {} }, console: { log() {}, warn() {}, error() {} } };
      vm.runInNewContext(String(request.artifactText || '') + '\n;module.exports;', sandbox, {
        filename: 'train-probe-artifact.js',
      });
      const exported = sandbox.module.exports;
      const candidate = exported && typeof exported === 'object' && exported.candidate ? exported.candidate : exported;
      if (!candidate || typeof candidate.generate !== 'function') {
        throw new Error('artifact must export generate()');
      }
      const briefs = Array.isArray(request.briefs) ? request.briefs : [];
      const evidence = [];
      let failures = 0;
      for (const entry of briefs) {
        if (!entry || typeof entry.task_id !== 'string' || !entry.candidate_brief) {
          throw new Error('probe brief entry malformed');
        }
        const brief = entry.candidate_brief;
        const sections = Array.isArray(brief.sections) ? brief.sections : [];
        let observed = '';
        let failed = false;
        let producedNodes = 0;
        let missingSections = 0;
        try {
          const produced = candidate.generate(brief);
          const nodes = produced && produced.canvas && Array.isArray(produced.canvas.nodes) ? produced.canvas.nodes : [];
          producedNodes = nodes.length;
          const texts = new Set(nodes.map((n) => String((n && n.text) == null ? '' : n.text)));
          missingSections = sections.filter((s) => !texts.has(String((s && s.title) == null ? '' : s.title))).length;
          if (producedNodes === 0 || (sections.length > 0 && missingSections > 0)) {
            failed = true;
            observed = 'nodes=' + producedNodes + ',missing_sections=' + missingSections;
          }
        } catch (error) {
          failed = true;
          observed = 'generation_error';
        }
        if (failed) {
          failures += 1;
          evidence.push({
            kind: 'synthetic_training_failure',
            task_ref: entry.task_id,
            observed,
            expected: 'root node plus one node per brief section',
            section_count: sections.length,
            missing_section_count: observed === 'generation_error' ? sections.length : missingSections,
            redacted: true,
          });
        }
      }
      process.stdout.write(JSON.stringify({ ok: true, tasks: briefs.length, failures, evidence }) + '\n');
      process.exit(0);
    } catch (error) {
      fail('ERR_PROBE_ARTIFACT_INVALID', error && error.message);
    }
  });
}

removeNetworkCapabilities();
if (MODE === 'probe') mainProbe();
else if (MODE === 'train_probe') mainTrainProbe();
else mainTask();
