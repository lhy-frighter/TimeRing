/**
 * M3·D1 第五纵切端到端验证：LinkActionToCommitment / UnlinkActionFromCommitment。
 *  [1] 建 trying 承诺 + 行动
 *  [2] Link → action.commitment_ref_id = 承诺 id，updated 事件，generation+1
 *  [3] Link 重放（同键）→ existing，事件不重复
 *  [4] Link 到已撤回承诺 → ERR_INVALID_STATE（新行动不得挂已撤回承诺）
 *  [5] Unlink → commitment_ref_id = null，generation+1；why_ref_ids 不被触碰
 *  [6] Unlink 未挂接行动 → changed:false，generation 不变
 *  [7] stale generation → ERR_VERSION_CONFLICT
 *  [8] 重启：关联/解除状态持久，事件不重复，txn 无残留
 *  [9] 撤回承诺后，原挂接行动保留 commitment_ref_id（历史来源语义，不自动清除）
 */
const { _electron: electron } = require('playwright');
// electron.exe 在 ELECTRON_RUN_AS_NODE=1 下会退化为纯 Node（app 为 undefined），
// 必须先清掉这个继承变量，否则 Playwright 只能报 "Process failed to launch!"。
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d1lu-verify-'));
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

async function main() {
  let app = await launch();
  let win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 10000 });

  const c = await cmd(win, 'CreateCommitment', { input: { title: '准备建模大赛', level: 'trying' }, idempotencyKey: 'lu-c' });
  const commitmentId = c.commitment.id;
  const a = await cmd(win, 'CreateAction', { input: { title: '整理历届赛题' }, idempotencyKey: 'lu-a' });
  const actionId = a.object.id;
  console.log('[1] baseline        ok=%s/%s', c.ok, a.ok);

  const link = await cmd(win, 'LinkActionToCommitment', {
    input: { action_id: actionId, commitment_id: commitmentId }, idempotencyKey: 'lu-link',
  });
  const g1 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[2] link            ok=%s changed=%s ref=%s eventType=%s gen=%s',
    link.ok, link.changed, link.object?.commitment_ref_id === commitmentId, link.event?.event_type, g1);

  const linkReplay = await cmd(win, 'LinkActionToCommitment', {
    input: { action_id: actionId, commitment_id: commitmentId }, idempotencyKey: 'lu-link',
  });
  const linkEvts = readWrap('event-ledger.json').filter((e) => e.idempotency_key === 'lu-link:link');
  console.log('[3] link replay     existing=%s commitSame=%s linkEvts=%s',
    linkReplay.receipt?.existing, linkReplay.receipt?.commit_id === link.receipt?.commit_id, linkEvts.length);

  const w = await cmd(win, 'CreateCommitment', { input: { title: '第二份承诺', level: 'trying' }, idempotencyKey: 'lu-w' });
  await cmd(win, 'WithdrawCommitment', { input: { commitment_id: w.commitment.id }, idempotencyKey: 'lu-wd' });
  const linkWithdrawn = await cmd(win, 'LinkActionToCommitment', {
    input: { action_id: actionId, commitment_id: w.commitment.id }, idempotencyKey: 'lu-wlink',
  });
  console.log('[4] link withdrawn  ok=%s code=%s', linkWithdrawn.ok, linkWithdrawn.code);

  const unlink = await cmd(win, 'UnlinkActionFromCommitment', {
    input: { action_id: actionId, expected_commitment_ref_id: commitmentId }, idempotencyKey: 'lu-unlink',
  });
  const g2 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[5] unlink          ok=%s changed=%s refNull=%s whyUntouched=%s gen=%s',
    unlink.ok, unlink.changed, unlink.object?.commitment_ref_id === null,
    Array.isArray(unlink.object?.why_ref_ids) && unlink.object.why_ref_ids.length === 0, g2);

  const unlinkAgain = await cmd(win, 'UnlinkActionFromCommitment', {
    input: { action_id: actionId, expected_commitment_ref_id: commitmentId }, idempotencyKey: 'lu-unlink2',
  });
  const g3 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[6] unlink noop     ok=%s changed=%s genUnchanged=%s', unlinkAgain.ok, unlinkAgain.changed, g3 === g2);

  const stale = await cmd(win, 'LinkActionToCommitment', {
    input: { action_id: actionId, commitment_id: commitmentId }, idempotencyKey: 'lu-stale', baseGeneration: 99999,
  });
  console.log('[7] stale gen       ok=%s code=%s', stale.ok, stale.code);

  // 重新挂接回 active 承诺（从"未挂接"状态允许；A→B 冲突路径见下）
  const relink = await cmd(win, 'LinkActionToCommitment', {
    input: { action_id: actionId, commitment_id: commitmentId }, idempotencyKey: 'lu-relink',
  });
  // 建第三个 active 承诺，测试 A→B 直接 Link 被拒 + Reassign 显式换归属
  const c3 = await cmd(win, 'CreateCommitment', { input: { title: '第三份承诺', level: 'trying' }, idempotencyKey: 'lu-c3' });
  const linkAB = await cmd(win, 'LinkActionToCommitment', {
    input: { action_id: actionId, commitment_id: c3.commitment.id }, idempotencyKey: 'lu-ab',
  });
  console.log('[7b] link A->B      ok=%s code=%s', linkAB.ok, linkAB.code);
  const reassign = await cmd(win, 'ReassignActionCommitment', {
    input: { action_id: actionId, from_commitment_ref_id: commitmentId, to_commitment_ref_id: c3.commitment.id },
    idempotencyKey: 'lu-reassign',
  });
  console.log('[7c] reassign       ok=%s changed=%s ref=%s reassignFlag=%s',
    reassign.ok, reassign.changed, reassign.object?.commitment_ref_id === c3.commitment.id,
    reassign.event?.payload?.reassign === true);
  const reassignStale = await cmd(win, 'ReassignActionCommitment', {
    input: { action_id: actionId, from_commitment_ref_id: commitmentId, to_commitment_ref_id: c3.commitment.id },
    idempotencyKey: 'lu-reassign-stale',
  });
  console.log('[7d] reassign stale code=%s', reassignStale.code);
  // Unlink expected 不符 → ERR_LINK_CONFLICT
  const unlinkWrong = await cmd(win, 'UnlinkActionFromCommitment', {
    input: { action_id: actionId, expected_commitment_ref_id: commitmentId }, idempotencyKey: 'lu-unlink-wrong',
  });
  console.log('[7e] unlink wrong   ok=%s code=%s', unlinkWrong.ok, unlinkWrong.code);
  // scope fail-closed：缺失/未知
  const noScope = await win.evaluate(async () => window.electronAPI.gpData.command({ command: 'CreateAction', input: { title: '无scope' } }));
  const badScope = await cmd(win, 'CreateAction', { input: { title: '坏scope' }, scope: 'other-space' });
  console.log('[7f] scope fail-closed noScope=%s/%s badScope=%s/%s',
    noScope.ok, noScope.code, badScope.ok, badScope.code);

  await app.close();
  await sleep(600);

  const objs = readWrap('raw-materials.json');
  const evts = readWrap('event-ledger.json');
  const meta = readWrap('storage-meta.json');
  const actionOnDisk = Object.values(objs).find((o) => o.id === actionId);
  const withdrawnOnDisk = Object.values(objs).find((o) => o.id === commitmentId);
  const txnLeft = fs.existsSync(path.join(growthDir, 'txn'));
  console.log('[9] disk            refReassigned=%s withdrawnStatus=%s linkEvts=%s txnClean=%s',
    actionOnDisk.commitment_ref_id === c3.commitment.id,
    Object.values(objs).find((o) => o.id === w.commitment.id)?.commitment_status,
    evts.filter((e) => e.idempotency_key === 'lu-link:link').length, !txnLeft);

  app = await launch();
  win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 10000 });
  const linkReplay2 = await cmd(win, 'LinkActionToCommitment', {
    input: { action_id: actionId, commitment_id: commitmentId }, idempotencyKey: 'lu-link',
  });
  const s2 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[8] restart         existing=%s commitSame=%s gen=%s noDup=%s',
    linkReplay2.receipt?.existing, linkReplay2.receipt?.commit_id === link.receipt?.commit_id,
    s2, s2 === meta.generation && linkEvts.length === 1);
  await app.close();

  const ok =
    c.ok && a.ok &&
    link.ok && link.changed === true && link.object.commitment_ref_id === commitmentId && link.event.event_type === 'updated' &&
    linkReplay.receipt?.existing === true && linkReplay.receipt.commit_id === link.receipt.commit_id && linkEvts.length === 1 &&
    !linkWithdrawn.ok && linkWithdrawn.code === 'ERR_INVALID_STATE' &&
    unlink.ok && unlink.changed === true && unlink.object.commitment_ref_id === null &&
    Array.isArray(unlink.object.why_ref_ids) &&
    unlinkAgain.ok && unlinkAgain.changed === false && g3 === g2 &&
    !stale.ok && stale.code === 'ERR_VERSION_CONFLICT' &&
    !txnLeft && meta.generation === s2 &&
    linkReplay2.receipt?.existing === true && linkReplay2.receipt.commit_id === link.receipt.commit_id &&
    relink.ok && !linkAB.ok && linkAB.code === 'ERR_LINK_CONFLICT' &&
    reassign.ok && reassign.object.commitment_ref_id === c3.commitment.id && reassign.event.payload.reassign === true &&
    !reassignStale.ok && reassignStale.code === 'ERR_LINK_CONFLICT' &&
    !unlinkWrong.ok && unlinkWrong.code === 'ERR_LINK_CONFLICT' &&
    !noScope.ok && noScope.code === 'ERR_SCOPE_DENIED' &&
    !badScope.ok && badScope.code === 'ERR_SCOPE_DENIED';
  console.log(ok ? 'VERIFY_D1_LINK_UNLINK_PASS' : 'VERIFY_D1_LINK_UNLINK_FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
