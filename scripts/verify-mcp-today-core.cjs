'use strict';

/**
 * TimeRing MCP · 纯函数与服务端协议验收（不启动 Electron）。
 *
 * 覆盖卡片 01 的工具契约与「一次性验收」里可离线判定的部分：
 *  - 只回答桌面当前本地日、时区与偏移、跨午夜切段、保留原预计时长；
 *  - 排序稳定、运行中优先、已完成不列为下一项、空列表显式说明；
 *  - 返回字段白名单（不含正文/原因/路径/画像）；
 *  - Streamable HTTP 子集：Authorization、initialize、tools/list、tools/call、
 *    参数拒绝、未启用/未就绪/过期三种不可用状态、日志不含内容。
 */

const assert = require('node:assert');
const { buildTodayView, formatOffsetIso, cleanTitle, dayRange, localDateKey } = require('../electron/lib/mcp/today-core.cjs');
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
const nowAt = (y, m, d, hh, mm) => Date.UTC(y, m - 1, d, hh - 8, mm);
const iso = (y, m, d, hh, mm) => new Date(nowAt(y, m, d, hh, mm)).toISOString();

// 2026-12-17 10:00 +08:00
const NOW = nowAt(2026, 12, 17, 10, 0);

console.log('== timering_today 纯函数 ==');

check('M1 本地日与时区偏移格式正确', () => {
  assert.strictEqual(localDateKey(NOW, TZ), '2026-12-17');
  assert.strictEqual(formatOffsetIso(NOW, TZ), '2026-12-17T10:00:00+08:00');
  const r = dayRange('2026-12-17', TZ);
  assert.strictEqual(r.end - r.start, 24 * 60 * 60 * 1000);
});

check('M2 空列表显式说明，不假装有安排', () => {
  const view = buildTodayView({ now: NOW, timeZone: TZ, plans: [] });
  assert.deepStrictEqual(view.items, []);
  assert.strictEqual(view.next_item, null);
  assert.strictEqual(view.note, '今天没有共享的排期');
  assert.strictEqual(view.date, '2026-12-17');
  assert.strictEqual(view.timezone, TZ);
});

check('M3 运行中优先，其次按开始时间', () => {
  const view = buildTodayView({
    now: NOW,
    timeZone: TZ,
    plans: [
      { action_id: 'c', display_name: '下午写代码', planned_start: iso(2026, 12, 17, 15, 0), planned_end: iso(2026, 12, 17, 16, 0), estimated_minutes: 60 },
      { action_id: 'a', display_name: '早上读论文', planned_start: iso(2026, 12, 17, 9, 0), planned_end: iso(2026, 12, 17, 10, 0), estimated_minutes: 60 },
      { action_id: 'b', display_name: '正在做的作业', planned_start: iso(2026, 12, 17, 14, 0), planned_end: iso(2026, 12, 17, 15, 0), estimated_minutes: 60, status: 'running', started_at: iso(2026, 12, 17, 14, 5) },
    ],
  });
  assert.deepStrictEqual(view.items.map((i) => i.title), ['正在做的作业', '早上读论文', '下午写代码']);
  assert.deepStrictEqual(view.items.map((i) => i.id), ['1', '2', '3']);
  assert.strictEqual(view.next_item.id, '1');
  assert.strictEqual(view.note, null);
});

check('M4 同一时刻按 ID 稳定排序', () => {
  const plans = [
    { action_id: 'b', display_name: 'B', planned_start: iso(2026, 12, 17, 10, 0), planned_end: iso(2026, 12, 17, 11, 0), estimated_minutes: 60 },
    { action_id: 'a', display_name: 'A', planned_start: iso(2026, 12, 17, 10, 0), planned_end: iso(2026, 12, 17, 11, 0), estimated_minutes: 60 },
  ];
  const v1 = buildTodayView({ now: NOW, timeZone: TZ, plans });
  const v2 = buildTodayView({ now: NOW, timeZone: TZ, plans: plans.slice().reverse() });
  assert.deepStrictEqual(v1.items.map((i) => i.title), ['A', 'B']);
  assert.deepStrictEqual(v2.items.map((i) => i.title), ['A', 'B']);
});

check('M5 已完成不列为下一项（全完成时下一项为空）', () => {
  const done = buildTodayView({
    now: NOW,
    timeZone: TZ,
    plans: [
      { action_id: 'a', display_name: '已做完', planned_start: iso(2026, 12, 17, 8, 0), planned_end: iso(2026, 12, 17, 9, 0), estimated_minutes: 60, status: 'completed', completed_at: iso(2026, 12, 17, 9, 0) },
    ],
  });
  assert.strictEqual(done.items.length, 1);
  assert.strictEqual(done.items[0].status, 'completed');
  assert.strictEqual(done.next_item, null);

  const mixed = buildTodayView({
    now: NOW,
    timeZone: TZ,
    plans: [
      { action_id: 'a', display_name: '已做完', planned_start: iso(2026, 12, 17, 8, 0), planned_end: iso(2026, 12, 17, 9, 0), estimated_minutes: 60, status: 'completed' },
      { action_id: 'b', display_name: '还没做', planned_start: iso(2026, 12, 17, 11, 0), planned_end: iso(2026, 12, 17, 11, 30), estimated_minutes: 30 },
    ],
  });
  assert.strictEqual(mixed.next_item.title, '还没做');
});

