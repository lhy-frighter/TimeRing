/**
 * 存储会话解析（纯函数，无 Electron 依赖，便于单测）。
 * 主进程启动时调用一次并 Object.freeze 结果；运行期不可被参数/环境/renderer/preload 修改。
 *
 * D2 cutover 前，文件可写必须【同时】满足：
 *   ①非打包测试构建（!isPackaged）；②显式 paramFile；
 *   ③requestedUserData 落在 tmpDir 内的明确隔离目录；④隔离目录 ≠ defaultUserData。
 * 打包应用 / 非临时 userData 即使强带 file 参数也保持 legacy（命令层 ERR_NOT_MIGRATED）。
 * D2 后正式模式只认经过校验的 migrationComplete（MigrationLedger.cutover_state=complete）。
 */
const path = require('path');

/** target 就是 base 或位于其下（Windows 路径大小写不敏感） */
function pathIsWithin(target, base) {
  const t = path.resolve(target).toLowerCase();
  const b = path.resolve(base).toLowerCase();
  return t === b || t.startsWith(b + path.sep.toLowerCase());
}

/**
 * @param {object} o
 * @param {boolean} o.isPackaged 是否打包构建
 * @param {boolean} o.paramFile 是否显式传入 --gp-storage-mode=file
 * @param {string|null} [o.requestedUserData] --gp-user-data 目录
 * @param {string} o.defaultUserData 覆盖前的正式默认 userData（比对基线）
 * @param {string} o.tmpDir 系统临时目录（隔离目录必须位于其内）
 * @param {boolean} [o.migrationComplete] D2 cutover 是否完成
 * @returns {{mode:'legacy'|'file',fileWritable:boolean,reason:string,isIsolated:boolean}}
 */
function resolveStorageSession(o) {
  const { isPackaged, paramFile, requestedUserData, defaultUserData, tmpDir, migrationComplete } = o;
  if (migrationComplete) {
    return Object.freeze({ mode: 'file', fileWritable: true, reason: 'cutover-complete', isIsolated: false });
  }
  const absReq = typeof requestedUserData === 'string' && requestedUserData && path.isAbsolute(requestedUserData)
    ? path.resolve(requestedUserData)
    : null;
  const isIsolated = !!absReq &&
    pathIsWithin(absReq, tmpDir) &&
    absReq.toLowerCase() !== path.resolve(defaultUserData).toLowerCase();
  if (paramFile && isPackaged) {
    return Object.freeze({ mode: 'legacy', fileWritable: false, reason: 'packaged-param-denied', isIsolated });
  }
  if (paramFile && !isPackaged && isIsolated) {
    return Object.freeze({ mode: 'file', fileWritable: true, reason: 'experimental-isolated', isIsolated });
  }
  if (paramFile) {
    return Object.freeze({ mode: 'legacy', fileWritable: false, reason: 'userdata-not-isolated', isIsolated });
  }
  return Object.freeze({ mode: 'legacy', fileWritable: false, reason: 'no-file-param', isIsolated });
}

module.exports = { pathIsWithin, resolveStorageSession };
