'use strict';

/**
 * TimeRing MCP · 多连接（A1）与五工具（A2）验收：纯函数 + 真实 HTTP 协议，不启动 Electron。
 *
 * 这一套专门验「每条连接各自独立」这件事：
 *  - 连接模型：新连接默认零工具零对象范围；对外视图永不带令牌；期限只接受 30 天内；
 *  - 落盘：只有长期连接写盘，空列表不写盘；v1 旧配对迁移成「只 timering_today」的 legacy 连接；
 *  - 协议：A 的令牌只能看到 A 的工具与 A 的快照，B 的工具在 A 眼里不存在（-32602，不泄漏存在性）；
 *  - 状态：暂停 → connection_paused 且 tools/list 为空；到期 → authorization_expired；
 *  - 写工具：只有被授权且桌面提供了提案能力时才可用，否则 draft_unavailable。
 */

const assert = require('node:assert');
const {
  CONNECTIONS_SCHEMA,
  LEGACY_SCHEMA,
  MAX_CONNECTIONS,
  MAX_EXPIRY_DAYS,
  TOOL_CATALOG,
  TOOL_NAMES,
  READ_TOOL_NAMES,
  DRAFT_TOOL_NAME,
  PRESET_KEYS,
  DEFAULT_PRESET,
  presetPolicy,
  presetOf,
  applyPreset,
  LEGACY_TOOLS,
  cleanExpiry,
  newConnection,
  connectionPublicView,
  authorizationStatus,
  toolsForConnection,
  parseConnectionFile,
  serializeConnectionFile,
  validateArgs,
  toolByName,
} = require('../electron/lib/mcp/connections.cjs');
const { createTimeringMcpServer, MCP_PATH } = require('../electron/lib/mcp/server.cjs');

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`[FAIL] ${name}: ${err.message}`);
  }
}

const TZ = 'Asia/Shanghai';
const NOW = Date.now();

function snapshotWith(plans, extra) {
  return {
    published_at: new Date().toISOString(),
    time_zone: TZ,
    plans,
    actions: [],
    experiences: [],
    knowledge: [],
    ...(extra || {}),
  };
}

const TZ_OFFSET_MS = 8 * 3_600_000; // Asia/Shanghai 固定 +08:00，无夏令时

/** 目标时区当天零点（毫秒）。 */
function localMidnightMs(ms) {
  return Math.floor((ms + TZ_OFFSET_MS) / 86_400_000) * 86_400_000 - TZ_OFFSET_MS;
}

/** 排期固定落在「今天」的日内时刻（8+slot 点），不再用 now+N 小时，避免 21 点后跨到明天。 */
function plan(id, name, slot, minutes) {
  const startMs = localMidnightMs(Date.now()) + (8 + slot) * 3_600_000;
  return {
    action_id: id,
    display_name: name,
    planned_start: new Date(startMs).toISOString(),
    planned_end: new Date(startMs + (minutes || 30) * 60_000).toISOString(),
    estimated_minutes: minutes || 30,
    status: 'scheduled',
  };
}

// ---------------------------------------------------------------------------
// 连接模型（纯函数）
// ---------------------------------------------------------------------------

console.log('== 连接模型 ==');

check('C1 新连接默认「只读」档位：给只读工具，但对象范围一条都没选（仍然看不到任何数据）', () => {
  const conn = newConnection({ name: 'iPad 上的模型' });
  assert.deepStrictEqual(conn.tools.slice().sort(), READ_TOOL_NAMES.slice().sort());
  assert.ok(!conn.tools.includes(DRAFT_TOOL_NAME));
  assert.strictEqual(presetOf(conn), 'read');
  assert.strictEqual(conn.scope_mode, 'selected');
  assert.deepStrictEqual(conn.action_ids, []);
  assert.deepStrictEqual(conn.reflection_ids, []);
  assert.deepStrictEqual(conn.knowledge_unit_ids, []);
  assert.strictEqual(conn.expires_at, null);
  assert.strictEqual(conn.long_term, false);
  assert.strictEqual(conn.enabled, true);
  assert.ok(conn.id && conn.id.length >= 8);
});

check('C1b 显式传空工具清单仍然得到「没有任何工具」（面板可用来降权）', () => {
  const conn = newConnection({ name: 'A', tools: [] });
  assert.deepStrictEqual(conn.tools, []);
  assert.strictEqual(presetOf(conn), 'custom');
});

check('C1c 四档档位齐全，只读是默认档，写草稿只出现在建议/协作', () => {
  assert.deepStrictEqual(PRESET_KEYS, ['read', 'suggest', 'collab', 'custom']);
  assert.strictEqual(DEFAULT_PRESET, 'read');
  const read = presetPolicy('read');
  assert.ok(!read.tools.includes(DRAFT_TOOL_NAME));
  assert.deepStrictEqual(read.tools.slice().sort(), READ_TOOL_NAMES.slice().sort());
  const suggest = presetPolicy('suggest');
  assert.ok(suggest.tools.includes(DRAFT_TOOL_NAME));
  assert.strictEqual(suggest.scope_mode, null);
  const collab = presetPolicy('collab');
  assert.ok(collab.tools.includes(DRAFT_TOOL_NAME));
  assert.strictEqual(collab.scope_mode, 'pool');
  assert.strictEqual(presetPolicy('custom'), null);
  assert.strictEqual(presetPolicy('不存在的档位'), null);
});

