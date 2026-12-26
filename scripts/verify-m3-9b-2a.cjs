'use strict';
/**
 * M3·D1·9B-2a 命令级验证（不起 Electron、不触外网）：
 *  - current ≠ 使用：selection none 时模型请求不含任何情境；selected 才带入，且 Turn 落 used_context_input_ids/策略版本；
 *  - scope 兼容：别的 conversation_thread 的情境不能被本线程选择（ERR_CONTEXT_SCOPE，不触网）；
 *  - 归档/过期情境拒绝（不触网）；
 *  - 白名单：renderer 五条可达，EmitContextCandidate 仅内部、renderer 不可达；
 *  - provenance：renderer 用户通道不能造 AI 来源。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');
const { createConversationRunner } = require('../electron/lib/conversation-runner.cjs');
const dc = require('../electron/lib/domain-commands.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function tmpStore() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-9b2a-')); return { dir, store: new B.JsonFileStorage(dir) }; }

function commit(store, built, command) {
  const upsert = built.objects.filter((o) => !store.getObject(String(o.id)));
  const update = built.objects.filter((o) => store.getObject(String(o.id)));
  store.commitDomain({
    command, fingerprint: B.checksumOf({}),
    ...(upsert.length ? { upsertObjects: upsert } : {}),
    ...(update.length ? { updateObjects: update } : {}),
    appendEvents: built.events,
  });
}
function makeContext(store, patch) {
  const built = B.buildCreateUserContextInput(null, {
    scope_ref: 'global_workspace',
    content: '占位情境',
    origin: 'user_statement',
    make_current: true,
    ...patch,
  });
  commit(store, built, 'CreateUserContextInput');
  return built.objects.find((o) => o.type === 'context_input');
}

function recordingFetch(chunks, record) {
  return async function (_url, init) {
    let body = {};
    try { body = JSON.parse(init?.body || '{}'); } catch { /* ignore */ }
    record.bodies.push(body);
    const lines = [];
    lines.push('data: ' + JSON.stringify({ id: 'u', choices: [{ delta: { role: 'assistant' } }] }));
    for (const c of chunks) lines.push('data: ' + JSON.stringify({ choices: [{ delta: { content: c } }] }));
    lines.push('data: [DONE]');
    const q = lines.map((l) => Buffer.from(l + '\n'));
    return { ok: true, status: 200, body: { getReader() { return { read() { return Promise.resolve(q.length ? { done: false, value: q.shift() } : { done: true }); } }; } } };
  };
}

function makeRunner(store, fetchImpl) {
  function commitBuilder(commandName, builder, existingArgs, input) {
    const built = builder(...(Array.isArray(existingArgs) ? existingArgs : [existingArgs]), input);
    const res = (() => {
      const upsert = built.objects.filter((o) => !store.getObject(String(o.id)));
      const update = built.objects.filter((o) => store.getObject(String(o.id)));
      return store.commitDomain({
        command: commandName, fingerprint: B.checksumOf(input ?? {}),
        ...(upsert.length ? { upsertObjects: upsert } : {}), ...(update.length ? { updateObjects: update } : {}),
        appendEvents: built.events,
      });
    })();
    return Promise.resolve({ ok: true, receipt: res.receipt, objects: (res.objects ?? []).concat(res.updatedObjects ?? []), events: built.events });
  }
  return createConversationRunner({
    bundle: B,
    commitBuilder,
    loadObject: (id) => store.getObject(String(id)),
    listTurns: () => store.getAllObjects().filter((o) => o.type === 'conversation_turn'),
    findTurnByBusinessId: (tid) => store.getAllObjects().filter((o) => o.type === 'conversation_turn' && o.turn_id === tid)[0] || null,
    authorizeSend: async () => ({ ok: true, consent_ref: null }),
    resolveModelConfig: async () => ({ cfg: { kind: 'openai-compatible', endpoint: 'https://api.deepseek.com/chat/completions', apiKey: 'k', provider: 'deepseek', model: 'm', local: false } }),
    emitProjection: () => {},
    fetchImpl,
  });
}
const turnInput = (extra) => ({ content: '我的问题', turn_id: 't-' + Math.random().toString(36).slice(2, 10), ...extra });
function requestContainsContext(body, marker) {
  const msgs = body.messages || [];
  return JSON.stringify(msgs).includes(marker);
}

