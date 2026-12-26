/**
 * M3·D1 评审 P0 启动边界证明（三场景真实启动）：
 *  A. 普通（非临时）userData + 不带 file 参数 → legacy：文件命令/草稿拒绝（ERR_NOT_MIGRATED），
 *     gp:data:state 作为会话只读仍安全返回 mode=legacy（不创建目录）；磁盘无 growth-data/草稿。
 *  B. 普通（非临时）userData + 强带 --gp-storage-mode=file → 仍 legacy（userdata-not-isolated）：
 *     知道参数也不能在非隔离目录绕过迁移；命令照样拒绝、磁盘照样无文件。【关键绕过点证明】
 *  C. 测试构建（未打包）+ 系统临时目录内隔离 userData + file 参数 → file：CreateAction 成功落盘。
 *  注：打包应用带参数的 packaged-param-denied 分支由 resolveStorageSession 纯函数覆盖（测试环境无法真打包启动）。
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

// 普通目录：刻意放在工程下、不在系统临时目录内，模拟"正式/普通 userData"
const realishRoot = fs.mkdtempSync(path.join(ROOT, '.gate-real-'));
const realishUd = path.join(realishRoot, 'ud');
fs.mkdirSync(realishUd, { recursive: true });
// 隔离目录：系统临时目录内（所有真实 e2e/verify 都用 mkdtemp(tmpdir())）
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-gate-iso-'));
const isoUd = path.join(tmpRoot, 'ud');
fs.mkdirSync(isoUd, { recursive: true });

function launch(userData, withFile) {
  const args = [ROOT, `--gp-user-data=${userData}`];
  if (withFile) args.push('--gp-storage-mode=file');
  return electron.launch({ cwd: ROOT, env: { ...process.env, ELECTRON_MODE: 'prod' }, args });
}
async function probe(win) {
  const send = (c) => win.evaluate(async (cmd) => window.electronAPI.gpData.command(cmd), c);
  const session = await win.evaluate(async () => window.electronAPI.gpData.session());
  const create = await send({ command: 'CreateAction', scope: 'local', input: { title: '影子？' }, idempotencyKey: 'k' });
  const draft = await win.evaluate(async () => {
    try { return await window.electronAPI.gpData.saveDraft({ draft_id: 'd', title: 'x' }); }
    catch (e) { return { ok: false, threw: String(e) }; }
  });
  const state = await win.evaluate(async () => window.electronAPI.gpData.state());
  // 评审 P0 回归：这些只读通道在 legacy 里被界面挂载即调用，任何一条若在门之前构造业务存储，
  // 就会凭空创建 growth-data 影子目录（new JsonFileStorage(dir) 构造即 mkdir）。
  const reads = await win.evaluate(async () => {
    const g = window.electronAPI.gpData;
    const call = async (fn) => { try { return await fn(); } catch (e) { return { ok: false, threw: String(e) }; } };
    return {
      sources: await call(() => g.sourceList()),
      schedule: await call(() => g.sourceSchedule()),
      erasures: await call(() => g.erasureRequests()),
    };
  });
  return { session, create, draft, state, reads };
}
function noFiles(ud) {
  return !fs.existsSync(path.join(ud, 'growth-data')) && !fs.existsSync(path.join(ud, 'growth-drafts.json'));
}
async function scenario(label, userData, withFile) {
  const app = await launch(userData, withFile);
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 10000 });
  const r = await probe(win);
  await app.close();
  await sleep(500);
  const clean = noFiles(userData);
  console.log('[%s] session=%s create=%s draft=%s stateOk=%s stateMode=%s noFiles=%s',
    label, r.session.mode, r.create.code, r.draft.code, r.state.ok, r.state.mode, clean);
  // 只读通道必须「安全返回空 + 不建目录」：既不抛，也不触碰 getDataStorage()。
  const readShapesOk = [
    Array.isArray(r.reads.sources.sources),
    Array.isArray(r.reads.schedule.sources),
    Array.isArray(r.reads.erasures.requests),
  ].every(Boolean);
  console.log('    reads: sources=%d schedule=%d erasures=%d shapesOk=%s',
    (r.reads.sources.sources || []).length,
    (r.reads.schedule.sources || []).length,
    (r.reads.erasures.requests || []).length, readShapesOk);
  return { r, clean, readShapesOk };
}
function cleanup(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }

async function main() {
  const A = await scenario('A 普通目录/无参数', realishUd, false);
  const B = await scenario('B 普通目录/强带file', realishUd, true);
  const C = await scenario('C 临时隔离+file', isoUd, true);

  const okA = [
    A.r.session.mode === 'legacy',
    A.r.create.code === 'ERR_NOT_MIGRATED',
    A.r.draft.code === 'ERR_NOT_MIGRATED',
    A.r.state.ok === true && A.r.state.mode === 'legacy',
    A.clean === true,
    A.readShapesOk === true,
  ].every(Boolean);
  const okB = [
    B.r.session.mode === 'legacy',
    B.r.create.code === 'ERR_NOT_MIGRATED',
    B.r.draft.code === 'ERR_NOT_MIGRATED',
    B.clean === true,
    B.readShapesOk === true,
  ].every(Boolean);
  const okC = [
    C.r.session.mode === 'file',
    C.r.create.ok === true,
    C.r.create.object && C.r.create.object.type === 'action',
    fs.existsSync(path.join(isoUd, 'growth-data')),
  ].every(Boolean);

  cleanup(realishRoot);
  cleanup(tmpRoot);

  const ok = okA && okB && okC;
  console.log('A=%s B=%s C=%s', okA, okB, okC);
  console.log(ok ? 'VERIFY_D1_STORAGE_GATE_PASS' : 'VERIFY_D1_STORAGE_GATE_FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