check('C1d 档位可应用、可反推；切到自定义后不再被档位改写', () => {
  const conn = newConnection({ name: 'A', preset: 'read' });
  assert.strictEqual(presetOf(conn), 'read');
  assert.strictEqual(applyPreset(conn, 'suggest'), true);
  assert.strictEqual(presetOf(conn), 'suggest');
  assert.ok(conn.tools.includes(DRAFT_TOOL_NAME));
  assert.strictEqual(conn.scope_mode, 'selected');
  assert.strictEqual(applyPreset(conn, 'collab'), true);
  assert.strictEqual(conn.scope_mode, 'pool');
  assert.strictEqual(presetOf(conn), 'collab');
  assert.strictEqual(applyPreset(conn, 'custom'), false);
  assert.strictEqual(presetOf(conn), 'collab');
  // 手工摘掉一个工具 → 掉到自定义，档位不再替它做主
  conn.tools = conn.tools.filter((t) => t !== 'timering_week');
  assert.strictEqual(presetOf(conn), 'custom');
  const snapshot = JSON.stringify([conn.tools, conn.scope_mode]);
  assert.strictEqual(applyPreset(conn, 'custom'), false);
  assert.strictEqual(JSON.stringify([conn.tools, conn.scope_mode]), snapshot);
});

check('C1e legacy 连接不受档位影响（旧配对不因档位抬高权限）', () => {
  const legacy = newConnection({ name: '旧', legacy: true });
  assert.deepStrictEqual(legacy.tools, LEGACY_TOOLS);
  assert.strictEqual(legacy.scope_mode, 'pool');
  assert.strictEqual(presetOf(legacy), 'custom');
});

check('C1f 协作档新建连接时范围直接落到授权池全部，但工具仍是显式清单', () => {
  const conn = newConnection({ name: '常驻助手', preset: 'collab' });
  assert.strictEqual(conn.scope_mode, 'pool');
  assert.deepStrictEqual(conn.tools.slice().sort(), [...READ_TOOL_NAMES, DRAFT_TOOL_NAME].sort());
  assert.strictEqual(presetOf(conn), 'collab');
});

check('C2 对外视图永不带令牌（明文或密文都不带）', () => {
  const conn = newConnection({ name: 'A' });
  conn.token = 'f'.repeat(64);
  conn.token_enc = 'cipher';
  const view = connectionPublicView(conn);
  const text = JSON.stringify(view);
  assert.ok(!text.includes('f'.repeat(64)));
  assert.ok(!text.includes('cipher'));
  assert.strictEqual(view.has_credential, true);
  assert.ok(!('token' in view) && !('token_enc' in view));
});

check('C3 授权期限只接受 30 天内，过期时间按当下截断', () => {
  const soon = new Date(NOW + 3_600_000).toISOString();
  assert.strictEqual(cleanExpiry(soon, NOW), soon);
  const far = new Date(NOW + 400 * 24 * 3_600_000).toISOString();
  const capped = Date.parse(cleanExpiry(far, NOW));
  assert.ok(capped <= NOW + MAX_EXPIRY_DAYS * 24 * 3_600_000 + 1000);
  assert.ok(capped > NOW);
  const past = new Date(NOW - 3_600_000).toISOString();
  assert.ok(Date.parse(cleanExpiry(past, NOW)) <= NOW + 1000);
  assert.strictEqual(cleanExpiry(null, NOW), null);
  assert.strictEqual(cleanExpiry('不是时间', NOW), null);
});

check('C4 授权状态只有 active / expired，凭据有效性由认证层单独判断', () => {
  const conn = newConnection({ name: 'A' });
  assert.strictEqual(authorizationStatus(conn, NOW), 'active');
  conn.expires_at = new Date(NOW + 60_000).toISOString();
  assert.strictEqual(authorizationStatus(conn, NOW), 'active');
  assert.strictEqual(authorizationStatus(conn, NOW + 120_000), 'expired');
});

check('C5 工具清单是注册表与授权清单的交集，未授权工具不出现', () => {
  const conn = newConnection({ name: 'A', tools: ['timering_week', 'timering_today', '不存在的工具'] });
  const names = toolsForConnection(conn).map((t) => t.name);
  assert.deepStrictEqual(names.sort(), ['timering_today', 'timering_week'].sort());
  const none = toolsForConnection(newConnection({ name: 'B', tools: [] }));
  assert.deepStrictEqual(none, []);
});

