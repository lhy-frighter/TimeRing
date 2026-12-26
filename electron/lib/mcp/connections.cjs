'use strict';

/**
 * TimeRing MCP · 连接模型与工具目录（纯函数，无 IO）。
 *
 * 一个「连接」= 一个独立的 AI 客户端授权：
 *   - 独立 id / 名称 / 随机凭据（令牌只在首次签发或轮换时展示一次）；
 *   - 独立启停（enabled）、工具授权（tools）、对象范围（scope_mode + action_ids /
 *     reflection_ids / knowledge_unit_ids）、授权有效期（expires_at / long_term）；
 *   - 独立最近访问时间（last_access_at）。
 *
 * 凭据有效（能认证成这条连接）与授权有效（能读到数据）分开判断：
 *   - 凭据有效 = 令牌匹配且连接存在（认证通过）；
 *   - 授权有效 = 连接启用、未过期、工具在授权清单里、对象在范围内。
 * 这样「凭据还在、授权已到期」时服务端能明确区分，而不是一律 401。
 *
 * 旧单配对（gp-mcp-pairing-v1）迁移成一条 legacy 连接：
 *   - 只保留 timering_today 一个工具、scope_mode='pool'（= 当前共享清单），不扩大权限；
 *   - 可重命名、可暂停、可撤销，和普通连接同等对待。
 */

const crypto = require('node:crypto');

const CONNECTIONS_SCHEMA = 'gp-mcp-connections-v2';
const LEGACY_SCHEMA = 'gp-mcp-pairing-v1';
const MAX_CONNECTIONS = 32;
const MAX_NAME = 40;
const MAX_SCOPE_IDS = 200;
const MAX_EXPIRY_DAYS = 30;

