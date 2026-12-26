#!/usr/bin/env node
'use strict';

/**
 * TimeRing MCP · Tailscale Serve 映射归属回归（不碰真实网络配置）。
 *
 * 用一个假 tailscale CLI（临时目录里的 .cmd 包装）模拟真实 Serve 状态，
 * 验证 scripts/mcp-serve-tailscale.ps1 的四个动作：
 *   - 其他服务（/ → 其他端口）的映射不被 enable / stop 触碰；
 *   - 只管理 /timering 且目标是回环 http 的映射；
 *   - verify 在映射端口/路径/HTTPS 地址不一致时停止，绝不发送认证请求；
 *   - /timering 被非回环目标占用时 enable/stop/verify 都拒绝改动。
 *
 * 假 CLI 的状态放在 STATE_FILE，动作记在 CALLS_FILE，认证探针调用记在 PROBE_FILE。
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'mcp-serve-tailscale.ps1');

let passed = 0;
function ok(name, cond, extra) {
  if (cond) { passed += 1; console.log('[PASS] ' + name + (extra ? ' :: ' + extra : '')); }
  else { throw new Error('[FAIL] ' + name + (extra ? ' :: ' + extra : '')); }
}

/** 把一次假 CLI 调用写进 calls 日志，方便断言「没有发生某动作」。 */
function makeFakeCli(dir) {
  const cli = path.join(dir, 'fake-tailscale.cmd');
  const script = path.join(dir, 'fake-tailscale.cjs');
  fs.writeFileSync(script, `
'use strict';
const fs = require('fs');
const stateFile = process.env.FAKE_TS_STATE;
const callsFile = process.env.FAKE_TS_CALLS;
const args = process.argv.slice(2);
fs.appendFileSync(callsFile, JSON.stringify(args) + '\\n');
function readState() { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } }
function writeState(s) { fs.writeFileSync(stateFile, JSON.stringify(s, null, 2)); }
const state = readState();
if (args[0] === 'status') {
  process.stdout.write(JSON.stringify({
    Self: { HostName: 'fake-node', DNSName: 'fake-node.tailnet.ts.net.', Online: state.online !== false },
    CurrentTailnet: { MagicDNSSuffix: 'tailnet.ts.net' },
  }));
  process.exit(0);
}
if (args[0] === 'serve' && args[1] === 'status') {
  process.stdout.write(JSON.stringify(state.serve || {}));
  process.exit(0);
}
if (args[0] === 'serve') {
  const port = (args.find((a) => a.startsWith('--https=')) || '--https=443').split('=')[1];
  const setPath = (args.find((a) => a.startsWith('--set-path=')) || '--set-path=/').split('=').slice(1).join('=');
  const tail = args[args.length - 1];
  const serve = state.serve || {};
  const hostKey = (state.host || 'fake-node.tailnet.ts.net') + ':' + port;
  serve.Web = serve.Web || {};
  serve.Web[hostKey] = serve.Web[hostKey] || { Handlers: {} };
  if (tail === 'off') {
    delete serve.Web[hostKey].Handlers[setPath];
  } else {
    serve.Web[hostKey].Handlers[setPath] = { Proxy: tail };
  }
  state.serve = serve;
  writeState(state);
  process.exit(0);
}
process.exit(1);
`, 'utf8');
  fs.writeFileSync(cli, `@echo off\r\nnode "${script}" %*\r\n`, 'utf8');
  return { cli, stateFile: path.join(dir, 'state.json'), callsFile: path.join(dir, 'calls.jsonl') };
}

function writeState(stateFile, serve, extra) {
  fs.writeFileSync(stateFile, JSON.stringify(Object.assign({ serve }, extra || {}), null, 2), 'utf8');
}

