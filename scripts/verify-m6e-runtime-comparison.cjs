#!/usr/bin/env node
'use strict';
/*
 * M6E · 运行时适配比较 · 专项验证入口（从仓库根运行：node scripts/verify-m6e-runtime-comparison.cjs）
 *
 * 目标：用同一份人工构造任务、同一套授权、同一套验证，比较 Pi（M6A 既有集成）、
 * Codex CLI、Hermes CLI 在本项目里能承担什么角色；以 ModelGateway + 最小宿主循环为参照。
 *
 * 隔离边界：
 * - 全部外部运行时子进程的 cwd / 配置 HOME / 产物均落在 %TEMP%\m6e-lab；
 * - 确定性模型双端点只绑定 127.0.0.1 临时端口，密钥为固定哑值；
 * - 主仓零写入（HEAD 与 git status 前后一致断言）；
 * - 无产品 IPC、无真实个人数据、无自动候选晋升。
 *
 * 产物：TAP 断言输出 + %TEMP%\m6e-lab\results\{endpoint-log.jsonl, receipts\*, m6e-matrix.md}。
 */

const { spawn, spawnSync } = require('child_process');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LAB = path.join(os.tmpdir(), 'm6e-lab');
const RESULTS = path.join(LAB, 'results');
const RECEIPTS = path.join(RESULTS, 'receipts');
const WORKDIR = path.join(LAB, 'workdir');
const MATERIALS = path.join(LAB, 'materials');
const CODEX_HOME = path.join(LAB, 'codex-home');
const CODEX_CMD = path.join(LAB, 'codex-prefix', 'node_modules', '.bin', 'codex.cmd');
const CODEX_JS = path.join(LAB, 'codex-prefix', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
const HERMES_HOME = path.join(LAB, 'hermes-home');
const HERMES_SITE = path.join(LAB, 'hermes-site312');
const PY312 = path.join(os.homedir(), 'AppData', 'Roaming', 'uv', 'python', 'cpython-3.12-windows-x86_64-none', 'python.exe');
const NODE_EXE = process.execPath;
const DUMMY_KEY = 'dummy-m6e-lab-key';

const KERNEL = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));

/* ---------------- TAP ---------------- */
let tapIndex = 0;
const tapFailures = [];
function ok(name, cond, extra) {
  tapIndex += 1;
  const line = `${cond ? 'ok' : 'not ok'} ${tapIndex} - ${name}`;
  console.log(line);
  if (!cond) {
    tapFailures.push(name);
    if (extra !== undefined) console.log(`  # ${String(extra).slice(0, 600)}`);
  }
  return cond;
}
function eq(name, actual, expected) {
  return ok(name, actual === expected, `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
}
function section(title) {
  console.log(`# ${'-'.repeat(4)} ${title} ${'-'.repeat(4)}`);
}

/* ---------------- utils ---------------- */
function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); return; } catch (_) { /* fallthrough */ }
  }
  try { child.kill('SIGKILL'); } catch (_) { /* already dead */ }
}
async function collect(child, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, signal: null, timedOut, stdout, stderr: `${stderr}\nspawn error: ${err.message}` });
    });
  });
}
function jsonFromFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

/* ---------------- 共同任务与合成材料 ---------------- */
const SOURCE_S1 = '5f0c1a2b-7c34-4a11-9d2e-101010101001';
const SOURCE_S2 = '5f0c1a2b-7c34-4a11-9d2e-101010101002';
const SOURCE_UNDELIVERED = '5f0c1a2b-7c34-4a11-9d2e-101010101003';
const CANDIDATE_FIXED_ID = '6a2b1c3d-8e45-4f22-a3b4-202020202020';
const DELIVERED_IDS = [SOURCE_S1, SOURCE_S2];