check('C6 工具目录是六条：五条只读 + 一条写草稿，写工具标了 destructiveHint=false', () => {
  assert.strictEqual(TOOL_CATALOG.length, 6);
  assert.deepStrictEqual(TOOL_NAMES.slice().sort(), [
    'timering_list_actions',
    'timering_propose_action',
    'timering_recall_experience',
    'timering_search_knowledge',
    'timering_today',
    'timering_week',
  ].sort());
  const draft = toolByName(DRAFT_TOOL_NAME);
  assert.strictEqual(draft.kind, 'draft');
  assert.strictEqual(draft.annotations.readOnlyHint, false);
  assert.strictEqual(draft.annotations.destructiveHint, false);
  assert.strictEqual(draft.annotations.idempotentHint, true);
  for (const t of TOOL_CATALOG.filter((x) => x.kind === 'read')) {
    assert.strictEqual(t.annotations.readOnlyHint, true, t.name);
  }
});

check('C7 参数校验严格：拒绝未声明字段、缺必填、超长、超范围', () => {
  const spec = toolByName('timering_recall_experience');
  assert.strictEqual(validateArgs(spec.inputSchema, { query: '课程' }).ok, true);
  assert.strictEqual(validateArgs(spec.inputSchema, {}).ok, false);
  assert.strictEqual(validateArgs(spec.inputSchema, { query: '课程', 未知: 1 }).ok, false);
  assert.strictEqual(validateArgs(spec.inputSchema, { query: '课程', limit: 99 }).ok, false);
  assert.strictEqual(validateArgs(spec.inputSchema, { query: '' }).ok, false);
  const draftSpec = toolByName(DRAFT_TOOL_NAME);
  assert.strictEqual(validateArgs(draftSpec.inputSchema, { title: '写一页复盘' }).ok, false);
  assert.strictEqual(
    validateArgs(draftSpec.inputSchema, { title: '写一页复盘', request_key: 'k1' }).ok,
    true,
  );
});

check('C8 落盘只写长期连接；一条长期连接都没有时不写文件', () => {
  const session = newConnection({ name: '本次会话', tools: ['timering_today'], long_term: false });
  assert.strictEqual(serializeConnectionFile([session], 8787, () => 'enc'), null);
  const longTerm = newConnection({ name: '长期', tools: ['timering_today'], long_term: true });
  longTerm.token = 'a'.repeat(64);
  const raw = serializeConnectionFile([session, longTerm], 8787, () => 'enc');
  assert.ok(raw);
  assert.strictEqual(raw.schema, CONNECTIONS_SCHEMA);
  assert.strictEqual(raw.connections.length, 1);
  assert.strictEqual(raw.connections[0].name, '长期');
  assert.ok(!JSON.stringify(raw).includes('a'.repeat(64)), '落盘不能出现明文令牌');
});

check('C9 v1 旧配对迁移成「只有 timering_today」的 legacy 连接', () => {
  const raw = { schema: LEGACY_SCHEMA, token_enc: 'cipher', port: 8787 };
  const parsed = parseConnectionFile(raw, () => 'b'.repeat(64));
  assert.strictEqual(parsed.migrated, true);
  assert.strictEqual(parsed.connections.length, 1);
  const conn = parsed.connections[0];
  assert.strictEqual(conn.legacy, true);
  assert.deepStrictEqual(conn.tools, ['timering_today']);
  assert.strictEqual(conn.scope_mode, 'pool');
  assert.strictEqual(conn.token, 'b'.repeat(64));
});

check('C10 v2 文件解不开令牌的那条被跳过，不影响其它连接', () => {
  const raw = {
    schema: CONNECTIONS_SCHEMA,
    port: 8787,
    connections: [
      { id: 'x1', name: 'A', token_enc: 'good', tools: ['timering_today'], long_term: true },
      { id: 'x2', name: 'B', token_enc: 'bad', tools: ['timering_week'], long_term: true },
    ],
  };
  const parsed = parseConnectionFile(raw, (enc) => (enc === 'good' ? 'c'.repeat(64) : null));
  assert.strictEqual(parsed.connections.length, 1);
  assert.strictEqual(parsed.connections[0].id, 'x1');
});

check(`C11 连接数量上限 ${MAX_CONNECTIONS} 条：解析时截断，不无限增长`, () => {
  const rows = [];
  for (let i = 0; i < MAX_CONNECTIONS + 5; i += 1) {
    rows.push({ id: `c${i}`, name: `n${i}`, token_enc: 'good', tools: [], long_term: true });
  }
  const parsed = parseConnectionFile({ schema: CONNECTIONS_SCHEMA, connections: rows }, () => 'd'.repeat(64));
  assert.strictEqual(parsed.connections.length, MAX_CONNECTIONS);
});

// ---------------------------------------------------------------------------
// 协议（真实 HTTP，两条连接 A/B 互相隔离）
// ---------------------------------------------------------------------------