check('M6 跨午夜按日切段且保留原预计时长', () => {
  const plan = {
    action_id: 'x',
    display_name: '夜里写实验',
    planned_start: iso(2026, 12, 17, 23, 30),
    planned_end: iso(2026, 12, 18, 0, 30),
    estimated_minutes: 60,
  };
  const day1 = buildTodayView({ now: NOW, timeZone: TZ, plans: [plan] });
  assert.strictEqual(day1.items.length, 1);
  assert.strictEqual(day1.items[0].start, '2026-12-17T23:30:00+08:00');
  assert.strictEqual(day1.items[0].end, '2026-12-18T00:00:00+08:00');
  assert.strictEqual(day1.items[0].planned_minutes, 60);

  const day2 = buildTodayView({ now: nowAt(2026, 12, 18, 9, 0), timeZone: TZ, plans: [plan] });
  assert.strictEqual(day2.items.length, 1);
  assert.strictEqual(day2.items[0].start, '2026-12-18T00:00:00+08:00');
  assert.strictEqual(day2.items[0].end, '2026-12-18T00:30:00+08:00');
  assert.strictEqual(day2.items[0].planned_minutes, 60);
});

check('M7 返回字段白名单（无正文/原因/路径/画像）', () => {
  const view = buildTodayView({
    now: NOW,
    timeZone: TZ,
    plans: [
      {
        action_id: 'a',
        display_name: '  写  论文  ',
        planned_start: iso(2026, 12, 17, 9, 0),
        planned_end: iso(2026, 12, 17, 10, 0),
        estimated_minutes: 60,
        note: '不该出现',
        corrections: [{ reason: '不该出现' }],
      },
    ],
  });
  assert.deepStrictEqual(Object.keys(view).sort(), ['as_of', 'date', 'items', 'next_item', 'note', 'timezone']);
  assert.deepStrictEqual(Object.keys(view.items[0]).sort(), ['end', 'id', 'planned_minutes', 'start', 'status', 'title']);
  assert.strictEqual(view.items[0].title, '写 论文');
  assert.ok(!JSON.stringify(view).includes('不该出现'));
});

check('M8 显示名裁剪与空名兜底', () => {
  assert.strictEqual(cleanTitle('   ', '已共享的排期'), '已共享的排期');
  const long = '一二三四五六七八九十一二三四五六七八九十一二三四五';
  assert.strictEqual(cleanTitle(long, 'x'), `${long.slice(0, 24)}…`);
});

check('M9 同一行动重复条目只出现一次，空隙不生成条目', () => {
  const plans = [
    { action_id: 'a', display_name: 'A', planned_start: iso(2026, 12, 17, 9, 0), planned_end: iso(2026, 12, 17, 10, 0), estimated_minutes: 60 },
    { action_id: 'a', display_name: 'A 重复', planned_start: iso(2026, 12, 17, 9, 0), planned_end: iso(2026, 12, 17, 10, 0), estimated_minutes: 60 },
    { action_id: 'b', display_name: 'B', planned_start: iso(2026, 12, 17, 15, 0), planned_end: iso(2026, 12, 17, 16, 0), estimated_minutes: 60 },
  ];
  const view = buildTodayView({ now: NOW, timeZone: TZ, plans });
  assert.strictEqual(view.items.length, 2);
  assert.deepStrictEqual(view.items.map((i) => i.title), ['A', 'B']);
});

check('M10 非今天的排期不出现', () => {
  const view = buildTodayView({
    now: NOW,
    timeZone: TZ,
    plans: [
      { action_id: 'y', display_name: '昨天', planned_start: iso(2026, 12, 16, 9, 0), planned_end: iso(2026, 12, 16, 10, 0), estimated_minutes: 60 },
      { action_id: 'z', display_name: '明天', planned_start: iso(2026, 12, 18, 9, 0), planned_end: iso(2026, 12, 18, 10, 0), estimated_minutes: 60 },
    ],
  });
  assert.deepStrictEqual(view.items, []);
});

