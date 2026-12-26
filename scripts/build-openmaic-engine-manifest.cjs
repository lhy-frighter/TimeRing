'use strict';

/**
 * 生成 pinned OpenMAIC 运行产物清单（M5B closeout P0-2）。
 *
 * 对 vendor 目录中「Worker 实际会加载/读取」的文件逐个计算 SHA-256：
 * - packages/@openmaic/{generation,dsl,geometry} 全量（dist/prompts/package.json）；
 * - 上述包 package.json `dependencies` 的运行时依赖闭包（BFS，跳过 @openmaic/* 工作区块、
 *   .bin、@types 与 devDependencies）。
 *
 * 产物写入 electron/vendor/openmaic-engine-manifest.json（随仓库提交）。运行期由
 * electron/lib/scene/scene-worker-host.cjs 逐文件核验，任何漂移 → ERR_SCENE_ENGINE_DRIFT，
 * Worker 拒绝启动。
 *
 * 用法：node scripts/build-openmaic-engine-manifest.cjs
 * 环境变量 GP_OPENMAIC_VENDOR_ROOT 可覆盖 vendor 根目录（默认 ../openmaic-vendor/OpenMAIC）。
 */

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const bundle = require(path.join(REPO_ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const PINNED = bundle.OPENMAIC_PINNED_COMMIT_SHA;
const vendorRoot =
  process.env.GP_OPENMAIC_VENDOR_ROOT || path.resolve(REPO_ROOT, '..', 'openmaic-vendor', 'OpenMAIC');

function fail(message) {
  console.error(`[openmaic-manifest] ${message}`);
  process.exit(1);
}

if (!fs.existsSync(vendorRoot)) fail(`vendor root 不存在: ${vendorRoot}`);

// 1) vendor 必须严格停在 pinned commit 上（生成时刻验真）。
let head = '';
try {
  head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: vendorRoot, encoding: 'utf-8' }).trim();
} catch (error) {
  fail(`无法读取 vendor git HEAD：${error.message}`);
}
if (head !== PINNED) fail(`vendor HEAD ${head} != pinned ${PINNED}`);

// 2) 收集要哈希的根：三个 @openmaic 包 + 运行时依赖闭包。
const coveredDirs = [];
const seenPackages = new Set();

function walkDir(absDir, relBase) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(absDir, entry.name);
    const rel = path.join(relBase, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.bin' || entry.name === '.cache') continue;
      walkDir(abs, rel);
    } else if (entry.isFile()) {
      coveredDirs.push({ abs, rel });
    }
  }
}

function packageDir(depName) {
  const scoped = depName.startsWith('@');
  const rel = scoped
    ? path.join('node_modules', ...depName.split('/'))
    : path.join('node_modules', depName);
  const abs = path.join(vendorRoot, rel);
  return fs.existsSync(abs) ? { abs, rel } : null;
}

function collectDependencies(packageJsonPath, ownerRel) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
  } catch {
    return [];
  }
  const deps = Object.keys(pkg.dependencies || {});
  // geometry/dsl 等的运行时依赖也入闭包；devDependencies（typescript 等）不哈希。
  void ownerRel;
  return deps;
}

// 2a) 三个工作区包全量哈希。
const workspacePackages = [
  'packages/@openmaic/generation',
  'packages/@openmaic/dsl',
  'packages/@openmaic/geometry',
];
const depQueue = [];
for (const rel of workspacePackages) {
  const abs = path.join(vendorRoot, rel);
  if (!fs.existsSync(abs)) fail(`缺少工作区包: ${rel}`);
  walkDir(abs, rel);
  depQueue.push(...collectDependencies(path.join(abs, 'package.json'), rel));
}

// 2b) 运行时依赖闭包（BFS，上限 64 个包）。
while (depQueue.length > 0) {
  const dep = depQueue.shift();
  if (seenPackages.has(dep)) continue;
  seenPackages.add(dep);
  if (dep.startsWith('@openmaic/')) continue; // 工作区块已直接覆盖
  if (dep.startsWith('@types/')) continue; // 仅类型
  const found = packageDir(dep);
  if (!found) continue; // 可选依赖缺失不致命（哈希清单以实际存在为准）
  walkDir(found.abs, found.rel);
  depQueue.push(...collectDependencies(path.join(found.abs, 'package.json'), found.rel));
  if (seenPackages.size > 64) fail('依赖闭包超过 64 个包，请人工核对');
}

// 3) 逐文件 SHA-256。
coveredDirs.sort((a, b) => a.rel.localeCompare(b.rel));
const files = {};
for (const { abs, rel } of coveredDirs) {
  const digest = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  files[rel.split(path.sep).join('/')] = digest;
}

const manifest = {
  version: 1,
  project_id: 'THU-MAIC/OpenMAIC',
  commit_sha: PINNED,
  adapter_version: bundle.OPENMAIC_ADAPTER_VERSION,
  algorithm: 'sha256',
  generated_at: new Date().toISOString(),
  file_count: Object.keys(files).length,
  files,
};

const outPath = path.join(REPO_ROOT, 'electron', 'vendor', 'openmaic-engine-manifest.json');
fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
console.log(
  `[openmaic-manifest] OK files=${manifest.file_count} commit=${PINNED.slice(0, 12)} -> ${path.relative(REPO_ROOT, outPath)}`,
);
