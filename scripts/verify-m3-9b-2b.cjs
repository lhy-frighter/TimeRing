'use strict';
/**
 * M3·D1·9B-2b 命令级验证（不起 Electron、不触外网）：
 *  - 引用型情境：用户消息→user_statement/active/默认 current/逐字；assistant 消息→保持 AI 来源、
 *    proposed、强制非 current（即使传入 make_current:true）；strict schema 拒绝 renderer 夹带字段。
 *  - Confirm 两参：候选→active 但 is_current=false、不 supersede 同 scope 既有当前（四动作独立）。
 *  - 主进程覆盖：静态保证 CreateContextFromMessage 的正文/角色来自存储 Message，renderer 无法自报正文。
 *  - 哨兵/结构守卫：file 版 ChatPanel 不再直接触碰 gp:context-snapshot（legacy 写入集中在 context-bridge）；
 *    CreateContextFromMessage 对 renderer 可达，EmitContextCandidate 仅内部。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');
const dc = require('../electron/lib/domain-commands.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
const uuid = () => crypto.randomUUID();

function commit(store, built, command) {
  const upsert = built.objects.filter((o) => !store.getObject(String(o.id)));
  const update = built.objects.filter((o) => store.getObject(String(o.id)));
  return store.commitDomain({
    command, fingerprint: B.checksumOf({}),
    ...(upsert.length ? { upsertObjects: upsert } : {}),
    ...(update.length ? { updateObjects: update } : {}),
    appendEvents: built.events,
  });
}
function tmpStore() { return new B.JsonFileStorage(fs.mkdtempSync(path.join(require('os').tmpdir(), 'gp-9b2b-'))); }

const fromSource = (role, extra = {}) => B.buildCreateContextFromSelectedSource(null, {
  scope_ref: 'global_workspace',
  source_ref: uuid(),
  source_role: role,
  source_content: role === 'assistant' ? 'AI 说：现在是期中周' : '用户原话：已经开学了',
  ...(role === 'assistant' ? { provider: 'deepseek', model: 'm' } : {}),
  ...extra,
});

(async () => {
  console.log('9B-2b 引用型情境 / 确认独立 / 主进程覆盖 / 哨兵 命令级验证');

  // 1 用户消息 → active、user_statement、默认 current、逐字引用
  const s1 = tmpStore();
  const b1 = fromSource('user');
  commit(s1, b1, 'CreateContextFromMessage');
  const o1 = b1.objects.find((o) => o.type === 'context_input');
  assert.strictEqual(o1.origin, 'user_statement');
  assert.strictEqual(o1.status, 'active');
  assert.strictEqual(o1.is_current, true);
  assert.strictEqual(o1.reference_kind, 'verbatim');
  assert.ok(o1.source_ref);
  ok('用户消息引用：user_statement/active/默认设当前/verbatim');

  // 2 assistant 消息 → 保持 AI 来源、proposed、强制非 current（即便传 make_current:true）
  const s2 = tmpStore();
  const b2 = fromSource('assistant', { make_current: true });
  commit(s2, b2, 'CreateContextFromMessage');
  const o2 = b2.objects.find((o) => o.type === 'context_input');
  assert.strictEqual(o2.origin, 'ai_extract');
  assert.strictEqual(o2.status, 'proposed');
  assert.strictEqual(o2.is_current, false);
  assert.strictEqual(o2.memory_policy, 'candidate');
  assert.strictEqual(o2.model, 'm');
  assert.strictEqual(o2.provider, 'deepseek');
  ok('AI 消息引用：保持 AI 来源、proposed、强制非 current/记忆 candidate（make_current 被忽略）');

  // 3 strict：renderer 夹带 status/content 等越权字段被拒
  assert.throws(() => B.buildCreateContextFromSelectedSource(null, {
    scope_ref: 'global_workspace', source_ref: uuid(), source_role: 'user', source_content: 'x', status: 'active',
  }));
  assert.throws(() => B.buildCreateContextFromSelectedSource(null, {
    scope_ref: 'global_workspace', source_ref: uuid(), source_role: 'user', source_content: 'x', content: '伪造正文',
  }));
  ok('strict schema 拒绝 renderer 夹带 status/content 等越权字段');

  // 4 Confirm 只转 active、不设当前、不顶掉同 scope 既有当前
  const s4 = tmpStore();
  // 先有一条用户当前情境
  const cur = B.buildCreateUserContextInput(null, { scope_ref: 'global_workspace', content: '既有当前', origin: 'user_statement', make_current: true });
  commit(s4, cur, 'CreateUserContextInput');
  const curObj = cur.objects.find((o) => o.type === 'context_input');
  // 再来一条 AI 候选（同 scope）
  const cand = fromSource('assistant');
  commit(s4, cand, 'CreateContextFromMessage');
  const candObj = cand.objects.find((o) => o.type === 'context_input');
  assert.strictEqual(candObj.is_current, false);
  // 确认候选
  const conf = B.buildConfirmContextCandidate(s4.getObject(candObj.id), { context_id: candObj.id });
  commit(s4, conf, 'ConfirmContextCandidate');
  const after = s4.getAllObjects();
  const candAfter = after.find((o) => o.id === candObj.id);
  const curAfter = after.find((o) => o.id === curObj.id);
  assert.strictEqual(candAfter.status, 'active');
  assert.strictEqual(candAfter.is_current, false, '确认后仍非 current');
  assert.ok(candAfter.confirmed_at, '带确认时间');
  assert.strictEqual(curAfter.is_current, true, '既有当前不被确认动作顶掉');
  ok('Confirm：proposed→active 但 is_current=false，且不 supersede 同 scope 既有当前');

  // 5 非候选不能走确认通道
  assert.throws(() => B.buildConfirmContextCandidate(s4.getObject(curObj.id), { context_id: curObj.id }));
  ok('非 AI 候选不能走 Confirm 通道');

  // 6 主进程覆盖语义（静态守卫）：正文来自存储 Message，renderer 的 content 不进 builder
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  assert.ok(/CreateContextFromMessage[\s\S]{0,400}store\.getObject\(String\(cmd\.input\.source_ref/.test(mainSrc), '主进程必须按 source_ref 读 Message');
  assert.ok(/source_content:\s*String\(srcMsg\.content/.test(mainSrc), '正文必须取自存储 Message');
  assert.ok(/source_role:\s*srcRole/.test(mainSrc), '角色必须取自存储 Message');
  ok('主进程静态守卫：CreateContextFromMessage 的正文/角色由存储 Message 覆盖，renderer 无法自报');

  // 7 file 版 ChatPanel 不再直接读写 legacy 快照键（legacy 写入集中在 context-bridge，file 分支不触碰）
  const chatSrc = fs.readFileSync(path.join(__dirname, '..', 'apps', 'web', 'src', 'components', 'ChatPanel.tsx'), 'utf8');
  assert.ok(!chatSrc.includes('gp:context-snapshot'), 'ChatPanel file UI 不得直接触碰 legacy 快照键');
  const bridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'apps', 'web', 'src', 'services', 'context-bridge.ts'), 'utf8');
  assert.ok(bridgeSrc.includes("legacySetSnapshot") && bridgeSrc.includes('gp:context-snapshot'), 'legacy 键集中在 context-bridge');
  ok('哨兵守卫：file 对话 UI 不直接读写 gp:context-snapshot，legacy 通道集中管理');

  // 8 白名单分层
  assert.ok(dc.isRendererDomainCommand('CreateContextFromMessage'), '引用型情境命令对 renderer 可达');
  for (const name of ['CreateUserContextInput', 'ActivateContextInput', 'ArchiveContextInput', 'ConfirmContextCandidate']) {
    assert.ok(dc.isRendererDomainCommand(name), name + ' renderer 可达');
  }
  assert.ok(!dc.isRendererDomainCommand('EmitContextCandidate'));
  assert.ok(dc.isInternalOnlyDomainCommand('EmitContextCandidate'));
  ok('白名单：六条情境命令 renderer 可达，EmitContextCandidate 仅主进程内部');

  // 9 bundle 导出齐全
  for (const fn of ['buildCreateContextFromSelectedSource', 'buildConfirmContextCandidate', 'buildActivateContextInput', 'buildArchiveContextInput']) {
    assert.strictEqual(typeof B[fn], 'function', fn + ' 须从 vendor bundle 导出');
  }
  ok('vendor bundle 导出 9B-2b 全部情境 builder');

  console.log('\n9B-2b ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
