'use strict';
/**
 * M6A · Pi 引擎清单生成器（收口供应链事实卡 §9-1 / §9-2；A1 closeout P0-3 扩展）。
 *
 * 产出 electron/vendor/pi-agent-engine-manifest.json：
 * - standalone Node 与 Electron 内置 Node 的真实探测版本（ELECTRON_RUN_AS_NODE=1）；
 * - pi-agent-core 子树的完整依赖树（package-lock 推导）、逐包许可证与包体字节数；
 * - runtime_files：子树内全部普通文件的逐文件 SHA-256（宿主 spawn 前验真的承诺集，
 *   覆盖 Pi 实际加载入口与其完整安装闭包；任何一字节漂移都会让 verifyEngine 报
 *   ERR_AGENT_RUNTIME_ENGINE_DRIFT 且零 spawn）；
 * - 与 kernel AGENT_RUNTIME_PINNED 的绑定信息。
 *
 * 用法：node scripts/build-pi-engine-manifest.cjs
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const VENDOR_DIR = path.join(REPO_ROOT, 'electron', 'vendor');
const OUT_PATH = path.join(VENDOR_DIR, 'pi-agent-engine-manifest.json');
const KERNEL = require(path.join(REPO_ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const { resolveNodeExecutablePath, probeNodeRuntime } = require(path.join(REPO_ROOT, 'electron', 'lib', 'agent', 'pi-worker-host.cjs'));

const PINNED = KERNEL.AGENT_RUNTIME_PINNED;

function spawnCapture(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd || REPO_ROOT, env: opts.env || process.env, windowsHide: true, shell: opts.shell === true });
    } catch (err) {
      resolve({ ok: false, error: err.message, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, opts.timeoutMs || 60_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message, stdout, stderr });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

function dirSizeBytes(dir) {
  let total = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch (_err) {
      continue;
    }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(p);
      } else if (e.isFile()) {
        files += 1;
        try {
          total += fs.statSync(p).size;
        } catch (_err) {
          // 忽略瞬时不可读文件。
        }
      }
    }
  }
  return { bytes: total, files };
}

/**
 * P0-3：对子树内每个包的目录做逐文件 SHA-256，形成宿主验真承诺集。
 * 跳过符号链接（.bin 等），其余普通文件全部纳入；路径为仓库根相对 POSIX 形式。
 */
