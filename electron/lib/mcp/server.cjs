'use strict';

/**
 * 极小的 MCP Streamable HTTP 服务端（只读/草稿工具、多连接隔离、仅本机回环）。
 *
 * 为什么不用第三方 SDK：项目打包里没有 MCP SDK，为了几个工具引入新依赖会扩大打包面
 * 与供应链风险。这里实现协议必需子集：
 *   POST /mcp  —— JSON-RPC 2.0（initialize / notifications/* / ping / tools/list / tools/call）
 *   GET  /mcp  —— 405（本服务不主动推送，符合 Streamable HTTP 允许的返回）
 *   DELETE /mcp —— 405（无状态，无会话可删）
 *
 * 认证与身份：
 *   - 按 Authorization: Bearer <token> 在「连接表」里常量时间比对，命中哪条连接就是哪个客户端；
 *   - 调用方不能指定 client_id / 档案 / 路径：这些参数一律被 schema 拒绝（additionalProperties:false）；
 *   - tools/list 只列这条连接已授权的工具；tools/call 再核一次工具权限与对象范围；
 *   - 凭据有效（认证通过）与授权有效（连接启用、未到期）分开判断：到期/暂停时工具列表为空，
 *     调用返回明确领域错误，而不是 401。
 *
 * 两种使用形态：
 *   - 多连接：getState() 返回 { connections: [...] }，每条连接带自己的 token/工具/快照；
 *   - 旧单配对：传 opts.token + 旧扁平 getState()，内部包成一条 legacy 连接（只 timering_today），
 *     保证旧测试与旧客户端契约不变。
 *
 * 日志：只记录方法名、结果码与耗时，不记录任何标题、参数或返回内容。
 */

const http = require('node:http');
const { buildTodayView, buildWeekView, buildActionListView } = require('./today-core.cjs');
const {
  TOOL_CATALOG,
  TOOL_NAMES,
  DRAFT_TOOL_NAME,
  toolByName,
  sameToken,
  validateArgs,
} = require('./connections.cjs');

const MCP_PATH = '/mcp';
const STALE_MS = 90_000;
const MAX_BODY = 64 * 1024;

/** 旧单工具常量（兼容旧导入方）。 */
const TOOL = TOOL_CATALOG.find((t) => t.name === 'timering_today');

function json(res, status, body, extraHeaders) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(text);
}

function domainFailure(code, message) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { ok: false, code, message },
  };
}

function okResult(view) {
  return { ok: true, content: [{ type: 'text', text: JSON.stringify(view) }], structuredContent: view };
}

/** 判断一个连接此刻能不能授权（启用 + 未到期）。compat = 旧单配对调用形态，保持旧契约。 */
function connectionAuthState(conn, nowMs) {
  if (!conn) return 'unknown';
  if (conn.compat) return 'active';
  if (conn.enabled === false) return 'paused';
  if (conn.expires_at) {
    const exp = Date.parse(conn.expires_at);
    if (!Number.isFinite(exp) || exp <= nowMs) return 'expired';
  }
  return 'active';
}

function grantedTools(conn) {
  if (conn && conn.compat) return [TOOL];
  const granted = new Set(Array.isArray(conn && conn.tools) ? conn.tools : []);
  return TOOL_CATALOG.filter((t) => granted.has(t.name));
}

/** 归一化 getState() 的两种返回形态，得到统一连接数组。 */
function normalizeConnections(rawState, legacyToken) {
  const state = rawState || {};
  if (Array.isArray(state.connections)) {
    // 总开关关闭时，即使连接数组里还留着启用标记，也一律按关闭处理（fail-closed）。
    const globalOff = state.enabled === false;
    return state.connections
      .filter((c) => c && typeof c.token === 'string' && c.token)
      .map((c) => (globalOff ? { ...c, enabled: false, global_off: true } : c));
  }
  if (legacyToken) {
    return [
      {
        id: 'legacy',
        name: '旧连接',
        token: legacyToken,
        compat: true,
        enabled: state.enabled !== false,
        tools: ['timering_today'],
        expires_at: null,
        snapshot: state.snapshot || null,
        renderer_ready: !!state.renderer_ready,
        scope_unsafe: !!state.scope_unsafe,
        onAccess: state.onAccess,
      },
    ];
  }
  return [];
}