async function protocol() {
  const tokenA = 'a'.repeat(64);
  const tokenB = 'b'.repeat(64);
  const accessed = [];

  const state = {
    enabled: true,
    connections: [
      {
        id: 'A',
        name: 'A 客户端',
        token: tokenA,
        enabled: true,
        tools: ['timering_today'],
        expires_at: null,
        snapshot: snapshotWith([plan('a1', 'A 的一条排期', 1)]),
        renderer_ready: true,
        scope_unsafe: false,
        onAccess: (id) => accessed.push(id),
      },
      {
        id: 'B',
        name: 'B 客户端',
        token: tokenB,
        enabled: true,
        tools: ['timering_today', 'timering_week', 'timering_list_actions'],
        expires_at: null,
        snapshot: snapshotWith([plan('b1', 'B 的一条排期', 2)], {
          actions: [{ action_id: 'b1', display_name: 'B 的行动', action_status: 'active', due_date: null, planned_start: null, planned_end: null }],
        }),
        renderer_ready: true,
        scope_unsafe: false,
        onAccess: (id) => accessed.push(id),
      },
    ],
  };

  let proposed = null;
  const server = createTimeringMcpServer({
    host: '127.0.0.1',
    port: 0,
    getState: () => state,
    proposeAction: (connId, args) => {
      proposed = { connId, args };
      return { ok: true, proposal_id: 'p1', status: 'pending' };
    },
  });
  const addr = await server.start();
  const base = `http://127.0.0.1:${addr.port}${MCP_PATH}`;

  const call = async (body, token) => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const rpc = (method, params, token) => call({ jsonrpc: '2.0', id: 1, method, params }, token);
  const toolNames = async (token) => {
    const r = await rpc('tools/list', {}, token);
    return r.body.result.tools.map((t) => t.name);
  };
  const callTool = (token, name, args) => rpc('tools/call', { name, arguments: args || {} }, token);

  try {
    const listA = await toolNames(tokenA);
    check('C12 A 的令牌只看到自己授权的工具（多工具不等于全给）', () => {
      assert.deepStrictEqual(listA, ['timering_today']);
    });
    const listB = await toolNames(tokenB);
    check('C13 B 的工具清单是它被授权的那三条', () => {
      assert.deepStrictEqual(listB.slice().sort(), ['timering_list_actions', 'timering_today', 'timering_week']);
    });

    const weekFromA = await callTool(tokenA, 'timering_week', {});
    check('C14 A 调 B 的工具 → -32602（未授权工具在 A 眼里不存在）', () => {
      assert.strictEqual(weekFromA.body.error.code, -32602);
      assert.ok(!JSON.stringify(weekFromA.body).includes('B 的一条排期'));
    });

    const initA = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a', version: '0' } }, tokenA);
    check('C15 initialize 的 instructions 只列这条连接自己的工具', () => {
      const text = String(initA.body.result.instructions || '');
      assert.ok(text.includes('timering_today'));
      assert.ok(!text.includes('timering_week'));
      assert.strictEqual(initA.body.result.serverInfo.version, '1.1.0');
    });

    const todayA = await callTool(tokenA, 'timering_today', {});
    const viewA = todayA.body.result.structuredContent;
    check('C16 A 只读到 A 的快照，看不到 B 的条目', () => {
      const titles = (viewA.items || []).map((i) => i.title);
      assert.deepStrictEqual(titles, ['A 的一条排期']);
      assert.ok(!JSON.stringify(viewA).includes('B 的一条排期'));
    });

    const todayB = await callTool(tokenB, 'timering_today', {});
    const viewB = todayB.body.result.structuredContent;
    check('C17 B 只读到 B 的快照', () => {
      assert.deepStrictEqual((viewB.items || []).map((i) => i.title), ['B 的一条排期']);
    });

    const weekB = await callTool(tokenB, 'timering_week', {});
    check('C18 B 的 timering_week 返回周视图结构', () => {
      const view = weekB.body.result.structuredContent;
      assert.ok(typeof view.week_start === 'string' && typeof view.week_end === 'string');
      assert.strictEqual(view.days.length, 7);
    });

    const listActionsB = await callTool(tokenB, 'timering_list_actions', { limit: 5 });
    check('C19 B 的 timering_list_actions 只回已授权行动，且带 truncated 标记', () => {
      const view = listActionsB.body.result.structuredContent;
      assert.ok(Array.isArray(view.items));
      assert.ok('truncated' in view);
    });

    state.connections[1].tools = [
      'timering_today',
      'timering_week',
      'timering_list_actions',
      'timering_recall_experience',
      'timering_search_knowledge',
    ];
    const recallB = await callTool(tokenB, 'timering_recall_experience', { query: '课程' });
    check('C20 未共享任何经验时明确说明「没有」，不编造', () => {
      const view = recallB.body.result.structuredContent;
      assert.deepStrictEqual(view.items, []);
      assert.ok(String(view.note).includes('没有'));
    });

    const searchB = await callTool(tokenB, 'timering_search_knowledge', { query: '课程' });
    check('C21 未共享任何资料时同样明确说明「没有」', () => {
      const view = searchB.body.result.structuredContent;
      assert.deepStrictEqual(view.items, []);
      assert.ok(String(view.note).includes('没有'));
    });

    state.connections[1].snapshot = snapshotWith([plan('b1', 'B 的一条排期', 2)], {
      actions: [{ action_id: 'b1', display_name: 'B 的行动', action_status: 'active', due_date: null, planned_start: null, planned_end: null }],
      experiences: [
        { reflection_id: 'r1', action_id: 'b1', summary: '课程复盘里发现先做题再总结更有效', applicable_reason: '下次同类课程先做题', source_label: '旧经验', valid: true },
        { reflection_id: 'r2', action_id: 'b1', summary: '已经被擦除的旧经验', applicable_reason: '不该出现', source_label: '旧经验', valid: false },
      ],
      knowledge: [
        { knowledge_unit_id: 'k1', title: '做题优先法', excerpt: '先把题做完再看讲解', source_ref: '来源文档 1 篇', valid: true },
        { knowledge_unit_id: 'k2', title: '已失效的资料', excerpt: '不该出现', source_ref: '来源文档 1 篇', valid: false },
      ],
    });
    const recallHit = await callTool(tokenB, 'timering_recall_experience', { query: '做题' });
    check('C22 经验检索只回仍然有效的条目，失效条目一条都不带', () => {
      const view = recallHit.body.result.structuredContent;
      assert.strictEqual(view.items.length, 1);
      assert.ok(view.items[0].summary.includes('做题'));
      assert.ok(!JSON.stringify(view).includes('已经被擦除'));
      assert.ok(view.items[0].source.reflection_id === 'r1');
    });

    const searchHit = await callTool(tokenB, 'timering_search_knowledge', { query: '做题' });
    check('C23 资料检索同样只回仍然有效的条目', () => {
      const view = searchHit.body.result.structuredContent;
      assert.strictEqual(view.items.length, 1);
      assert.strictEqual(view.items[0].title, '做题优先法');
      assert.ok(!JSON.stringify(view).includes('已失效'));
    });

    const miss = await callTool(tokenB, 'timering_search_knowledge', { query: '完全不相关的词xyz' });
    check('C24 检索不命中时给空列表 + 说明，不编造内容', () => {
      const view = miss.body.result.structuredContent;
      assert.deepStrictEqual(view.items, []);
      assert.ok(String(view.note).includes('没有'));
    });

    state.connections[1].tools = ['timering_today', 'timering_week', 'timering_list_actions'];
    const draftFromA = await callTool(tokenA, DRAFT_TOOL_NAME, { title: '写一页复盘', request_key: 'k1' });
    check('C25 未授权写工具的连接不能提交草稿（-32602，且不触发提案回调）', () => {
      assert.strictEqual(draftFromA.body.error.code, -32602);
      assert.strictEqual(proposed, null);
    });

    state.connections[1].tools = ['timering_today', 'timering_week', 'timering_list_actions', DRAFT_TOOL_NAME];
    const draftB = await callTool(tokenB, DRAFT_TOOL_NAME, { title: '写一页复盘', request_key: 'k1' });
    check('C26 授权后草稿走提案通道，返回 pending 且带「要桌面确认」说明', () => {
      const view = draftB.body.result.structuredContent;
      assert.strictEqual(view.ok, true);
      assert.strictEqual(view.status, 'pending');
      assert.ok(String(view.note).includes('确认'));
      assert.strictEqual(proposed.connId, 'B');
      assert.strictEqual(proposed.args.title, '写一页复盘');
    });

    const missingKey = await callTool(tokenB, DRAFT_TOOL_NAME, { title: '写一页复盘' });
    check('C27 草稿缺 request_key 被参数校验拒绝（幂等键是必填）', () => {
      assert.strictEqual(missingKey.body.error.code, -32602);
    });

    state.connections[1].tools = ['timering_today', 'timering_week', 'timering_list_actions'];
    state.connections[0].enabled = false;
    const pausedList = await toolNames(tokenA);
    const pausedCall = await callTool(tokenA, 'timering_today', {});
    check('C28 暂停的连接 tools/list 为空，调用得到 connection_paused', () => {
      assert.deepStrictEqual(pausedList, []);
      assert.strictEqual(pausedCall.body.result.structuredContent.code, 'connection_paused');
      assert.ok(!JSON.stringify(pausedCall.body).includes('A 的一条排期'));
    });

    const stillB = await callTool(tokenB, 'timering_today', {});
    check('C29 A 被暂停不影响 B（隔离是双向的）', () => {
      assert.deepStrictEqual((stillB.body.result.structuredContent.items || []).map((i) => i.title), ['B 的一条排期']);
    });

    state.connections[0].enabled = true;
    state.connections[0].expires_at = new Date(Date.now() - 1000).toISOString();
    const expiredCall = await callTool(tokenA, 'timering_today', {});
    const expiredList = await toolNames(tokenA);
    check('C30 到期的连接得到 authorization_expired，且不再列工具', () => {
      assert.strictEqual(expiredCall.body.result.structuredContent.code, 'authorization_expired');
      assert.deepStrictEqual(expiredList, []);
    });

    state.connections[0].expires_at = null;
    state.connections[0].scope_unsafe = true;
    const unsafeCall = await callTool(tokenA, 'timering_today', {});
    check('C31 授权范围没保存成功 → sharing_unavailable（不是「今天没事」）', () => {
      assert.strictEqual(unsafeCall.body.result.structuredContent.code, 'sharing_unavailable');
      assert.ok(!Array.isArray(unsafeCall.body.result.structuredContent.items));
    });

    state.connections[0].scope_unsafe = false;
    state.connections[0].snapshot = null;
    const noSnap = await callTool(tokenA, 'timering_today', {});
    check('C32 没有新鲜快照 → desktop_unavailable', () => {
      assert.strictEqual(noSnap.body.result.structuredContent.code, 'desktop_unavailable');
    });

    state.connections[0].snapshot = snapshotWith([plan('a1', 'A 的一条排期', 1)]);
    state.connections[0].renderer_ready = true;
    const before = accessed.length;
    await callTool(tokenA, 'timering_today', {});
    check('C33 最近访问按连接记录（A 的访问只记到 A）', () => {
      assert.strictEqual(accessed.length, before + 1);
      assert.strictEqual(accessed[accessed.length - 1], 'A');
    });

    const unknownToken = await call({ jsonrpc: '2.0', id: 1, method: 'initialize' }, 'e'.repeat(64));
    check('C34 不属于任何连接的令牌 → 401 且不带任何连接信息', () => {
      assert.strictEqual(unknownToken.status, 401);
      assert.strictEqual(unknownToken.body.error.code, -32001);
      assert.ok(!JSON.stringify(unknownToken.body).includes('A 客户端'));
    });

    state.enabled = false;
    const disabled = await callTool(tokenB, 'timering_today', {});
    check('C35 总开关关闭 → 所有连接都不可用（不是只停 A）', () => {
      assert.strictEqual(disabled.body.result.structuredContent.code, 'sharing_disabled');
    });
    const disabledList = await toolNames(tokenB);
    check('C36 总开关关闭时 tools/list 也为空，客户端不会以为还有工具可用', () => {
      assert.deepStrictEqual(disabledList, []);
    });

    // ---- 本周视图：数据来源必须独立于今日授权（今日勾选不得自动扩成整周） ----
    state.enabled = true;
    const SHIFT = 8 * 3_600_000;
    const localNow = new Date(NOW + SHIFT);
    const dow = localNow.getUTCDay();
    const backToMonday = dow === 0 ? 6 : dow - 1;
    const mondayLocalMs = Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) - backToMonday * 86_400_000;
    const atDay = (dayIdx, hour, minute) =>
      new Date(mondayLocalMs + dayIdx * 86_400_000 + hour * 3_600_000 + (minute || 0) * 60_000 - SHIFT).toISOString();

    const todayIdx = backToMonday;
    const otherIdx = [0, 1, 2, 3, 4, 5, 6].filter((i) => i !== todayIdx).slice(0, 2);
    const mkPlan = (id, name, dayIdx, hour, minutes) => {
      const startMs = Date.parse(atDay(dayIdx, hour, 0));
      return {
        action_id: id,
        display_name: name,
        planned_start: new Date(startMs).toISOString(),
        planned_end: new Date(startMs + minutes * 60_000).toISOString(),
        estimated_minutes: minutes,
        status: 'scheduled',
      };
    };
    const pToday = mkPlan('w_today', '今天这条', todayIdx, 10, 60);
    const pOther1 = mkPlan('w_o1', '另一天这条', otherIdx[0], 9, 45);
    const pOther2 = mkPlan('w_o2', '第三天这条', otherIdx[1], 14, 90);
    const crossIdx = todayIdx <= 5 ? todayIdx : 5;
    const pMidnight = mkPlan('w_mid', '跨午夜这条', crossIdx, 23, 120);
    const pNextWeek = mkPlan('w_next', '下周这条', 7, 10, 60);

    state.connections[0].tools = ['timering_today', 'timering_week'];
    state.connections[0].enabled = true;
    state.connections[0].expires_at = null;
    state.connections[0].scope_unsafe = false;
    state.connections[0].snapshot = snapshotWith([pToday], { week_plans: [pToday, pOther1, pOther2] });
    state.connections[0].renderer_ready = true;

    const todayOnly = await callTool(tokenA, 'timering_today', {});
    check('C40 today 只回今天，即使本周授权里还有别的日子', () => {
      const view = todayOnly.body.result.structuredContent;
      assert.deepStrictEqual(view.items.map((i) => i.title), ['今天这条']);
      assert.ok(!JSON.stringify(view).includes('另一天这条'));
    });

    const weekAll = await callTool(tokenA, 'timering_week', {});
    check('C41 week 覆盖本周七天，且拿得到今天以外的排期', () => {
      const view = weekAll.body.result.structuredContent;
      assert.strictEqual(view.days.length, 7);
      assert.match(view.week_start, /^\d{4}-\d{2}-\d{2}$/);
      const titles = view.days.flatMap((d) => d.items.map((i) => i.title)).sort();
      assert.deepStrictEqual(titles, ['另一天这条', '今天这条', '第三天这条'].sort());
    });

    state.connections[0].snapshot = snapshotWith([pToday], { week_plans: [] });
    state.connections[0].renderer_ready = true;
    const weekEmpty = await callTool(tokenA, 'timering_week', {});
    check('C42 本周授权为空时 week 明确为空：今日勾选不会自动扩成整周', () => {
      const view = weekEmpty.body.result.structuredContent;
      assert.strictEqual(view.days.flatMap((d) => d.items).length, 0);
      assert.strictEqual(view.note, '本周没有共享的排期');
    });

    state.connections[0].snapshot = snapshotWith([], { week_plans: [pMidnight] });
    const weekMid = await callTool(tokenA, 'timering_week', {});
    check('C43 跨午夜排期在本周视图里两天各出现一次，预计时长仍为 120 分钟', () => {
      const days = weekMid.body.result.structuredContent.days;
      const hit = days.filter((d) => d.items.length > 0);
      assert.strictEqual(hit.length, 2);
      for (const d of hit) assert.strictEqual(d.items[0].planned_minutes, 120);
    });

    state.connections[0].snapshot = snapshotWith([], { week_plans: [pNextWeek] });
    const weekOut = await callTool(tokenA, 'timering_week', {});
    check('C44 下一周的排期不会漏进本周视图（周边界）', () => {
      assert.strictEqual(weekOut.body.result.structuredContent.days.flatMap((d) => d.items).length, 0);
    });

    state.connections[0].snapshot = snapshotWith([pToday], { week_plans: [pToday, pMidnight] });
    state.connections[1].snapshot = snapshotWith([pToday], { week_plans: [pToday, pMidnight] });
    const wkA = await callTool(tokenA, 'timering_week', {});
    const wkB = await callTool(tokenB, 'timering_week', {});
    check('C45 两条连接各自的周视图来自各自的快照，不串数据', () => {
      const aTitles = wkA.body.result.structuredContent.days.flatMap((d) => d.items.map((i) => i.title));
      const bTitles = wkB.body.result.structuredContent.days.flatMap((d) => d.items.map((i) => i.title));
      assert.deepStrictEqual(aTitles.slice().sort(), ['今天这条', '跨午夜这条', '跨午夜这条'].sort());
      assert.deepStrictEqual(bTitles.slice().sort(), ['今天这条', '跨午夜这条', '跨午夜这条'].sort());
    });

    state.connections[1].snapshot = snapshotWith([], { week_plans: [mkPlan('b_only', 'B 独有的排期', otherIdx[0], 8, 30)] });
    const wkB2 = await callTool(tokenB, 'timering_week', {});
    const wkA2 = await callTool(tokenA, 'timering_week', {});
    check('C46 只改 B 的周数据不影响 A：修改 B 不波及另一位客户端', () => {
      assert.deepStrictEqual(
        wkB2.body.result.structuredContent.days.flatMap((d) => d.items.map((i) => i.title)),
        ['B 独有的排期'],
      );
      assert.ok(!JSON.stringify(wkA2.body).includes('B 独有的排期'));
      assert.ok(JSON.stringify(wkA2.body).includes('今天这条'));
    });
  } finally {
    await server.stop();
  }
}

