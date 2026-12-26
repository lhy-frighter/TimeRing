'use strict';

/**
 * M5B 场景控制器惰性单例（主进程模块级缓存）。
 * 首次使用时装配：vendor kernel bundle + Scene Broker + 独立 Worker 宿主。
 */

let cached = null;

// 退出宽限计时器（controller 静态门禁 setTimeout，计时器一律在装配层注入）。
const workerExitDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getSceneController(getDataStorage) {
  if (cached) return cached;
  const bundle = require('../../vendor/kernel-main.cjs');
  const { createSceneController } = require('./scene-controller.cjs');
  const { runSceneWorker } = require('./scene-worker-host.cjs');
  cached = createSceneController({
    bundle,
    getDataStorage,
    runWorker: runSceneWorker,
    vendorRoot: process.env.GP_OPENMAIC_VENDOR_ROOT || '',
    now: () => new Date(),
    ttlMs: 300000,
    delayFn: workerExitDelay,
  });
  return cached;
}

function resetSceneControllerForTests() {
  cached = null;
}

module.exports = { getSceneController, resetSceneControllerForTests };
