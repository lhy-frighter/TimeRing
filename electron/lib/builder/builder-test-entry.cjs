'use strict';

/**
 * M6B-1 受信测试入口（P0-1 修复：入口层能力拆除）。
 *
 * 职责：在导入测试文件与被测代码之前，对当前测试子进程做「入口层能力拆除」：
 * - 拆掉 node:net / node:tls / node:http / node:https / node:http2 / node:dgram /
 *   node:dns 的「连接发起面」（connect/request/listen/createSocket 等）；
 * - node:test 自身的 stdio 管道依赖 net.Socket 构造器（createWritableStdioStream），
 *   因此保留 Socket 构造器，只拆 Socket.prototype.connect 与 Server.prototype.listen；
 * - 移除/替换全局 fetch / WebSocket / EventSource；
 * - 对 process.binding 设置 socket/spawn 相关 binding 黑名单，封掉深层逃逸口。
 *
 * 诚实边界：这是进程内「入口层能力拆除」，不是 OS 级断网。它的威胁模型是
 * 「被允许修改的 fixture 源码在测试导入/执行期间尝试联网」。未来真实 Agent
 * Builder 必须进入独立受限 Worker / OS 级隔离，不能把本入口当作强安全边界。
 *
 * 用法：node builder-test-entry.cjs <repo_root> <test_relative_path>
 */

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const BLOCKED_GLOBAL_NAMES = Object.freeze(['fetch', 'WebSocket', 'EventSource']);
const BLOCKED_BINDINGS = Object.freeze(['tcp_wrap', 'udp_wrap', 'tls_wrap', 'pipe_wrap', 'channel_wrap', 'spawn_sync']);

/**
 * 各内建模块要拆除的导出面。
 * - keys: null 表示拆掉模块上全部函数导出（用于 node:dns，含 Resolver 类与 promises）；
 * - 其余模块只拆「发起连接 / 创建服务端」的导出，避免误伤测试运行器自身依赖。
 */
const TEARDOWN_PLAN = Object.freeze([
  Object.freeze({ module: 'node:net', keys: Object.freeze(['connect', 'createConnection', 'Server']) }),
  Object.freeze({ module: 'node:tls', keys: Object.freeze(['connect', 'createServer', 'createSecurePair']) }),
  Object.freeze({ module: 'node:http', keys: Object.freeze(['request', 'get', 'createServer']) }),
  Object.freeze({ module: 'node:https', keys: Object.freeze(['request', 'get', 'createServer']) }),
  Object.freeze({ module: 'node:http2', keys: Object.freeze(['connect', 'createServer']) }),
  Object.freeze({ module: 'node:dgram', keys: Object.freeze(['createSocket']) }),
  Object.freeze({ module: 'node:dns', keys: null }),
]);

function throwerFor(label) {
  return function networkDisabled() {
    throw new Error(`ERR_BUILDER_NETWORK_DISABLED: ${label} is disabled by the trusted builder test entry`);
  };
}

function replaceFunction(target, key, label) {
  try {
    Object.defineProperty(target, key, {
      value: throwerFor(label),
      writable: false,
      configurable: false,
    });
    return 1;
  } catch {
    // 个别不可配置的内建属性无法替换时跳过；关键连接面属性均可替换。
    return 0;
  }
}

/** 把目标对象上的全部函数属性替换为抛错桩；嵌套一层普通对象（如 dns.promises）。 */
function neuterAllFunctions(target, label, depth = 0) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return 0;
  let patched = 0;
  for (const key of Object.getOwnPropertyNames(target)) {
    let value;
    try {
      value = target[key];
    } catch {
      continue;
    }
    if (typeof value === 'function') {
      patched += replaceFunction(target, key, `${label}.${key}`);
    } else if (depth < 1 && value && typeof value === 'object') {
      patched += neuterAllFunctions(value, `${label}.${key}`, depth + 1);
    }
  }
  return patched;
}

function neuterGlobals() {
  for (const name of BLOCKED_GLOBAL_NAMES) {
    if (!(name in globalThis)) continue;
    replaceFunction(globalThis, name, `globalThis.${name}`);
  }
  // 深层逃逸口：process.binding 可摸到 tcp_wrap 等内建 binding。
  // 只拉黑 socket/spawn 相关 binding，其余放行，避免误伤 Node 内部（如测试运行器）。
  const originalBinding = typeof process.binding === 'function' ? process.binding : null;
  if (!originalBinding) return;
  const blocked = new Set(BLOCKED_BINDINGS);
  try {
    Object.defineProperty(process, 'binding', {
      value: function binding(name) {
        if (blocked.has(name)) {
          throw new Error(`ERR_BUILDER_NETWORK_DISABLED: process.binding(${name}) is disabled by the trusted builder test entry`);
        }
        return originalBinding.call(process, name);
      },
      writable: false,
      configurable: false,
    });
  } catch {
    // ignore：保留原实现也不会让 loopback 探针通过——宿主以计数为准。
  }
}

function teardownNetwork() {
  const counts = [];
  for (const plan of TEARDOWN_PLAN) {
    let mod;
    try {
      mod = require(plan.module);
    } catch (err) {
      console.error(`builder-test-entry: failed to load ${plan.module}: ${err && err.message}`);
      process.exit(3);
    }
    const patched = plan.keys
      ? plan.keys.reduce((sum, key) => sum + replaceFunction(mod, key, `${plan.module}.${key}`), 0)
      : neuterAllFunctions(mod, plan.module);
    counts.push({ module: plan.module, patched });
  }
  // 原型面：保留 net.Socket 构造器（node:test stdio 依赖），但实例不得发起连接/监听。
  const net = require('node:net');
  counts.push({ module: 'node:net.Socket.prototype.connect', patched: replaceFunction(net.Socket.prototype, 'connect', 'node:net.Socket.prototype.connect') });
  counts.push({ module: 'node:net.Server.prototype.listen', patched: replaceFunction(net.Server.prototype, 'listen', 'node:net.Server.prototype.listen') });
  return counts;
}

function main() {
  const [repoRootArg, testRelArg] = process.argv.slice(2);
  if (!repoRootArg || !testRelArg) {
    console.error('builder-test-entry: expected <repo_root> <test_relative_path>');
    process.exit(2);
  }
  const repoRoot = path.resolve(repoRootArg);
  const testAbs = path.resolve(repoRoot, testRelArg);
  const rel = path.relative(repoRoot, testAbs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    console.error('builder-test-entry: test file must live inside the isolated repo root');
    process.exit(2);
  }

  neuterGlobals();
  const counts = teardownNetwork();
  // fail-closed：任一模块一个函数都没拆掉，就拒绝继续跑测试。
  const incomplete = counts.some((entry) => entry.patched === 0);
  if (incomplete) {
    console.error(`builder-test-entry: network teardown incomplete, refusing to run tests: ${JSON.stringify(counts)}`);
    process.exit(3);
  }

  return import(pathToFileURL(testAbs).href);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