/** 在连接表里按令牌找连接：常量时间比较，遍历全部避免时序泄漏「前缀对不对」。 */
function findConnectionByToken(connections, bearer) {
  let hit = null;
  for (const conn of connections) {
    if (sameToken(bearer, conn.token) && !hit) hit = conn;
  }
  return hit;
}

function createTimeringMcpServer(options) {
  const opts = options || {};
  const legacyToken = String(opts.token || '');
  const host = String(opts.host || '127.0.0.1');
  const port = Number(opts.port || 0);
  const getState = typeof opts.getState === 'function' ? opts.getState : () => ({ enabled: false });
  const proposeAction = typeof opts.proposeAction === 'function' ? opts.proposeAction : null;
  const log = [];
  let server = null;
  let boundPort = port;

  function record(method, ok, code, ms) {
    log.push({ at: new Date().toISOString(), method, ok: !!ok, code: code || null, ms });
    if (log.length > 50) log.shift();
  }

  function freshSnapshot(conn) {
    if (!conn.snapshot || !conn.renderer_ready) return { ok: false, code: 'desktop_unavailable' };
    const publishedAt = Date.parse(conn.snapshot.published_at || '');
    if (!Number.isFinite(publishedAt) || Date.now() - publishedAt > STALE_MS) {
      return { ok: false, code: 'desktop_unavailable' };
    }
    return { ok: true, snapshot: conn.snapshot };
  }

  function gateConnection(conn) {
    if (!conn) return domainFailure('sharing_disabled', '桌面端的共享已关闭或已撤销。');
    if (conn.global_off) return domainFailure('sharing_disabled', '桌面端的共享已关闭或已撤销。');
    if (conn.enabled === false) {
      if (conn.compat) return domainFailure('sharing_disabled', '桌面端的共享已关闭或已撤销，当前无法获取今天的排期。');
      return domainFailure('connection_paused', '这个连接已被暂停，当前无法获取数据。请回到桌面端恢复它。');
    }
    const nowMs = Date.now();
    if (conn.expires_at) {
      const exp = Date.parse(conn.expires_at);
      if (!Number.isFinite(exp) || exp <= nowMs) {
        return domainFailure('authorization_expired', '这个连接的授权已到期，当前无法获取数据。请回到桌面端重新授权。');
      }
    }
    if (conn.scope_unsafe) {
      return domainFailure('sharing_unavailable', '桌面端的共享授权没能可靠保存（本机存储写入失败），共享已停止。请回到桌面端重新勾选共享条目。');
    }
    const snap = freshSnapshot(conn);
    if (!snap.ok) {
      return domainFailure(
        'desktop_unavailable',
        '桌面应用当前未就绪或数据已过期（可能正在切换档案、恢复或迁移），当前无法获取数据。',
      );
    }
    return null;
  }

  function handleToolCall(conn, name, args) {
    const gate = gateConnection(conn);
    if (gate) return { payload: gate };
    const snapshot = conn.snapshot;
    const timeZone = snapshot.time_zone || 'Asia/Shanghai';

    if (name === 'timering_today') {
      const view = buildTodayView({ now: Date.now(), timeZone, plans: snapshot.plans || [] });
      return { payload: okResult(view) };
    }

    if (name === 'timering_week') {
      // 周视图只读快照里的 week_plans：它来自「本周」独立授权清单。
      // 旧渲染端（没有 week_plans 字段）才回退到 plans，保持旧客户端可用；
      // 新渲染端永远会带上 week_plans（可能是空数组），所以「今天授权」不会自动扩大成整周授权。
      const plans = Array.isArray(snapshot.week_plans) ? snapshot.week_plans : snapshot.plans || [];
      const view = buildWeekView({ now: Date.now(), timeZone, plans });
      return { payload: okResult(view) };
    }

    if (name === 'timering_list_actions') {
      const limit = args && args.limit != null ? Number(args.limit) : 20;
      const view = buildActionListView({ now: Date.now(), limit, actions: snapshot.actions || [] });
      return { payload: okResult(view) };
    }

    if (name === 'timering_recall_experience') {
      const query = String((args && args.query) || '').trim();
      const limit = Math.max(1, Math.min(10, Math.round(Number(args && args.limit) || 5)));
      const terms = query
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length >= 1)
        .slice(0, 8);
      const rows = [];
      for (const row of Array.isArray(snapshot.experiences) ? snapshot.experiences : []) {
        if (rows.length >= limit) break;
        if (!row || row.valid !== true) continue;
        const hay = `${row.summary || ''} ${row.applicable_reason || ''}`.toLowerCase();
        if (terms.length && !terms.some((t) => hay.includes(t))) continue;
        rows.push({
          id: String(rows.length + 1),
          summary: String(row.summary || '').slice(0, 240),
          applicable_reason: String(row.applicable_reason || '').slice(0, 240),
          source: {
            reflection_id: row.reflection_id || null,
            action_id: row.action_id || null,
            label: String(row.source_label || '旧经验').slice(0, 60),
          },
        });
      }
      return {
        payload: okResult({
          query,
          items: rows,
          note: rows.length === 0 ? '没有匹配且仍然有效的已授权经验' : null,
        }),
      };
    }

    if (name === 'timering_search_knowledge') {
      const query = String((args && args.query) || '').trim();
      const limit = Math.max(1, Math.min(10, Math.round(Number(args && args.limit) || 5)));
      const terms = query
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length >= 1)
        .slice(0, 8);
      const rows = [];
      for (const row of Array.isArray(snapshot.knowledge) ? snapshot.knowledge : []) {
        if (rows.length >= limit) break;
        if (!row || row.valid !== true) continue;
        const hay = `${row.title || ''} ${row.excerpt || ''}`.toLowerCase();
        if (terms.length && !terms.some((t) => hay.includes(t))) continue;
        rows.push({
          id: String(rows.length + 1),
          title: String(row.title || '').slice(0, 120),
          excerpt: String(row.excerpt || '').slice(0, 240),
          source_ref: String(row.source_ref || '').slice(0, 60) || null,
        });
      }
      return {
        payload: okResult({
          query,
          items: rows,
          note: rows.length === 0 ? '没有匹配的已授权资料' : null,
        }),
      };
    }

    if (name === DRAFT_TOOL_NAME) {
      if (!proposeAction) {
        return { payload: domainFailure('draft_unavailable', '桌面端当前没有启用「提交草稿」能力。') };
      }
      const out = proposeAction(conn.id, args || {});
      if (out && out.ok) {
        return {
          payload: okResult({
            ok: true,
            proposal_id: out.proposal_id,
            status: out.status || 'pending',
            duplicate: out.duplicate === true,
            note: '已提交到桌面端待确认队列；正式行动要由用户在桌面确认后才会创建。',
          }),
        };
      }
      return { payload: domainFailure(out && out.code ? out.code : 'draft_rejected', (out && out.message) || '草稿提交被拒绝。') };
    }

    return { payload: domainFailure('tool_not_found', '这个工具当前不可用。') };
  }

  function handleOne(msg, conn) {
    const method = msg && msg.method;
    const id = msg && msg.id;
    if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') {
      return { kind: 'error', id, code: -32600, message: 'Invalid Request' };
    }
    if (method.startsWith('notifications/')) return { kind: 'notification' };
    if (method === 'initialize') {
      const tools = grantedTools(conn).map((t) => t.name);
      return {
        kind: 'result',
        id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'timering-mcp', version: '1.1.0' },
          instructions: `已授权工具：${tools.length ? tools.join('、') : '（无）'}。只返回这个连接已授权共享的条目，不代表用户的全部安排。`,
        },
      };
    }
    if (method === 'ping') return { kind: 'result', id, result: {} };
    if (method === 'tools/list') {
      const auth = connectionAuthState(conn, Date.now());
      if (auth !== 'active') return { kind: 'result', id, result: { tools: [] } };
      return { kind: 'result', id, result: { tools: grantedTools(conn) } };
    }
    if (method === 'tools/call') {
      const params = msg.params || {};
      const name = params.name;
      if (typeof name !== 'string' || !TOOL_NAMES.includes(name)) {
        return { kind: 'error', id, code: -32602, message: 'Unknown tool' };
      }
      const auth = connectionAuthState(conn, Date.now());
      if (auth === 'expired') {
        return { kind: 'result', id, result: domainFailure('authorization_expired', '这个连接的授权已到期，当前无法获取数据。') };
      }
      const granted = new Set(Array.isArray(conn.tools) ? conn.tools : []);
      if (!granted.has(name)) {
        // 没授权给这条连接的工具，在它眼里等于不存在（不泄漏工具存在与否）。
        return { kind: 'error', id, code: -32602, message: 'Unknown tool' };
      }
      const spec = toolByName(name);
      const checked = validateArgs(spec.inputSchema, params.arguments);
      if (!checked.ok) {
        return { kind: 'error', id, code: -32602, message: `${name}: ${checked.message}` };
      }
      if (conn.onAccess) conn.onAccess(conn.id);
      return { kind: 'result', id, result: handleToolCall(conn, name, checked.value).payload };
    }
    return { kind: 'error', id, code: -32601, message: 'Method not found' };
  }

  function handlePost(req, res, bodyText, conn) {
    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      record('POST/parse', false, -32700, 0);
      json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const responses = [];
    let sawNotification = false;
    for (const msg of messages) {
      const out = handleOne(msg, conn);
      if (out.kind === 'result') responses.push({ jsonrpc: '2.0', id: out.id, result: out.result });
      else if (out.kind === 'error') responses.push({ jsonrpc: '2.0', id: out.id == null ? null : out.id, error: { code: out.code, message: out.message } });
      else sawNotification = true;
      record((msg && msg.method) || 'unknown', out.kind !== 'error', out.code || null, 0);
    }
    if (responses.length === 0 && sawNotification) {
      res.writeHead(202, { 'content-length': 0 });
      res.end();
      return;
    }
    json(res, 200, Array.isArray(parsed) ? responses : responses[0]);
  }

  const listener = (req, res) => {
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url, `http://${host}:${boundPort || 80}`);
    } catch {
      json(res, 400, { error: 'bad url' });
      return;
    }
    if (url.pathname !== MCP_PATH) {
      json(res, 404, { error: 'not found' });
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
      return;
    }
    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const connections = normalizeConnections(getState(), legacyToken);
    const conn = bearer ? findConnectionByToken(connections, bearer) : null;
    if (!conn) {
      record('POST/unauthorized', false, 401, Date.now() - started);
      json(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
      return;
    }
    let raw = '';
    let tooBig = false;
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BODY) { tooBig = true; req.destroy(); }
    });
    req.on('end', () => {
      if (tooBig) return;
      try {
        handlePost(req, res, raw || '{}', conn);
        record('POST', true, null, Date.now() - started);
      } catch (err) {
        record('POST/error', false, 500, Date.now() - started);
        json(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
      }
    });
  };

  return {
    async start() {
      if (server) return { port: boundPort };
      server = http.createServer(listener);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve());
      });
      boundPort = server.address().port;
      return { port: boundPort, host };
    },
    async stop() {
      if (!server) return;
      await new Promise((resolve) => server.close(() => resolve()));
      server = null;
    },
    address() {
      return { host, port: boundPort, endpoint: `http://${host}:${boundPort}${MCP_PATH}` };
    },
    log() {
      return log.slice();
    },
  };
}

module.exports = { createTimeringMcpServer, TOOL, TOOL_CATALOG, MCP_PATH, STALE_MS };
