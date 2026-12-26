/**
 * M3·D3a-3-2 hardening-4 P1-A：真实 Electron 便携导出纵向链（区别于直调 Kernel.exportAll 的单测回环）。
 *
 * 本脚本真正拉起 Electron（playwright _electron），经 preload 的 window.electronAPI.gpData
 * 走 main.cjs 的 `gp:data:export-portable` handler（isTrustedSender → enqueue → requireFileWritable
 * → 主进程 bundle.Kernel.exportAll(portable)），覆盖单测无法覆盖的真机链路：
 *
 *   1) Electron#1（file 模式，隔离 userData）：经 IPC 创建 2 个 Action（内联+三层影子并行），关闭；
 *   2) 磁盘侧把 shadow 提升为 triple_authoritative（写完整激活元组 + 三层清单头 + 迁出在线内联桶）；
 *   3) Electron#2（triple 权威态）：真机 exportPortable 成功，返回 v4 portable 包；
 *      exported 审计事件只新增一条原生三层信封（无关联体），且绝不重建 event-ledger.json；
 *   4) Electron#3（重启）：triple 库无损加载、可再次导出（证明重启闭合，不是当次内存假象）；
 *   5) Node 侧用主进程 bundle 把导出包导入全新空库（空库重导入闭环）。
 *
 * 注意：第 2 步使用 D3a-3-4 真实激活协调器（B 路由：3-3B staging → commitActivation），
 * committed journal 保留到 Electron#2，由主进程 activation-bootstrap 三证后删除；
 * 本脚本验证的是“真实激活后的 triple 权威态真机导出链”这一硬验收。
 */
