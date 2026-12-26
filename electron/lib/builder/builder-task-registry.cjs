'use strict';

/**
 * M6B-1 宿主权威任务注册表（P0-2 修复）。
 *
 * 作业传入的 allowed_paths 不再被信任：必须与注册表逐项全等。测试文件、测试入口、
 * 配置文件是宿主冻结资产，永远不得成为 patch 目标；测试前后都会核验其 SHA-256。
 *
 * 注册表是宿主侧代码，Builder 端口拿不到它；fixture 副本被破坏时以这里的 SHA 为准。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TEST_ENTRY_NAME = 'builder-test-entry.cjs';
const TEST_ENTRY_PATH = path.join(__dirname, TEST_ENTRY_NAME);

function sha256OfFile(absPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

function controllerError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

/**
 * 静态注册表：任务 → fixture / 可改路径 / 测试计划 / 冻结资产。
 * 本片只有一个预登记任务；新增任务必须在这里显式登记。
 */
const TASK_REGISTRY = Object.freeze({
  fix_normalize_whitespace: Object.freeze({
    task_id: 'fix_normalize_whitespace',
    fixture_id: 'm6b-normalizer',
    /** 精确可改路径：作业 allowed_paths 必须与它逐项全等（多、少、改序不算全等由调用方约定为集合全等）。 */
    mutable_paths: Object.freeze(['src/normalize.mjs']),
    /** 冻结资产：测试文件/测试入口/配置文件不得成为 patch 目标。 */
    forbidden_paths: Object.freeze(['test/normalize.test.mjs', 'package.json']),
    test_plan_id: 'node_test_normalizer_v1',
    test_file: 'test/normalize.test.mjs',
    test_entry: TEST_ENTRY_PATH,
  }),
});

/**
 * 解析注册表：为每个任务计算测试文件与测试入口的 SHA-256。
 * fixturesRoot 允许测试注入临时 fixture 目录；生产路径使用仓库内 fixtures/。
 */
function resolveTaskRegistry(fixturesRoot) {
  const resolved = {};
  for (const [taskId, entry] of Object.entries(TASK_REGISTRY)) {
    const testFileAbs = path.join(fixturesRoot, entry.fixture_id, ...entry.test_file.split('/'));
    resolved[taskId] = Object.freeze({
      ...entry,
      test_file_sha256: sha256OfFile(testFileAbs),
      test_entry_sha256: sha256OfFile(entry.test_entry),
    });
  }
  return resolved;
}

/** 作业与注册表逐项比对：fixture / task / test plan / allowed_paths 全等。 */
function assertJobMatchesRegistry(job, registry) {
  const reg = registry[job.task_id];
  if (!reg) {
    throw controllerError('ERR_BUILDER_JOB_INVALID', `task not registered: ${job.task_id}`);
  }
  if (job.fixture_id !== reg.fixture_id) {
    throw controllerError('ERR_BUILDER_JOB_INVALID', `fixture mismatch for task ${job.task_id}`);
  }
  if (job.test_plan_id !== reg.test_plan_id) {
    throw controllerError('ERR_BUILDER_JOB_INVALID', `test plan mismatch for task ${job.task_id}`);
  }
  const requested = [...job.allowed_paths].sort();
  const registered = [...reg.mutable_paths].sort();
  if (requested.length !== registered.length || requested.some((p, i) => p !== registered[i])) {
    throw controllerError('ERR_BUILDER_JOB_INVALID', 'allowed_paths must exactly match the registered mutable paths');
  }
  for (const allowed of job.allowed_paths) {
    if (reg.forbidden_paths.includes(allowed)) {
      throw controllerError('ERR_BUILDER_JOB_INVALID', `path is a frozen host asset: ${allowed}`);
    }
  }
  return reg;
}

/** 测试前后核验：隔离副本里的测试文件与宿主测试入口都不得被改动。 */
function verifyTestAssetShas({ repoRoot, reg }) {
  const testFileAbs = path.join(repoRoot, ...reg.test_file.split('/'));
  const actualTestSha = sha256OfFile(testFileAbs);
  if (actualTestSha !== reg.test_file_sha256) {
    throw controllerError('ERR_BUILDER_TEST_ASSET_TAMPERED', `test file sha mismatch: ${reg.test_file}`);
  }
  const actualEntrySha = sha256OfFile(reg.test_entry);
  if (actualEntrySha !== reg.test_entry_sha256) {
    throw controllerError('ERR_BUILDER_TEST_ASSET_TAMPERED', 'test entry sha mismatch');
  }
}

module.exports = {
  TASK_REGISTRY,
  TEST_ENTRY_PATH,
  resolveTaskRegistry,
  assertJobMatchesRegistry,
  verifyTestAssetShas,
};
