/**
 * M3·D1 第四纵切端到端验证：UpdateCommitment / WithdrawCommitment 领域命令。
 *  [1] CreateCommitment(trying) 建立基线（Goal+Commitment）
 *  [2] UpdateCommitment 编辑内容 → changed、updated 事件、generation+1、磁盘内容更新
 *  [3] 同键同内容重放 → existing、同一 commit_id、无重复事件
 *  [4] 同键异内容 → ERR_IDEMPOTENCY_CONFLICT 且 generation 不增
 *  [5] 编辑不存在的承诺 → ERR_NOT_FOUND
 *  [6] 内容未变化 → changed:false 且 generation 不变
 *  [7] WithdrawCommitment → 承诺 withdrawn + 关联 Goal released（同事务，两条 updated 事件）
 *  [8] 再撤回（非 active）→ ERR_INVALID_STATE；stale generation → ERR_VERSION_CONFLICT
 *  [9] 杀进程重启：状态持久（withdrawn/released 在磁盘）、txn 无残留
 *  [10] 重启后同键撤回重放 → 命中第一次回执，无重复事件
 */
const { _electron: electron } = require('playwright');
// electron.exe 在 ELECTRON_RUN_AS_NODE=1 下会退化为纯 Node（app 为 undefined），
// 必须先清掉这个继承变量，否则 Playwright 只能报 "Process failed to launch!"。
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d1lc-verify-'));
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

  const created = await cmd(win, 'CreateCommitment', {
    input: { title: '这一学期把统计学好', level: 'trying' },
    idempotencyKey: 'lc-create',
  });
  const goalId = created.goal.id;
  const commitmentId = created.commitment.id;
  console.log('[1] baseline        ok=%s goal=%s commitment=%s', created.ok, !!goalId, !!commitmentId);

  const upd = await cmd(win, 'UpdateCommitment', {
    input: { commitment_id: commitmentId, content: '把统计与应用学好' },
    idempotencyKey: 'lc-upd',
  });
  const gAfterUpd = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[2] update          ok=%s changed=%s eventType=%s gen=%s',
    upd.ok, upd.changed, upd.event?.event_type, gAfterUpd);

  const replayUpd = await cmd(win, 'UpdateCommitment', {
    input: { commitment_id: commitmentId, content: '把统计与应用学好' },
    idempotencyKey: 'lc-upd',
  });
  console.log('[3] update replay   existing=%s commitSame=%s',
    replayUpd.receipt?.existing, replayUpd.receipt?.commit_id === upd.receipt?.commit_id);

  const g0 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  const conflictUpd = await cmd(win, 'UpdateCommitment', {
    input: { commitment_id: commitmentId, content: '另一种改法' },
    idempotencyKey: 'lc-upd',
  });
  const g1 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[4] update conflict code=%s genUnchanged=%s', conflictUpd.code, g0 === g1);

  const noObj = await cmd(win, 'UpdateCommitment', {
    input: { commitment_id: '99999999-9999-4999-8999-999999999999', content: 'x' },
    idempotencyKey: 'lc-noobj',
  });
  console.log('[5] missing target  ok=%s code=%s', noObj.ok, noObj.code);

  const noChange = await cmd(win, 'UpdateCommitment', {
    input: { commitment_id: commitmentId, content: '把统计与应用学好' },
    idempotencyKey: 'lc-nochange',
  });
  const gNoChange = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[6] no change       ok=%s changed=%s genUnchanged=%s',
    noChange.ok, noChange.changed, gNoChange === g1);

  const cancel = await cmd(win, 'WithdrawCommitment', {
    input: { commitment_id: commitmentId, reason: '优先完成考试' },
    idempotencyKey: 'lc-cancel',
  });
  const gAfterCancel = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[7] cancel          ok=%s commitmentStatus=%s goalStatus=%s genDelta=%s (期望 1)',
    cancel.ok, cancel.commitment?.commitment_status, cancel.goal?.goal_status, gAfterCancel - g1);

  const cancelAgain = await cmd(win, 'WithdrawCommitment', {
    input: { commitment_id: commitmentId },
    idempotencyKey: 'lc-cancel-2',
  });
  console.log('[8] cancel again    ok=%s code=%s', cancelAgain.ok, cancelAgain.code);
  const stale = await cmd(win, 'UpdateCommitment', {
    input: { commitment_id: commitmentId, content: 'x' },
    idempotencyKey: 'lc-stale',
    baseGeneration: 99999,
  });
  console.log('    stale gen       ok=%s code=%s', stale.ok, stale.code);

  await app.close();
  await sleep(600);

  const objs = readWrap('raw-materials.json');
  const evts = readWrap('event-ledger.json');
  const meta = readWrap('storage-meta.json');
  const commitmentOnDisk = Object.values(objs).find((o) => o.id === commitmentId);
  const goalOnDisk = Object.values(objs).find((o) => o.id === goalId);
  const txnLeft = fs.existsSync(path.join(growthDir, 'txn'));
  console.log('[9] disk state      commitmentStatus=%s goalStatus=%s reasonNote=%s txnClean=%s',
    commitmentOnDisk.commitment_status, goalOnDisk.goal_status,
    commitmentOnDisk.status_note === '优先完成考试', !txnLeft);

  app = await launch();
  win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 10000 });
  const replayCancel = await cmd(win, 'WithdrawCommitment', {
    input: { commitment_id: commitmentId, reason: '优先完成考试' },
    idempotencyKey: 'lc-cancel',
  });
  const evts2 = readWrap('event-ledger.json');
  const cancelEvts = evts2.filter((e) => e.idempotency_key === 'lc-cancel:cancel:commitment');
  const s2 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[10] restart replay existing=%s commitSame=%s cancelEvts=%s noDup=%s',
    replayCancel.receipt?.existing, replayCancel.receipt?.commit_id === cancel.receipt?.commit_id,
    cancelEvts.length, cancelEvts.length === 1 && s2 === meta.generation);
  await app.close();

  const ok =
    created.ok && upd.ok && upd.changed === true && upd.event?.event_type === 'updated' &&
    replayUpd.receipt?.existing === true && replayUpd.receipt.commit_id === upd.receipt.commit_id &&
    conflictUpd.code === 'ERR_IDEMPOTENCY_CONFLICT' && g0 === g1 &&
    !noObj.ok && noObj.code === 'ERR_NOT_FOUND' &&
    noChange.ok && noChange.changed === false && gNoChange === g1 &&
    cancel.ok && cancel.commitment?.commitment_status === 'withdrawn' && cancel.goal?.goal_status === 'released' &&
    gAfterCancel - g1 === 1 &&
    !cancelAgain.ok && cancelAgain.code === 'ERR_INVALID_STATE' &&
    !stale.ok && stale.code === 'ERR_VERSION_CONFLICT' &&
    commitmentOnDisk.commitment_status === 'withdrawn' && goalOnDisk.goal_status === 'released' &&
    commitmentOnDisk.status_note === '优先完成考试' && !txnLeft &&
    replayCancel.receipt?.existing === true && replayCancel.receipt.commit_id === cancel.receipt.commit_id &&
    cancelEvts.length === 1 && s2 === meta.generation;
  console.log(ok ? 'VERIFY_D1_COMMITMENT_LIFECYCLE_PASS' : 'VERIFY_D1_COMMITMENT_LIFECYCLE_FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
