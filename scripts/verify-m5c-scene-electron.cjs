#!/usr/bin/env node
/**
 * M5C · 世界视野舱 PoC Electron 真机验收（用户开工卡 m03195 + closeout 裁决 m04527）。
 *
 * 真实纵切：用户主动进入世界舱 → 选择时间范围 → 联网预览（零网络）→ 确认启动
 *   → 主进程经官方公开接口真实读取（arXiv Atom + GitHub search，免凭据）
 *   → 规范化信号（出处+新鲜度）≤8 条 → 用户"稍后深入/这次忽略"
 *   → SceneReceipt（connector_evidence）→ 退出权限与请求收敛。
 *
 * W3 为真实 live smoke：连接器走真实 export.arxiv.org / api.github.com（Electron 主进程 net.fetch）。
 * 用法：node scripts/verify-m5c-scene-electron.cjs
 * 成功输出：VERIFY_M5C_SCENE_E2E_PASS (N assertions)
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');

// 宿主（DSH）可能注入 ELECTRON_RUN_AS_NODE=1，会让 electron.launch 直接失败——必须删掉
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const VENDOR_ROOT = process.env.GP_OPENMAIC_VENDOR_ROOT || '';
if (!VENDOR_ROOT) {
  console.error('SKIP: 这组真机验收需要 GP_OPENMAIC_VENDOR_ROOT 指向本机 OpenMAIC vendor 目录（含 packages/@openmaic/generation/dist/index.js）。');
  process.exit(0);
}

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) {
    throw new Error(`FAIL: ${name}${extra !== undefined ? ' | ' + JSON.stringify(extra) : ''}`);
  }
  pass += 1;
  console.log(`ok ${pass} - ${name}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 本沙箱的外网出口由系统代理提供（Chromium 默认读取系统代理，但代理开关可能被
// 环境改写）；显式透传，保证 live smoke 走与真实部署一致的 Chromium 网络栈。
/**
 * 代理可用性探测：TCP 能连、CONNECT 回 200 都**不等于**代理能用。
 *
 * 2026-12-04 实测（M5D 同源缺陷）：本机 `127.0.0.1:7897` 端口开着、CONNECT 也回 200，
 * 但隧道里的 TLS 握手立刻 ECONNRESET（代理转发层半死）。只探 TCP 会把它当可用代理注入
 * Electron，`net.fetch` 全部 `ERR_CONNECTION_CLOSED`，live smoke 三次重试都
 * `ERR_SCENE_NETWORK_UNREACHABLE`——而直连出口其实是好的。
 *
 * 探测必须做到「真的握完一次手」：CONNECT 到真实目标域名，隧道里完成 TLS 并读到一个
 * HTTP 响应行。任何一步失败都判不可用，回落直连。
 */
async function probeProxyUsable(host, port, targetHost = 'export.arxiv.org') {
  const http = require('http');
  const tls = require('tls');
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let req;
    try {
      req = http.request({ host, port: Number(port), method: 'CONNECT', path: targetHost + ':443', timeout: 5000 });
    } catch (_) { done(false); return; }
    req.on('connect', (res, socket) => {
      const code = Number(res && res.statusCode);
      if (!(code >= 200 && code < 300)) {
        try { socket.destroy(); } catch (_) { /* ignore */ }
        done(false);
        return;
      }
      let secured;
      try {
        secured = tls.connect({ socket, servername: targetHost }, () => {
          try {
            secured.write('HEAD / HTTP/1.1\r\nHost: ' + targetHost + '\r\nConnection: close\r\n\r\n');
          } catch (_) { /* ignore */ }
        });
      } catch (_) {
        try { socket.destroy(); } catch (__) { /* ignore */ }
        done(false);
        return;
      }
      secured.setTimeout(5000);
      let buf = '';
      secured.on('data', (chunk) => { buf += chunk.toString('latin1'); });
      secured.on('end', () => {
        done(/^HTTP\/1\.[01]\s+\d{3}/.test(buf.trim()));
        try { socket.destroy(); } catch (_) { /* ignore */ }
      });
      secured.on('timeout', () => { try { secured.destroy(); } catch (_) { /* ignore */ } done(false); });
      secured.on('error', () => { try { socket.destroy(); } catch (_) { /* ignore */ } done(false); });
    });
    req.on('timeout', () => { try { req.destroy(); } catch (_) { /* ignore */ } done(false); });
    req.on('error', () => done(false));
    req.end();
  });
}