/** 工具目录（服务端注册表；每个连接按 tools 子集过滤后才会出现在 tools/list 里）。 */
const TOOL_CATALOG = [
  {
    name: 'timering_today',
    title: '今天的排期',
    kind: 'read',
    description:
      '只读查询桌面端用户今天已授权共享的排期：今天的日期、时区、查询时刻、条目（短编号、显示名、起止时间、预计分钟、状态）与下一项。下一项只取「还没结束」的条目，已过去的条目仍列在 items 里但不再算下一项。不包含正文、对话、日历原文、画像或路径，也不代表用户的全部安排。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'timering_week',
    title: '本周的排期',
    kind: 'read',
    description:
      '只读查询桌面端本地周一至周日的排期（沿用日历规则，跨日条目按日切段）：返回本周日期、时区、查询时刻与逐日条目（短编号、显示名、起止时间、预计分钟、状态）。只包含这个连接已获授权的条目；不会因为给了 timering_today 就自动开放整周，也不返回未授权内容或日历原文。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'timering_list_actions',
    title: '授权范围内的行动清单',
    kind: 'read',
    description:
      '列出这个连接已获授权的行动：短名称、状态、已允许的时间字段（排期开始/结束、截止日期）。不接受按名称或原始 ID 反查，数量有上限。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'timering_recall_experience',
    title: '回看已授权的经验',
    kind: 'read',
    description:
      '从用户明确勾选授权的旧经验里，按查询词返回短摘要、适用理由与可追溯来源（复盘 ID、关联行动）。只返回仍然有效的来源；不搬出完整复盘，不返回已擦除或已失效的依据。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200 },
        limit: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'timering_search_knowledge',
    title: '检索已授权的资料',
    kind: 'read',
    description:
      '只在用户明确授权给这个连接的知识单元里按查询词检索：返回标题、短摘录与来源编号，结果数与摘录长度有上限。不会先查全库再暴露未授权命中数、路径或原文。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200 },
        limit: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'timering_propose_action',
    title: '提交一条行动草稿',
    kind: 'draft',
    description:
      '在用户单独开启「提交草稿」权限后，提交一条待确认的行动提案：包含标题、可选截止日期与理由，必须带请求键用于去重。服务端只生成待确认提案，不会直接创建正式行动、不会改排期、不会代替用户确认；相同请求键重复提交只形成一份提案，相同请求键但正文不同会被拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 200 },
        due_date: { type: 'string', maxLength: 40 },
        rationale: { type: 'string', maxLength: 500 },
        request_key: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['title', 'request_key'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const TOOL_NAMES = TOOL_CATALOG.map((t) => t.name);
const READ_TOOL_NAMES = TOOL_CATALOG.filter((t) => t.kind === 'read').map((t) => t.name);
const DRAFT_TOOL_NAME = 'timering_propose_action';
const LEGACY_TOOLS = ['timering_today'];

/**
 * 权限档位（自主程度）：只读 / 建议 / 协作 / 自定义。
 *
 * 档位不是新字段，只是一组「工具授权 + 数据范围」的预设组合：
 *   - read    只读：五个只读工具，范围仍按你勾的条目（默认档，新建连接就是这个）；
 *   - suggest 建议：只读 + 写草稿（草稿只进待确认队列，正式行动必须你在桌面确认）；
 *   - collab  协作：只读 + 写草稿，且范围默认放到「授权池全部」，适合常驻助手；
 *   - custom  自定义：完全按你逐项勾选，不替你决定。
 * 落盘仍是 tools / scope_mode 两个既有字段，所以旧档案与旧客户端不受影响。
 */
const PRESETS = [
  {
    key: 'read',
    label: '只读',
    tools: READ_TOOL_NAMES,
    scope_mode: null,
    hint: '只能读你已经授权共享的条目，不能提交任何东西。',
  },
  {
    key: 'suggest',
    label: '建议',
    tools: [...READ_TOOL_NAMES, DRAFT_TOOL_NAME],
    scope_mode: null,
    hint: '能读，也能提交「待确认草稿」；正式行动仍要你在桌面点确认。',
  },
  {
    key: 'collab',
    label: '协作',
    tools: [...READ_TOOL_NAMES, DRAFT_TOOL_NAME],
    scope_mode: 'pool',
    hint: '能读、能提交待确认草稿，数据范围默认放到授权池全部。',
  },
  {
    key: 'custom',
    label: '自定义',
    tools: null,
    scope_mode: null,
    hint: '完全按你逐项勾选的工具与范围，不由档位替你决定。',
  },
];

const PRESET_KEYS = PRESETS.map((p) => p.key);
const DEFAULT_PRESET = 'read';

function presetByKey(key) {
  return PRESETS.find((p) => p.key === key) || null;
}

/** 把档位展开成 { tools, scope_mode }；custom 或未知档位返回 null（不改动任何东西）。 */
function presetPolicy(key) {
  const p = presetByKey(key);
  if (!p || p.key === 'custom') return null;
  return {
    tools: p.tools.slice(),
    scope_mode: p.scope_mode || null,
  };
}

function sameToolSet(a, b) {
  const x = Array.isArray(a) ? a.slice().sort() : [];
  const y = Array.isArray(b) ? b.slice().sort() : [];
  if (x.length !== y.length) return false;
  return x.every((v, i) => v === y[i]);
}

/** 反推当前连接属于哪个档位（tools + scope_mode 完全匹配才算；否则是自定义）。 */
function presetOf(conn) {
  const c = conn || {};
  const tools = Array.isArray(c.tools) ? c.tools : [];
  const scope = c.scope_mode === 'pool' ? 'pool' : 'selected';
  // 先匹配「带范围约束」的档位（协作要求 pool），再匹配不约束范围的档位（只读/建议），
  // 否则协作会被不约束范围的建议档抢走。
  for (const p of PRESETS) {
    if (p.key === 'custom' || !p.scope_mode) continue;
    if (!sameToolSet(tools, p.tools)) continue;
    if (scope !== p.scope_mode) continue;
    return p.key;
  }
  for (const p of PRESETS) {
    if (p.key === 'custom' || p.scope_mode) continue;
    if (sameToolSet(tools, p.tools)) return p.key;
  }
  return 'custom';
}

/** 把档位应用到连接上（就地改 tools / scope_mode）；custom 不动。返回是否改动。 */
function applyPreset(conn, key) {
  const policy = presetPolicy(key);
  if (!policy) return false;
  const before = JSON.stringify([conn.tools, conn.scope_mode]);
  conn.tools = policy.tools;
  if (policy.scope_mode) conn.scope_mode = policy.scope_mode;
  return JSON.stringify([conn.tools, conn.scope_mode]) !== before;
}

function toolByName(name) {
  return TOOL_CATALOG.find((t) => t.name === name) || null;
}

function sameToken(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function cleanName(name, fallback) {
  const s = String(name == null ? '' : name).trim().replace(/\s+/g, ' ');
  if (!s) return fallback || '未命名连接';
  return s.slice(0, MAX_NAME);
}

function cleanToolList(list) {
  const out = [];
  for (const t of Array.isArray(list) ? list : []) {
    if (typeof t === 'string' && TOOL_NAMES.includes(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

function cleanScopeIds(list) {
  const out = [];
  for (const id of Array.isArray(list) ? list : []) {
    if (typeof id !== 'string' || !id) continue;
    if (!out.includes(id)) out.push(id);
    if (out.length >= MAX_SCOPE_IDS) break;
  }
  return out;
}

/** 授权到期时间：只接受 null（本次会话）或 30 天内的 ISO 时间；超出上限按上限截断。 */
function cleanExpiry(value, nowMs) {
  if (value == null || value === '') return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (ms <= now) return new Date(now).toISOString();
  const cap = now + MAX_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  return new Date(Math.min(ms, cap)).toISOString();
}

function newConnection(input) {
  const opts = input || {};
  const now = opts.now || new Date().toISOString();
  // 档位：新建连接默认「只读」——工具给只读那五个，但对象范围仍是「仅我选中的条目」且一条都没选，
  // 所以默认连接依然读不到任何数据，要你在面板里逐条勾选之后才有内容。
  const presetKey = typeof opts.preset === 'string' ? opts.preset : DEFAULT_PRESET;
  const policy = presetPolicy(presetKey);
  let tools;
  if (opts.legacy) tools = LEGACY_TOOLS.slice();
  else if (Array.isArray(opts.tools)) tools = cleanToolList(opts.tools);
  else tools = policy ? policy.tools.slice() : [];
  let scopeMode;
  if (opts.legacy) scopeMode = 'pool';
  else if (opts.scope_mode === 'pool' || opts.scope_mode === 'selected') scopeMode = opts.scope_mode;
  else scopeMode = (policy && policy.scope_mode) || 'selected';
  return {
    id: typeof opts.id === 'string' && opts.id ? opts.id : crypto.randomUUID(),
    name: cleanName(opts.name, opts.legacy ? '已配对的旧连接' : '新连接'),
    enabled: opts.enabled !== false,
    tools,
    scope_mode: scopeMode,
    action_ids: cleanScopeIds(opts.action_ids),
    reflection_ids: cleanScopeIds(opts.reflection_ids),
    knowledge_unit_ids: cleanScopeIds(opts.knowledge_unit_ids),
    expires_at: cleanExpiry(opts.expires_at, Date.parse(now)),
    long_term: opts.long_term === true,
    legacy: opts.legacy === true,
    created_at: typeof opts.created_at === 'string' ? opts.created_at : now,
    last_access_at: typeof opts.last_access_at === 'string' ? opts.last_access_at : null,
  };
}

/** 对外的连接视图：永远不带令牌（明文或密文都不带）。 */
function connectionPublicView(conn) {
  const c = conn || {};
  return {
    id: c.id,
    name: c.name,
    enabled: c.enabled !== false,
    tools: Array.isArray(c.tools) ? c.tools.slice() : [],
    scope_mode: c.scope_mode === 'pool' ? 'pool' : 'selected',
    action_ids: Array.isArray(c.action_ids) ? c.action_ids.slice() : [],
    reflection_ids: Array.isArray(c.reflection_ids) ? c.reflection_ids.slice() : [],
    knowledge_unit_ids: Array.isArray(c.knowledge_unit_ids) ? c.knowledge_unit_ids.slice() : [],
    expires_at: c.expires_at || null,
    long_term: c.long_term === true,
    legacy: c.legacy === true,
    created_at: c.created_at || null,
    last_access_at: c.last_access_at || null,
    has_credential: !!c.token,
  };
}

/** 授权状态：'active' | 'expired'。凭据是否有效由认证层单独判断。 */
function authorizationStatus(conn, nowMs) {
  const c = conn || {};
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (c.expires_at) {
    const exp = Date.parse(c.expires_at);
    if (!Number.isFinite(exp) || exp <= now) return 'expired';
  }
  return 'active';
}

/** 这个连接能看到的工具（注册表 ∩ 已授权清单）。 */
function toolsForConnection(conn) {
  const granted = new Set(Array.isArray(conn && conn.tools) ? conn.tools : []);
  return TOOL_CATALOG.filter((t) => granted.has(t.name));
}

/**
 * 解析落盘文件：
 *   - v2（gp-mcp-connections-v2）：连接数组，每条的 token_enc 由调用方解密成 token；
 *   - v1（gp-mcp-pairing-v1）：迁移成一条 legacy 连接（只 timering_today、scope pool）。
 * 返回 { connections, port, migrated }。
 */
function parseConnectionFile(raw, decrypt) {
  if (!raw || typeof raw !== 'object') return { connections: [], port: null, migrated: false };
  if (raw.schema === LEGACY_SCHEMA && typeof raw.token_enc === 'string') {
    let token = null;
    try {
      token = typeof decrypt === 'function' ? decrypt(raw.token_enc) : null;
    } catch (_) {
      token = null;
    }
    if (!token) return { connections: [], port: null, migrated: false };
    const conn = newConnection({
      name: '已配对的旧连接',
      legacy: true,
      tools: LEGACY_TOOLS,
      scope_mode: 'pool',
      long_term: true,
      created_at: raw.created_at || new Date().toISOString(),
    });
    conn.token = token;
    conn.token_enc = raw.token_enc;
    return { connections: [conn], port: Number(raw.port) || null, migrated: true };
  }
  if (raw.schema !== CONNECTIONS_SCHEMA || !Array.isArray(raw.connections)) {
    return { connections: [], port: null, migrated: false };
  }
  const connections = [];
  for (const row of raw.connections) {
    if (connections.length >= MAX_CONNECTIONS) break;
    if (!row || typeof row.id !== 'string' || !row.id) continue;
    let token = null;
    if (typeof row.token_enc === 'string') {
      try {
        token = typeof decrypt === 'function' ? decrypt(row.token_enc) : null;
      } catch (_) {
        token = null;
      }
    }
    if (!token) continue;
    const conn = newConnection({
      id: row.id,
      name: row.name,
      enabled: row.enabled !== false,
      tools: row.tools,
      scope_mode: row.scope_mode,
      action_ids: row.action_ids,
      reflection_ids: row.reflection_ids,
      knowledge_unit_ids: row.knowledge_unit_ids,
      expires_at: row.expires_at,
      long_term: row.long_term === true,
      legacy: row.legacy === true,
      created_at: row.created_at,
      last_access_at: row.last_access_at,
    });
    conn.token = token;
    conn.token_enc = row.token_enc;
    connections.push(conn);
  }
  return { connections, port: Number(raw.port) || null, migrated: false };
}

/** 序列化落盘（只写密文；调用方给出加密函数，不可用时返回 null，调用方只保留会话态）。 */
function serializeConnectionFile(connections, port, encrypt) {
  if (typeof encrypt !== 'function') return null;
  const rows = [];
  for (const conn of Array.isArray(connections) ? connections : []) {
    if (!conn || !conn.token) continue;
    if (!conn.long_term) continue; // 仅本次会话的连接不落盘
    let enc;
    try {
      enc = encrypt(conn.token);
    } catch (_) {
      continue;
    }
    if (!enc) continue;
    rows.push({
      id: conn.id,
      name: conn.name,
      enabled: conn.enabled !== false,
      tools: Array.isArray(conn.tools) ? conn.tools : [],
      scope_mode: conn.scope_mode === 'pool' ? 'pool' : 'selected',
      action_ids: Array.isArray(conn.action_ids) ? conn.action_ids : [],
      reflection_ids: Array.isArray(conn.reflection_ids) ? conn.reflection_ids : [],
      knowledge_unit_ids: Array.isArray(conn.knowledge_unit_ids) ? conn.knowledge_unit_ids : [],
      expires_at: conn.expires_at || null,
      long_term: true,
      legacy: conn.legacy === true,
      created_at: conn.created_at || null,
      last_access_at: conn.last_access_at || null,
      token_enc: enc,
    });
  }
  if (rows.length === 0) return null;
  return { schema: CONNECTIONS_SCHEMA, port: Number(port) || null, connections: rows };
}

/** 轻量参数校验：支持工具目录用到的 JSON Schema 子集（strict，拒绝未声明字段）。 */
function validateArgs(schema, args) {
  const a = args == null ? {} : args;
  if (!schema || schema.type !== 'object') return { ok: true, value: a };
  if (typeof a !== 'object' || Array.isArray(a)) return { ok: false, message: '参数必须是对象' };
  const props = schema.properties || {};
  if (schema.additionalProperties === false) {
    for (const k of Object.keys(a)) {
      if (!(k in props)) return { ok: false, message: `不认识的参数：${k}` };
    }
  }
  for (const key of schema.required || []) {
    if (a[key] == null || a[key] === '') return { ok: false, message: `缺少参数：${key}` };
  }
  for (const [key, spec] of Object.entries(props)) {
    const v = a[key];
    if (v == null) continue;
    if (spec.type === 'string') {
      if (typeof v !== 'string') return { ok: false, message: `参数 ${key} 必须是字符串` };
      if (spec.minLength != null && v.length < spec.minLength) return { ok: false, message: `参数 ${key} 太短` };
      if (spec.maxLength != null && v.length > spec.maxLength) return { ok: false, message: `参数 ${key} 太长` };
    } else if (spec.type === 'integer' || spec.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, message: `参数 ${key} 必须是数字` };
      if (spec.type === 'integer' && !Number.isInteger(v)) return { ok: false, message: `参数 ${key} 必须是整数` };
      if (spec.minimum != null && v < spec.minimum) return { ok: false, message: `参数 ${key} 太小` };
      if (spec.maximum != null && v > spec.maximum) return { ok: false, message: `参数 ${key} 太大` };
    } else if (spec.type === 'boolean') {
      if (typeof v !== 'boolean') return { ok: false, message: `参数 ${key} 必须是布尔值` };
    }
  }
  return { ok: true, value: a };
}

module.exports = {
  CONNECTIONS_SCHEMA,
  LEGACY_SCHEMA,
  MAX_CONNECTIONS,
  MAX_NAME,
  MAX_EXPIRY_DAYS,
  TOOL_CATALOG,
  TOOL_NAMES,
  READ_TOOL_NAMES,
  DRAFT_TOOL_NAME,
  LEGACY_TOOLS,
  PRESETS,
  PRESET_KEYS,
  DEFAULT_PRESET,
  presetByKey,
  presetPolicy,
  presetOf,
  applyPreset,
  toolByName,
  sameToken,
  cleanName,
  cleanToolList,
  cleanScopeIds,
  cleanExpiry,
  newConnection,
  connectionPublicView,
  authorizationStatus,
  toolsForConnection,
  parseConnectionFile,
  serializeConnectionFile,
  validateArgs,
};
