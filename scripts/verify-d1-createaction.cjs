/**
 * M3·D1 第二纵切端到端验证：领域命令 CreateAction 走多文件事务。
 *  - 合法行动：对象+created 事件原子落盘，只推进一次 generation，回执带 sha256/canonical v1；
 *  - 缺标题→ERR_PAYLOAD；同键重放→existing、同一 commit_id、不产生第二份；
 *  - 同键异内容→ERR_IDEMPOTENCY_CONFLICT 且 generation 不增；stale baseGeneration→ERR_VERSION_CONFLICT；
 *  - 3 条并发严格串行、generation 恰好 +3、对象与事件一一配对；
 *  - 杀进程重启后同键重放回第一次 commit_id，磁盘对象/事件数量一致，txn 目录无残留。
 */
const { _electron: electron } = require('playwright');
// electron.exe 在 ELECTRON_RUN_AS_NODE=1 下会退化为纯 Node（app 为 undefined），
// 必须先清掉这个继承变量，否则 Playwright 只能报 "Process failed to launch!"。
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d1ca-verify-'));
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

  const r1 = await cmd(win, 'CreateAction', { input: { title: '准备数学建模大赛' }, idempotencyKey: 'a1' });
  console.log('[1] create action  ok=%s changed=%s objType=%s eventType=%s checksum=%s canon=%s',
    r1.ok, r1.receipt?.changed, r1.object?.type, r1.event?.event_type,
    /^sha256:/.test(r1.receipt?.checksum || ''), r1.receipt?.canonicalization_version);

  const noTitle = await cmd(win, 'CreateAction', { input: { title: '   ' }, idempotencyKey: 'bad' });
  console.log('[2] blank title    ok=%s code=%s', noTitle.ok, noTitle.code);

  const replay = await cmd(win, 'CreateAction', { input: { title: '准备数学建模大赛' }, idempotencyKey: 'a1' });
  console.log('[3] same key replay existing=%s commitSame=%s',
    replay.receipt?.existing, replay.receipt?.commit_id === r1.receipt?.commit_id);

  const g0 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  const conflict = await cmd(win, 'CreateAction', { input: { title: '完全不同的行动' }, idempotencyKey: 'a1' });
  const g1 = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[4] same key DIFFERENT title code=%s genUnchanged=%s', conflict.code, g0 === g1);

  const stale = await cmd(win, 'CreateAction', { input: { title: '过期基线' }, idempotencyKey: 'stale', baseGeneration: 99999 });
  console.log('[5] stale gen      ok=%s code=%s', stale.ok, stale.code);

  const baseGen = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  const par = await Promise.all([0, 1, 2].map((i) =>
    cmd(win, 'CreateAction', { input: { title: '并发行动' + i }, idempotencyKey: 'par-' + i })));
  const afterGen = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[6] 3 concurrent   allOk=%s genDelta=%s (期望 3)', par.every((r) => r.ok), afterGen - baseGen);

  await app.close();
  await sleep(600);

  // 磁盘对账：对象与事件一一配对
  const objs = readWrap('raw-materials.json');
  const evts = readWrap('event-ledger.json');
  const meta = readWrap('storage-meta.json');
  const actionObjs = Object.values(objs).filter((o) => o.type === 'action');
  const createdEvts = evts.filter((e) => e.event_type === 'created' && e.object_type === 'action');
  const txnLeft = fs.existsSync(path.join(growthDir, 'txn'));
  console.log('[7] disk pairing   actions=%s createdEvents=%s paired=%s metaGen=%s txnClean=%s',
    actionObjs.length, createdEvts.length, actionObjs.length === createdEvts.length, meta.generation, !txnLeft);

  // 重启重放
  app = await launch();
  win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 10000 });
  const replay2 = await cmd(win, 'CreateAction', { input: { title: '准备数学建模大赛' }, idempotencyKey: 'a1' });
  const s2 = await win.evaluate(async () => window.electronAPI.gpData.state());
  const objs2 = readWrap('raw-materials.json');
  const evts2 = readWrap('event-ledger.json');
  console.log('[8] restart replay existing=%s commitSame=%s gen=%s noDup=%s',
    replay2.receipt?.existing, replay2.receipt?.commit_id === r1.receipt?.commit_id, s2.generation,
    Object.values(objs2).filter((o) => o.type === 'action').length === actionObjs.length &&
    evts2.filter((e) => e.event_type === 'created' && e.object_type === 'action').length === createdEvts.length);
  await app.close();

  const ok =
    r1.ok && r1.object?.type === 'action' && r1.event?.event_type === 'created' &&
    /^sha256:/.test(r1.receipt.checksum) && r1.receipt.canonicalization_version === 1 &&
    !noTitle.ok && noTitle.code === 'ERR_PAYLOAD' &&
    replay.receipt?.existing === true && replay.receipt.commit_id === r1.receipt.commit_id &&
    conflict.code === 'ERR_IDEMPOTENCY_CONFLICT' && g0 === g1 &&
    stale.code === 'ERR_VERSION_CONFLICT' &&
    par.every((r) => r.ok) && afterGen - baseGen === 3 &&
    actionObjs.length === createdEvts.length && meta.generation === afterGen && !txnLeft &&
    replay2.receipt?.existing === true && replay2.receipt.commit_id === r1.receipt.commit_id;
  console.log(ok ? 'VERIFY_D1_CREATEACTION_PASS' : 'VERIFY_D1_CREATEACTION_FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