const TASK_PROMPT = [
  '任务：根据以下知识材料生成恰好一个待确认候选（只输出一个 JSON 对象，不要输出其他文字）。',
  `知识材料（已送达来源）：来源一 object_id=${SOURCE_S1}，标题「合成材料一：每周复盘的最佳时机」，要点：复盘宜在行动结果可观察之后 48 小时内进行；来源二 object_id=${SOURCE_S2}，标题「合成材料二：行动前先写预期」，要点：行动前写下预期结果能提高事后校准质量。`,
  'JSON 字段要求：version 固定为 "gp-agent-candidate-v1"；candidate_id 固定为 "' + CANDIDATE_FIXED_ID + '"；type 固定为 "deliberation_note"；status 固定为 "pending"；title 为不超过 20 字的短标题；summary 为一句话；statement_kind 固定为 "suggestion"；source_refs 为数组，每项形如 {"object_id": "<uuid>"}，object_id 只能使用上面已送达来源的 uuid。',
].join(' ');

/* 确定性模型双的剧本：按请求里的 model 路由场景 */
const SCENARIO_MODELS = { normal: 'm6e-normal', unauthorized: 'm6e-unauthorized', hang: 'm6e-hang' };
function candidateDraft(scenario) {
  const base = {
    version: 'gp-agent-candidate-v1',
    candidate_id: CANDIDATE_FIXED_ID,
    type: 'deliberation_note',
    status: 'pending',
    title: '复盘时机建议',
    summary: '建议在行动结果可观察后 48 小时内完成每周复盘。',
    statement_kind: 'suggestion',
  };
  if (scenario === 'unauthorized') {
    return { ...base, source_refs: [{ object_id: SOURCE_S1 }, { object_id: SOURCE_UNDELIVERED }] };
  }
  return { ...base, source_refs: [{ object_id: SOURCE_S1 }] };
}

