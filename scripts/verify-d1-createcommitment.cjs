/**
 * M3·D1 第三纵切端到端验证：领域命令 CreateCommitment 走多文件事务。
 * 对应验收清单（0009 后评审）：
 *  [1] trying：Goal(active)+Commitment(active) 单值关联，各带 created 事件，原子落盘，回执 sha256/canonical v1
 *  [2] 空白标题 → ERR_PAYLOAD（renderer 不能提交完整对象；ID/时间/初始状态由主进程工厂生成）
 *  [3] strict 输入：注入 id/status 等权威字段 → ERR_PAYLOAD
 *  [4] exploring：只建 Goal，不产生 Commitment
 *  [5] 同键同内容重放 → existing、同一 commit_id、无重复对象/事件
 *  [6] 同键异内容 → ERR_IDEMPOTENCY_CONFLICT 且 generation 不增
 *  [7] Commitment+Goal+事件一致提交：单一权威关联（goal 上无反向承诺字段）
 *  [8] stale baseGeneration → ERR_VERSION_CONFLICT
 *  [9] 杀进程重启：同键重放回第一次 commit_id，磁盘对象/事件数量一致，txn 无残留
 *  [10] 重启后同键同内容重放幂等（崩溃恢复后仍命中）
 */
const { _electron: electron } = require('playwright');
// electron.exe 在 ELECTRON_RUN_AS_NODE=1 下会退化为纯 Node（app 为 undefined），
// 必须先清掉这个继承变量，否则 Playwright 只能报 "Process failed to launch!"。
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d1cc-verify-'));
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

  const INPUT = {
    title: '这一学期把统计学好',
    level: 'trying',
    origin: 'self-chosen',
    whyText: '为建模大赛打底',
    costText: '每周 6 小时',
  };
  const r1 = await cmd(win, 'CreateCommitment', { input: INPUT, idempotencyKey: 'c1' });
  const goal = r1.goal;
  const commitment = r1.commitment;
  console.log('[1] trying create ok=%s goal=%s commitment=%s linked=%s events=%s checksum=%s canon=%s',
    r1.ok, goal?.type, commitment?.type, commitment?.related_goal_id === goal?.id,
    Array.isArray(r1.events) && r1.events.length === 2,
    /^sha256:/.test(r1.receipt?.checksum || ''), r1.receipt?.canonicalization_version);
  console.log('    goal 无反向关联=%s description=%s',
    goal && !('related_commitment_id' in goal),
    String(goal?.description || '').includes('愿意承担：每周 6 小时'));

  const noTitle = await cmd(win, 'CreateCommitment', { input: { title: '   ' }, idempotencyKey: 'bad' });
  console.log('[2] blank title    ok=%s code=%s', noTitle.ok, noTitle.code);

  const inject = await cmd(win, 'CreateCommitment', {
    input: { title: '注入尝试', level: 'trying', id: '11111111-1111-4111-8111-111111111111', status: 'archived' },
    idempotencyKey: 'inject',
  });
  console.log('[3] field inject   ok=%s code=%s', inject.ok, inject.code);

  const ex = await cmd(win, 'CreateCommitment', { input: { title: '先看看数据方向', level: 'exploring' }, idempotencyKey: 'ex1' });
  console.log('[4] exploring      ok=%s goalOnly=%s goalStatus=%s',
    ex.ok, ex.ok && !ex.commitment, ex.goal?.goal_status);

  const replay = await cmd(win, 'CreateCommitment', { input: INPUT, idempotencyKey: 'c1' });
  console.log('[5] same key replay existing=%s commitSame=%s objects=%s',
    replay.receipt?.existing, replay.receipt?.commit_id === r1.receipt?.commit_id, replay.objects?.length);

  const g0 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  const conflict = await cmd(win, 'CreateCommitment', { input: { ...INPUT, title: '完全不同的承诺' }, idempotencyKey: 'c1' });
  const g1 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[6] same key DIFF  code=%s genUnchanged=%s', conflict.code, g0 === g1);

  const stale = await cmd(win, 'CreateCommitment', { input: { title: '过期基线', level: 'trying' }, idempotencyKey: 'stale', baseGeneration: 99999 });
  console.log('[8] stale gen      ok=%s code=%s', stale.ok, stale.code);

  await app.close();
  await sleep(600);

  const objs = readWrap('raw-materials.json');
  const evts = readWrap('event-ledger.json');
  const meta = readWrap('storage-meta.json');
  const goals = Object.values(objs).filter((o) => o.type === 'goal');
  const commitments = Object.values(objs).filter((o) => o.type === 'commitment');
  const createdGoals = evts.filter((e) => e.event_type === 'created' && e.object_type === 'goal');
  const createdComms = evts.filter((e) => e.event_type === 'created' && e.object_type === 'commitment');
  const txnLeft = fs.existsSync(path.join(growthDir, 'txn'));
  const noReverse = goals.every((g) => !('related_commitment_id' in g));
  console.log('[7] disk pairing   goals=%s commitments=%s pairedEvents=%s/%s noReverse=%s metaGen=%s txnClean=%s',
    goals.length, commitments.length, createdGoals.length, createdComms.length, noReverse, meta.generation, !txnLeft);

  app = await launch();
  win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 10000 });
  const replay2 = await cmd(win, 'CreateCommitment', { input: INPUT, idempotencyKey: 'c1' });
  const s2 = await win.evaluate(async () => window.electronAPI.gpData.state());
  const objs2 = readWrap('raw-materials.json');
  const evts2 = readWrap('event-ledger.json');
  const noDup =
    Object.values(objs2).filter((o) => o.type === 'goal').length === goals.length &&
    Object.values(objs2).filter((o) => o.type === 'commitment').length === commitments.length &&
    evts2.filter((e) => e.event_type === 'created' && e.object_type === 'commitment').length === createdComms.length;
  console.log('[9][10] restart replay existing=%s commitSame=%s gen=%s noDup=%s',
    replay2.receipt?.existing, replay2.receipt?.commit_id === r1.receipt?.commit_id, s2.generation, noDup);
  await app.close();

  const ok =
    r1.ok && goal?.type === 'goal' && commitment?.type === 'commitment' &&
    commitment.related_goal_id === goal.id && !('related_commitment_id' in goal) &&
    Array.isArray(r1.events) && r1.events.length === 2 &&
    /^sha256:/.test(r1.receipt.checksum) && r1.receipt.canonicalization_version === 1 &&
    !noTitle.ok && noTitle.code === 'ERR_PAYLOAD' &&
    !inject.ok && inject.code === 'ERR_PAYLOAD' &&
    ex.ok && !ex.commitment && ex.goal?.goal_status === 'exploring' &&
    replay.receipt?.existing === true && replay.receipt.commit_id === r1.receipt.commit_id &&
    conflict.code === 'ERR_IDEMPOTENCY_CONFLICT' && g0 === g1 &&
    stale.code === 'ERR_VERSION_CONFLICT' &&
    goals.length === createdGoals.length && commitments.length === createdComms.length && noReverse &&
    meta.generation === g1 && !txnLeft &&
    replay2.receipt?.existing === true && replay2.receipt.commit_id === r1.receipt.commit_id && noDup;
  console.log(ok ? 'VERIFY_D1_CREATECOMMITMENT_PASS' : 'VERIFY_D1_CREATECOMMITMENT_FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
