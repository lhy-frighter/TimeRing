'use strict';
/**
 * D3b-5 Electron E2E 专用激活入口（playwright electron.launch 的最小主进程）：
 * 不打开业务存储会话，仅以生产保护器（safeStorage）执行一次 B 路由真实激活后退出。
 * 结果写 result 文件供 Node 侧校验（evaluate 通道会与打开的业务 store 冲突，故用独立入口）。
 * 用法：electron.launch({ args: [本文件, '--growth-dir=...', '--staging-dir=...', '--activation-id=...', '--result-file=...'] })
 */
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

function argvFlag(name) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : null;
}

// E2E 缺口修正：本机 Electron 的 safeStorage 密文绑定 userData 上下文（跨 userData 的
// safeStorage.decryptString 实证失败）——激活密封必须与后续业务 app 同一 userData，
// 否则 runtime 开封 archive-keys 的 wrapped DEK 时 ERR_ERASURE_GROUP_UNAVAILABLE。
const gpUserData = argvFlag('gp-user-data');
if (gpUserData) app.setPath('userData', gpUserData);

app.whenReady().then(async () => {
  const growthDir = argvFlag('growth-dir');
  const stagingDir = argvFlag('staging-dir');
  const activationId = argvFlag('activation-id');
  const resultFile = argvFlag('result-file');
  const out = { status: null, error: null };
  try {
    if (!growthDir || !stagingDir || !activationId || !resultFile) {
      throw new Error('缺少 --growth-dir/--staging-dir/--activation-id/--result-file 参数');
    }
    const Coord = require(path.join(__dirname, '..', 'electron', 'lib', 'migration', 'activation-coordinator.cjs'));
    const KP = require(path.join(__dirname, '..', 'electron', 'lib', 'migration', 'key-protector.cjs'));
    const protector = KP.createSafeStorageKeyProtector(app.safeStorage || require('electron').safeStorage);
    const r = Coord.commitActivation({
      route: 'b_shadow_promotion', dataDir: growthDir, stagingDir, protector,
      activationId, now: () => '2026-09-16T00:00:00.000Z',
    });
    out.status = r.status;
  } catch (e) {
    out.error = String(e && e.stack ? e.stack : e);
  }
  fs.writeFileSync(resultFile, JSON.stringify(out), 'utf8');
  app.quit();
});