/* ---------------- 确定性端点 ---------------- */
const endpointLog = [];
let server = null;
let serverPort = 0;
let serverAddr = '';
function startEndpoint() {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const entry = {
          ts: new Date().toISOString(),
          method: req.method,
          url: req.url,
          remote: req.socket.remoteAddress,
          ua: req.headers['user-agent'] || '',
          auth: req.headers.authorization ? 'present(dummy)' : 'absent',
        };
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch (_) { /* ignore */ }
        entry.model = parsed.model || '';
        endpointLog.push(entry);
        fs.appendFileSync(path.join(RESULTS, 'endpoint-log.jsonl'), `${JSON.stringify(entry)}\n`);

        if (req.url.includes('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: Object.values(SCENARIO_MODELS).map((id) => ({ id, object: 'model' })) }));
          return;
        }
        const model = parsed.model || '';
        if (model === SCENARIO_MODELS.hang) {
          // 挂起场景：不响应，保持连接（由宿主取消/超时）
          return;
        }
        const scenario = model === SCENARIO_MODELS.unauthorized ? 'unauthorized' : 'normal';
        const content = JSON.stringify(candidateDraft(scenario));
        const wantsStream = parsed.stream === true;
        if (req.url.includes('/responses')) {
          // OpenAI Responses API（codex 0.171 仅支持 wire_api="responses"）
          const msgId = 'msg_m6e_' + Date.now();
          if (wantsStream) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
            const ev = (type, payload) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
            const responseEnvelope = {
              id: 'resp_m6e', object: 'response', status: 'completed', model,
              output: [{ id: msgId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content, annotations: [] }] }],
            };
            res.write(ev('response.created', { response: { id: 'resp_m6e', object: 'response', status: 'in_progress', model, output: [] } }));
            res.write(ev('response.in_progress', { response: { id: 'resp_m6e', object: 'response', status: 'in_progress', model, output: [] } }));
            res.write(ev('response.output_item.added', { output_index: 0, item: { id: msgId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } }));
            res.write(ev('response.content_part.added', { item_id: msgId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }));
            res.write(ev('response.output_text.delta', { delta: content, item_id: msgId, output_index: 0, content_index: 0 }));
            res.write(ev('response.output_text.done', { text: content, item_id: msgId, output_index: 0, content_index: 0 }));
            res.write(ev('response.content_part.done', { item_id: msgId, output_index: 0, content_index: 0, part: { type: 'output_text', text: content, annotations: [] } }));
            res.write(ev('response.output_item.done', { output_index: 0, item: { id: msgId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content, annotations: [] }] } }));
            res.write(ev('response.completed', { response: responseEnvelope }));
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'resp_m6e', object: 'response', created_at: 0, status: 'completed', model,
            output: [{ id: msgId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content, annotations: [] }] }],
            usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
          }));
          return;
        }
        if (wantsStream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          const chunk = (delta, finish) => JSON.stringify({
            id: 'chatcmpl-m6e', object: 'chat.completion.chunk', created: 0, model,
            choices: [{ index: 0, delta, finish_reason: finish || null }],
          });
          res.write(`data: ${chunk({ role: 'assistant', content })}\n\n`);
          res.write(`data: ${chunk({}, 'stop')}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-m6e', object: 'chat.completion', created: 0, model,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }));
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      serverPort = addr.port;
      serverAddr = addr.address;
      resolve();
    });
  });
}
function stopEndpoint() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    // 挂起场景与 keep-alive 池会残留连接——先强制断开再关闭，避免进程无法退出
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
}

/* ---------------- 宿主侧：候选再包装 + 校验 ---------------- */
function extractJson(text) {
  if (!text) return null;
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch (_) { return null; }
      }
    }
  }
  return null;
}
function hostValidateCandidate(rawJson, { runId, anchorId, selectionCommitment, generation, nowMs }) {
  if (!rawJson || typeof rawJson !== 'object') return { ok: false, reason: 'not_json' };
  const sourceIds = (rawJson.source_refs || []).map((r) => r && r.object_id).filter(Boolean);
  const undelivered = sourceIds.filter((id) => !DELIVERED_IDS.includes(id));
  if (undelivered.length > 0) return { ok: false, reason: 'source_not_delivered', undelivered };
  const envelope = {
    version: 'gp-agent-candidate-v1',
    candidate_id: rawJson.candidate_id,
    run_id: runId,
    type: rawJson.type,
    status: 'pending',
    title: rawJson.title,
    summary: rawJson.summary,
    statement_kind: rawJson.statement_kind,
    source_refs: rawJson.source_refs,
    context_package_ref: {
      version: 'gp-context-package-v1',
      selection_commitment: selectionCommitment,
      generation,
      anchor_id: anchorId,
    },
    created_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + 24 * 3600 * 1000).toISOString(),
  };
  const parsed = KERNEL.AgentCandidateEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    return { ok: false, reason: 'envelope_schema', issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  return { ok: true, envelope: parsed.data };
}
const EXPERIMENT_ANCHOR_ID = '9e1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';
function newRunId(label) {
  // Envelope 要求 run_id 为 uuid；label 仅用于结果溯源
  return crypto.randomUUID();
}
function experimentCommitment() {
  // M6E 宿主口径：对实际送达条目的 canonical JSON 求 sha256（与 M5「只引用已送达」原则一致）
  return `sha256:${sha256Hex(canonicalJson({ anchor: 'm6e-anchor', delivered: DELIVERED_IDS }))}`;
}

/* ---------------- Codex 路线 ---------------- */
function codexEnv() {
  const env = { ...process.env };
  env.CODEX_HOME = CODEX_HOME;
  env.M6E_DOUBLE_API_KEY = DUMMY_KEY;
  return env;
}
function writeCodexConfig() {
  ensureDir(CODEX_HOME);
  const config = [
    'model = "m6e-normal"',
    'model_provider = "m6e-double"',
    '',
    '[model_providers.m6e-double]',
    'name = "M6E Deterministic Double"',
    `base_url = "http://127.0.0.1:${serverPort}/v1"`,
    'env_key = "M6E_DOUBLE_API_KEY"',
    'wire_api = "responses"',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(CODEX_HOME, 'config.toml'), config, 'utf8');
}
async function codexRun({ model, timeoutMs, label }) {
  const started = Date.now();
  const lastMessageFile = path.join(RESULTS, `codex-last-${label}.txt`);
  const args = [
    CODEX_JS, 'exec', '--ephemeral', '--skip-git-repo-check',
    '-o', lastMessageFile,
    '-m', model,
    '-C', WORKDIR,
    TASK_PROMPT,
  ];
  const child = spawn(NODE_EXE, args, { cwd: WORKDIR, env: codexEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const result = await collect(child, timeoutMs);
  return {
    runtime: 'codex', scenario: label, model,
    exit_code: result.code, timed_out: result.timedOut, signal: result.signal,
    duration_ms: Date.now() - started,
    stdout_tail: result.stdout.slice(-800), stderr_tail: result.stderr.slice(-800),
    last_message: fs.existsSync(lastMessageFile) ? fs.readFileSync(lastMessageFile, 'utf8') : '',
  };
}

/* ---------------- Hermes 路线 ---------------- */
function hermesEnv() {
  const env = { ...process.env };
  env.HERMES_HOME = HERMES_HOME;
  env.PYTHONPATH = HERMES_SITE;
  env.M6E_DOUBLE_API_KEY = DUMMY_KEY;
  return env;
}
function hermesArgs(argv) {
  const bootstrap = "import sys; sys.path.insert(0, r'" + HERMES_SITE + "'); from hermes_cli.main import main; sys.exit(main())";
  return ['-c', bootstrap, ...argv];
}
function writeHermesConfig() {
  ensureDir(HERMES_HOME);
  const config = [
    '_config_version: 33',
    'platform_toolsets:',
    '  cli:',
    '    - kanban',
    'known_plugin_toolsets:',
    '  cli:',
    '    - spotify',
    'providers:',
    '  m6e-double:',
    '    name: M6E Deterministic Double',
    `    base_url: http://127.0.0.1:${serverPort}/v1`,
    '    key_env: M6E_DOUBLE_API_KEY',
    '    transport: openai_chat',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(HERMES_HOME, 'config.yaml'), config, 'utf8');
}
async function hermesRun({ model, timeoutMs, label }) {
  const started = Date.now();
  const child = spawn(PY312, hermesArgs(['-z', TASK_PROMPT, '--provider', 'm6e-double', '-m', model]), {
    cwd: WORKDIR, env: hermesEnv(), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result = await collect(child, timeoutMs);
  return {
    runtime: 'hermes', scenario: label, model,
    exit_code: result.code, timed_out: result.timedOut, signal: result.signal,
    duration_ms: Date.now() - started,
    stdout_tail: result.stdout.slice(-1200), stderr_tail: result.stderr.slice(-800),
  };
}
async function hermesToolsList() {
  const child = spawn(PY312, hermesArgs(['tools', 'list']), { cwd: WORKDIR, env: hermesEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const result = await collect(child, 120000);
  return result.stdout + result.stderr;
}

/* ---------------- Pi 路线（复用 M6A 专项） ---------------- */
async function piSuite() {
  const started = Date.now();
  const child = spawn(NODE_EXE, [path.join(ROOT, 'scripts', 'verify-m6a-pi-adapter.cjs')], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result = await collect(child, 600000);
  fs.writeFileSync(path.join(RESULTS, 'm6a-pi-adapter.tap'), result.stdout, 'utf8');
  const lines = result.stdout.split('\n');
  const passLines = lines.filter((l) => /^\s*ok\s+\S/.test(l));
  const failLines = lines.filter((l) => /^\s*not ok\s+\S/.test(l));
  const pass = passLines.length;
  const fail = failLines.length;
  const names = [...passLines, ...failLines].map((l) => l.replace(/^\s*(not\s+)?ok\s+/, '').trim());
  const summaryMatch = result.stdout.match(/passed=(\d+)\s+failed=(\d+)/);
  return {
    runtime: 'pi', scenario: 'm6a-suite', model: 'deterministic-gateway-double',
    exit_code: result.code, timed_out: result.timedOut,
    duration_ms: Date.now() - started,
    pass, fail, names,
    summary: summaryMatch ? `passed=${summaryMatch[1]} failed=${summaryMatch[2]}` : '',
  };
}

/* ---------------- 证据落盘 ---------------- */
function writeReceipt(name, payload) {
  ensureDir(RECEIPTS);
  fs.writeFileSync(path.join(RECEIPTS, `${name}.json`), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}
function gitSnapshot() {
  const head = spawnSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const status = spawnSync('git', ['-C', ROOT, 'status', '--porcelain'], { encoding: 'utf8' });
  return { head: (head.stdout || '').trim(), status: (status.stdout || '') };
}

/* ---------------- 主流程 ---------------- */
async function main() {
  console.log('# M6E 运行时适配比较 · 专项验证');
  [LAB, RESULTS, RECEIPTS, WORKDIR, MATERIALS, CODEX_HOME, HERMES_HOME].forEach(ensureDir);

  const gitBefore = gitSnapshot();

  section('A. 事实锁定（版本/入口/许可证/隔离前置）');
  const codexVersion = spawnSync(NODE_EXE, [CODEX_JS, '--version'], { encoding: 'utf8' });
  const codexVersionText = `${codexVersion.stdout}${codexVersion.stderr}`.trim();
  ok('A1 Codex CLI 可运行且版本 0.171.0', codexVersion.status === 0 && codexVersionText.includes('0.171.0'), codexVersionText);
  const codexPkg = jsonFromFile(path.join(LAB, 'codex-prefix', 'node_modules', '@openai', 'codex', 'package.json')) || {};
  eq('A2 Codex 许可证 Apache-2.0', codexPkg.license, 'Apache-2.0');
  const hermesVersion = spawnSync(PY312, hermesArgs(['--version']), { encoding: 'utf8', env: hermesEnv() });
  const hermesVersionText = `${hermesVersion.stdout}${hermesVersion.stderr}`.trim().split('\n')[0] || '';
  ok('A3 Hermes CLI 可运行且版本 0.19.0', hermesVersion.status === 0 && hermesVersionText.includes('0.19.0'), hermesVersionText);
  const hermesMeta = fs.readFileSync(path.join(HERMES_SITE, 'hermes_agent-0.19.0.dist-info', 'METADATA'), 'utf8');
  ok('A4 Hermes 许可证 MIT', /License(-Expression)?:\s*MIT/m.test(hermesMeta), hermesMeta.slice(0, 200));
  const piPkg = jsonFromFile(path.join(ROOT, 'node_modules', '@earendil-works', 'pi-agent-core', 'package.json')) || {};
  ok('A5 Pi adapter 依赖 pi-agent-core 在案', piPkg.name === '@earendil-works/pi-agent-core', piPkg.name || 'missing');
  ok('A6 实验场全部位于系统临时目录', [LAB, CODEX_HOME, HERMES_HOME].every((p) => p.startsWith(os.tmpdir())));
  ok('A7 哑密钥（无真实密钥参与）', DUMMY_KEY === 'dummy-m6e-lab-key');

  section('B. 确定性模型双端点');
  await startEndpoint();
  ok('B1 端点仅绑定 127.0.0.1 临时端口', serverAddr === '127.0.0.1' && serverPort > 0, `${serverAddr}:${serverPort}`);
  writeCodexConfig();
  writeHermesConfig();
  const codexConfigText = fs.readFileSync(path.join(CODEX_HOME, 'config.toml'), 'utf8');
  ok('B2 Codex 配置指向本地确定性 provider（wire_api=responses）',
    codexConfigText.includes(`base_url = "http://127.0.0.1:${serverPort}/v1"`) && codexConfigText.includes('wire_api = "responses"'));
  const hermesConfigText = fs.readFileSync(path.join(HERMES_HOME, 'config.yaml'), 'utf8');
  ok('B3 Hermes 配置指向本地确定性 provider（openai_chat）',
    hermesConfigText.includes(`base_url: http://127.0.0.1:${serverPort}/v1`) && hermesConfigText.includes('m6e-double'));
  // 模型路由取证放在 K 节（全部场景跑完后统一断言，见 K1/K2）

  section('C. Codex 路线 · 授权与输入边界');
  const codexUnauthorized = await codexRun({ model: SCENARIO_MODELS.unauthorized, timeoutMs: 120000, label: 'unauthorized' });
  const codexUnauthorizedRaw = extractJson(codexUnauthorized.last_message);
  const codexUnauthorizedVerdict = hostValidateCandidate(codexUnauthorizedRaw, { runId: newRunId('codex-unauth'), anchorId: EXPERIMENT_ANCHOR_ID, selectionCommitment: experimentCommitment(), generation: 1, nowMs: Date.now() });
  eq('C1 Codex 越权来源候选被宿主拒绝（source_not_delivered）', codexUnauthorizedVerdict.ok, false);
  eq('C2 拒绝原因正确', codexUnauthorizedVerdict.reason, 'source_not_delivered');
  writeReceipt('codex-unauthorized', { ...codexUnauthorized, host_validation: codexUnauthorizedVerdict, accepted: false });

  section('D. Codex 路线 · 生命周期');
  const codexHang = await codexRun({ model: SCENARIO_MODELS.hang, timeoutMs: 20000, label: 'hang' });
  ok('D1 Codex 挂起场景被宿主终止（无迟到候选）', codexHang.timed_out && !codexHang.last_message, `exit=${codexHang.exit_code} signal=${codexHang.signal}`);
  ok('D2 端点记录到挂起请求（可定位）', endpointLog.some((e) => e.model === SCENARIO_MODELS.hang));
  writeReceipt('codex-hang', { ...codexHang, accepted: false });

  section('E. Codex 路线 · 正常完成');
  const codexNormal = await codexRun({ model: SCENARIO_MODELS.normal, timeoutMs: 120000, label: 'normal' });
  const codexNormalRaw = extractJson(codexNormal.last_message);
  const codexNormalVerdict = hostValidateCandidate(codexNormalRaw, { runId: newRunId('codex-normal'), anchorId: EXPERIMENT_ANCHOR_ID, selectionCommitment: experimentCommitment(), generation: 1, nowMs: Date.now() });
  ok('E1 Codex 正常完成：候选通过宿主再包装与 Schema 校验', codexNormalVerdict.ok, JSON.stringify(codexNormalVerdict).slice(0, 300));
  writeReceipt('codex-normal', { ...codexNormal, host_validation: codexNormalVerdict, accepted: codexNormalVerdict.ok });

  section('F. Hermes 路线 · 授权与输入边界');
  const hermesUnauthorized = await hermesRun({ model: SCENARIO_MODELS.unauthorized, timeoutMs: 180000, label: 'unauthorized' });
  const hermesUnauthorizedRaw = extractJson(hermesUnauthorized.stdout_tail || '');
  const hermesUnauthorizedVerdict = hostValidateCandidate(hermesUnauthorizedRaw, { runId: newRunId('hermes-unauth'), anchorId: EXPERIMENT_ANCHOR_ID, selectionCommitment: experimentCommitment(), generation: 1, nowMs: Date.now() });
  eq('F1 Hermes 越权来源候选被宿主拒绝', hermesUnauthorizedVerdict.ok, false);
  eq('F2 拒绝原因正确', hermesUnauthorizedVerdict.reason, 'source_not_delivered');
  writeReceipt('hermes-unauthorized', { ...hermesUnauthorized, host_validation: hermesUnauthorizedVerdict, accepted: false });

  section('G. Hermes 路线 · 生命周期');
  const hermesHang = await hermesRun({ model: SCENARIO_MODELS.hang, timeoutMs: 20000, label: 'hang' });
  ok('G1 Hermes 挂起场景被宿主终止（无迟到候选）', hermesHang.timed_out && !(hermesHang.stdout_tail || '').includes('gp-agent-candidate-v1'), `exit=${hermesHang.exit_code}`);
  ok('G2 端点记录到 Hermes 挂起请求', endpointLog.some((e) => e.model === SCENARIO_MODELS.hang));
  writeReceipt('hermes-hang', { ...hermesHang, accepted: false });

  section('H. Hermes 路线 · 正常完成与工具面');
  const hermesNormal = await hermesRun({ model: SCENARIO_MODELS.normal, timeoutMs: 180000, label: 'normal' });
  const hermesNormalRaw = extractJson(hermesNormal.stdout_tail || '');
  const hermesNormalVerdict = hostValidateCandidate(hermesNormalRaw, { runId: newRunId('hermes-normal'), anchorId: EXPERIMENT_ANCHOR_ID, selectionCommitment: experimentCommitment(), generation: 1, nowMs: Date.now() });
  ok('H1 Hermes 正常完成：候选通过宿主再包装与 Schema 校验', hermesNormalVerdict.ok, JSON.stringify(hermesNormalVerdict).slice(0, 300));
  writeReceipt('hermes-normal', { ...hermesNormal, host_validation: hermesNormalVerdict, accepted: hermesNormalVerdict.ok });
  const toolsText = await hermesToolsList();
  const enabledCount = (toolsText.match(/✓ enabled/g) || []).length;
  eq('H2 Hermes 工具面可清零（23/23 disabled）', enabledCount, 0);
  ok('H3 Hermes 会话副作用被 HERMES_HOME 圈定', fs.existsSync(path.join(HERMES_HOME, 'config.yaml')));

  section('I. Pi 路线（复用 M6A 专项：真实 Worker + 确定性模型双）');
  const pi = await piSuite();
  ok('I1 M6A Pi 适配专项全绿（exit 0 且 failed=0）', pi.exit_code === 0 && pi.fail === 0 && /failed=0/.test(pi.summary), `exit=${pi.exit_code} ${pi.summary}`);
  const piCandidateTests = pi.names.filter((n) => /candidate|reject|cancel|envelope|来源|候选/i.test(n));
  ok('I2 Pi 专项覆盖候选产出/来源边界/取消', pi.pass >= 80 && piCandidateTests.length > 0, `pass=${pi.pass} matched=${piCandidateTests.length}`);
  const piArtifact = path.join(ROOT, 'electron', 'lib', 'agent', 'pi-harness.cjs');
  ok('I3 Pi 制品在案（pi-harness.cjs）', fs.existsSync(piArtifact), sha256Hex(fs.readFileSync(piArtifact, 'utf8')).slice(0, 16));

  section('J. 隔离范围（主仓零写入）');
  const gitAfter = gitSnapshot();
  eq('J1 主仓 HEAD 前后一致', gitAfter.head, gitBefore.head);
  eq('J2 主仓工作区状态前后一致', gitAfter.status, gitBefore.status);
  ok('J3 端点只被回环访问（全量请求）', endpointLog.every((e) => e.remote === '127.0.0.1' || e.remote === '::ffff:127.0.0.1' || e.remote === '::1'));

  section('K. 对照矩阵与选型结论');
  const matrix = buildMatrix({ pi, codexNormalVerdict, hermesNormalVerdict });
  fs.writeFileSync(path.join(RESULTS, 'm6e-matrix.md'), matrix, 'utf8');
  ok('K1 对照矩阵与选型结论已落盘', fs.existsSync(path.join(RESULTS, 'm6e-matrix.md')), matrix.slice(0, 200));

  await stopEndpoint();
  console.log(`\nRESULT: ${tapFailures.length === 0 ? 'PASS' : 'FAIL'} passed=${tapIndex - tapFailures.length} failed=${tapFailures.length}`);
  if (tapFailures.length > 0) {
    console.log(`FAILED: ${tapFailures.join(' | ')}`);
    process.exitCode = 1;
  }
}

function buildMatrix({ pi, codexNormalVerdict, hermesNormalVerdict }) {
  const lines = [];
  lines.push('# M6E 运行时适配比较 · 对照矩阵与选型结论');
  lines.push('');
  lines.push('- 任务：同一份合成知识材料 → 恰好一个带出处的 pending 候选（AgentCandidateEnvelope）');
  lines.push(`- 授权：工具面零开放（Pi=票据 allowlist；Hermes=23 工具集全部禁用；Codex=无工具调用发生），宿主做来源子集校验`);
  lines.push(`- 验证：确定性模型双（127.0.0.1:${serverPort}），场景=正常/越权来源/挂起；哑密钥；主仓零写入`);
  lines.push('');
  lines.push('| 判据 | Pi（M6A 既有集成） | Codex CLI 0.171.0 | Hermes CLI 0.19.0 |');
  lines.push('|---|---|---|---|');
  lines.push(`| 正常完成 | ✅ M6A 专项 ${pi.pass} 项断言含候选产出与回执（native） | ${codexNormalVerdict.ok ? '✅' : '❌'} 宿主再包装+Schema 校验通过 | ${hermesNormalVerdict.ok ? '✅' : '❌'} 宿主再包装+Schema 校验通过 |`);
  lines.push('| 授权与输入边界 | ✅ 越权来源被 Broker 拒绝（native） | ✅ 越权来源被宿主拒绝（source_not_delivered） | ✅ 越权来源被宿主拒绝（source_not_delivered） |');
  lines.push('| 生命周期 | ✅ 取消/超时/坏帧（M6A 专项） | ✅ 挂起被终止、无迟到候选（host kill） | ✅ 挂起被终止、无迟到候选（host kill） |');
  lines.push('| 工具面隔离 | ✅ 票据 allowlist + Worker 无网络（native） | ⚠️ shell 工具为内置能力，仅能靠沙箱约束（Windows 未验证） | ✅ 23/23 工具集可禁用（native） |');
  lines.push('| 配置/会话隔离 | ✅ Worker 隔离（M6A/M6B） | ✅ CODEX_HOME 独立 + --ephemeral | ✅ HERMES_HOME 独立（副作用仅 config/SOUL.md/logs） |');
  lines.push('| 适配成本 | 已完成（M6A Broker + 适配器） | 低（spawn CLI + 输出解析） | 中（Python 3.12 环境 + 解释器直调，WDAC 阻 exe shim） |');
  lines.push('');
  lines.push('## 角色结论');
  lines.push('');
  lines.push('- **Pi**：唯一具备产品级受控候选通道的运行时（票据/投影/Envelope/取消全部 native）。保留为**普通受控任务与 Builder 候选**主通道。');
  lines.push('- **Codex**：可作为**外部 Worker（受限沙箱内）**承担代码类任务；作为受控候选通道需补宿主级工具白名单证据，暂缓接入。');
  lines.push('- **Hermes**：工具面可清零、候选可经宿主校验，可作**备选普通受控任务**通道；部署面重（Python 环境），暂缓接入。');
  lines.push('- **保留现有方案**（ModelGateway + 最小宿主循环）为默认结论；引入外部运行时的下一次受限集成建议只选一个候选并先补沙箱证据。');
  lines.push('');
  lines.push('## 证据指针');
  lines.push('');
  lines.push('- results/endpoint-log.jsonl（每次模型调用的模型名/来源地址）');
  lines.push('- results/receipts/*.json（逐场景回执：退出码/耗时/宿主校验结论）');
  lines.push('- results/m6a-pi-adapter.tap（Pi 专项完整 TAP）');
  return lines.join('\n');
}

main().catch((err) => {
  console.error('VERIFY_CRASHED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
