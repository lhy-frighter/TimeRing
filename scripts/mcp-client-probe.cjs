#!/usr/bin/env node
'use strict';

/**
 * TimeRing MCP · 协议客户端探针（独立进程，不依赖 Electron，不 mock 传输）。
 *
 * 它做的事与真实 HTTP MCP 客户端一致：
 *   POST initialize → notifications/initialized → tools/list → tools/call timering_today
 * 响应体同时接受 application/json 与 text/event-stream（Streamable HTTP 允许两者）。
 *
 * 用法：
 *   node scripts/mcp-client-probe.cjs --url http://127.0.0.1:8787/mcp --token-env TIMERING_MCP_TOKEN
 *   node scripts/mcp-client-probe.cjs --url https://host.tailnet.ts.net/mcp --token <token>
 *
 * 令牌只从 --token-env 指向的环境变量（默认 TIMERING_MCP_TOKEN）或 --token 读，
 * 永不打印、永不写日志、永不进 URL。
 *
 * 退出码（给脚本与人工判断用，区分「连不上」与「真实空列表」）：
 *   0  成功拿到工具结果（items 可以是 0 条——那才是「今天没有共享的排期」）
 *   10 连接失败 / 超时（服务没在监听、Tailscale 映射断了、桌面已关闭）
 *   11 认证失败（401 / -32001，令牌不对或已轮换）
 *   12 协议错误（非 JSON、JSON-RPC error、握手缺字段）
 *   13 领域错误（sharing_disabled / desktop_unavailable —— 连接在，但桌面给不出数据）
 *   2  参数用法错误
 */

const DEFAULT_TOKEN_ENV = 'TIMERING_MCP_TOKEN';
const PROTOCOL_VERSION = '2025-06-18';
const TIMEOUT_MS = 15_000;