const { _electron: electron } = require('playwright');
// electron.exe 在 ELECTRON_RUN_AS_NODE=1 下会退化为纯 Node（app 为 undefined），
// 必须先清掉这个继承变量，否则 Playwright 只能报 "Process failed to launch!"。
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function launch(userData) {
  return electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${userData}`, '--gp-storage-mode=file'],
  });
}
async function firstWindowReady(app) {
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 15000 });
  return win;
}
function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf-8'));
}
function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf-8');
}
/** 真实激活：B 路由（3-3B 离线 staging → 唯一激活提交器），committed journal 留给启动 bootstrap 删除 */
function promoteToTriple(growthDir, tmp) {
  const crypto = require('crypto');
  const Coord = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-coordinator.cjs'));
  const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-b');
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const protector = KP.createTestKeyProtector('e2e-export-activation');
  const r = Coord.commitActivation({
    route: 'b_shadow_promotion', dataDir: growthDir, stagingDir, protector,
    activationId, now: () => '2026-09-16T00:00:00.000Z',
  });
  if (r.status !== 'committed_restart_required') throw new Error('真实激活失败: ' + JSON.stringify(r));
  return { envCount: readJson(path.join(growthDir, 'event-envelopes.json')).data.length };
}

async function main() {
  const checks = [];
  const ok = (name, cond, extra) => {
    checks.push(!!cond);
    console.log('[%s] %s%s', cond ? 'PASS' : 'FAIL', name, extra ? '  ' + extra : '');
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3a3-2-e2e-export-'));
  const userData = path.join(tmp, 'ud');
  fs.mkdirSync(userData, { recursive: true });
  const growthDir = path.join(userData, 'growth-data');
  const inlinePath = path.join(growthDir, 'event-ledger.json');
  const envPath = path.join(growthDir, 'event-envelopes.json');

  // ── Electron#1：file 模式经真实 IPC 造 2 个 Action（shadow 并行） ──
  let app = await launch(userData);
  let win = await firstWindowReady(app);
  const c1 = await win.evaluate(async () =>
    window.electronAPI.gpData.command({ command: 'CreateAction', scope: 'local', input: { title: 'e2e-seed-1' }, idempotencyKey: 'e2e-a1' }));
  const c2 = await win.evaluate(async () =>
    window.electronAPI.gpData.command({ command: 'CreateAction', scope: 'local', input: { title: 'e2e-seed-2' }, idempotencyKey: 'e2e-a2' }));
  if (!c1.ok || !c2.ok) console.log('  [debug] create results: %j %j', c1, c2);
  ok('Electron#1 经 IPC 创建 2 个 Action', c1.ok && c2.ok, `ok1=${c1.ok} ok2=${c2.ok}`);
  await app.close();
  await sleep(600);
  ok('shadow 阶段存在在线内联账本', fs.existsSync(inlinePath));

  // ── 磁盘提升为 triple_authoritative ──
  const { envCount: seedEnvCount } = promoteToTriple(growthDir, tmp);
  ok('夹具提升：shadow 信封数=2', seedEnvCount === 2, `seed=${seedEnvCount}`);
  ok('提升后在线内联桶已迁出', !fs.existsSync(inlinePath));

  // ── Electron#2：triple 权威态真机导出 ──
  app = await launch(userData);
  win = await firstWindowReady(app);
  const beforeEnvs = readJson(envPath).data.length;
  const res = await win.evaluate(async () => window.electronAPI.gpData.exportPortable());
  ok('triple 态真机 exportPortable 返回 ok', res.ok === true, res.ok ? '' : `code=${res.code} msg=${res.message}`);
  const pkg = res.data;
  ok('导出包为 v4 portable', !!pkg && pkg.schema_version === 4 && pkg.export_mode === 'portable');
  // 导出包是导出前快照：信封数等于导出前，不含 exported 自身
  ok('导出包信封数=导出前快照（不含 exported 自身）',
    !!pkg && pkg.event_triples && pkg.event_triples.envelopes.length === beforeEnvs,
    `pkgEnvs=${pkg?.event_triples?.envelopes.length} before=${beforeEnvs}`);
  // portable 不含 present 正文
  ok('portable 包 present 内容体数=0', !!pkg && pkg.event_triples.bodies.length === 0,
    `bodies=${pkg?.event_triples?.bodies.length}`);
  await app.close();
  await sleep(600);

  // ── 磁盘断言：恰好 +1 条无关联三层信封；绝不重建 event-ledger ──
  ok('导出后绝不重建 event-ledger.json', !fs.existsSync(inlinePath));
  ok('Electron 启动 bootstrap 已删除 committed activation-journal.json',
    !fs.existsSync(path.join(growthDir, 'activation-journal.json')));
  const afterEnvs = readJson(envPath).data;
  ok('导出后三层信封恰好 +1', afterEnvs.length === beforeEnvs + 1,
    `before=${beforeEnvs} after=${afterEnvs.length}`);
  const exportedEnv = afterEnvs[afterEnvs.length - 1];
  ok('新增 exported 信封为无关联体纯审计标记（has_link_body=false, family=export）',
    exportedEnv && exportedEnv.has_link_body === false && exportedEnv.event_type_family === 'export',
    `has_link=${exportedEnv?.has_link_body} family=${exportedEnv?.event_type_family}`);
  const linksAfter = readJson(path.join(growthDir, 'event-links.json')).data;
  const linkCount = Object.keys(linksAfter).length;
  ok('导出不新增关联体（仍为 seed 的 2 条）', linkCount === 2, `links=${linkCount}`);

  // ── Electron#3：重启后 triple 无损加载、可再次导出 ──
  app = await launch(userData);
  win = await firstWindowReady(app);
  const st = await win.evaluate(async () => window.electronAPI.gpData.state());
  ok('重启后 state 可读（triple 库未判坏）', !!st, `gen=${st?.generation}`);
  const beforeEnvs3 = readJson(envPath).data.length;
  const res2 = await win.evaluate(async () => window.electronAPI.gpData.exportPortable());
  ok('重启后再次 exportPortable 成功', res2.ok === true, res2.ok ? '' : `code=${res2.code}`);
  await app.close();
  await sleep(600);
  ok('重启后仍无 event-ledger.json', !fs.existsSync(inlinePath));
  const afterEnvs3 = readJson(envPath).data.length;
  ok('第二次导出再 +1 无关联信封', afterEnvs3 === beforeEnvs3 + 1, `before=${beforeEnvs3} after=${afterEnvs3}`);

  // ── Node 侧：导出包导入全新空库（空库重导入闭环，用主进程同一 bundle） ──
  const bundle = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3a3-2-e2e-import-'));
  const emptyStore = new bundle.JsonFileStorage(emptyDir);
  const emptyKernel = new bundle.Kernel({ storage: emptyStore });
  const summary = emptyKernel.importFromExport(pkg);
  ok('空库重导入 0 解析失败、0 冲突',
    summary.event_parse_failures === 0 && summary.object_conflicts.length === 0,
    `failures=${summary.event_parse_failures} conflicts=${summary.object_conflicts.length}`);
  const reborn = new bundle.JsonFileStorage(emptyDir);
  ok('空库重导入后信封数=导出包快照数',
    reborn.getEventTriples().length === pkg.event_triples.envelopes.length,
    `triples=${reborn.getEventTriples().length} pkgEnvs=${pkg.event_triples.envelopes.length}`);

  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(emptyDir, { recursive: true, force: true });

  const passed = checks.every(Boolean);
  console.log(passed ? 'VERIFY_D3A3_2_ELECTRON_EXPORT_PASS' : 'VERIFY_D3A3_2_ELECTRON_EXPORT_FAIL');
  process.exit(passed ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