async function detectSystemProxy() {
  try {
    const { execSync } = require('child_process');
    const base = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const enable = execSync(`reg query "${base}" /v ProxyEnable`, { encoding: 'utf8' });
    if (!/0x1/i.test(enable)) return null;
    const server = execSync(`reg query "${base}" /v ProxyServer`, { encoding: 'utf8' });
    const m = server.match(/ProxyServer\s+REG_SZ\s+(\S+)/);
    if (!m) return null;
    const hostPort = m[1].startsWith('http') ? m[1] : `http://${m[1]}`;
    // 两道门：端口能连（代理进程在）+ 隧道能握手（代理真能转发）。缺一道就直连。
    const net = require('net');
    const target = hostPort.replace(/^https?:\/\//, '');
    const [host, port] = target.split(':');
    const reachable = await new Promise((resolve) => {
      const s = net.createConnection({ host, port: Number(port || 80) });
      s.setTimeout(1500);
      s.on('connect', () => { s.destroy(); resolve(true); });
      s.on('timeout', () => { s.destroy(); resolve(false); });
      s.on('error', () => resolve(false));
    });
    if (!reachable) {
      console.log('[m5c] system proxy ' + target + ' is not reachable — running without proxy (direct egress)');
      return null;
    }
    const usable = await probeProxyUsable(host, Number(port || 80));
    if (!usable) {
      console.log('[m5c] system proxy ' + target + ' accepts TCP but cannot tunnel (TLS handshake failed) — running without proxy (direct egress)');
      return null;
    }
    return hostPort;
  } catch {
    return null;
  }
}

async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __threw: 'NO_HANDLER:' + opts.channel };
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (error) {
      return { __threw: String((error && error.message) || error) };
    }
  }, { channel, arg });
}

async function cmd(app, command, input, key) {
  const res = await invoke(app, 'gp:data:command', { command, scope: 'local', input, idempotencyKey: key });
  if (res && res.__threw) throw new Error(`${command} threw: ${res.__threw}`);
  return res;
}

async function launch(tmp, name) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const proxy = await detectSystemProxy();
  const args = [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'];
  if (proxy) args.push(`--proxy-server=${proxy}`);
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod', GP_OPENMAIC_VENDOR_ROOT: VENDOR_ROOT },
    args,
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  return { app, win, ud };
}

async function sessionOf(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}

function allObjects(s) {
  return s.objects || (s.projection && s.projection.objects) || [];
}

async function kernelState(win) {
  const s = await sessionOf(win);
  return {
    generation: s.generation,
    objectCount: allObjects(s).length,
    objectIds: allObjects(s).map((o) => o.type + ':' + o.id).sort().join('|'),
  };
}

async function openSceneTab(win) {
  // 点击侧边栏「场景」进入场景目录（M4E 建立的导航项）
  // S1 IA：场景不再是独立一级导航，改走「工作空间 → 长期场景」子项。
  await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
  await win.locator('.gp-sidebar-children [data-page="scenes"]').first().click();
  await win.locator('[data-testid="gp-scene-prototype-open"]').click().catch(() => {});
  await win.waitForSelector('#gp-scene-prototype', { timeout: 20000 });
  await win.waitForSelector('#gp-world-cabin', { timeout: 20000 });
}

