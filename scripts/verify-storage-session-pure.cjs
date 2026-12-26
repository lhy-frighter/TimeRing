/**
 * resolveStorageSession 纯函数矩阵测试（不启动 Electron，快）。
 * 重点：打包应用 isPackaged=true 时，无论传什么测试参数都不得进入 file（packaged-param-denied）。
 * 真正打包后的 Electron 启动测试留到 M3 发布验收。
 */
const path = require('path');
const os = require('os');
const { resolveStorageSession, pathIsWithin } = require('../electron/lib/storage-session.cjs');

const tmp = os.tmpdir();
const iso = path.join(tmp, 'gp-iso-xxxx', 'ud');
const realDefault = path.join(os.homedir(), 'AppData', 'Roaming', 'GrowthPartner');
const nonTemp = path.join(process.cwd(), '.gate-real', 'ud');
const base = { defaultUserData: realDefault, tmpDir: tmp };
const results = [];
function check(name, actual, pred) {
  const ok = pred(actual);
  results.push(ok);
  console.log('%s  %j', ok ? 'PASS' : 'FAIL', { name, mode: actual.mode, fileWritable: actual.fileWritable, reason: actual.reason });
}

// ① 打包应用：任何参数组合都不能 file
check('packaged + file + 隔离tmp', resolveStorageSession({ ...base, isPackaged: true, paramFile: true, requestedUserData: iso }),
  (r) => r.mode === 'legacy' && !r.fileWritable && r.reason === 'packaged-param-denied');
check('packaged + file + 非临时目录', resolveStorageSession({ ...base, isPackaged: true, paramFile: true, requestedUserData: nonTemp }),
  (r) => r.mode === 'legacy' && !r.fileWritable && r.reason === 'packaged-param-denied');
check('packaged + file + 等于正式目录', resolveStorageSession({ ...base, isPackaged: true, paramFile: true, requestedUserData: realDefault }),
  (r) => r.mode === 'legacy' && !r.fileWritable && r.reason === 'packaged-param-denied');
check('packaged + 无参数', resolveStorageSession({ ...base, isPackaged: true, paramFile: false }),
  (r) => r.mode === 'legacy' && !r.fileWritable && r.reason === 'no-file-param');

// ② 未打包测试构建
check('dev + file + 隔离tmp → 放行', resolveStorageSession({ ...base, isPackaged: false, paramFile: true, requestedUserData: iso }),
  (r) => r.mode === 'file' && r.fileWritable && r.reason === 'experimental-isolated');
check('dev + file + 非临时目录 → 拒绝', resolveStorageSession({ ...base, isPackaged: false, paramFile: true, requestedUserData: nonTemp }),
  (r) => r.mode === 'legacy' && !r.fileWritable && r.reason === 'userdata-not-isolated');
check('dev + file + 等于正式目录 → 拒绝', resolveStorageSession({ ...base, isPackaged: false, paramFile: true, requestedUserData: realDefault }),
  (r) => r.mode === 'legacy' && !r.fileWritable && r.reason === 'userdata-not-isolated');
check('dev + file + 相对路径 → 拒绝', resolveStorageSession({ ...base, isPackaged: false, paramFile: true, requestedUserData: 'rel/ud' }),
  (r) => r.mode === 'legacy' && !r.fileWritable && r.reason === 'userdata-not-isolated');
check('dev + 无参数 → legacy', resolveStorageSession({ ...base, isPackaged: false, paramFile: false }),
  (r) => r.mode === 'legacy' && !r.fileWritable && r.reason === 'no-file-param');

// ③ D2 cutover 完成 → 只认迁移状态
check('migrationComplete → file（即使未带参数）', resolveStorageSession({ ...base, isPackaged: true, paramFile: false, migrationComplete: true }),
  (r) => r.mode === 'file' && r.fileWritable && r.reason === 'cutover-complete');

// ④ pathIsWithin 边界
const withinOk = pathIsWithin(iso, tmp) && !pathIsWithin(nonTemp, tmp);
results.push(withinOk);
console.log('%s  pathIsWithin 边界', withinOk ? 'PASS' : 'FAIL');

const pass = results.every(Boolean);
console.log(pass ? 'VERIFY_STORAGE_SESSION_PURE_PASS' : 'VERIFY_STORAGE_SESSION_PURE_FAIL');
process.exit(pass ? 0 : 1);
