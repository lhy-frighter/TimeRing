/**
 * M3·D1 第七纵切 + 第八纵切 8A 端到端验证（Electron 文件后端，多文件事务）。
 *  - CompleteAction：L0 direct；已 done 再完成 ERR_INVALID_STATE；不存在 ERR_NOT_FOUND；非法差距 ERR_PAYLOAD；
 *    with_reflection 走 CompleteAction 仍 ERR_CAPABILITY_NOT_READY；未知字段 strict 拒绝；同键重放回第一次。
 *  - brief：Action 只留完成事实，备注/差距/出口在 completion-note Reflection（2 对象 2 事件）。
 *  - CompleteActionWithReflection：Action(with_reflection)+full-reflection 一事务。
 *  - AddReflectionToCompletedAction：仅对 done 行动新增独立 Reflection；pending 拒绝。
 *  - ReviseReflection：旧版本 superseded、新版本 v2 同 series；expected_version 冲突。
 *  - 杀进程重启后 done 持久、同键重放同一 commit_id、txn 无残留。
 */
const { _electron: electron } = require('playwright');
// electron.exe 在 ELECTRON_RUN_AS_NODE=1 下会退化为纯 Node（app 为 undefined），
// 必须先清掉这个继承变量，否则 Playwright 只能报 "Process failed to launch!"。
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d1done-verify-'));
const userData = path.join(tmp, 'ud');
fs.mkdirSync(userData, { recursive: true });
const growthDir = path.join(userData, 'growth-data');