check('M10b 已过去的排期不再算「下一项」（13:06 查询不能回答 07:30）', () => {
  const at1306 = nowAt(2026, 12, 17, 13, 6);
  const plans = [
    { action_id: 'a', display_name: '早上那条', planned_start: iso(2026, 12, 17, 7, 30), planned_end: iso(2026, 12, 17, 8, 0), estimated_minutes: 30 },
    { action_id: 'b', display_name: '上午那条', planned_start: iso(2026, 12, 17, 9, 0), planned_end: iso(2026, 12, 17, 9, 30), estimated_minutes: 30 },
  ];
  const view = buildTodayView({ now: at1306, timeZone: TZ, plans });
  // 两条都已经结束：都还在 items 里（可见、可解释为过期未完成），但没有一条是「下一项」。
  assert.deepStrictEqual(view.items.map((i) => i.title), ['早上那条', '上午那条']);
  assert.strictEqual(view.next_item, null);
  assert.strictEqual(view.as_of, '2026-12-17T13:06:00+08:00');

  // 混一条还没结束的：下一项必须是它，而不是更早的那条。
  const mixed = buildTodayView({
    now: at1306,
    timeZone: TZ,
    plans: [
      ...plans,
      { action_id: 'c', display_name: '下午那条', planned_start: iso(2026, 12, 17, 14, 0), planned_end: iso(2026, 12, 17, 15, 0), estimated_minutes: 60 },
    ],
  });
  assert.strictEqual(mixed.next_item.title, '下午那条');
  assert.strictEqual(mixed.items.length, 3);

  // 正在进行（跨过 now）的那条也算「还没结束」，优先级最高。
  const ongoing = buildTodayView({
    now: at1306,
    timeZone: TZ,
    plans: [
      ...plans,
      { action_id: 'd', display_name: '正在做', planned_start: iso(2026, 12, 17, 13, 0), planned_end: iso(2026, 12, 17, 13, 30), estimated_minutes: 30 },
      { action_id: 'c', display_name: '下午那条', planned_start: iso(2026, 12, 17, 14, 0), planned_end: iso(2026, 12, 17, 15, 0), estimated_minutes: 60 },
    ],
  });
  assert.strictEqual(ongoing.next_item.title, '正在做');
});

check('M10c now 早于所有条目时，下一项就是最早那条（不会因为「还没结束」被跳过）', () => {
  const plans = [
    { action_id: 'a', display_name: '早上那条', planned_start: iso(2026, 12, 17, 7, 30), planned_end: iso(2026, 12, 17, 8, 0), estimated_minutes: 30 },
    { action_id: 'b', display_name: '上午那条', planned_start: iso(2026, 12, 17, 9, 0), planned_end: iso(2026, 12, 17, 9, 30), estimated_minutes: 30 },
  ];
  const early = buildTodayView({ now: nowAt(2026, 12, 17, 6, 0), timeZone: TZ, plans });
  assert.strictEqual(early.next_item.title, '早上那条');
  // 恰好等于结束时刻：已经结束，不再是下一项（end > now 是严格大于）
  const edge = buildTodayView({ now: nowAt(2026, 12, 17, 8, 0), timeZone: TZ, plans });
  assert.strictEqual(edge.next_item.title, '上午那条');
});

// ---------------------------------------------------------------------------
// 服务端协议（真实 HTTP，端口 0）
// ---------------------------------------------------------------------------