function collectRuntimeFiles(packages) {
  const files = [];
  for (const pkg of packages) {
    const pkgRoot = path.join(REPO_ROOT, pkg.lock_key);
    const stack = [pkgRoot];
    while (stack.length) {
      const cur = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch (_err) {
        continue;
      }
      for (const e of entries) {
        const abs = path.join(cur, e.name);
        if (e.isDirectory()) {
          stack.push(abs);
        } else if (e.isFile()) {
          try {
            const buf = fs.readFileSync(abs);
            const rel = path.relative(REPO_ROOT, abs).split(path.sep).join('/');
            files.push({ path: rel, sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length });
          } catch (_err) {
            throw new Error(`runtime_files: unable to read ${abs}`);
          }
        }
      }
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

async function npmSubtree() {
  // 从 package-lock.json 推导 pi 子树（确定性，规避 npm ls 在 workspaces 根的输出形态）。
  const lockPath = path.join(REPO_ROOT, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const packagesIndex = lock.packages || {};
  const findEntry = (name, version) => {
    const direct = packagesIndex[`node_modules/${name}`];
    if (direct && (!version || direct.version === version)) return { key: `node_modules/${name}`, entry: direct };
    for (const [key, entry] of Object.entries(packagesIndex)) {
      if (key.endsWith(`/node_modules/${name}`) && (!version || entry.version === version)) return { key, entry };
    }
    return null;
  };
  const rootEntry = findEntry(PINNED.package_name);
  if (!rootEntry) throw new Error(`${PINNED.package_name} not found in package-lock.json`);

  const packages = [];
  const seen = new Set();
  const visit = (name, version) => {
    const found = findEntry(name, version) || findEntry(name);
    if (!found || seen.has(found.key)) return;
    seen.add(found.key);
    const { key, entry } = found;
    const pkg = {
      name,
      version: entry.version || null,
      resolved: entry.resolved || null,
      lock_key: key,
      license: entry.license || null,
      bytes: null,
      files: null,
    };
    const absPath = path.join(REPO_ROOT, key);
    if (fs.existsSync(path.join(absPath, 'package.json'))) {
      if (!pkg.license) {
        try {
          const pj = JSON.parse(fs.readFileSync(path.join(absPath, 'package.json'), 'utf8'));
          pkg.license = pj.license || pj.licenses || null;
        } catch (_err) {
          // 保留 lock 侧 license。
        }
      }
      const size = dirSizeBytes(absPath);
      pkg.bytes = size.bytes;
      pkg.files = size.files;
    }
    packages.push(pkg);
    for (const [depName, depSpec] of Object.entries(entry.dependencies || {})) {
      visit(depName, depSpec);
    }
  };
  visit(PINNED.package_name);
  return { root: { name: lock.name, version: lock.version }, packages };
}

/**
 * 把探针用到的可执行文件路径换成**仓库相对路径**（POSIX 风格）。
 * 为什么：这份清单会入库。写入 `C:\\Program Files\\nodejs\\node.exe` 或
 * `D:\\<本机仓库>\\node_modules\\...` 等于把某个人的机器布局刻进产物；对公开仓库
 * 是隐私泄漏，对 CI 也是无意义的抖动。系统级路径（在仓库外）返回 null，
 * 只保留 probe_version 与 meets_min 这类与机器无关的事实。
 */
function repoRelativeOrNull(absPath) {
  if (!absPath) return null;
  const rel = path.relative(REPO_ROOT, absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

async function electronNodeProbe() {
  let electronPath = null;
  try {
    const electronMod = require('electron');
    if (typeof electronMod === 'string') electronPath = electronMod;
  } catch (_err) {
    // 在 Electron 进程内 require('electron') 返回对象；回退到 dist 路径。
  }
  if (!electronPath) {
    electronPath = path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  }
  if (!fs.existsSync(electronPath)) {
    return { path: repoRelativeOrNull(electronPath), version: null, error: 'electron binary not found' };
  }
  const res = await spawnCapture(electronPath, ['-p', 'process.version'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    timeoutMs: 30_000,
  });
  const version = res.stdout.trim().split('\n')[0] || null;
  return { path: repoRelativeOrNull(electronPath), version, error: res.ok ? null : (res.stderr || res.error || 'probe failed') };
}

async function main() {
  console.log(`[pi-manifest] pinned ${PINNED.package_name}@${PINNED.package_version} commit=${PINNED.commit_sha.slice(0, 12)}`);
  const nodePath = resolveNodeExecutablePath();
  const nodeProbe = await probeNodeRuntime(nodePath);
  console.log(`[pi-manifest] standalone node: ${nodePath} -> ${nodeProbe.version || 'probe failed'}`);
  const electronProbe = await electronNodeProbe();
  console.log(`[pi-manifest] electron-as-node: ${electronProbe.version || 'probe failed'} (${electronProbe.error || 'ok'})`);
  const { packages } = await npmSubtree();
  const totalBytes = packages.reduce((acc, p) => acc + (p.bytes || 0), 0);
  const totalFiles = packages.reduce((acc, p) => acc + (p.files || 0), 0);
  console.log(`[pi-manifest] dependency subtree: ${packages.length} packages, ${(totalBytes / 1024 / 1024).toFixed(1)} MB, ${totalFiles} files`);
  const runtimeFiles = collectRuntimeFiles(packages);
  const runtimeBytes = runtimeFiles.reduce((acc, f) => acc + (f.bytes || 0), 0);
  console.log(`[pi-manifest] runtime_files: ${runtimeFiles.length} files, ${(runtimeBytes / 1024 / 1024).toFixed(1)} MB hashed`);

  const manifest = {
    version: 2,
    generated_at: new Date().toISOString(),
    pinned: PINNED,
    node_min: PINNED.node_min,
    standalone_node: {
      // 仓库相对或 null（系统 node 在仓库外）；绝不写本机绝对路径。
      path: repoRelativeOrNull(nodePath),
      version: nodeProbe.version || null,
      meets_min: !!nodeProbe.ok,
    },
    electron_node: electronProbe,
    dependency_subtree: packages,
    runtime_files: runtimeFiles,
    totals: { packages: packages.length, bytes: totalBytes, files: totalFiles, runtime_files: runtimeFiles.length, runtime_bytes: runtimeBytes },
  };
  fs.mkdirSync(VENDOR_DIR, { recursive: true });
  fs.writeFileSync(OUT_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`[pi-manifest] written ${OUT_PATH}`);
}

main().catch((err) => {
  console.error(`[pi-manifest] failed: ${err.stack || err}`);
  process.exit(1);
});