function launch() {
  return electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${userData}`, '--gp-storage-mode=file'],
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function cmd(win, command, extra = {}) {
  return win.evaluate(async (c) => window.electronAPI.gpData.command(c), { command, scope: 'local', ...extra });
}
function readWrap(name) {
  const p = path.join(growthDir, name);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf-8')).data;
}
const reflOf = (res) => (res.objects || []).find((o) => o.type === 'reflection');

async function main() {
  let app = await launch();
  let win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 10000 });

  const c1 = await cmd(win, 'CreateAction', { input: { title: '刷一套真题' }, idempotencyKey: 'ca1' });
  const id1 = c1.object.id;
  const r1 = await cmd(win, 'CompleteAction', { input: { action_id: id1 }, idempotencyKey: 'd1' });
  console.log('[1] complete L0    ok=%s status=%s hasCompletedAt=%s eventType=%s completion=%s checksum=%s',
    r1.ok, r1.object?.action_status, typeof r1.object?.completed_at === 'string',
    r1.event?.event_type, r1.event?.payload?.completion, /^sha256:/.test(r1.receipt?.checksum || ''));

  const again = await cmd(win, 'CompleteAction', { input: { action_id: id1 }, idempotencyKey: 'd-again' });
  console.log('[2] double complete ok=%s code=%s', again.ok, again.code);

  const missing = await cmd(win, 'CompleteAction', { input: { action_id: '11111111-1111-4111-8111-111111111111' }, idempotencyKey: 'd-miss' });
  console.log('[3] not found      ok=%s code=%s', missing.ok, missing.code);

  const c2 = await cmd(win, 'CreateAction', { input: { title: '非法差距' }, idempotencyKey: 'ca2' });
  const badGap = await cmd(win, 'CompleteAction', { input: { action_id: c2.object.id, gap_reason: 'nope' }, idempotencyKey: 'd-bad' });
  console.log('[4] invalid gap    ok=%s code=%s', badGap.ok, badGap.code);

  const c2b = await cmd(win, 'CreateAction', { input: { title: '完整复盘走 CompleteAction' }, idempotencyKey: 'ca2b' });
  const smuggle = await cmd(win, 'CompleteAction', { input: { action_id: c2b.object.id, completion_mode: 'with_reflection', reflection: '我的六问正文' }, idempotencyKey: 'd-smug' });
  console.log('[4b] with_reflect  ok=%s code=%s', smuggle.ok, smuggle.code);
  const c2c = await cmd(win, 'CreateAction', { input: { title: '夹带未知字段' }, idempotencyKey: 'ca2c' });
  const stray = await cmd(win, 'CompleteAction', { input: { action_id: c2c.object.id, reflection: '正文' }, idempotencyKey: 'd-stray' });
  console.log('[4c] stray field   ok=%s code=%s', stray.ok, stray.code);

  const replay = await cmd(win, 'CompleteAction', { input: { action_id: id1 }, idempotencyKey: 'd1' });
  console.log('[5] same key replay existing=%s commitSame=%s',
    replay.receipt?.existing, replay.receipt?.commit_id === r1.receipt?.commit_id);

  // brief：备注/差距/出口归 completion-note Reflection，Action 不持这些字段
  const c3 = await cmd(win, 'CreateAction', { input: { title: 'L1 行动' }, idempotencyKey: 'ca3' });
  const l1 = await cmd(win, 'CompleteAction', { input: { action_id: c3.object.id, result_note: '看了两章' }, idempotencyKey: 'd-l1' });
  const c4 = await cmd(win, 'CreateAction', { input: { title: 'L2 行动' }, idempotencyKey: 'ca4' });
  const l2 = await cmd(win, 'CompleteAction', {
    input: { action_id: c4.object.id, result_note: '做完', gap_reason: 'capability-gap', next_resolution: 'adjust-method' },
    idempotencyKey: 'd-l2',
  });
  const l1note = reflOf(l1);
  const l2note = reflOf(l2);
  console.log('[6] brief note     actHasNote=%s noteContent=%s kind=%s noteGap=%s noteRes=%s objN=%s evtN=%s',
    !('result_note' in (l1.object || {})), l1note?.content, l1note?.reflection_kind, l2note?.gap_reason, l2note?.next_resolution,
    l1.objects?.length, l1.events?.length);

  // 8A-1 完成当下完整复盘
  const c5 = await cmd(win, 'CreateAction', { input: { title: '完整复盘行动' }, idempotencyKey: 'ca5' });
  const wr = await cmd(win, 'CompleteActionWithReflection', {
    input: { action_id: c5.object.id, content: '真正由我决定的是先做简单的一章', reflection_source: 'six-questions', gap_reason: 'vague-action' },
    idempotencyKey: 'wr1',
  });
  const wrAct = (wr.objects || []).find((o) => o.type === 'action');
  const wrRefl = reflOf(wr);
  console.log('[7] withReflection ok=%s actMode=%s reflKind=%s reflActionRef=%s version=%s evtTypes=%s',
    wr.ok, wrAct?.completion_mode, wrRefl?.reflection_kind, wrRefl?.action_ref_id === wrAct?.id, wrRefl?.version,
    (wr.events || []).map((e) => e.event_type).join('+'));

  // 8A-2 延后补复盘（done 行动；可多条；pending 拒绝）
  const add1 = await cmd(win, 'AddReflectionToCompletedAction', { input: { action_id: c5.object.id, content: '两天后的新理解一' }, idempotencyKey: 'add1' });
  const add2 = await cmd(win, 'AddReflectionToCompletedAction', { input: { action_id: c5.object.id, content: '两天后的新理解二' }, idempotencyKey: 'add2' });
  const addPending = await cmd(win, 'AddReflectionToCompletedAction', { input: { action_id: c2b.object.id, content: 'x' }, idempotencyKey: 'addp' });
  const a1r = reflOf(add1);
  const a2r = reflOf(add2);
  console.log('[8] add reflection ok1=%s ok2=%s distinctSeries=%s pendingCode=%s actionUntouched=%s',
    add1.ok, add2.ok, a1r?.reflection_series_id !== a2r?.reflection_series_id, addPending.code,
    add1.objects?.length === 1 && add1.events?.length === 1);

  // 8A-3 修订复盘（版本链 + 冲突）
  const rev = await cmd(win, 'ReviseReflection', {
    input: { reflection_id: a1r.id, expected_version: 1, content: '修正后的理解' }, idempotencyKey: 'rev1',
  });
  const revOld = (rev.objects || []).find((o) => o.status === 'superseded');
  const revNew = (rev.objects || []).find((o) => o.type === 'reflection' && o.status === 'active');
  const revConflict = await cmd(win, 'ReviseReflection', {
    input: { reflection_id: a1r.id, expected_version: 9, content: 'x' }, idempotencyKey: 'revc',
  });
  console.log('[9] revise         oldSuperseded=%s newV=%s sameSeries=%s revisionOf=%s conflictCode=%s',
    revOld?.id === a1r.id && revOld?.content === '两天后的新理解一', revNew?.version,
    revNew?.reflection_series_id === a1r.reflection_series_id, revNew?.revision_of === a1r.id, revConflict.code);

  await app.close();
  await sleep(600);

  const objs = readWrap('raw-materials.json');
  const evts = readWrap('event-ledger.json');
  const doneActions = Object.values(objs).filter((o) => o.type === 'action' && o.action_status === 'done');
  const completeEvts = evts.filter((e) => e.event_type === 'updated' && e.payload?.completion === true);
  const noteRefls = Object.values(objs).filter((o) => o.type === 'reflection');
  const txnLeft = fs.existsSync(path.join(growthDir, 'txn'));
  console.log('[10] disk pairing  doneActions=%s completeEvents=%s reflections=%s allCompletedAt=%s txnClean=%s',
    doneActions.length, completeEvts.length, noteRefls.length, doneActions.every((a) => !!a.completed_at), !txnLeft);

  app = await launch();
  win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 10000 });
  const replay2 = await cmd(win, 'CompleteAction', { input: { action_id: id1 }, idempotencyKey: 'd1' });
  const wrReplay = await cmd(win, 'CompleteActionWithReflection', {
    input: { action_id: c5.object.id, content: '真正由我决定的是先做简单的一章', reflection_source: 'six-questions', gap_reason: 'vague-action' },
    idempotencyKey: 'wr1',
  });
  const objs2 = readWrap('raw-materials.json');
  const stillDone = Object.values(objs2).filter((o) => o.id === id1)[0]?.action_status === 'done';
  console.log('[11] restart       replayExisting=%s commitSame=%s wrReplayExisting=%s stillDone=%s',
    replay2.receipt?.existing, replay2.receipt?.commit_id === r1.receipt?.commit_id,
    wrReplay.receipt?.existing, stillDone);
  await app.close();

  const ok =
    r1.ok && r1.object?.action_status === 'done' && typeof r1.object.completed_at === 'string' &&
    r1.event?.event_type === 'updated' && r1.event.payload.completion === true &&
    !again.ok && again.code === 'ERR_INVALID_STATE' &&
    !missing.ok && missing.code === 'ERR_NOT_FOUND' &&
    !badGap.ok && badGap.code === 'ERR_PAYLOAD' &&
    !smuggle.ok && smuggle.code === 'ERR_CAPABILITY_NOT_READY' &&
    !stray.ok && stray.code === 'ERR_PAYLOAD' &&
    replay.receipt?.existing === true && replay.receipt.commit_id === r1.receipt.commit_id &&
    // brief 所有权
    !('result_note' in (l1.object || {})) && l1note?.content === '看了两章' && l1note.reflection_kind === 'completion-note' &&
    l2note?.gap_reason === 'capability-gap' && l2note?.next_resolution === 'adjust-method' &&
    l1.objects?.length === 2 && l1.events?.length === 2 &&
    // 8A
    wr.ok && wrAct?.completion_mode === 'with_reflection' && wrRefl?.reflection_kind === 'full-reflection' &&
    wrRefl.action_ref_id === wrAct.id && wrRefl.version === 1 &&
    add1.ok && add2.ok && a1r.reflection_series_id !== a2r.reflection_series_id && addPending.code === 'ERR_INVALID_STATE' &&
    revOld?.id === a1r.id && revOld.content === '两天后的新理解一' && revNew?.version === 2 &&
    revNew.reflection_series_id === a1r.reflection_series_id && revNew.revision_of === a1r.id &&
    revConflict.code === 'ERR_VERSION_CONFLICT' &&
    doneActions.length === completeEvts.length && doneActions.every((a) => !!a.completed_at) && !txnLeft &&
    replay2.receipt?.existing === true && replay2.receipt.commit_id === r1.receipt.commit_id &&
    wrReplay.receipt?.existing === true && stillDone;
  console.log(ok ? 'VERIFY_D1_COMPLETEACTION_PASS' : 'VERIFY_D1_COMPLETEACTION_FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
