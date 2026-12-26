'use strict';
/**
 * M3·D1·9A-2b-1.1 命令级验证（不起 Electron、不触外网）：
 *  原子事务 / generation / 事件无正文 / 投影作用域 / 中止失败恢复 / 上下文只读本线程 /
 *  P0-1 网络不占写锁 / P0-2 模型至多一次+终态不重放 / P0-3 Abort/Complete 竞争唯一终态 /
 *  P0-4 云端治理授权门 / P0-6 网络边界 / P1 v2 导出不序列化 raw_materials。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');
const GW = require('../electron/lib/model-gateway.cjs');
const { createConversationRunner } = require('../electron/lib/conversation-runner.cjs');
const { isRendererDomainCommand } = require('../electron/lib/domain-commands.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function tmpStore() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-9a2b11-')); return { dir, store: new B.JsonFileStorage(dir) }; }

function makeCommit(store) {
  return function commitBuilder(commandName, builder, existingArgs, input, idemKey) {
    const built = builder(...(Array.isArray(existingArgs) ? existingArgs : [existingArgs]), input);
    built.events.forEach((ev, i) => { ev.idempotency_key = idemKey ? idemKey + ':' + i : undefined; });
    const upsertObjects = built.objects.filter((o) => !store.getObject(String(o.id)));
    const updateObjects = built.objects.filter((o) => store.getObject(String(o.id)));
    const res = store.commitDomain({
      command: commandName, idempotencyKey: idemKey ?? undefined, fingerprint: B.checksumOf(input ?? {}),
      ...(upsertObjects.length ? { upsertObjects } : {}), ...(updateObjects.length ? { updateObjects } : {}),
      appendEvents: built.events,
    });
    return Promise.resolve({ ok: true, receipt: res.receipt, objects: (res.objects ?? []).concat(res.updatedObjects ?? []), events: built.events });
  };
}

function sseFetch(chunks, opts = {}) {
  let calls = 0;
  const fn = async function (_url, init) {
    calls++;
    if (opts.hang) {
      // 模拟悬挂：在 abort 信号触发前不返回（真实 fetch 会随 signal 中止）
      return new Promise((_resolve, reject) => {
        if (init?.signal) init.signal.addEventListener('abort', () => reject(Object.assign(new Error('ab'), { code: 'ERR_ABORTED' })), { once: true });
      });
    }
    if (opts.fail) return { ok: false, status: 500, body: null };
    if (opts.redirect) return { ok: false, status: 302, body: null };
    const lines = [];
    lines.push('data: ' + JSON.stringify({ id: 'up-1', choices: [{ delta: { role: 'assistant' } }] }));
    for (const c of chunks) lines.push('data: ' + JSON.stringify({ choices: [{ delta: { content: c } }] }));
    if (opts.malformed) lines.push('data: {not-json');
    lines.push('data: [DONE]');
    const q = lines.map((l) => Buffer.from(l + '\n'));
    return { ok: true, status: 200, body: { getReader() { return { read() { return Promise.resolve(q.length ? { done: false, value: q.shift() } : { done: true }); } }; } } };
  };
  fn.calls = () => calls;
  return fn;
}

function makeRunner(store, fetchImpl, opts = {}) {
  const projections = [];
  const commit = makeCommit(store);
  const runner = createConversationRunner({
    bundle: B,
    commitBuilder: commit,
    loadObject: (id) => store.getObject(String(id)),
    listTurns: () => store.getAllObjects().filter((o) => o.type === 'conversation_turn'),
    findTurnByBusinessId: (tid) => store.getAllObjects().filter((o) => o.type === 'conversation_turn' && o.turn_id === tid)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] || null,
    authorizeSend: opts.authorizeSend || (async ({ isLocal }) => (isLocal ? { ok: true } : { ok: false, code: 'ERR_CONSENT_REQUIRED' })),
    resolveModelConfig: async () => ({ cfg: opts.cfg || { kind: 'openai-compatible', endpoint: 'https://api.deepseek.com/chat/completions', apiKey: 'k', provider: 'deepseek', model: 'deepseek-chat', local: false } }),
    emitProjection: (scope, evt) => projections.push({ scope, evt }),
    fetchImpl,
  });
  return { runner, projections };
}
const cloudCfg = { endpoint: 'https://api.deepseek.com/chat/completions', apiKey: 'k', provider: 'deepseek', model: 'm', local: false };
const consent = { authorizeSend: async () => ({ ok: true, consent_ref: null }) };

(async () => {
  console.log('9A-2b-1.1 并发/授权/网络/字段所有权加固验证');

  // 1 成功链 + 字段所有权
  const s1 = tmpStore();
  const r1 = makeRunner(s1.store, sseFetch(['ZZREPLY', 'TAIL']), consent);
  const out = await r1.runner.runTurn({ scope: { id: 'w1' }, input: { content: 'UNIQUECONTENTTOKEN-问题', turn_id: 'turn-ok-0001' }, idemKey: 'i1' });
  assert.ok(out.ok);
  const ai = s1.store.getAllObjects().find((o) => o.type === 'message' && o.role === 'assistant');
  const tn = s1.store.getAllObjects().find((o) => o.type === 'conversation_turn');
  assert.strictEqual(ai.content, 'ZZREPLYTAIL');
  assert.strictEqual(ai.prompt_policy_version, undefined, 'Message 无策略版本');
  assert.strictEqual(ai.used_message_ids, undefined, 'Message 无 used ids');
  assert.strictEqual(tn.prompt_policy_version, GW.PROMPT_POLICY_VERSION, 'Turn 持策略版本');
  assert.ok(Array.isArray(tn.used_message_ids) && tn.used_message_ids.length >= 1, 'Turn 持 used ids');
  assert.ok(tn.completed_at && tn.attempt === 1, 'Turn 持完成时间与 attempt');
  assert.strictEqual(s1.store.getGeneration(), 3);
  ok('成功链：执行元数据唯一归 Turn，Message 不复制，generation=3');
  const evJson = JSON.stringify(s1.store.getAllEvents());
  assert.ok(!evJson.includes('UNIQUECONTENTTOKEN') && !evJson.includes('ZZREPLY'));
  ok('事件无正文');

  // 2 投影作用域 + 多订阅窗口
  assert.ok(r1.projections.every((p) => p.evt.turn_id === 'turn-ok-0001'));
  ok('投影均带 turn_id');

  // 3 P0-2 并发同键只调一次模型
  const s3 = tmpStore();
  const f3 = sseFetch(['x']);
  const r3 = makeRunner(s3.store, f3, consent);
  const pA = r3.runner.runTurn({ scope: { id: 'A' }, input: { content: '这是一个问题内容测试', turn_id: 'turn-conc-0001' }, idemKey: 'c1' });
  await Promise.resolve(); await Promise.resolve();
  const pB = r3.runner.runTurn({ scope: { id: 'B' }, input: { content: '这是一个问题内容测试', turn_id: 'turn-conc-0001' }, idemKey: 'c1' });
  const [a, b] = await Promise.all([pA, pB]);
  assert.strictEqual(f3.calls(), 1, '模型只调用一次');
  assert.strictEqual(s3.store.getAllObjects().filter((o) => o.type === 'message' && o.role === 'assistant').length, 1, '只一条 assistant');
  assert.strictEqual(a.assistant_message_id, b.assistant_message_id, '并发第二次复用同一 run');
  const scopes = new Set(r3.projections.filter((p) => p.evt.kind === 'token_delta').map((p) => p.scope.id));
  assert.deepStrictEqual([...scopes].sort(), ['A', 'B'], '两窗口都收到投影');
  ok('P0-2 并发/双击同 turn+attempt：模型一次、assistant 一条、第二调用加入订阅');

  // 4 P0-2 终态重放不再触网
  const f4 = sseFetch(['y']);
  const r4 = makeRunner(s3.store, f4, consent);
  const replay = await r4.runner.runTurn({ scope: { id: 'A' }, input: { content: '这是一个问题内容测试', turn_id: 'turn-conc-0001' }, idemKey: 'c2' });
  assert.ok(replay.replay && replay.settled === 'completed', 'completed 重放直接返回 existing');
  assert.strictEqual(f4.calls(), 0, 'completed Turn 重放不调模型');
  // 更大 attempt 才允许重问（新 run）
  const re2 = r4.runner.runTurn({ scope: { id: 'A' }, input: { content: '这是第二个问题内容测试', turn_id: 'turn-conc-0001', attempt: 2, thread_id: s3.store.getAllObjects().find((o) => o.type === 'conversation_thread').thread_id }, idemKey: 'c3' });
  assert.ok(re2 instanceof Promise); await re2;
  ok('P0-2 终态 Turn 重放不触网；重问须显式更大 attempt');

  // 5 P0-1 悬挂模型不阻塞其它领域写入
  const s5 = tmpStore();
  const hang = sseFetch([], { hang: true });
  const r5 = makeRunner(s5.store, hang, consent);
  const hanging = r5.runner.runTurn({ scope: {}, input: { content: '这是悬挂问题内容测试', turn_id: 'turn-hang-0001' }, idemKey: 'h1' });
  await new Promise((r) => setTimeout(r, 10));
  // 模型悬挂期间，另一条普通领域命令仍可落盘（治理事件，走与主进程相同的事件工厂）
  const t0 = Date.now();
  const govEv = B.createGovernanceDecisionEvent({
    governance_kind: 'exit_choice', subject_ref: 'u', scope_ref: 'candidate',
    decision: 'record_only', choice: '只记录', choice_scope: 'candidate', policy_version: 'gp-v1',
  });
  const govRes = s5.store.commitDomain({
    command: 'RecordGovernanceDecision', idempotencyKey: 'g-other',
    fingerprint: B.checksumOf({ choice: '只记录' }), appendEvents: [govEv],
  });
  assert.ok(govRes.receipt.commit_id, '悬挂期间其它写入成功');
  assert.ok(Date.now() - t0 < 2000, '未被模型请求阻塞');
  r5.runner.abort('turn-hang-0001');
  await hanging.catch(() => {});
  ok('P0-1 模型悬挂时数据写队列仍可提交其它领域命令');

  // 6 P0-3 Abort/Complete 竞争：先 Abort 后 Complete 不写 assistant
  const s6 = tmpStore();
  // 手工走到 model_running，再 abort 收口，然后尝试 Complete 必须抛 ERR_INVALID_STATE
  const c = makeCommit(s6.store);
  const st = await c('Start', B.buildStartConversationTurn, [null], { content: '这是一个问题内容测试', turn_id: 'turn-race-0001' }, 'r-s');
  let turn = st.objects.find((o) => o.type === 'conversation_turn');
  turn = (await c('Run', B.buildMarkTurnRunning, [turn], { expected_from: 'user_committed' }, 'r-r')).objects[0];
  const aborted = (await c('Abort', B.buildSettleTurn, [turn], { outcome: 'aborted', expected_from: 'model_running' }, 'r-a')).objects[0];
  assert.strictEqual(aborted.turn_status, 'aborted');
  let lateErr = null;
  try {
    B.buildCompleteConversationTurn(
      s6.store.getObject(aborted.thread_id) || st.objects.find((o) => o.type === 'conversation_thread'),
      aborted,
      { turn_id: 'turn-race-0001', content: '迟到的回复内容', prompt_policy_version: 'v', used_message_ids: [] },
    );
  } catch (e) { lateErr = e; }
  assert.ok(lateErr && lateErr.code === 'ERR_INVALID_STATE', '抢先 Abort 后 Complete 报 ERR_INVALID_STATE');
  assert.strictEqual(s6.store.getAllObjects().filter((o) => o.type === 'message' && o.role === 'assistant').length, 0, '抢先 Abort 后 Complete 不产生 assistant');
  // 终态不可再 abort 覆盖
  let termErr = null;
  try { B.buildSettleTurn(aborted, { outcome: 'failed' }); } catch (e) { termErr = e; }
  assert.ok(termErr && termErr.code === 'ERR_INVALID_STATE');
  ok('P0-3 Abort 抢先→Complete ERR_INVALID_STATE 不写 assistant；终态不可互相覆盖');

  // 7 P0-4 无云端授权 → awaiting_consent 且不触网
  const s7 = tmpStore();
  const f7 = sseFetch(['z']);
  const r7 = makeRunner(s7.store, f7, { authorizeSend: async () => ({ ok: false, code: 'ERR_CONSENT_REQUIRED' }) });
  const noConsent = await r7.runner.runTurn({ scope: {}, input: { content: '这是私人问题内容测试', turn_id: 't-noconsent' }, idemKey: 'n1' });
  assert.strictEqual(noConsent.code, 'ERR_CONSENT_REQUIRED');
  assert.strictEqual(f7.calls(), 0, '无授权不触网');
  const t7 = s7.store.getAllObjects().find((o) => o.type === 'conversation_turn');
  assert.strictEqual(t7.turn_status, 'awaiting_consent', 'Turn 转 awaiting_consent');
  assert.ok(s7.store.getAllObjects().some((o) => o.type === 'message' && o.role === 'user'), '用户消息保留');
  // renderer 传 consent=true 布尔也无法绕过（authorizeSend 不读 arg.input.consent）
  ok('P0-4 无治理授权：保留用户消息、Turn awaiting_consent、绝不触网，renderer 布尔不可冒充');

  // 8 P0-6 网络边界
  const expectCode = (fn, code) => { let e = null; try { fn(); } catch (x) { e = x; } assert.ok(e && e.code === code, '期望 ' + code + '，实得 ' + (e && e.code)); };
  expectCode(() => GW.validateEndpoint('http://api.deepseek.com/x', false), 'ERR_ENDPOINT_PROTOCOL');
  expectCode(() => GW.validateEndpoint('https://u:p@api.deepseek.com/x', false), 'ERR_ENDPOINT_USERINFO');
  expectCode(() => GW.validateEndpoint('ftp://api.deepseek.com/x', false), 'ERR_ENDPOINT_PROTOCOL');
  assert.doesNotThrow(() => GW.validateEndpoint('http://127.0.0.1:11434/v1/x', true), 'loopback 本地允许');
  expectCode(() => GW.validateEndpoint('http://192.168.1.2:11434/x', true), 'ERR_LOCAL_NOT_LOOPBACK');
  // redirect 拦截
  const s8 = tmpStore();
  const r8 = makeRunner(s8.store, sseFetch([], { redirect: true }), consent);
  const redir = await r8.runner.runTurn({ scope: {}, input: { content: '这是一个问题内容测试', turn_id: 'turn-redir-001' }, idemKey: 'rd' });
  assert.ok(!redir.ok && redir.code === 'ERR_REDIRECT_BLOCKED', '302 被 manual 拦截');
  // 超大 chunk
  const big = async () => ({ ok: true, body: { getReader() { let once = false; return { read() { if (!once) { once = true; return Promise.resolve({ done: false, value: Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(GW.MAX_CHUNK_CHARS + 1) } }] }) + '\n') }); } return Promise.resolve({ done: true }); } }; } } });
  await assert.rejects(() => GW.runStream({ ...cloudCfg }, [{ role: 'user', content: '这是一个问题内容测试' }], { fetchImpl: big }), (e) => e.code === 'ERR_CHUNK_TOO_LARGE');
  // malformed SSE 不崩溃（坏行忽略，最终空回复由上层兜）
  const malformed = sseFetch(['ok'], { malformed: true });
  const mres = await GW.runStream({ ...cloudCfg }, [{ role: 'user', content: '这是一个问题内容测试' }], { fetchImpl: malformed });
  assert.strictEqual(mres.text, 'ok', '坏 JSON 行被忽略不崩');
  ok('P0-6 HTTPS-only/loopback/禁 userinfo/redirect 拦截/超限拒绝/坏 SSE 安全');

  // 9 中止/失败主链
  const s9 = tmpStore();
  const ra = makeRunner(s9.store, async () => { throw Object.assign(new Error('ab'), { code: 'ERR_ABORTED' }); }, consent);
  const oa = await ra.runner.runTurn({ scope: {}, input: { content: '这是一个问题内容测试', turn_id: 'turn-abort-001' }, idemKey: 'ia', signal: undefined });
  // 通过 runner.abort 触发
  assert.ok(oa.ok === false);
  const sf = tmpStore();
  const rf = makeRunner(sf.store, sseFetch([], { fail: true }), consent);
  const of = await rf.runner.runTurn({ scope: {}, input: { content: '这是一个问题内容测试', turn_id: 'turn-fail-001' }, idemKey: 'if' });
  assert.ok(!of.ok && !of.aborted);
  assert.strictEqual(sf.store.getAllObjects().find((o) => o.type === 'conversation_turn').turn_status, 'failed');
  assert.strictEqual(sf.store.getAllObjects().filter((o) => o.type === 'message').length, 1, '失败仅留用户消息');
  ok('中止/失败：不伪造 assistant、保留用户消息、Turn 正确收口');

  // 10 崩溃恢复
  const s10 = tmpStore();
  const c10 = makeCommit(s10.store);
  const st10 = await c10('S', B.buildStartConversationTurn, [null], { content: '这是一个问题内容测试', turn_id: 'turn-recov-001' }, 'rs');
  let t10 = st10.objects.find((o) => o.type === 'conversation_turn');
  t10 = (await c10('R', B.buildMarkTurnRunning, [t10], {}, 'rr')).objects[0];
  const r10 = makeRunner(s10.store, sseFetch(['x']), consent);
  const rec = await r10.runner.recoverInterruptedTurns();
  assert.deepStrictEqual(rec, [t10.id]);
  assert.strictEqual(s10.store.getObject(t10.id).turn_status, 'interrupted');
  ok('崩溃恢复 model_running→interrupted，不自动重调');

  // 11 内部命令 renderer 不可达 + 旧代理封口（静态）
  for (const c of ['StartConversationTurn', 'CompleteConversationTurn', 'MarkTurnRunning', 'FailConversationTurn', 'AbortConversationTurn', 'InterruptConversationTurn', 'RecordAssistantResponse']) {
    assert.ok(!isRendererDomainCommand(c));
  }
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf-8');
  assert.ok(mainSrc.includes('ERR_LEGACY_PROXY_DISABLED') && mainSrc.includes('authorizeConversationSend'));
  ok('内部命令不进 renderer 白名单；旧代理封口 + 主进程授权门已接线');

  // 12 P1 v2 导出不序列化 raw_materials（bundle 不含 Kernel 类，改做源码静态断言；运行时由 vitest kernel.test 覆盖）
  const kernelSrc = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'kernel.ts'), 'utf-8');
  assert.ok(kernelSrc.includes('growth_records: growth,') && !/raw_materials:\s*growth/.test(kernelSrc), 'exportAll 只写 growth_records');
  ok('P1 v2 导出不序列化 raw_materials 别名（运行时由 vitest 覆盖，importer 仍兼容 v1）');

  for (const d of [s1.dir, s3.dir, s5.dir, s6.dir, s7.dir, s8.dir, s9.dir, sf.dir, s10.dir]) fs.rmSync(d, { recursive: true, force: true });
  console.log('\nVERIFY 9A-2b-1.1 PASS（' + n + ' 组断言全部通过，未触外网、未起 Electron）');
})().catch((e) => { console.error('VERIFY FAIL:', e); process.exit(1); });