// 旧单令牌形态（compat）：verify-mcp-today-core 与已发布的旧客户端都依赖它。
async function compat() {
  const token = 'f'.repeat(64);
  const state = {
    enabled: true,
    snapshot: snapshotWith([plan('c1', '旧客户端能看到的一条', 3)]),
    renderer_ready: true,
    scope_unsafe: false,
  };
  const server = createTimeringMcpServer({ host: '127.0.0.1', port: 0, token, getState: () => state });
  const addr = await server.start();
  const base = `http://127.0.0.1:${addr.port}${MCP_PATH}`;
  const rpc = async (method, params) => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return JSON.parse(await res.text());
  };
  try {
    const list = await rpc('tools/list', {});
    check('C37 旧单令牌形态仍只暴露 timering_today（不因多工具改造而扩大旧客户端的权限）', () => {
      assert.strictEqual(list.result.tools.length, 1);
      assert.strictEqual(list.result.tools[0].name, 'timering_today');
    });
    const unknown = await rpc('tools/call', { name: 'timering_propose_action', arguments: {} });
    check('C38 旧单令牌形态下写工具仍被拒（-32602）', () => {
      assert.strictEqual(unknown.error.code, -32602);
    });
    const today = await rpc('tools/call', { name: 'timering_today', arguments: {} });
    check('C39 旧单令牌形态照旧能读今天的排期', () => {
      assert.deepStrictEqual(today.result.structuredContent.items.map((i) => i.title), ['旧客户端能看到的一条']);
    });
  } finally {
    await server.stop();
  }
}

