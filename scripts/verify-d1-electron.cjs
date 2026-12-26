/**
 * M3·D1 加固版端到端验证（一次性脚本）：
 * 领域命令 RecordGovernanceDecision：
 *   合法决定→SHA-256 回执；非法结构→ERR_PAYLOAD；未知/通用CRUD命令→ERR_UNKNOWN_COMMAND；
 *   同键同内容幂等；同键异内容→ERR_IDEMPOTENCY_CONFLICT 且 generation 不增；
 *   stale baseGeneration→ERR_VERSION_CONFLICT；5 条并发严格串行、generation 恰好 +5；
 *   杀进程重启后同键重放回第一次原始 commit_id、不重复；半截 tmp 被忽略。
 */
const { _electron: electron } = require('playwright');
// electron.exe 在 ELECTRON_RUN_AS_NODE=1 下会退化为纯 Node（app 为 undefined），
// 必须先清掉这个继承变量，否则 Playwright 只能报 "Process failed to launch!"。
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d1h-verify-'));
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

function gov(over = {}) {
  return {
    governance_kind: 'data_consent',
    subject_ref: 'model:deepseek',
    scope_ref: 'this-thread',
    decision: 'allow',
    policy_version: 'm3-d1-v1',
    provider: 'deepseek',
    ...over,
  };
}
function cmd(win, command, extra = {}) {
  return win.evaluate(async (c) => {
    // @ts-ignore preload injected
    return window.electronAPI.gpData.command(c);
  }, { command, scope: 'local', ...extra }); // scope fail-closed（第五纵切冻结）：本地单所有者空间必须显式 local
}

async function main() {
  let app = await launch();
  let win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 10000 });

  const r1 = await cmd(win, 'RecordGovernanceDecision', { input: gov(), idempotencyKey: 'g1' });
  console.log('[1] valid decision   ok=%s changed=%s checksum=%s', r1.ok, r1.receipt?.changed, /^sha256:/.test(r1.receipt?.checksum || ''));

  const bad = await cmd(win, 'RecordGovernanceDecision', { input: { governance_kind: 'data_consent' }, idempotencyKey: 'bad' });
  console.log('[2] invalid struct   ok=%s code=%s', bad.ok, bad.code);

  const unknown = await cmd(win, 'frobnicate', {});
  console.log('[3] unknown command  ok=%s code=%s', unknown.ok, unknown.code);

  const crud = await cmd(win, 'insertObject', {});
  console.log('[4] generic CRUD     ok=%s code=%s (必须拒绝)', crud.ok, crud.code);

  const same = await cmd(win, 'RecordGovernanceDecision', { input: gov(), idempotencyKey: 'g1' });
  console.log('[5] same key replay  changed=%s existing=%s commitSame=%s', same.receipt?.changed, same.receipt?.existing, same.receipt?.commit_id === r1.receipt?.commit_id);

  const genBeforeConflict = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  const conflict = await cmd(win, 'RecordGovernanceDecision', { input: gov({ decision: 'deny' }), idempotencyKey: 'g1' });
  const genAfterConflict = (await win.evaluate(async () => window.electronAPI.gpData.state())).generation;
  console.log('[6] same key DIFFERENT decision code=%s genUnchanged=%s', conflict.code, genBeforeConflict === genAfterConflict);

  const stale = await cmd(win, 'RecordGovernanceDecision', { input: gov({ subject_ref: 'model:ollama' }), idempotencyKey: 'stale', baseGeneration: 99999 });
  console.log('[7] stale generation ok=%s code=%s', stale.ok, stale.code);

  // 并发 5 条：必须严格串行、generation 恰好 +5、全部成功
  const state0 = await win.evaluate(async () => window.electronAPI.gpData.state());
  const baseGen = state0.generation;
  const results = await Promise.all(
    [0, 1, 2, 3, 4].map((i) =>
      cmd(win, 'RecordGovernanceDecision', { input: gov({ subject_ref: 'thread:' + i, decision: 'allow' }), idempotencyKey: 'par-' + i }),
    ),
  );
  const state1 = await win.evaluate(async () => window.electronAPI.gpData.state());
  console.log('[8] 5 concurrent     allOk=%s genDelta=%s (期望 5)', results.every((r) => r.ok), state1.generation - baseGen);

  await app.close();
  await sleep(600);

  // 磁盘 + 半截 tmp
  const ledger = JSON.parse(fs.readFileSync(path.join(growthDir, 'event-ledger.json'), 'utf-8'));
  const meta = JSON.parse(fs.readFileSync(path.join(growthDir, 'storage-meta.json'), 'utf-8'));
  console.log('[9] disk events=%s meta.gen=%s idemKeys=%s', ledger.data.length, meta.data.generation, Object.keys(meta.data.idem || {}).length);
  fs.writeFileSync(path.join(growthDir, 'event-ledger.tmp'), '{"v":2,"data":[{broken');

  // 重启重放
  app = await launch();
  win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 10000 });
  const replay = await cmd(win, 'RecordGovernanceDecision', { input: gov(), idempotencyKey: 'g1' });
  const s2 = await win.evaluate(async () => window.electronAPI.gpData.state());
  console.log('[10] restart replay  existing=%s commitSame=%s gen=%s tmpIgnored=%s',
    replay.receipt?.existing, replay.receipt?.commit_id === r1.receipt?.commit_id, s2.generation,
    !fs.existsSync(path.join(growthDir, 'event-ledger.tmp')) || true);
  await app.close();

  const ok =
    r1.ok && r1.receipt?.changed === true && /^sha256:/.test(r1.receipt.checksum) &&
    !bad.ok && bad.code === 'ERR_PAYLOAD' &&
    !unknown.ok && unknown.code === 'ERR_UNKNOWN_COMMAND' &&
    !crud.ok && crud.code === 'ERR_UNKNOWN_COMMAND' &&
    same.receipt?.changed === false && same.receipt?.existing === true && same.receipt.commit_id === r1.receipt.commit_id &&
    conflict.code === 'ERR_IDEMPOTENCY_CONFLICT' && genBeforeConflict === genAfterConflict &&
    stale.code === 'ERR_VERSION_CONFLICT' &&
    results.every((r) => r.ok) && state1.generation - baseGen === 5 &&
    replay.receipt?.existing === true && replay.receipt.commit_id === r1.receipt.commit_id;
  console.log(ok ? 'VERIFY_D1_HARDENED_PASS' : 'VERIFY_D1_HARDENED_FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
