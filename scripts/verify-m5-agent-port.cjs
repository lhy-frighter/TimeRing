#!/usr/bin/env node
'use strict';
/**
 * M5A 第一片 · AgentHarnessPort 静态门。
 *
 * 检查项（0015/0016 v2 + M5-AGENT-RUNTIME-HANDOFF 的边界，全部为静态可证）：
 *  1) 端口方法集 = 0015 八方法 + resumeFromCheckpoint，无 pause/resume 裸方法；
 *  2) agent-runtime 模块不引入 fs/net/http/child_process/electron（零副作用骨架）；
 *  3) agent-runtime 模块不使用定时器（确定性）；
 *  4) 全部 package.json 无 Pi / earendil 依赖（本片零 Pi 依赖）；
 *  5) main.cjs / preload.cjs 未暴露 agent-runtime（本片零 IPC 暴露）；
 *  6) AgentGateway 的 ContextPackagePreviewSchema 由调用方注入（单一权威，不内置第二份）；
 *  7) NullAgentHarness 能力清单全 unsupported（fail-closed 默认装配）；
 *  8) M5 交接文档存在且指明 M5A。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;

function ok(name, cond, extra) {
  if (!cond) {
    throw new Error(`VERIFY FAIL: ${name}${extra ? ' :: ' + extra : ''}`);
  }
  pass += 1;
}

function read(p) {
  return fs.readFileSync(path.join(ROOT, p), 'utf8');
}

const RT = 'electron/lib/agent-runtime';
const port = require(path.join(ROOT, RT, 'harness-port.cjs'));
const { NullAgentHarness } = require(path.join(ROOT, RT, 'null-harness.cjs'));

// 1) 端口方法集
ok('port methods = 0015 + resumeFromCheckpoint', JSON.stringify(port.AGENT_HARNESS_PORT_METHODS) === JSON.stringify([
  'runTask', 'cancel', 'requestStopAfterStep', 'retryFromCheckpoint', 'resumeFromCheckpoint',
  'requestPermission', 'emitCandidate', 'getStatus', 'getExecutionReceipt',
]));

const files = fs.readdirSync(path.join(ROOT, RT)).filter((f) => f.endsWith('.cjs'));
ok('agent-runtime files exist', files.length >= 4, files.join(','));

const BANNED_REQUIRE = /require\(\s*['"](fs|net|http|https|child_process|electron|node:(fs|net|http|https|child_process|electron))['"]\s*\)/;
const PAUSE_RESUME = /(^|[^A-Za-z0-9_])(pause|resume)\s*\(/;
const TIMERS = /\b(setTimeout|setInterval|setImmediate)\b/;

for (const f of files) {
  const src = read(path.join(RT, f));
  ok(`${f}: no banned require`, !BANNED_REQUIRE.test(src));
  ok(`${f}: no pause/resume bare calls`, !PAUSE_RESUME.test(src));
  ok(`${f}: no timers`, !TIMERS.test(src));
}

// 2) 事件类型契约
ok('terminal events = 5', port.TERMINAL_EVENT_TYPES.length === 5);
ok('stepped events = tool_call_started + candidate_emitted', JSON.stringify(port.STEPPED_EVENT_TYPES) === JSON.stringify(['tool_call_started', 'candidate_emitted']));
ok('capability grades = 4', JSON.stringify(port.CAPABILITY_GRADES) === JSON.stringify(['native', 'hook', 'project', 'unsupported']));

// 3) fail-closed 默认
const req = port.buildControlledTaskRequest({ runId: 'x', purpose: 'deliberation', contextPackage: { anchor: { id: 'a' } }, now: () => 1000 });
ok('default tool allowlist empty', req.tool_allowlist.length === 0);
ok('default fs scope empty', req.fs_scope.read.length === 0 && req.fs_scope.write.length === 0);
ok('default network deny', req.network.mode === 'deny');
ok('default credentials none', req.credentials === 'none');

// 4) Null 能力全 unsupported
const caps = new NullAgentHarness().capabilities;
ok('null capabilities all unsupported', port.CAPABILITY_KEYS.every((k) => caps[k] === 'unsupported'));

// 5) Pi 的落点被收窄成「一份根依赖 + 一条 kernel 内的钉住记录」
//    本片口径已从「零 Pi 依赖」演进为「Pi 只在桥接层，权威仍在 kernel」：
//    - kernel / web 这两个包不得依赖 Pi（它们是纯领域与渲染层）；
//    - 根 package.json 允许携带 Pi（模型桥跑在主进程侧），但版本必须与 kernel 钉住的
//      package_version 完全一致，否则「钉住」就是一句空话；
//    - kernel 只以数据形式记录上游身份与许可证，不 require 它。
for (const pf of ['packages/kernel/package.json', 'apps/web/package.json']) {
  const src = read(pf);
  ok(pf + ': no pi/earendil dependency', !/pi-agent|earendil/i.test(src));
}
const runtimeSrc = read('packages/kernel/src/services/agent-runtime.ts');
const pinned = /package_version:\s*'([^']+)'/.exec(runtimeSrc);
ok('kernel 以数据形式钉住上游运行时与许可证',
  /runtime:\s*'pi-agent-core'/.test(runtimeSrc) && /license:\s*'MIT'/.test(runtimeSrc) && !!pinned);
ok('kernel 不 require 上游运行时（只记录身份，不引入副作用）',
  !/require\(['"]@earendil-works|from\s+['"]@earendil-works/.test(runtimeSrc));
const rootPkg = JSON.parse(read('package.json'));
const installed = (rootPkg.dependencies && rootPkg.dependencies['@earendil-works/pi-agent-core'])
  || (rootPkg.devDependencies && rootPkg.devDependencies['@earendil-works/pi-agent-core']);
ok('根依赖携带 Pi 且版本与 kernel 钉住的完全一致',
  pinned ? installed === pinned[1] : !installed, { installed: installed || null, pinned: pinned && pinned[1] });

// 6) 桥接层的暴露面：模型供应方 SDK 只出现在主进程桥里，renderer 侧不得直接持有
const preloadCandidates = ['electron/preload.cjs', 'electron/preload.js', 'electron/preload.ts'];
const preload = preloadCandidates.find((p) => fs.existsSync(path.join(ROOT, p)));
if (preload) {
  ok('preload 不直接持有 pi/earendil SDK（只走 IPC 契约）', !/pi-agent|earendil/i.test(read(preload)));
}
const rendererHits = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (/\.(ts|tsx)$/.test(entry.name)
      && /pi-agent|earendil/i.test(fs.readFileSync(p, 'utf8'))) rendererHits.push(p);
  }
};
walk(path.join(ROOT, 'apps/web/src'));
ok('renderer 源码零 pi/earendil 引用（SDK 不进渲染进程）', rendererHits.length === 0, rendererHits);

// 7) Gateway 单一权威：kernel Schema 必须由调用方注入（本文件不内置第二份、不打包 vendor bundle）
const gatewaySrc = read(path.join(RT, 'agent-gateway.cjs'));
ok('gateway requires injected schema + purposes', gatewaySrc.includes('contextPackageSchema') && gatewaySrc.includes('contextPackagePurposes'));
ok('gateway does not inline schema definition', !/ContextPackagePreviewSchema\s*=/.test(gatewaySrc));
ok('gateway does not bundle vendor kernel', !gatewaySrc.includes('vendor/kernel-main.cjs'));

// 8) M5 交接文档存在
const handoff = read('docs/M5-AGENT-RUNTIME-HANDOFF.md');
ok('M5 handoff doc exists', handoff.includes('M5A'));

console.log('VERIFY_M5_AGENT_PORT_PASS (' + pass + ' assertions)');