async function worldPreviewViaIpc(app, timeWindow) {
  return cmd(app, 'ScenePreview', { scene_id: 'world-cabin', time_window: timeWindow }, 'm5c-preview-' + timeWindow);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm5c-e2e-'));
  let app = null;
  try {
    // ── 档案 A：主流程（真实联网 live smoke） ──
    const launched = await launch(tmp, 'm5c-main');
    app = launched.app;
    const win = launched.win;

    // M5C-1 describe 暴露世界舱事实（官方公开来源连接器 + 官方域名 + 免凭据说明）
    const desc = await cmd(app, 'SceneDescribe', {});
    ok('M5C-1 describe exposes world scene', Boolean(desc.ok && desc.world && desc.world.scene_id === 'world-cabin'
      && desc.world.engine && desc.world.engine.project_id === 'growth-partner/world-cabin-connector'
      && Array.isArray(desc.world.domains) && desc.world.domains.includes('export.arxiv.org') && desc.world.domains.includes('api.github.com')
      && desc.world.requires_credentials === false), desc.world);

    // M5C-2 W1：进入场景目录 → 世界舱出现；未进入前零联网、内核不变
    await openSceneTab(win);
    const beforeEnter = await kernelState(win);
    ok('M5C-2 world cabin mounts behind explicit entry', beforeEnter.generation >= 0);

    // M5C-3 W1：点击进入（仍不联网）→ 出现时间范围选择
    await win.click('[data-m5c="enter-scene"]');
    await win.waitForSelector('[data-m5c="time-window"]', { timeout: 10000 });
    const afterEnter = await kernelState(win);
    ok('M5C-3 entering the cabin writes nothing to kernel', afterEnter.generation === beforeEnter.generation
      && afterEnter.objectCount === beforeEnter.objectCount);

    // M5C-4 W2：选 24h → 预览出现（零网络）；commitment 稳定；7d 必变
    await win.click('[data-m5c="window-24h"]');
    await win.waitForSelector('[data-m5c="preview"]', { timeout: 10000 });
    const p24a = await worldPreviewViaIpc(app, '24h');
    const p24b = await worldPreviewViaIpc(app, '24h');
    const p7 = await worldPreviewViaIpc(app, '7d');
    ok('M5C-4 preview commitment stable per window, changes across windows',
      p24a.world.selection_commitment === p24b.world.selection_commitment
      && p24a.world.selection_commitment !== p7.world.selection_commitment
      && p24a.generation === p7.generation);
    const uiCommitment = await win.getAttribute('[data-m5c="preview"]', 'data-m5c-preview-commitment');
    ok('M5C-4b UI preview card carries the IPC commitment', uiCommitment === p24a.world.selection_commitment);

    // M5C-5 W3 live smoke：确认启动 → 真实官方接口读取 → 规范化信号 ≤8 条
    // 网络路径依赖沙箱出口代理（时通时断）：失败且错误码为网络类时重进场景重试。
    let runView = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (attempt > 1) {
        console.log(`  [m5c] retrying live smoke (attempt ${attempt}/3)`);
        await win.click('[data-m5c="exit-scene"]').catch(() => {});
        await sleep(1000);
        await win.click('[data-m5c="enter-scene"]').catch(() => {});
        await win.waitForSelector('[data-m5c="time-window"]', { timeout: 15000 });
        await win.click('[data-m5c="window-24h"]');
        await win.waitForSelector('[data-m5c="preview"]', { timeout: 10000 });
      }
      await win.click('[data-m5c="start-run"]');
      await win.waitForSelector('[data-m5c="run"]', { timeout: 10000 });
      runView = null;
      for (let i = 0; i < 60; i += 1) {
        await sleep(500);
        const runId = await win.getAttribute('[data-m5c="run"]', 'data-m5c-run-id');
        runView = await cmd(app, 'SceneStatus', { run_id: runId });
        if (runView.status !== 'running') break;
      }
      console.log(`  [m5c] live attempt ${attempt} -> ${runView.status}/${runView.error_code || '-'}`);
      if (runView.status === 'completed') break;
      if (runView.error_code && String(runView.error_code).startsWith('ERR_SCENE_NETWORK')) continue;
      break;
    }
    ok('M5C-5 live connector run completed', runView && runView.status === 'completed', { status: runView && runView.status, code: runView && runView.error_code });
    ok('M5C-5b signals bounded 1..8', runView.candidates.length >= 1 && runView.candidates.length <= 8, runView.candidates.length);
    const first = runView.candidates[0];
    const badSignal = (runView.candidates || []).find((c) => !(c.world_signal
      && /^https:\/\//.test(c.world_signal.original_source_url)
      && ['fresh', 'recent'].includes(c.world_signal.freshness_state)
      && ['arxiv', 'github'].includes(c.world_signal.provider)
      && Array.isArray(c.source_refs) && c.source_refs.length === 0));
    ok('M5C-5c every signal carries provenance and freshness', !badSignal, badSignal && {
      world_signal: badSignal.world_signal,
      source_refs: badSignal.source_refs,
      candidate_type: badSignal.candidate_type,
    });
    ok('M5C-5d statement kinds are honest', runView.candidates.every((c) => ['factual_report', 'opinion', 'analysis', 'system_inference'].includes(c.world_signal.statement_kind)));
    ok('M5C-5e engine evidence pins the audited connector', first.engine.kind === 'connector'
      && first.engine.project_id === 'growth-partner/world-cabin-connector' && first.engine.adapter_version === 'm5c-adapter-v1');

    // M5C-6 连接器证据进入运行视图
    ok('M5C-6 connector evidence visible in run view', runView.connector_evidence
      && runView.connector_evidence.provider === 'arxiv+github'
      && runView.connector_evidence.item_count >= runView.candidates.length);

    // M5C-7 W4：稍后深入一条 + 忽略一条；内核零写入
    const kernelBeforeDecide = await kernelState(win);
    // 线上真实返回条数不定（1..8）：只有 ≥2 条时才能「一条稍后深入 + 一条忽略」；
    // 单条时只做 accept，并按实际条数校验，不为了凑断言伪造第二条候选。
    const later = await cmd(app, 'SceneDecide', { run_id: runView.run_id, candidate_id: runView.candidates[0].candidate_id, decision: 'accept' });
    const hasSecond = runView.candidates.length >= 2;
    const ignore = hasSecond
      ? await cmd(app, 'SceneDecide', { run_id: runView.run_id, candidate_id: runView.candidates[1].candidate_id, decision: 'reject' })
      : null;
    ok('M5C-7 decisions recorded in-scene only', later.decisions.accepted.includes(runView.candidates[0].candidate_id)
      && (!hasSecond || ignore.decisions.rejected.includes(runView.candidates[1].candidate_id)),
    { candidateCount: runView.candidates.length });
    const kernelAfterDecide = await kernelState(win);
    ok('M5C-7b deciding writes nothing to kernel', kernelAfterDecide.generation === kernelBeforeDecide.generation
      && kernelAfterDecide.objectIds === kernelBeforeDecide.objectIds);

    // M5C-8 W6：退出 → SceneReceipt（connector_evidence、无 URL、权限收敛）→ 幂等
    const exitRes = await cmd(app, 'SceneExit', { run_id: runView.run_id });
    const receipt = exitRes.receipt;
    ok('M5C-8 receipt issued for the connector run', receipt && receipt.status === 'completed'
      && receipt.candidates_emitted === runView.candidates.length
      && receipt.tickets_issued === 1 && receipt.tickets_consumed === 1
      && receipt.temporary_permissions_revoked === true);
    ok('M5C-8b receipt carries connector evidence without leaking urls', receipt.connector_evidence
      && receipt.connector_evidence.provider === 'arxiv+github'
      && !JSON.stringify(receipt).includes('original_source_url')
      && !/https?:\/\//.test(JSON.stringify(receipt.connector_evidence)));
    const exitAgain = await cmd(app, 'SceneExit', { run_id: runView.run_id });
    ok('M5C-8c exit is idempotent', exitAgain.receipt.receipt_id === receipt.receipt_id);
    const goneRun = await cmd(app, 'SceneStatus', { run_id: runView.run_id });
    ok('M5C-8d run is unreachable after exit', goneRun.ok === false && goneRun.code === 'ERR_SCENE_RUN_UNKNOWN');

    // M5C-9 W5：预览身份漂移 fail-closed（伪造 commitment → STALE，零联网零票据）
    const forged = await cmd(app, 'SceneStart', {
      scene_id: 'world-cabin', time_window: '24h',
      expected_commitment: 'sha256:' + '0'.repeat(64), expected_generation: p24a.generation,
      expected_topic: p24a.world.topic, expected_time_window: '24h', expected_domains: p24a.world.domains,
    }, 'm5c-forged');
    ok('M5C-9 forged preview identity is rejected stale', forged.ok === false && forged.code === 'ERR_SCENE_PREVIEW_STALE');

    // M5C-10 W5：非法时间窗 fail-closed
    const badWindow = await cmd(app, 'SceneStart', {
      scene_id: 'world-cabin', time_window: '72h',
      expected_commitment: p24a.world.selection_commitment, expected_generation: p24a.generation,
      expected_topic: p24a.world.topic, expected_time_window: '72h', expected_domains: p24a.world.domains,
    }, 'm5c-badwindow');
    ok('M5C-10 unsupported time window is rejected', badWindow.ok === false && badWindow.code === 'ERR_PAYLOAD');

    // M5C-11 W5：未知场景 fail-closed
    const badScene = await cmd(app, 'SceneStart', { scene_id: 'world-monitor', time_window: '24h' }, 'm5c-badscene');
    ok('M5C-11 unknown scene is rejected', badScene.ok === false && badScene.code === 'ERR_SCENE_UNKNOWN');

    // M5C-12 W6：退出后世界舱无残留运行/信号（回执保留展示，运行卡消失）。
    // 上面 M5C-8 的退出走的是 IPC（UI 不可见）；这里补一次用户路径的退出点击
    // （controller finalizedReceipts 幂等，返回同一份回执），UI 才会切到回执卡。
    await win.click('[data-m5c="exit-scene"]');
    await win.waitForSelector('[data-m5c="receipt"]', { timeout: 10000 });
    const runCardGone = await win.evaluate(() => !document.querySelector('[data-m5c="run"]'));
    const afterExitState = await kernelState(win);
    ok('M5C-12 post-exit cabin keeps only the receipt', runCardGone && afterExitState.objectIds === kernelAfterDecide.objectIds);

    // M5C-13 W6：冷重启不恢复场景/信号；内核一致；无场景残留文件。
    // 注意：存储采用退出时落盘（惰性 flush），目录快照必须在 close 之后读取。
    const storageBefore = fs.readdirSync(path.join(launched.ud, 'growth-data')).sort().join(',');
    await app.close();
    app = null;
    const relaunched = await launch(tmp, 'm5c-main');
    app = relaunched.app;
    const win2 = relaunched.win;
    await openSceneTab(win2);
    await win2.waitForSelector('[data-m5c="enter-scene"]', { timeout: 10000 });
    const restartedState = await kernelState(win2);
    const storageAfter = fs.readdirSync(path.join(launched.ud, 'growth-data')).sort().join(',');
    const sb = storageBefore.split(',');
    const sa = storageAfter.split(',');
    const added = sa.filter((x) => !sb.includes(x));
    const removed = sb.filter((x) => !sa.includes(x));
    let residueFiles = '';
    for (const f of sa) {
      const fp = path.join(launched.ud, 'growth-data', f);
      if (fs.statSync(fp).isFile() && /world-cabin|world_signal|original_source_url/.test(fs.readFileSync(fp, 'utf8'))) {
        residueFiles += f + ' ';
      }
    }
    ok('M5C-13 cold restart leaves no scene residue', restartedState.objectIds === afterExitState.objectIds
      && !residueFiles, {
      objectsSame: restartedState.objectIds === afterExitState.objectIds,
      genBefore: afterExitState.generation, genAfter: restartedState.generation,
      added, removed, residueFiles,
    });

    // M5C-14 W7：M5B 学习室在 M5C 协议下依旧可用（互斥回归抽查：describe 仍暴露两个场景）
    const desc2 = await cmd(app, 'SceneDescribe', {});
    ok('M5C-14 both scenes exposed after contract evolution', Boolean(desc2.scene && desc2.world
      && desc2.scene.scene_id === 'learning-room' && desc2.world.scene_id === 'world-cabin'));

    console.log(`VERIFY_M5C_SCENE_E2E_PASS (${pass} assertions)`);
    process.exitCode = 0;
  } catch (error) {
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => {});
  }
})();