(async () => {
  console.log('9B-2a 情境选择 / scope / provenance / 白名单 命令级验证');

  // 1 none：模型请求不含情境
  const s1 = tmpStore(); const rec1 = { bodies: [] };
  const r1 = makeRunner(s1.store, recordingFetch(['OK'], rec1));
  const o1 = await r1.runTurn({ scope: { id: 'w' }, input: turnInput({ context_selection: { mode: 'none' } }), idemKey: 'k1' });
  assert.ok(o1.ok);
  assert.strictEqual(rec1.bodies.length, 1);
  assert.ok(!requestContainsContext(rec1.bodies[0], 'CTX'), 'none 时不应携带情境');
  const t1 = s1.store.getAllObjects().find((o) => o.type === 'conversation_turn');
  assert.deepStrictEqual(t1.used_context_input_ids, []);
  assert.strictEqual(t1.context_policy_version, null);
  ok('selection=none：模型请求无情境，Turn used_context_input_ids 为空');

  // 2 selected 全局情境：带入 + Turn 记录
  const s2 = tmpStore(); const rec2 = { bodies: [] };
  const ctx = makeContext(s2.store, { content: 'CTXSECRET-全局处境', data_categories: ['ordinary'] });
  const r2 = makeRunner(s2.store, recordingFetch(['OK'], rec2));
  const o2 = await r2.runTurn({ scope: { id: 'w' }, input: turnInput({ context_selection: { mode: 'selected', context_input_ids: [ctx.id] } }), idemKey: 'k2' });
  assert.ok(o2.ok, 'selected 应成功');
  assert.ok(requestContainsContext(rec2.bodies[0], 'CTXSECRET-全局处境'), '选中情境应进入请求');
  const t2 = s2.store.getAllObjects().find((o) => o.type === 'conversation_turn');
  assert.deepStrictEqual(t2.used_context_input_ids, [ctx.id]);
  assert.strictEqual(t2.context_policy_version, 'gp-context-v1');
  ok('selection=selected：仅选中情境进入请求，Turn 落 used_context_input_ids 与策略版本');

  // 3 跨线程 scope 拒绝、不触网
  const s3 = tmpStore(); const rec3 = { bodies: [] };
  const foreign = makeContext(s3.store, { scope_ref: 'conversation_thread:' + crypto.randomUUID(), content: 'CTX-别的线程', make_current: false });
  const r3 = makeRunner(s3.store, recordingFetch(['OK'], rec3));
  const o3 = await r3.runTurn({ scope: { id: 'w' }, input: turnInput({ context_selection: { mode: 'selected', context_input_ids: [foreign.id] } }), idemKey: 'k3' });
  assert.strictEqual(o3.ok, false);
  assert.strictEqual(o3.code, 'ERR_CONTEXT_SCOPE');
  assert.strictEqual(rec3.bodies.length, 0, 'scope 不合法不得触网');
  ok('别的 conversation_thread 情境 → ERR_CONTEXT_SCOPE 且不触网');

  // 4 归档情境拒绝
  const s4 = tmpStore(); const rec4 = { bodies: [] };
  const arch = makeContext(s4.store, { content: 'CTX-归档' });
  commit(s4.store, B.buildArchiveContextInput(s4.store.getObject(arch.id), { context_id: arch.id }), 'ArchiveContextInput');
  const r4 = makeRunner(s4.store, recordingFetch(['OK'], rec4));
  const o4 = await r4.runTurn({ scope: { id: 'w' }, input: turnInput({ context_selection: { mode: 'selected', context_input_ids: [arch.id] } }), idemKey: 'k4' });
  assert.strictEqual(o4.ok, false);
  assert.strictEqual(rec4.bodies.length, 0);
  ok('已归档情境 → 拒绝且不触网');

  // 5 过期情境拒绝
  const s5 = tmpStore(); const rec5 = { bodies: [] };
  const expired = makeContext(s5.store, { content: 'CTX-过期', effective_from: '2020-01-01T00:00:00.000Z', expires_at: '2020-02-01T00:00:00.000Z' });
  const r5 = makeRunner(s5.store, recordingFetch(['OK'], rec5));
  const o5 = await r5.runTurn({ scope: { id: 'w' }, input: turnInput({ context_selection: { mode: 'selected', context_input_ids: [expired.id] } }), idemKey: 'k5' });
  assert.strictEqual(o5.ok, false);
  assert.strictEqual(o5.code, 'ERR_CONTEXT_EXPIRED');
  assert.strictEqual(rec5.bodies.length, 0);
  ok('已过期情境 → ERR_CONTEXT_EXPIRED 且不触网');

  // 6 白名单分层
  for (const name of ['CreateUserContextInput', 'UpdateUserContextInput', 'ActivateContextInput', 'ArchiveContextInput', 'ConfirmContextCandidate']) {
    assert.ok(dc.isRendererDomainCommand(name), name + ' 应在 renderer 白名单');
  }
  assert.ok(!dc.isRendererDomainCommand('EmitContextCandidate'), 'Emit 不得对 renderer 开放');
  assert.ok(dc.isInternalOnlyDomainCommand('EmitContextCandidate'), 'Emit 属内部专用');
  ok('白名单：renderer 五条可达，EmitContextCandidate 仅主进程内部');

  // 7 renderer 用户通道不能伪造 AI 来源
  assert.throws(() => B.buildCreateUserContextInput(null, { scope_ref: 'global_workspace', content: 'x', origin: 'ai_extract' }));
  const cand = B.buildEmitContextCandidate({ scope_ref: 'global_workspace', content: 'AI 候选', origin: 'ai_extract', model: 'm', provider: 'p', candidate_id: 'c1' });
  const co = cand.objects[0];
  assert.strictEqual(co.status, 'proposed');
  assert.strictEqual(co.is_current, false);
  ok('provenance：用户通道拒绝 AI 来源；Emit 候选强制 proposed/非 current');

  console.log('\n9B-2a ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