async function protocol() {
  const token = 'a'.repeat(64);
  let state = { enabled: false, snapshot: null, renderer_ready: false };
  let accessCount = 0;
  const server = createTimeringMcpServer({
    host: '127.0.0.1',
    port: 0,
    token,
    getState: () => ({ ...state, onAccess: () => { accessCount += 1; } }),
  });
  const addr = await server.start();
  const base = `http://127.0.0.1:${addr.port}${MCP_PATH}`;
  const call = async (body, auth = token, method = 'POST', path = MCP_PATH) => {
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      body: method === 'POST' ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const rpc = (method, params, id = 1) => call({ jsonrpc: '2.0', id, method, params });
  const toolText = (r) => JSON.parse(r.body.result.content[0].text);

  try {
    const anon = await call({ jsonrpc: '2.0', id: 1, method: 'initialize' }, '');
    check('M11 无令牌 401 且不暴露任何数据', () => {
      assert.strictEqual(anon.status, 401);
      assert.strictEqual(anon.body.error.code, -32001);
      assert.ok(!JSON.stringify(anon.body).includes('items'));
    });

    const wrong = await call({ jsonrpc: '2.0', id: 1, method: 'initialize' }, 'b'.repeat(64));
    check('M12 错误令牌同样 401', () => {
      assert.strictEqual(wrong.status, 401);
    });

    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '0' } });
    check('M13 initialize 返回协议版本与工具能力', () => {
      assert.strictEqual(init.body.result.protocolVersion, '2025-06-18');
      assert.strictEqual(init.body.result.capabilities.tools.listChanged, false);
      assert.strictEqual(init.body.result.serverInfo.name, 'timering-mcp');
    });

    const tools = await rpc('tools/list', {});
    check('M14 tools/list 只暴露一个只读工具且无参数', () => {
      assert.strictEqual(tools.body.result.tools.length, 1);
      const t = tools.body.result.tools[0];
      assert.strictEqual(t.name, 'timering_today');
      assert.strictEqual(t.annotations.readOnlyHint, true);
      assert.deepStrictEqual(Object.keys(t.inputSchema.properties), []);
      assert.strictEqual(t.inputSchema.additionalProperties, false);
    });

    const note = await call({ jsonrpc: '2.0', method: 'notifications/initialized' });
    check('M15 通知返回 202 空体', () => {
      assert.strictEqual(note.status, 202);
      assert.strictEqual(note.body, null);
    });

    const disabled = await rpc('tools/call', { name: 'timering_today', arguments: {} });
    check('M16 未开启共享 → sharing_disabled（不能答成今天没事）', () => {
      assert.strictEqual(disabled.body.result.isError, true);
      assert.strictEqual(disabled.body.result.structuredContent.code, 'sharing_disabled');
    });

    state = { enabled: true, snapshot: null, renderer_ready: false };
    const notReady = await rpc('tools/call', { name: 'timering_today', arguments: {} });
    check('M17 桌面未就绪 → desktop_unavailable', () => {
      assert.strictEqual(notReady.body.result.structuredContent.code, 'desktop_unavailable');
    });

    state = {
      enabled: true,
      renderer_ready: true,
      snapshot: {
        published_at: new Date(Date.now() - 120_000).toISOString(),
        time_zone: TZ,
        plans: [],
      },
    };
    const stale = await rpc('tools/call', { name: 'timering_today', arguments: {} });
    check('M18 快照过期 → desktop_unavailable（不把旧回答当刚查到）', () => {
      assert.strictEqual(stale.body.result.structuredContent.code, 'desktop_unavailable');
      assert.ok(stale.body.result.content[0].text.includes('过期'));
    });

    state = {
      enabled: true,
      renderer_ready: true,
      snapshot: {
        published_at: new Date().toISOString(),
        time_zone: TZ,
        plans: [
          { action_id: 'a', display_name: '课程学习助手', planned_start: new Date(Date.now() + 3_600_000).toISOString(), planned_end: new Date(Date.now() + 7_200_000).toISOString(), estimated_minutes: 60, status: 'scheduled' },
        ],
      },
    };
    const beforeAccess = accessCount;
    const ok = await rpc('tools/call', { name: 'timering_today', arguments: {} });
    check('M19 正常调用返回结构化视图并记录最近访问', () => {
      assert.strictEqual(ok.status, 200);
      const view = toolText(ok);
      assert.strictEqual(view.ok, undefined);
      assert.ok(Array.isArray(ok.body.result.structuredContent.items));
      assert.strictEqual(accessCount, beforeAccess + 1);
    });

    const withArgs = await rpc('tools/call', { name: 'timering_today', arguments: { date: '2026-12-18' } });
    check('M20 带参数的调用被拒绝（-32602）', () => {
      assert.strictEqual(withArgs.body.error.code, -32602);
    });
    const unknown = await rpc('tools/call', { name: 'timering_propose_action', arguments: {} });
    check('M21 未知工具被拒绝，首版不提供写工具', () => {
      assert.strictEqual(unknown.body.error.code, -32602);
    });

    const getMcp = await call(null, token, 'GET');
    check('M22 GET /mcp 返回 405（无推送流）', () => {
      assert.strictEqual(getMcp.status, 405);
    });

    const other = await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, token, 'POST', '/other');
    check('M23 其它路径 404', () => {
      assert.strictEqual(other.status, 404);
    });

    check('M24 日志只记方法与结果，不含标题或内容', () => {
      const text = JSON.stringify(server.log());
      assert.ok(!text.includes('课程学习助手'));
      assert.ok(!text.includes('timering_today 不接受'));
      assert.ok(server.log().length > 0);
      assert.ok(server.log().every((row) => Object.keys(row).sort().join(',') === 'at,code,method,ms,ok'));
    });
  } finally {
    await server.stop();
  }
}

protocol()
  .then(() => {
    console.log('');
    if (failures.length) {
      for (const f of failures) console.log(f.err && f.err.stack);
      console.log(`VERIFY_MCP_TODAY_CORE_FAIL (${passed} passed, ${failures.length} failed)`);
      process.exitCode = 1;
      return;
    }
    console.log(`VERIFY_MCP_TODAY_CORE_PASS (${passed} assertions)`);
  })
  .catch((err) => {
    console.log('VERIFY_MCP_TODAY_CORE_FAIL');
    console.log(err && err.stack);
    process.exitCode = 1;
  });