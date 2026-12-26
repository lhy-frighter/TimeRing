/* 9A / 9A-2a 隔离 file 模式纵切验证：bundle + JsonFileStorage，临时目录，跑完即删。
 * 验证：建线程→追加用户消息→内部记录 AI 回复（带 turn_id）→Turn 生命周期→归档；
 * 正文只在对象、事件/回执无正文且无正文指纹；幂等重放不产生第二条；同键异内容冲突；
 * 重启（重新 new storage）数据仍在且顺序正确；renderer 白名单（纯模块）运行时拒绝内部命令；
 * 数据域分区（成长 vs 工作空间）。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-9a-'));
const B = require(path.resolve('electron/vendor/kernel-main.cjs'));
const WL = require(path.resolve('electron/lib/domain-commands.cjs'));

function openStore() { return new B.JsonFileStorage(dir); }
let store = openStore();

// 1) 建线程
let built = B.buildCreateConversationThread({ entry_mode: 'organize' });
built.events.forEach((ev, i) => (ev.idempotency_key = 'create-1:' + i));
let r = store.commitDomain({
  command: 'CreateConversationThread', idempotencyKey: 'create-1',
  fingerprint: B.checksumOf({ entry_mode: 'organize' }),
  upsertObjects: built.objects, appendEvents: built.events,
});
assert.ok(r.receipt.ok, 'create thread ok');
const threadId = built.objects[0].id;

// 幂等重放：同键同内容 → existing，不新增
const built2 = B.buildCreateConversationThread({ entry_mode: 'organize' });
built2.events.forEach((ev, i) => (ev.idempotency_key = 'create-1:' + i));
const rReplay = store.commitDomain({
  command: 'CreateConversationThread', idempotencyKey: 'create-1',
  fingerprint: B.checksumOf({ entry_mode: 'organize' }),
  upsertObjects: built2.objects, appendEvents: built2.events,
});
assert.ok(rReplay.receipt.existing, 'replay returns existing receipt');

// 2) 用户消息
function appendUser(content, key) {
  const thread = store.getObject(threadId);
  const b = B.buildAppendUserMessage(thread, { thread_id: threadId, content });
  b.events.forEach((ev, i) => (ev.idempotency_key = key + ':' + i));
  const upsert = b.objects.filter((o) => !store.getObject(o.id));
  const update = b.objects.filter((o) => store.getObject(o.id));
  return store.commitDomain({
    command: 'AppendUserMessage', idempotencyKey: key,
    fingerprint: B.checksumOf({ thread_id: threadId, content }),
    upsertObjects: upsert, updateObjects: update, appendEvents: b.events,
  });
}
const SECRET = '这是用户的私密正文-xyz123';
const ru = appendUser(SECRET, 'u-1');
assert.ok(ru.receipt.ok, 'append user msg');
const userMsgId = ru.objects.find((o) => o.type === 'message').id;

// 3) Turn 生命周期（主进程内部）：queued→user_committed→model_running
const TURN_ID = 'turn-verify-0001';
function commitBuilt(command, key, b) {
  b.events.forEach((ev, i) => (ev.idempotency_key = key + ':' + i));
  const upsert = b.objects.filter((o) => !store.getObject(o.id));
  const update = b.objects.filter((o) => store.getObject(o.id));
  return store.commitDomain({
    command, idempotencyKey: key,
    fingerprint: B.checksumOf({ turn: key, status: b.objects[0].turn_status }),
    upsertObjects: upsert, updateObjects: update, appendEvents: b.events,
  });
}
{
  const thread = store.getObject(threadId);
  const open = commitBuilt('OpenConversationTurn', 't-open',
    B.buildOpenTurn(thread, { thread_id: threadId, turn_id: TURN_ID, provider: 'zhipu', model: 'glm-4-flash' }));
  let turn = open.objects.find((o) => o.type === 'conversation_turn');
  assert.strictEqual(turn.turn_status, 'queued');
  turn = commitBuilt('AdvanceConversationTurn', 't-uc',
    B.buildAdvanceTurn(turn, { to: 'user_committed', user_message_id: userMsgId })).updatedObjects[0];
  turn = commitBuilt('AdvanceConversationTurn', 't-run',
    B.buildAdvanceTurn(turn, { to: 'model_running' })).updatedObjects[0];
  assert.strictEqual(turn.turn_status, 'model_running');
  // 非法跳级 queued→completed 必须抛
  let threw = null;
  try { B.buildAdvanceTurn(turn, { to: 'queued' }); } catch (e) { threw = e; }
  assert.ok(threw && threw.code === 'ERR_INVALID_STATE', 'illegal turn transition rejected');
  global.__turnRunning = turn;
}

// 4) 内部记录 AI 回复（带 turn_id；主进程模型链路才可用的 builder）
{
  const thread = store.getObject(threadId);
  const AI = 'AI 回复正文-abc999 不应出现在事件';
  const b = B.buildRecordAssistantResponse(thread, {
    thread_id: threadId, turn_id: TURN_ID, content: AI,
    provider: 'zhipu', model: 'glm-4-flash', reply_to: userMsgId,
  });
  b.events.forEach((ev, i) => (ev.idempotency_key = 'a-1:' + i));
  const upsert = b.objects.filter((o) => !store.getObject(o.id));
  const update = b.objects.filter((o) => store.getObject(o.id));
  const rr = store.commitDomain({
    command: 'RecordAssistantResponse', idempotencyKey: 'a-1',
    fingerprint: B.checksumOf({ thread_id: threadId, turn_id: TURN_ID, content: AI }),
    upsertObjects: upsert, updateObjects: update, appendEvents: b.events,
  });
  assert.ok(rr.receipt.ok, 'assistant response committed internally');
  const aiMsg = rr.objects.find((o) => o.type === 'message');
  assert.strictEqual(aiMsg.role, 'assistant');
  assert.strictEqual(aiMsg.turn_id, TURN_ID);
  assert.strictEqual(aiMsg.provenance.source, 'model');
  // 正文指纹只在可擦除 Message 体，事件信封无正文也无指纹
  assert.ok(aiMsg.content_fingerprint.startsWith('fnv1a-'), 'fingerprint kept on erasable message');
  assert.ok(!JSON.stringify(b.events).includes(AI), 'events no AI body');
  assert.ok(!JSON.stringify(b.events).includes('content_fingerprint'), 'events no body fingerprint');
  assert.ok(b.events[0].payload.turn_id === TURN_ID, 'event carries turn_id relation');
  assert.ok(!JSON.stringify(rr.receipt).includes(AI), 'receipt no AI body');
  // turn → completed 并挂 assistant_message_id
  const done = commitBuilt('AdvanceConversationTurn', 't-done',
    B.buildAdvanceTurn(global.__turnRunning, { to: 'completed', assistant_message_id: aiMsg.id }));
  assert.strictEqual(done.updatedObjects[0].turn_status, 'completed');
}

// 用户正文也不得出现在任何事件 / 回执
const allEvents = JSON.stringify(store.events);
assert.ok(!allEvents.includes(SECRET), 'events must not contain user body');
assert.ok(!allEvents.includes('content_fingerprint'), 'no content fingerprint in immutable events');
const threadNow = store.getObject(threadId);
assert.strictEqual(threadNow.message_ids.length, 2, 'two messages ordered');

// 5) 幂等：同键异内容 → ERR_IDEMPOTENCY_CONFLICT
{
  const thread = store.getObject(threadId);
  const b = B.buildAppendUserMessage(thread, { thread_id: threadId, content: '不同内容' });
  let threw = null;
  try {
    store.commitDomain({
      command: 'AppendUserMessage', idempotencyKey: 'u-1',
      fingerprint: B.checksumOf({ thread_id: threadId, content: '不同内容' }),
      upsertObjects: b.objects, appendEvents: b.events,
    });
  } catch (e) { threw = e; }
  assert.ok(threw && threw.code === 'ERR_IDEMPOTENCY_CONFLICT', 'same key diff content conflicts');
}

// 6) 归档
{
  const thread = store.getObject(threadId);
  const b = B.buildArchiveConversationThread(thread, { thread_id: threadId });
  const res = store.commitDomain({
    command: 'ArchiveConversationThread',
    upsertObjects: [], updateObjects: b.objects, appendEvents: b.events,
  });
  assert.strictEqual(res.updatedObjects[0].thread_status, 'archived');
  let threw = null;
  try { B.buildAppendUserMessage(res.updatedObjects[0], { thread_id: threadId, content: 'x' }); }
  catch (e) { threw = e; }
  assert.ok(threw && threw.code === 'ERR_INVALID_STATE', 'archived rejects append');
}

// 7) 重启：重新打开同一目录，数据仍在、顺序正确、正文可读、事件无正文
{
  const store2 = openStore();
  const t = store2.getObject(threadId);
  assert.strictEqual(t.thread_status, 'archived');
  assert.strictEqual(t.message_ids.length, 2);
  const um = store2.getObject(userMsgId);
  assert.strictEqual(um.content, SECRET, 'body authoritative copy survives restart');
  assert.ok(!JSON.stringify(store2.events).includes(SECRET), 'persisted events still lack body');
}

// 8) renderer 白名单（纯模块）运行时断言：4 个对话命令放行，内部命令一律拒绝
for (const c of ['CreateConversationThread', 'AppendUserMessage', 'ArchiveConversationThread', 'RenameConversationThread']) {
  assert.ok(WL.isRendererDomainCommand(c), c + ' renderer-allowed');
}
for (const c of ['RecordAssistantResponse', 'OpenConversationTurn', 'AdvanceConversationTurn']) {
  assert.ok(!WL.isRendererDomainCommand(c), c + ' must NOT be renderer-reachable');
  assert.ok(WL.isInternalOnlyDomainCommand(c), c + ' marked internal-only');
}

// 9) 数据域分区：对话/轮次属工作空间，成长对象查询排除
{
  const all = store.getAllObjects();
  const parts = B.partitionByDomain(all);
  assert.ok(parts.growth.every((o) => !B.isWorkspaceRecordType(o.type)), 'growth side has no workspace record');
  const wsTypes = parts.workspace.map((o) => o.type).sort();
  assert.deepStrictEqual(wsTypes, ['conversation_thread', 'conversation_turn', 'message', 'message'],
    'workspace side holds thread/turn/messages: ' + wsTypes.join(','));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('9A-VERIFY PASS: 权威落盘/事件回执无正文无指纹/Turn 生命周期/幂等冲突/重启一致/内部命令 renderer 不可达/数据域分区');