function readCalls(callsFile) {
  if (!fs.existsSync(callsFile)) return [];
  return fs.readFileSync(callsFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

/** 用假 CLI 跑脚本；verify 时让探针指向本地监听（通过假的 mcp-client-probe 无法替换，所以直接看监听是否被连接）。 */
function runScript(cli, env, action, port, extraArgs) {
  const args = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
    '-Action', action, '-Port', String(port), '-CliPath', cli,
  ].concat(extraArgs || []);
  const r = spawnSync('powershell', args, {
    cwd: ROOT,
    env: Object.assign({}, process.env, env),
    encoding: 'utf8',
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ts-'));
  console.log('TMP=' + tmp);
  const { cli, stateFile, callsFile } = makeFakeCli(tmp);
  const env = { FAKE_TS_STATE: stateFile, FAKE_TS_CALLS: callsFile };

  // ── 场景 1：已有其他服务映射 / → http://127.0.0.1:3000；enable 只加 /timering ──
  writeState(stateFile, {
    Web: {
      'fake-node.tailnet.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } },
      },
    },
  });
  let r = runScript(cli, env, 'enable', 8787);
  ok('TS1 enable 成功', r.code === 0, `exit=${r.code} ${r.out.trim().split('\n').slice(-2).join(' | ')}`);
  let serve = JSON.parse(fs.readFileSync(stateFile, 'utf8')).serve;
  let handlers = serve.Web['fake-node.tailnet.ts.net:443'].Handlers;
  ok('TS2 其他服务的 / 映射保持原样', handlers['/'] && handlers['/'].Proxy === 'http://127.0.0.1:3000', JSON.stringify(handlers['/']));
  ok('TS3 新建了 /timering → 回环 8787', handlers['/timering'] && handlers['/timering'].Proxy === 'http://127.0.0.1:8787', JSON.stringify(handlers['/timering']));

  // ── 场景 2：stop 只撤 /timering，不碰其他服务 ──
  r = runScript(cli, env, 'stop', 8787);
  ok('TS4 stop 成功', r.code === 0, `exit=${r.code}`);
  handlers = JSON.parse(fs.readFileSync(stateFile, 'utf8')).serve.Web['fake-node.tailnet.ts.net:443'].Handlers;
  ok('TS5 stop 后 /timering 消失', !handlers['/timering'], JSON.stringify(Object.keys(handlers)));
  ok('TS6 stop 后其他服务的 / 仍在', handlers['/'] && handlers['/'].Proxy === 'http://127.0.0.1:3000', JSON.stringify(handlers['/']));

  // ── 场景 3：/timering 被非回环目标占用（别人也用了 /timering）→ enable/stop/verify 都拒绝 ──
  writeState(stateFile, {
    Web: {
      'fake-node.tailnet.ts.net:443': {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:3000' },
          '/timering': { Proxy: 'http://127.0.0.1:4000' },
        },
      },
    },
  });
  r = runScript(cli, env, 'enable', 8787);
  ok('TS7 /timering 已被别的回环端口占用时 enable 仍更新（只动自己的挂载点）', r.code === 0, `exit=${r.code}`);
  handlers = JSON.parse(fs.readFileSync(stateFile, 'utf8')).serve.Web['fake-node.tailnet.ts.net:443'].Handlers;
  ok('TS8 更新后 /timering 指向新端口 8787', handlers['/timering'] && handlers['/timering'].Proxy === 'http://127.0.0.1:8787', JSON.stringify(handlers['/timering']));

  // /timering 指向非回环 http（例如另一台机器）→ 无法确认归属，停止
  writeState(stateFile, {
    Web: {
      'fake-node.tailnet.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' }, '/timering': { Proxy: 'http://192.168.1.50:8787' } },
      },
    },
  });
  const before = fs.readFileSync(stateFile, 'utf8');
  r = runScript(cli, env, 'enable', 8787);
  ok('TS9 /timering 指向非回环目标时 enable 拒绝（exit 4）', r.code === 4 && /无法确认属于 TimeRing|不是本机回环/.test(r.out), `exit=${r.code}`);
  ok('TS10 拒绝时状态文件未被改动', fs.readFileSync(stateFile, 'utf8') === before, '');
  r = runScript(cli, env, 'stop', 8787);
  ok('TS11 /timering 指向非回环目标时 stop 拒绝（exit 6）', r.code === 6 && fs.readFileSync(stateFile, 'utf8') === before, `exit=${r.code}`);

  // ── 场景 4：verify 映射目标不一致 → 停止且不发认证请求 ──
  writeState(stateFile, {
    Web: {
      'fake-node.tailnet.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' }, '/timering': { Proxy: 'http://127.0.0.1:4000' } },
      },
    },
  });
  const verifyEnv = Object.assign({}, env, { TIMERING_MCP_TOKEN: '0'.repeat(64) });
  r = runScript(cli, verifyEnv, 'verify', 8787);
  ok('TS12 verify 在目标端口不一致时停止（exit 6）', r.code === 6 && /不一致/.test(r.out), `exit=${r.code} ${r.out.trim().split('\n').pop()}`);
  ok('TS13 verify 停止时没有进入探针阶段（不发认证请求）', !/用 MCP 协议客户端打/.test(r.out), r.out.trim().split('\n').slice(-2).join(' | '));

  // 路径不对（/other 指向本机）→ 不算我们的映射，verify 拒绝
  writeState(stateFile, {
    Web: {
      'fake-node.tailnet.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' }, '/other': { Proxy: 'http://127.0.0.1:8787' } },
      },
    },
  });
  r = runScript(cli, verifyEnv, 'verify', 8787);
  ok('TS14 verify 在没有 /timering 映射时停止（exit 6）', r.code === 6, `exit=${r.code}`);
  ok('TS15 路径不符时也没有进入探针阶段', !/用 MCP 协议客户端打/.test(r.out), r.out.trim().split('\n').pop());

  // 端口一致（/timering → 回环 8787）→ verify 才进入探针阶段；假的 ts.net 域名连不上，探针必然失败（exit 8）
  writeState(stateFile, {
    Web: {
      'fake-node.tailnet.ts.net:443': {
        Handlers: { '/timering': { Proxy: 'http://127.0.0.1:8787' } },
      },
    },
  });
  r = runScript(cli, verifyEnv, 'verify', 8787);
  ok('TS16 verify 映射一致后才进入探针阶段（连接假域名失败 exit 8）', r.code === 8 && /用 MCP 协议客户端打 https:\/\/fake-node\.tailnet\.ts\.net\/timering\/mcp/.test(r.out), `exit=${r.code}`);

  // ── 场景 5：check 在映射一致时给出 /timering/mcp 地址 ──
  writeState(stateFile, {
    Web: {
      'fake-node.tailnet.ts.net:443': {
        Handlers: { '/timering': { Proxy: 'http://127.0.0.1:8787' } },
      },
    },
  });
  r = runScript(cli, env, 'check', 8787);
  ok('TS17 check 一致时给出 https://<host>/timering/mcp', r.code === 0 && /timering\/mcp/.test(r.out), r.out.trim().split('\n').slice(-2).join(' | '));

  // 调用日志里不该出现「不带 --set-path 的 off」（那会清掉别人的映射）
  const calls = readCalls(callsFile).filter((c) => c[0] === 'serve' && c[1] !== 'status');
  const broadOff = calls.some((c) => c.includes('off') && !c.some((a) => a.startsWith('--set-path=')));
  ok('TS18 全程没有不带 --set-path 的 off（不会清掉别人的映射）', !broadOff, JSON.stringify(calls.filter((c) => c.includes('off'))));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`VERIFY_MCP_TAILSCALE_PASS (${passed} assertions)`);
}

main().catch((err) => {
  console.log('VERIFY_MCP_TAILSCALE_FAIL');
  console.log(err && err.stack);
  process.exitCode = 1;
});