// ---------------------------------------------------------------------------
// 时钟无关性：日内边界不依赖测试运行的当前时刻
// ---------------------------------------------------------------------------

async function clockEdges() {
  console.log('');
  console.log('== 时钟无关性（日内边界） ==');
  const { localDateKey, buildTodayView, buildWeekView } = require('../electron/lib/mcp/today-core.cjs');
  /** 目标时区的某个本地日期 + 时刻 → ISO。 */
  const at = (dateKey, hour, minute) =>
    new Date(
      Date.parse(`${dateKey}T00:00:00.000Z`) - TZ_OFFSET_MS + hour * 3_600_000 + (minute || 0) * 60_000,
    ).toISOString();
  const nextKey = (dateKey) => new Date(Date.parse(`${dateKey}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
  const mk = (id, name, startIso, endIso) => ({
    action_id: id,
    display_name: name,
    planned_start: startIso,
    planned_end: endIso,
    estimated_minutes: 30,
    status: 'scheduled',
  });

  const cases = [
    ['2026-12-18T05:06:00.000Z', '2026-12-18', '13:06'],
    ['2026-12-18T13:05:00.000Z', '2026-12-18', '21:05'],
    ['2026-12-18T15:59:00.000Z', '2026-12-18', '23:59'],
    ['2026-12-20T15:30:00.000Z', '2026-12-20', '周日 23:30'],
  ];

  for (const [iso, key, label] of cases) {
    check(`C47 本地 ${label}（${iso}）的日期键稳定为 ${key}`, () => {
      assert.strictEqual(localDateKey(Date.parse(iso), TZ), key);
    });
  }

  for (const [iso, key, label] of cases) {
    const nowMs = Date.parse(iso);
    const view = buildTodayView({
      now: nowMs,
      timeZone: TZ,
      plans: [
        mk('t', '当天九点', at(key, 9, 0), at(key, 9, 30)),
        mk('n', '次日九点', at(nextKey(key), 9, 0), at(nextKey(key), 9, 30)),
      ],
    });
    check(`C48 本地 ${label} 查询时，「当天九点」算今天、「次日九点」不算`, () => {
      const titles = view.items.map((i) => i.title);
      assert.strictEqual(view.date, key);
      assert.ok(titles.includes('当天九点'), '当天九点应出现在今天');
      assert.ok(!titles.includes('次日九点'), '次日九点不应出现在今天');
    });
  }

  check('C49 00:30 查询时跨午夜排期算今天，昨天白天的排期不算', () => {
    const nowMs = Date.parse('2026-12-18T16:30:00.000Z'); // 本地 2026-12-19 00:30
    assert.strictEqual(localDateKey(nowMs, TZ), '2026-12-19');
    const view = buildTodayView({
      now: nowMs,
      timeZone: TZ,
      plans: [
        mk('mid', '跨午夜排期', at('2026-12-18', 23, 0), at('2026-12-19', 1, 0)),
        mk('yd', '昨天白天', at('2026-12-18', 9, 0), at('2026-12-18', 10, 0)),
      ],
    });
    assert.strictEqual(view.date, '2026-12-19');
    const titles = view.items.map((i) => i.title);
    assert.ok(titles.includes('跨午夜排期'), '跨午夜排期应算今天的排期');
    assert.ok(!titles.includes('昨天白天'), '昨天白天的排期不应算今天');
  });

  check('C50 周日 23:30 的本周视图仍以周一开头、以周日收尾，且周日排期在内', () => {
    const nowMs = Date.parse('2026-12-20T15:30:00.000Z'); // 本地周日 23:30
    const view = buildWeekView({
      now: nowMs,
      timeZone: TZ,
      plans: [
        mk('sun', '周日晚上这条', at('2026-12-20', 20, 0), at('2026-12-20', 21, 0)),
        mk('nextmon', '下周一这条', at('2026-12-21', 9, 0), at('2026-12-21', 9, 30)),
      ],
    });
    assert.strictEqual(view.days.length, 7);
    assert.strictEqual(view.days[6].date, '2026-12-20');
    assert.strictEqual(new Date(`${view.week_start}T00:00:00.000Z`).getUTCDay(), 1, '本周应从周一开始');
    const all = view.days.flatMap((d) => d.items.map((i) => i.title));
    assert.ok(all.includes('周日晚上这条'));
    assert.ok(!all.includes('下周一这条'), '下周一的排期不应漏进本周视图');
  });

  check('C51 13:06 查询时「下一项」不把上午已过去的那条报成下一件要做的事', () => {
    const nowMs = Date.parse('2026-12-18T05:06:00.000Z'); // 本地 13:06
    const view = buildTodayView({
      now: nowMs,
      timeZone: TZ,
      plans: [
        mk('am', '上午那条', at('2026-12-18', 7, 30), at('2026-12-18', 8, 0)),
        mk('pm', '下午那条', at('2026-12-18', 15, 0), at('2026-12-18', 16, 0)),
      ],
    });
    assert.strictEqual(view.items.length, 2, '过去但未完成的那条仍要留在列表里');
    assert.ok(view.next_item, '应给出下一项');
    assert.strictEqual(view.next_item.title, '下午那条');
  });
}
protocol()
  .then(compat)
  .then(() => {
    console.log('');
    if (failures.length) {
      for (const f of failures) console.log(f.err && f.err.stack);
      console.log(`VERIFY_MCP_CLIENTS_FAIL (${passed} passed, ${failures.length} failed)`);
      process.exitCode = 1;
      return;
    }
    console.log(`VERIFY_MCP_CLIENTS_PASS (${passed} assertions)`);
  })
  .catch((err) => {
    console.log('VERIFY_MCP_CLIENTS_FAIL');
    console.log(err && err.stack);
    process.exitCode = 1;
  });