function usage() {
  console.log(
    [
      '用法: node scripts/mcp-client-probe.cjs --url <endpoint> [--token-env NAME | --token VALUE] [--json]',
      '',
      '  --url         MCP 端点，例如 http://127.0.0.1:8787/mcp 或 https://<host>.ts.net/mcp',
      '  --token-env   从该环境变量读令牌（默认 ' + DEFAULT_TOKEN_ENV + '）；推荐用这个',
      '  --token       直接传令牌（会进 shell 历史，只在本机自测时用）',
      '  --json        只打印最终 JSON 摘要（机器读；仍不含令牌）',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const out = { url: '', tokenEnv: DEFAULT_TOKEN_ENV, token: '', json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--url') out.url = String(argv[++i] || '');
    else if (a === '--token-env') out.tokenEnv = String(argv[++i] || DEFAULT_TOKEN_ENV);
    else if (a === '--token') out.token = String(argv[++i] || '');
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') {
      usage();
      process.exit(0);
    } else {
      console.error('未知参数: ' + a);
      usage();
      process.exit(2);
    }
  }
  return out;
}

/**
 * 令牌的描述只记录「有没有、长度与格式对不对」，绝不输出任何片段。
 * 日志、报告、探针输出共用这个描述，避免泄露。
 */
function describeToken(token) {
  if (!token) return '(none)';
  const hex64 = /^[0-9a-f]{64}$/.test(token);
  return `present (len=${token.length}, format=${hex64 ? 'hex64' : 'other'})`;
}

/** 从响应体里取 JSON-RPC：既支持纯 JSON，也支持 SSE 的 `data:` 行。 */
function parseRpcBody(text, contentType) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (/text\/event-stream/i.test(contentType || '')) {
    const dataLines = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    for (const line of dataLines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) return parsed;
      } catch {
        /* 跳过非 JSON 行 */
      }
    }
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function fail(code, summary, detail) {
  const payload = { ok: false, stage: summary.stage, code, message: summary.message, detail: detail || null };
  console.log(JSON.stringify(payload));
  process.exit(code);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.url) {
    usage();
    process.exit(2);
  }
  const token = args.token || process.env[args.tokenEnv] || '';
  if (!token) {
    console.error(`缺少令牌：设置环境变量 ${args.tokenEnv}，或用 --token-env 指定变量名。`);
    process.exit(2);
  }

  let endpoint;
  try {
    const u = new URL(args.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
    endpoint = u.toString();
  } catch {
    console.error('--url 必须是 http(s) 地址：' + args.url);
    process.exit(2);
  }

  const log = (line) => {
    if (!args.json) console.log(line);
  };

  let nextId = 1;
  async function rpc(method, params, opts) {
    const notification = !!(opts && opts.notification);
    const body = { jsonrpc: '2.0', method };
    if (!notification) body.id = nextId++;
    if (params !== undefined) body.params = params;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const aborted = err && (err.name === 'AbortError' || /abort/i.test(String(err.message || '')));
      const msg = aborted
        ? `请求超时（${TIMEOUT_MS / 1000}s 没有响应）`
        : `连接失败：${String((err && err.cause && err.cause.code) || (err && err.message) || err).slice(0, 120)}`;
      return { __conn: true, code: 10, message: `${method}: ${msg}`, aborted };
    }
    const text = await res.text();
    clearTimeout(timer);

    if (res.status === 401 || res.status === 403) {
      const parsed = parseRpcBody(text, res.headers.get('content-type'));
      return {
        __auth: true,
        code: 11,
        message: `${method}: 认证失败（HTTP ${res.status}${parsed && parsed.error ? ' ' + parsed.error.message : ''}）`,
      };
    }
    if (res.status >= 400) {
      return { __proto: true, code: 12, message: `${method}: HTTP ${res.status} ${text.slice(0, 160)}` };
    }
    if (notification) return { __ok: true, result: null };

    const parsed = parseRpcBody(text, res.headers.get('content-type'));
    if (!parsed || typeof parsed !== 'object') {
      return { __proto: true, code: 12, message: `${method}: 响应不是 JSON-RPC（content-type=${res.headers.get('content-type')}）` };
    }
    if (parsed.error) {
      return {
        __proto: true,
        code: 12,
        message: `${method}: JSON-RPC error ${parsed.error.code} ${parsed.error.message || ''}`.trim(),
      };
    }
    return { __ok: true, result: parsed.result };
  }

  const step = (name, extra) => log(`[${name}]${extra ? ' ' + extra : ''}`);

  // 1) initialize
  const init = await rpc('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'timering-probe', version: '1.0.0' },
  });
  if (!init.__ok) fail(init.code, { stage: 'initialize', message: init.message });
  const initResult = init.result || {};
  if (!initResult.protocolVersion || !initResult.serverInfo || !initResult.capabilities) {
    fail(12, { stage: 'initialize', message: 'initialize 响应缺少 protocolVersion / serverInfo / capabilities' });
  }
  step('initialize', `server=${initResult.serverInfo.name}@${initResult.serverInfo.version} protocol=${initResult.protocolVersion}`);

  // 2) notifications/initialized（MCP 要求；服务端回 202 空体）
  const note = await rpc('notifications/initialized', undefined, { notification: true });
  if (!note.__ok) fail(note.code, { stage: 'notifications/initialized', message: note.message });
  step('notifications/initialized', 'accepted');

  // 3) tools/list
  const list = await rpc('tools/list', {});
  if (!list.__ok) fail(list.code, { stage: 'tools/list', message: list.message });
  const tools = (list.result && list.result.tools) || [];
  const names = tools.map((t) => t && t.name).filter(Boolean);
  step('tools/list', `tools=${names.join(',') || '(none)'}`);
  if (!names.includes('timering_today')) {
    fail(12, { stage: 'tools/list', message: '工具列表里没有 timering_today（服务端版本不对？）' });
  }
  const todayTool = tools.find((t) => t && t.name === 'timering_today');
  const inputProps = (todayTool && todayTool.inputSchema && todayTool.inputSchema.properties) || {};
  if (Object.keys(inputProps).length !== 0) {
    fail(12, { stage: 'tools/list', message: 'timering_today 声明了参数（首版契约应无参）' });
  }

  // 4) tools/call
  const call = await rpc('tools/call', { name: 'timering_today', arguments: {} });
  if (!call.__ok) fail(call.code, { stage: 'tools/call', message: call.message });
  const result = call.result || {};
  const structured = result.structuredContent || null;

  if (result.isError) {
    const code = (structured && structured.code) || 'tool_error';
    step('tools/call', `isError code=${code}`);
    fail(13, { stage: 'tools/call', message: `${code}: ${(structured && structured.message) || '桌面端没有给出数据'}` });
  }

  const view = structured || (() => {
    try {
      return JSON.parse((result.content && result.content[0] && result.content[0].text) || 'null');
    } catch {
      return null;
    }
  })();

  if (!view || typeof view !== 'object') {
    fail(12, { stage: 'tools/call', message: 'tools/call 结果里没有可解析的视图' });
  }

  // 只打印视图本身（产品契约保证不含正文/令牌）；令牌在输出里永远只以掩码出现。
  step('tools/call', `date=${view.date} tz=${view.timezone} items=${(view.items || []).length} next=${view.next_item || '(none)'}`);
  const summary = {
    ok: true,
    endpoint,
    token: describeToken(token),
    server: initResult.serverInfo,
    protocol: initResult.protocolVersion,
    tools: names,
    view,
  };
  console.log(JSON.stringify(summary, null, args.json ? 0 : 2));
}

main().catch((err) => {
  console.error('探针异常: ' + String((err && err.stack) || err));
  process.exit(12);
});
