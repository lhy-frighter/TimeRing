'use strict';
/**
 * M5D 跨场景纵贯真机验收（D1-D11 + 确定性攻击矩阵）。
 *
 * 纵贯链（单窗口、单应用，与产品一致）：
 * 世界舱真实公开信号 → 用户选择 → 一次性 handoff 票据 →
 * OpenMAIC 学习拆解（固定版本 Worker + 本地确定性模型双）→ 行动候选 →
 * 临时行动草稿 → ConfirmSceneActionDraft 原子晋升（citation document + Action）→
 * 现实行动完成 → Reflection → 冷重启/导出导入/擦除语义。
 *
 * 注意：本环境并行 electron.launch 会复用同一主进程（实测 pid 相同、第二实例无命令处理器），
 * 因此全程使用单个应用顺序推进；冷重启/导入用「先 close 再 launch」的既有模式。
 *
 * live smoke 与确定性攻击矩阵分列输出；外网仅尝试一次，不自动重试外部故障。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron: electron } = require('playwright');

delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m5d-e2e-'));
const CH_CMD = 'gp:data:command';
let pass = 0;

function ok(name, cond, extra) {
  pass += 1;
  if (!cond) {
    throw new Error(`[M5D] ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''}`);
  }
}

/**
 * 系统代理可用性探测：TCP 能连、CONNECT 返回 200 都**不等于**代理能用。
 *
 * 2026-12-04 实测到的真实缺口：本机 `127.0.0.1:7897` 端口开着、CONNECT 也回 200，
 * 但经它隧道出去的 TLS 握手立刻 ECONNRESET（代理进程半死，转发层坏了）。只探 TCP
 * 或只探 CONNECT 都会把这个坏代理注入 Electron，`net.fetch` 全部
 * `ERR_CONNECTION_CLOSED`，M5D 的 world live run 三次重试都
 * `ERR_SCENE_NETWORK_UNREACHABLE`——而直连出口其实是好的。
 *
 * 所以探测必须做到「真的握完一次手」：CONNECT 到真实目标域名，再在隧道里完成 TLS
 * 并读到一个 HTTP 响应行。任何一步失败都判不可用，回落到直连。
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
    const out = execSync('reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer', { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const m = out.match(/ProxyServer\s+REG_SZ\s+(\S+)/);
    if (!m) return null;
    // 两道门：端口能连（代理进程在）+ CONNECT 能穿（代理真能转发）。缺一道就直连。
    const hostPort = m[1].split('=').pop();
    const [host, port] = hostPort.split(':');
    const net = require('net');
    let reachable = false;
    try {
      const s = net.createConnection({ host, port: Number(port) });
      s.setTimeout(1500);
      reachable = await new Promise((resolve) => {
        s.on('connect', () => { s.destroy(); resolve(true); });
        s.on('timeout', () => { s.destroy(); resolve(false); });
        s.on('error', () => resolve(false));
      });
    } catch (_) { reachable = false; }
    if (!reachable) {
      console.log('[m5d] system proxy ' + hostPort + ' is not reachable — running without proxy (direct egress)');
      return null;
    }
    const usable = await probeProxyUsable(host, port);
    if (!usable) {
      console.log('[m5d] system proxy ' + hostPort + ' accepts TCP but cannot tunnel (CONNECT failed) — running without proxy (direct egress)');
      return null;
    }
    return hostPort;
  } catch (_) { /* ignore */ }
  return null;
}

async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    if (opts.channel === 'gp:data:command') {
      const handler = ipcMain._invokeHandlers.get('gp:data:command');
      if (!handler) return { __threw: 'no handler gp:data:command' };
      try {
        return await handler({ sender: wc }, { command: opts.arg.command, scope: 'local', input: opts.arg.input, idempotencyKey: opts.arg.idempotencyKey, baseGeneration: opts.arg.baseGeneration });
      } catch (e) {
        return { __threw: String(e && e.message || e) };
      }
    }
    if (String(opts.channel).endsWith('export-markdown') || String(opts.channel).endsWith('import-preview') || String(opts.channel).endsWith('import-markdown-preview')) {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [opts.filePath] });
    }
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __threw: 'no handler ' + opts.channel };
    try {
      return await handler({ sender: wc }, opts.arg, opts.filePath, opts.canceled);
    } catch (e) {
      return { __threw: String(e && e.message || e) };
    }
  }, { channel, arg, filePath, canceled });
}

async function cmd(app, command, input, key, baseGeneration) {
  const res = await invoke(app, CH_CMD, { command, input, idempotencyKey: key || (command + ':' + Math.random().toString(36).slice(2)), baseGeneration });
  if (res && res.__threw) throw new Error(command + ' threw: ' + res.__threw);
  return res;
}

/** 以伪造 sender id 直调 gp:data:command（跨窗口归属/掩蔽测试专用）。 */
async function cmdAs(app, senderId, command, input, key, baseGeneration) {
  const res = await app.evaluate(async ({ ipcMain }, opts) => {
    const handler = ipcMain._invokeHandlers.get('gp:data:command');
    if (!handler) return { __threw: 'no handler gp:data:command' };
    try {
      return await handler({ sender: { id: opts.senderId } }, { command: opts.command, scope: 'local', input: opts.input, idempotencyKey: opts.key, baseGeneration: opts.baseGeneration });
    } catch (e) {
      return { __threw: String(e && e.message || e) };
    }
  }, { senderId, command, input, key, baseGeneration });
  if (res && res.__threw) throw new Error(command + ' threw: ' + res.__threw);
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
    env: { ...process.env, ELECTRON_MODE: 'prod', GP_OPENMAIC_VENDOR_ROOT: path.join('D:', 'vibe coding', 'openmaic-vendor', 'OpenMAIC') },
    args,
  });
  // 诊断管道：把主进程 erasure 相关日志泵到本进程 stdout（错误码诊断用，不影响断言）。
  try {
    const proc = app.process();
    const pump = (stream, tag) => {
      if (!stream) return;
      stream.setEncoding('utf8');
      let buf = '';
      stream.on('data', (d) => {
        buf += d;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (line.includes('[erasure]') || line.includes('Error') || line.includes('ERR_')) {
            console.log(tag + ' ' + line.trim().slice(0, 300));
          }
        }
      });
    };
    pump(proc.stdout, '[main-out]');
    pump(proc.stderr, '[main-err]');
  } catch { /* 诊断管道失败不影响主流程 */ }
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  return { app, win, ud };
}

async function kernelState(win) {
  const s = await win.evaluate(async () => {
    // gpData.session() 返回 Promise；evaluate 内必须 await，否则读到的是 Promise 自身。
    const session = await window.electronAPI.gpData.session();
    const objects = (session && session.objects) || (session && session.projection && session.projection.objects) || [];
    return { generation: session && session.generation, objectCount: objects.length, objectIds: objects.map((o) => o.id).sort() };
  });
  return s;
}

async function openSceneTab(win) {
  // S1 IA：场景不再是独立一级导航，改走「工作空间 → 长期场景」子项。
  await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
  await win.locator('.gp-sidebar-children [data-page="scenes"]').first().click();
  await win.locator('[data-testid="gp-scene-prototype-open"]').click().catch(() => {});
  await win.waitForSelector('#gp-scene-prototype, #gp-world-cabin', { timeout: 15000 });
}

async function waitErasureCompleted(app, requestId) {
  let lastStatus = 'unknown';
  for (let i = 0; i < 120; i += 1) {
    const reg = await invoke(app, 'gp:data:erasure-requests', {});
    const list = (reg && reg.objects) || (reg && reg.requests) || [];
    const hit = list.find((x) => x.id === requestId);
    if (hit && hit.request_status === 'completed') return hit;
    if (hit && (hit.request_status === 'failed' || hit.execution_state === 'recovery_required')) {
      throw new Error('erasure failed: ' + JSON.stringify({ request_status: hit.request_status, execution_state: hit.execution_state, note: hit.execution_note }));
    }
    lastStatus = hit ? hit.request_status + '/' + (hit.execution_state || '') : 'missing';
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('erasure not completed: ' + requestId + ' last=' + lastStatus);
}

async function eraseSingle(app, subjectRef, targetKinds) {
  // 请求对象要从 RequestErasure 命令响应里取（kernel 对象带 type）；
  // gp:data:erasure-requests 返回的是脱敏视图（无 type 字段），只用于状态轮询。
  const reg = await cmd(app, 'RequestErasure', {
    subject_ref: subjectRef, scope_kind: 'single_object', target_kinds: targetKinds, hard_delete: false,
  });
  const reqObj = ((reg && reg.objects) || (reg && reg.object ? [reg.object] : [])).find((x) => x && x.type === 'erasure_request');
  ok('erasure request registered (' + subjectRef.split(':')[0] + ')', Boolean(reqObj && reqObj.id));
  const prev = await invoke(app, 'gp:data:erasure-preview', { requestId: reqObj.id });
  if (!prev || prev.ok === false) throw new Error('erasure-preview failed: ' + JSON.stringify(prev).slice(0, 300));
  const exec = await invoke(app, 'gp:data:execute-erasure', { requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed' });
  if (!exec || exec.ok === false) throw new Error('execute-erasure failed: ' + JSON.stringify(exec).slice(0, 300));
  await waitErasureCompleted(app, reqObj.id);
  return reqObj;
}

function storageFileMap(ud) {
  const dir = path.join(ud, 'growth-data');
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (d, prefix) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(p, rel);
      else out[rel] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir, '');
  return out;
}

/**
 * 把 profile 激活到 triple_authoritative（M4 同款入口）。
 * 擦除执行管线要求 triple 权威库：file 模式下登记的擦除请求 execution_availability
 * 不是 ready，execute-erasure 会报 ERR_ERASURE_NOT_READY。激活后冷重启即 ready。
 */
async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-m5d-' + activationId.slice(0, 8));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'm5d-activation-' + activationId.slice(0, 8) + '.json');
  if (fs.existsSync(resultFile)) fs.rmSync(resultFile);
  const entry = path.join(ROOT, 'scripts', 'e2e-activation-entry.cjs');
  const app2 = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [entry, `--gp-user-data=${ud}`,
      `--growth-dir=${growthDir}`, `--staging-dir=${stagingDir}`,
      `--activation-id=${activationId}`, `--result-file=${resultFile}`],
  });
  for (let i = 0; i < 120 && !fs.existsSync(resultFile); i += 1) await new Promise((r) => setTimeout(r, 500));
  try { await app2.close(); } catch { /* 入口自行 quit */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error) throw new Error('主进程激活失败: ' + out.error);
  if (out.status !== 'committed_restart_required') throw new Error('激活状态异常: ' + JSON.stringify(out));
}

async function objectsOf(win) {
  return win.evaluate(async () => {
    // session() 是 Promise，且权威对象在 projection.objects（会话 DTO 无顶层 objects）。
    const s = await window.electronAPI.gpData.session();
    const objects = (s && s.objects) || (s && s.projection && s.projection.objects) || [];
    return objects.map((o) => ({
      id: o.id, type: o.type, title: o.title, status: o.status, action_status: o.action_status,
      why: o.why_ref_ids, action_ref: o.action_ref_id, content: o.content, format: o.original_format,
    }));
  });
}

(async () => {
  const proxy = await detectSystemProxy();
  console.log('[m5d] proxy =', proxy || '(none)');

  const app1 = await launch(TMP, 'm5d-main');
  const { win } = app1;
  await openSceneTab(win);

  // ------------------------------------------------------------------
  // D1: 用户主动进入世界舱，取得真实公开信号（live smoke；网络类失败重进×3）
  // ------------------------------------------------------------------
  const desc = await cmd(app1.app, 'SceneDescribe', {});
  ok('D1 describe world scene', desc.ok && desc.world && desc.world.scene_id === 'world-cabin' && desc.world.purpose === 'world_exploration', desc);
  // P0-2：能力注册表必须如实登记实际读取范围（外部公开信号 + 知识）。
  ok('D1 capability manifest registers honest read scopes', desc.capability && Array.isArray(desc.capability.read_scopes)
    && desc.capability.read_scopes.includes('external_public_signals') && desc.capability.read_scopes.includes('knowledge'), desc.capability);
  const beforeWorld = await kernelState(win);
  let worldRun = null;
  let worldView = null;
  let lastNetCode = '';
  console.log('[m5d] D1 world live run: starting');
  for (let attempt = 1; attempt <= 3 && !worldRun; attempt += 1) {
    const prev = await cmd(app1.app, 'ScenePreview', { scene_id: 'world-cabin', time_window: '24h' });
    if (!prev.ok) { lastNetCode = 'preview:' + prev.code; console.log('[m5d] attempt ' + attempt + ' preview failed: ' + lastNetCode); continue; }
    const started = await cmd(app1.app, 'SceneStart', {
      scene_id: 'world-cabin', time_window: '24h',
      expected_commitment: prev.world.selection_commitment, expected_generation: prev.generation,
      expected_topic: prev.world.topic, expected_time_window: '24h', expected_domains: prev.world.domains,
    }, 'm5d-world-start-' + attempt);
    if (!started.ok) { lastNetCode = 'start:' + started.code; console.log('[m5d] attempt ' + attempt + ' start failed: ' + lastNetCode); continue; }
    worldRun = started;
    console.log('[m5d] attempt ' + attempt + ' run ' + worldRun.run_id + ' polling (up to 170s)');
    for (let i = 0; i < 170; i += 1) {
      const view = await cmd(app1.app, 'SceneStatus', { run_id: worldRun.run_id });
      if (view && view.status && ['completed', 'failed', 'cancelled'].includes(view.status)) { worldView = view; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (worldView && worldView.status === 'completed') break;
    lastNetCode = worldView ? worldView.status + ':' + (worldView.error_code || '') : 'no-view';
    console.log('[m5d] attempt ' + attempt + ' not completed: ' + lastNetCode + ' — exit and retry');
    await cmd(app1.app, 'SceneExit', { run_id: worldRun.run_id });
    worldRun = null; worldView = null;
  }
  ok('D1 world live run completed', Boolean(worldRun && worldView && worldView.status === 'completed'), { lastNetCode });
  const worldSignals = worldView.candidates.filter((c) => c.candidate_type === 'world_signal');
  ok('D1 signals 1..8 with provenance', worldSignals.length >= 1 && worldSignals.length <= 8
    && worldSignals.every((c) => c.world_signal && /^https?:\/\//.test(c.world_signal.original_source_url) && c.world_signal.freshness_state && c.world_signal.signal_id), worldSignals.length);
  const afterWorld = await kernelState(win);
  ok('D1 world read adds no kernel objects', afterWorld.objectCount === beforeWorld.objectCount && afterWorld.generation === beforeWorld.generation);

  // ------------------------------------------------------------------
  // D2: 用户选择一条信号 → 一次性交接票据（零业务写入）
  // ------------------------------------------------------------------
  const chosen = worldSignals[0];
  // P0-7：交接前必须先在场景内裁决 accept（唯一权威接受路径；签票本身不再改变候选状态）。
  const decChosen = await cmd(app1.app, 'SceneDecide', { run_id: worldRun.run_id, candidate_id: chosen.candidate_id, decision: 'accept' });
  ok('D2 chosen candidate accepted via SceneDecide', decChosen.ok, decChosen);
  const handoff = await cmd(app1.app, 'SceneHandoffRequest', { scene_id: 'world-cabin', run_id: worldRun.run_id, candidate_id: chosen.candidate_id }, 'm5d-handoff-req');
  ok('D2 handoff ticket issued', handoff.ok && handoff.ticket_id && handoff.commitment && handoff.handoff_id, handoff);
  ok('D2 preview carries source without body', handoff.preview && handoff.preview.title === chosen.world_signal.title
    && handoff.preview.original_source_url === chosen.world_signal.original_source_url && !('summary_or_excerpt' in handoff.preview), handoff.preview);
  const stateAfterHandoff = await kernelState(win);
  ok('D2 handoff issues ticket only', stateAfterHandoff.objectCount === afterWorld.objectCount && stateAfterHandoff.generation === afterWorld.generation);

  // P0-4：同一候选重复点击 → 原样返回同一张未消费票据（不产生第二张）。
  const handoffRepeat = await cmd(app1.app, 'SceneHandoffRequest', { scene_id: 'world-cabin', run_id: worldRun.run_id, candidate_id: chosen.candidate_id }, 'm5d-handoff-req-repeat');
  ok('D2 repeat request replays same ticket', handoffRepeat.ok && handoffRepeat.ticket_id === handoff.ticket_id
    && handoffRepeat.handoff_id === handoff.handoff_id && handoffRepeat.replayed === true, handoffRepeat);
  // P0-4：已裁决（ignored）候选禁止交接。
  ok('D2 needs >=4 signals for handoff matrix', worldSignals.length >= 4, worldSignals.length);
  const ignored = worldSignals[2];
  const decIgnore = await cmd(app1.app, 'SceneDecide', { run_id: worldRun.run_id, candidate_id: ignored.candidate_id, decision: 'reject' });
  ok('D2 ignored candidate decided', decIgnore.ok, decIgnore);
  const handoffIgnored = await cmd(app1.app, 'SceneHandoffRequest', { scene_id: 'world-cabin', run_id: worldRun.run_id, candidate_id: ignored.candidate_id }, 'm5d-handoff-req-ignored');
  ok('D2 ignored candidate cannot hand off', handoffIgnored.ok === false && handoffIgnored.code === 'ERR_SCENE_CANDIDATE_DECIDED', handoffIgnored);
  // P0-7：从未裁决的候选直接签票 → 拒绝（acceptance 权威在 SceneDecide）。
  const undecided = worldSignals[3];
  const handoffUndecided = await cmd(app1.app, 'SceneHandoffRequest', { scene_id: 'world-cabin', run_id: worldRun.run_id, candidate_id: undecided.candidate_id }, 'm5d-handoff-req-undecided');
  ok('D2 undecided candidate cannot hand off', handoffUndecided.ok === false && handoffUndecided.code === 'ERR_SCENE_CANDIDATE_NOT_ACCEPTED', handoffUndecided);
  // P0-7 反例链：未消费票据在来源退出时自动撤销并回滚 accepted 计数（断言在 D8 worldExit 后）。
  const decUndecided = await cmd(app1.app, 'SceneDecide', { run_id: worldRun.run_id, candidate_id: undecided.candidate_id, decision: 'accept' });
  ok('D2 undecided candidate accepted for rollback probe', decUndecided.ok, decUndecided);
  const handoffUnconsumed = await cmd(app1.app, 'SceneHandoffRequest', { scene_id: 'world-cabin', run_id: worldRun.run_id, candidate_id: undecided.candidate_id }, 'm5d-handoff-req-unconsumed');
  ok('D2 unconsumed ticket issued for rollback probe', handoffUnconsumed.ok && handoffUnconsumed.ticket_id, handoffUnconsumed);

  // ------------------------------------------------------------------
  // D3: 学习室预览精确显示这一个信号（安全预览，无正文）
  // ------------------------------------------------------------------
  const handoffPreview = await cmd(app1.app, 'ScenePreview', { scene_id: 'learning-room', handoff_ticket_id: handoff.ticket_id });
  ok('D3 learning preview via ticket', handoffPreview.ok && handoffPreview.scene_id === 'learning-room'
    && handoffPreview.signal && handoffPreview.signal.title === chosen.world_signal.title
    && handoffPreview.signal.original_source_url === chosen.world_signal.original_source_url, handoffPreview);
  ok('D3 preview shows bounded summary only', typeof handoffPreview.signal.summary_or_excerpt === 'string'
    && handoffPreview.signal.summary_or_excerpt.length <= 2000
    && handoffPreview.signal.freshness_basis === chosen.world_signal.freshness_basis);

  // ------------------------------------------------------------------
  // D4: OpenMAIC 独立 Worker 完成学习拆解（2 条候选，带 handoff 绑定）
  // ------------------------------------------------------------------
  const beforeLearn = await kernelState(win);
  const learnStart = await cmd(app1.app, 'SceneStart', {
    scene_id: 'learning-room', handoff_ticket_id: handoff.ticket_id, expected_commitment: handoff.commitment,
  }, 'm5d-learn-start');
  ok('D4 handoff learning run started', learnStart.ok && learnStart.run_id && learnStart.purpose === 'external_signal_learning', learnStart);
  let learnView = null;
  console.log('[m5d] D4 learning run ' + learnStart.run_id + ' polling (up to 150s)');
  for (let i = 0; i < 150; i += 1) {
    const view = await cmd(app1.app, 'SceneStatus', { run_id: learnStart.run_id });
    if (view && view.status && ['completed', 'failed', 'cancelled'].includes(view.status)) { learnView = view; break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  ok('D4 learning run completed', learnView && learnView.status === 'completed', learnView);
  ok('D4 two candidates with handoff binding', learnView.candidates.length === 2
    && learnView.candidates[0].candidate_type === 'learning_outline'
    && learnView.candidates[1].candidate_type === 'action_step'
    && learnView.candidates.every((c) => c.handoff_ref && c.handoff_ref.handoff_id === handoff.handoff_id && c.source_refs.length === 0), learnView.candidates);
  ok('D4 worker evidence honest', learnView.worker_evidence && learnView.worker_evidence.pid > 0
    && learnView.worker_evidence.commit_sha === '2da5a456e4f0330fe0963fbd0da22869c6fb9870', learnView.worker_evidence);
  const ticketReplay = await cmd(app1.app, 'SceneStart', {
    scene_id: 'learning-room', handoff_ticket_id: handoff.ticket_id, expected_commitment: handoff.commitment,
  }, 'm5d-learn-replay');
  ok('D4 ticket replay rejected', ticketReplay.ok === false && ticketReplay.code === 'ERR_SCENE_HANDOFF_TICKET_CONSUMED', ticketReplay);
  const wrongTarget = await cmd(app1.app, 'SceneStart', {
    scene_id: 'world-cabin', handoff_ticket_id: handoff.ticket_id, expected_commitment: handoff.commitment,
  }, 'm5d-learn-wrongtarget');
  ok('D4 wrong target scene rejected', wrongTarget.ok === false && wrongTarget.code === 'ERR_SCENE_HANDOFF_TARGET', wrongTarget);

  // ------------------------------------------------------------------
  // D5: 拒绝大纲、采纳行动步骤 → 场景内临时行动草稿
  // ------------------------------------------------------------------
  const decRej = await cmd(app1.app, 'SceneDecide', { run_id: learnStart.run_id, candidate_id: learnView.candidates[0].candidate_id, decision: 'reject' });
  const decAcc = await cmd(app1.app, 'SceneDecide', { run_id: learnStart.run_id, candidate_id: learnView.candidates[1].candidate_id, decision: 'accept' });
  ok('D5 decisions recorded', decRej.ok && decAcc.ok && decAcc.decisions && decAcc.decisions.accepted.includes(learnView.candidates[1].candidate_id), { decRej, decAcc });
  ok('D5 scene draft created from action step', decAcc.scene_draft && decAcc.scene_draft.draft_id
    && decAcc.scene_draft.citation.signal_id === chosen.world_signal.signal_id
    && decAcc.scene_draft.action.title.length > 0, decAcc.scene_draft);
  const beforePromote = await kernelState(win);
  ok('D5 pending draft adds no action yet', beforePromote.objectCount === beforeLearn.objectCount);

  // ------------------------------------------------------------------
  // D6: 用户编辑并最终确认 → 原子创建 citation document + Action
  // ------------------------------------------------------------------
  const draftId = decAcc.scene_draft.draft_id;
  // 与 renderer 契约同形：SceneDraftUpdate 的可编辑字段嵌在 input.action（出处字段不可提交）。
  const upd = await cmd(app1.app, 'SceneDraftUpdate', { scene_draft_id: draftId, action: { title: '跟进 ' + chosen.world_signal.title.slice(0, 40), description: '按学习室行动步骤推进，并记录实践结果。' } }, 'm5d-draft-update');
  ok('D6 draft editable', upd.ok && upd.scene_draft && upd.scene_draft.action.title.startsWith('跟进 '), upd);
  // P0-1：真实产品路径必须携带顶层 CAS + 幂等信封；缺失即拒绝（不再静默放行）。
  const noEnvelope = await invoke(app1.app, CH_CMD, { command: 'ConfirmSceneActionDraft', input: { scene_draft_id: draftId, title: 'x' }, idempotencyKey: undefined, baseGeneration: undefined });
  ok('D6 missing CAS/idempotency envelope rejected', noEnvelope.ok === false && noEnvelope.code === 'ERR_PAYLOAD', noEnvelope);
  const staleConfirm = await cmd(app1.app, 'ConfirmSceneActionDraft', {
    scene_draft_id: draftId, title: 'x',
  }, 'm5d-confirm-stale', beforePromote.generation + 99);
  ok('D6 stale generation rejected', staleConfirm.ok === false && staleConfirm.code === 'ERR_VERSION_CONFLICT', staleConfirm);
  const confirmInput = { scene_draft_id: draftId, title: '跟进 ' + chosen.world_signal.title.slice(0, 40), description: '按学习室行动步骤推进，并记录实践结果。' };
  // P0-6：并发双确认（两个不同键、同一 baseGeneration）→ 恰好一次成功，
  // 失败方稳定 ERR_VERSION_CONFLICT，且只产出一对 Action+citation。
  const [raceA, raceB] = await Promise.all([
    cmd(app1.app, 'ConfirmSceneActionDraft', confirmInput, 'm5d-confirm-race-a', beforePromote.generation),
    cmd(app1.app, 'ConfirmSceneActionDraft', confirmInput, 'm5d-confirm-race-b', beforePromote.generation),
  ]);
  const confirmed = raceA.ok ? raceA : raceB;
  const raceLoser = raceA.ok ? raceB : raceA;
  const winnerKey = raceA.ok ? 'm5d-confirm-race-a' : 'm5d-confirm-race-b';
  ok('D6 concurrent double-confirm: exactly one wins', confirmed.ok && confirmed.action_id && confirmed.citation_document_id
    && confirmed.reused_citation === false && raceLoser.ok === false && raceLoser.code === 'ERR_VERSION_CONFLICT', { raceA, raceB });
  const afterPromote = await kernelState(win);
  const objs = await objectsOf(win);
  const citationDoc = objs.find((o) => o.id === confirmed.citation_document_id);
  const promotedAction = objs.find((o) => o.id === confirmed.action_id);
  ok('D6 citation document persisted', citationDoc && citationDoc.format === 'external-link' && citationDoc.content === '', citationDoc);
  ok('D6 action links citation via why_ref_ids', promotedAction && Array.isArray(promotedAction.why) && promotedAction.why.includes(confirmed.citation_document_id), promotedAction);
  ok('D6 generation advanced once', afterPromote.generation === beforePromote.generation + 1, { before: beforePromote.generation, after: afterPromote.generation });
  // P0-1/P0-8：提交成功但响应丢失后，同键 + 同输入 + 原 generation 重试 → 返回首次成功语义，零新增对象。
  const lostRetry = await cmd(app1.app, 'ConfirmSceneActionDraft', confirmInput, winnerKey, beforePromote.generation);
  ok('D6 lost-response retry returns first receipt', lostRetry.ok && lostRetry.replay === true && lostRetry.existing === true
    && lostRetry.action_id === confirmed.action_id && lostRetry.citation_document_id === confirmed.citation_document_id
    && (lostRetry.objects || []).length === 0 && (lostRetry.events || []).length === 0, lostRetry);
  // P0-8：语法噪声（空白/可选字段缺省形态/枚举空白）不得拆分指纹——规范化后同键重放仍命中首次语义。
  const varianceInput = {
    scene_draft_id: '  ' + draftId + '  ',
    title: '  跟进 ' + chosen.world_signal.title.slice(0, 40) + '  ',
    description: ' 按学习室行动步骤推进，并记录实践结果。 ',
    due_date: '',
    action_kind: ' task ',
    execution_mode: ' self ',
  };
  const varianceRetry = await cmd(app1.app, 'ConfirmSceneActionDraft', varianceInput, winnerKey, beforePromote.generation);
  ok('D6 canonical retry ignores syntactic churn', varianceRetry.ok && varianceRetry.replay === true
    && varianceRetry.action_id === confirmed.action_id && (varianceRetry.objects || []).length === 0, varianceRetry);
  const afterRetry = await kernelState(win);
  ok('D6 retry adds no objects', afterRetry.objectCount === afterPromote.objectCount && afterRetry.generation === afterPromote.generation);
  // P0-5：非本窗口（伪造 sender）的幂等命中/冲突一律掩蔽为"草稿不存在"，不泄露他人回执。
  const forgedSender = await cmdAs(app1.app, 999999, 'ConfirmSceneActionDraft', confirmInput, winnerKey, beforePromote.generation);
  ok('D6 forged sender rejected at transport gate', forgedSender.ok === false && forgedSender.code === 'ERR_UNTRUSTED_SENDER', forgedSender);
  // 非归属者掩蔽：同一幂等键换一个 draft_id 提交 → 不得泄漏 hit/conflict 存在性，统一 ERR_SCENE_DRAFT_UNKNOWN
  const foreignDraftInput = { ...confirmInput, scene_draft_id: 'm5d-foreign-draft-not-owned' };
  const foreignReplay = await cmd(app1.app, 'ConfirmSceneActionDraft', foreignDraftInput, winnerKey, beforePromote.generation);
  ok('D6 non-owner key/draft replay masked as unknown draft', foreignReplay.ok === false && foreignReplay.code === 'ERR_SCENE_DRAFT_UNKNOWN', foreignReplay);
  // P0-1：同键不同输入 → ERR_IDEMPOTENCY_CONFLICT（禁止用同一提交键夹带不同内容）。
  const conflict = await cmd(app1.app, 'ConfirmSceneActionDraft', { ...confirmInput, title: '偷换后的标题' }, winnerKey, afterPromote.generation);
  ok('D6 same key different input conflicts', conflict.ok === false && conflict.code === 'ERR_IDEMPOTENCY_CONFLICT', conflict);
  // 已消费草稿用新键重放 → ERR_SCENE_DRAFT_CONSUMED（幂等命中优先级高于草稿状态）。
  const confirmReplay = await cmd(app1.app, 'ConfirmSceneActionDraft', {
    scene_draft_id: draftId, title: '再次确认',
  }, 'm5d-confirm-replay2', afterPromote.generation);
  ok('D6 consumed draft rejected on replay', confirmReplay.ok === false && confirmReplay.code === 'ERR_SCENE_DRAFT_CONSUMED', confirmReplay);
  const forged = await cmd(app1.app, 'ConfirmSceneActionDraft', {
    scene_draft_id: 'no-such-draft', title: '伪造',
    citation: { provider: 'evil', original_source_url: 'https://evil.example/x', signal_id: 'forged' },
  }, 'm5d-confirm-forge', afterPromote.generation);
  ok('D6 forged/unknown draft rejected', forged.ok === false, forged);

  // ------------------------------------------------------------------
  // D6b: 真实 UI DOM 主链（P0-1/P0-3/P0-4 产品入口）——不经 IPC helper 的第二个完整链：
  // 世界舱 UI 启动读取 → 卡片点「进入互动学习室」→ 学习室显示权威摘要后才能开始 →
  // 接受行动步骤 → 编辑草稿 → 双击确认（同 tick 两次 click）→ 恰一 Action + 一 citation。
  // ------------------------------------------------------------------
  await win.click('button:has-text("进入世界舱")');
  await win.waitForSelector('[data-m5c="start-run"]', { timeout: 20000 });
  await win.waitForFunction(() => {
    const b = document.querySelector('[data-m5c="start-run"]');
    return b && !b.disabled;
  }, null, { timeout: 30000 });
  await win.click('[data-m5c="start-run"]');
  console.log('[m5d] D6b UI world run started, waiting for completion (up to 200s)');
  await win.waitForFunction(() => {
    const run = document.querySelector('[data-m5c="run"]');
    return run && run.getAttribute('data-m5c-run-status') === 'completed';
  }, null, { timeout: 200000 });
  const uiWorldRunId = await win.evaluate(() => document.querySelector('[data-m5c="run"]').getAttribute('data-m5c-run-id'));
  // UI 运行是独立的一次真实读取；取 UI 列表中的第二条信号做交接（不与 IPC 链同候选）。
  const uiSignalIds = await win.evaluate(() => Array.from(document.querySelectorAll('li[data-m5c="signal"]')).map((el) => el.getAttribute('data-m5c-signal-id')));
  ok('D6b UI world run shows signal cards', Array.isArray(uiSignalIds) && uiSignalIds.length >= 2, uiSignalIds);
  const uiCandidateId = uiSignalIds[1];
  await win.click(`li[data-m5c="signal"][data-m5c-signal-id="${uiCandidateId}"] button[data-m5c="enter-learning"]`);
  // P0-3：目标学习室必须先拿到主进程权威预览（含将发送的完整有界摘要）才允许开始。
  await win.waitForSelector('[data-m5b="handoff"]', { timeout: 20000 });
  await win.waitForFunction(() => {
    const el = document.querySelector('[data-m5b="handoff-summary"]');
    return Boolean(el && (el.textContent || '').trim().length > 0);
  }, null, { timeout: 20000 });
  const summaryBeforeStart = await win.evaluate(() => {
    const el = document.querySelector('[data-m5b="handoff-summary"]');
    const start = document.querySelector('[data-m5b="handoff-start"]');
    return { summary: (el && el.textContent || '').trim(), startDisabled: start ? start.disabled : null, ready: document.querySelector('[data-m5b="handoff"]') ? document.querySelector('[data-m5b="handoff"]').getAttribute('data-m5b-handoff-preview-ready') : null };
  });
  ok('D6b authoritative summary shown before start', summaryBeforeStart.summary.length > 0
    && summaryBeforeStart.ready === 'true' && summaryBeforeStart.startDisabled === false, summaryBeforeStart);
  await win.click('[data-m5b="handoff-start"]');
  console.log('[m5d] D6b UI learning run started, waiting for completion (up to 200s)');
  await win.waitForFunction(() => {
    const run = document.querySelector('[data-m5b="run"]');
    return run && run.getAttribute('data-m5b-run-status') === 'completed';
  }, null, { timeout: 200000 });
  const uiLearnRunId = await win.evaluate(() => document.querySelector('[data-m5b="run"]').getAttribute('data-m5b-run-id'));
  await win.click('[data-m5b="candidate"][data-m5b-candidate-type="action_step"] button[data-m5b="accept"]');
  await win.waitForSelector('[data-m5b="draft"]', { timeout: 20000 });
  await win.fill('[data-m5b="draft-title"]', 'UI 链路：一周内完成一次信号驱动的最小实践');
  const beforeUiConfirm = await kernelState(win);
  // P0-1 决定性反例：同 tick 双击确认 → 两次请求共用同一冻结信封（key+generation）与同一输入
  // → 第一次原子晋升、第二次幂等命中 → 内核恰新增一个 Action + 一个 citation document。
  // （确认成功后 UI 会卸载学习室面板，因此以内核对象数收敛为准，而非 DOM 文案。）
  await win.evaluate(() => {
    const button = document.querySelector('[data-m5b="confirm-draft"]');
    button.click();
    button.click();
  });
  let uiNewIds = [];
  let uiNewObjects = [];
  for (let i = 0; i < 60; i += 1) {
    const st = await kernelState(win);
    uiNewIds = st.objectIds.filter((id) => !beforeUiConfirm.objectIds.includes(id));
    if (uiNewIds.length >= 2) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  await new Promise((r) => setTimeout(r, 2000)); // 等第二次点击的幂等回放落定
  const stSettled = await kernelState(win);
  uiNewIds = stSettled.objectIds.filter((id) => !beforeUiConfirm.objectIds.includes(id));
  const uiObjs = await objectsOf(win);
  uiNewObjects = uiObjs.filter((o) => uiNewIds.includes(o.id));
  const uiAction = uiNewObjects.find((o) => o.type === 'action');
  const uiCitation = uiNewObjects.find((o) => o.type === 'document');
  ok('D6b double-click confirm creates exactly one action + one citation', uiNewIds.length === 2 && uiAction && uiCitation
    && Array.isArray(uiAction.why) && uiAction.why.includes(uiCitation.id), { newIds: uiNewIds.length, uiNewObjects });
  ok('D6b ui action pending then chain continues', uiAction.action_status === 'pending', uiAction);

  // ------------------------------------------------------------------
  // D7/D8: 现实行动完成 + Reflection（既有生产命令路径）
  // ------------------------------------------------------------------
  // P1：真实行动链 pending → in-progress（StartWeeklyAction，既有开始命令）→ done → Reflection。
  const started = await cmd(app1.app, 'StartWeeklyAction', { action_id: confirmed.action_id }, 'm5d-start-action');
  ok('D7 StartWeeklyAction starts action', started.ok, started);
  const objsStarted = await objectsOf(win);
  const startedAction = objsStarted.find((o) => o.id === confirmed.action_id);
  ok('D7 action in-progress', startedAction && startedAction.action_status === 'in-progress', startedAction);
  const done = await cmd(app1.app, 'CompleteAction', { action_id: confirmed.action_id, completion_mode: 'direct' }, 'm5d-complete');
  ok('D7 action completed', done.ok, done);
  const objsDone = await objectsOf(win);
  const doneAction = objsDone.find((o) => o.id === confirmed.action_id);
  ok('D7 action done', doneAction && doneAction.action_status === 'done', doneAction);
  const refl = await cmd(app1.app, 'AddReflectionToCompletedAction', { action_id: confirmed.action_id, content: '实践复盘：按外部信号的步骤做了，产出符合预期，下次可以先限定范围。' }, 'm5d-reflection');
  ok('D8 reflection recorded', refl.ok && (refl.objects || []).some((o) => o.type === 'reflection'), refl);
  const reflectionId = (refl.objects || []).find((o) => o.type === 'reflection').id;

  // 退出两个场景（诚实回执；学习室回执应含 worker+handoff 证据）
  const learnExit = await cmd(app1.app, 'SceneExit', { run_id: learnStart.run_id });
  ok('D8 learning receipt has worker+handoff evidence', learnExit.ok && learnExit.receipt
    && learnExit.receipt.worker_evidence && learnExit.receipt.worker_evidence.pid > 0
    && learnExit.receipt.handoff_evidence && learnExit.receipt.handoff_evidence.handoff_id === handoff.handoff_id
    && learnExit.receipt.connector_evidence === null, learnExit.receipt);
  // P0-4：目标回执可精确回指来源世界舱运行（session/run/candidate 逐字相等）。
  const hev = learnExit.receipt && learnExit.receipt.handoff_evidence;
  ok('D8 target receipt links source scene run', hev && hev.source_scene_id === 'world-cabin'
    && hev.source_run_id === worldRun.run_id && hev.source_candidate_id === chosen.candidate_id
    && hev.source_scene_session_id === worldView.session_id, hev);
  const worldExit = await cmd(app1.app, 'SceneExit', { run_id: worldRun.run_id });
  ok('D8 world receipt completed', worldExit.ok && worldExit.receipt && worldExit.receipt.status === 'completed', worldExit.receipt);
  // P0-7：accepted 只统计真实被学习室消费的候选——IPC 链 chosen + UI 链候选 = 2；
  // worldSignals[3] 的未消费票据已随退出撤销并回滚，不计入。
  // IPC 世界会话只有 chosen 一次真实消费；handoffUnconsumed 已在退出时回滚（P0-7）。UI 链路的接受计入 uiWorldExit（独立会话）。
  ok('D8 world receipt counts only consumed acceptances', worldExit.receipt.candidates_accepted === 1, worldExit.receipt.candidates_accepted);
  // P0-7：未消费票据在来源退出后被撤销——拿它启动学习室必须被拒。
  const revokedStart = await cmd(app1.app, 'SceneStart', {
    scene_id: 'learning-room', handoff_ticket_id: handoffUnconsumed.ticket_id, expected_commitment: handoffUnconsumed.commitment,
  }, 'm5d-learn-revoked-probe');
  ok('D8 unconsumed ticket revoked at source exit', revokedStart.ok === false && revokedStart.code === 'ERR_SCENE_HANDOFF_TICKET_REVOKED', revokedStart);
  // 来源 Receipt 与目标 Receipt 通过 source_* 三元组精确连接。
  const worldReceiptText = JSON.stringify(worldExit.receipt);
  ok('D8 receipts connectable', Boolean(worldReceiptText.includes(worldRun.run_id) && hev.source_scene_session_id === worldView.session_id));
  // 第三轮收口（P0-B）：来源退出后，撤销/已消费票据的预览一律 fail-closed 且零正文
  //（无标题/摘要/URL——broker 已清除交接包正文）。
  const prevRevoked = await cmd(app1.app, 'ScenePreview', { scene_id: 'learning-room', handoff_ticket_id: handoffUnconsumed.ticket_id });
  ok('D8 revoked ticket preview refused', prevRevoked.ok === false && prevRevoked.code === 'ERR_SCENE_HANDOFF_TICKET_REVOKED', prevRevoked);
  const prevRevokedBody = JSON.stringify(prevRevoked);
  ok('D8 revoked preview has no signal body', !prevRevokedBody.includes('summary_or_excerpt') && !prevRevokedBody.includes('original_source_url') && !prevRevokedBody.includes('"title"'), prevRevokedBody.slice(0, 200));
  const prevConsumed = await cmd(app1.app, 'ScenePreview', { scene_id: 'learning-room', handoff_ticket_id: handoff.ticket_id });
  ok('D8 consumed ticket preview refused', prevConsumed.ok === false && prevConsumed.code === 'ERR_SCENE_HANDOFF_TICKET_CONSUMED', prevConsumed);
  const prevConsumedBody = JSON.stringify(prevConsumed);
  ok('D8 consumed preview has no signal body', !prevConsumedBody.includes('summary_or_excerpt') && !prevConsumedBody.includes('original_source_url') && !prevConsumedBody.includes('"title"'), prevConsumedBody.slice(0, 200));
  // P0-4：UI 链同样闭环——UI 世界运行回执 accepted=1，UI 学习回执精确回指 UI 世界运行与候选。
  const uiWorldExit = await cmd(app1.app, 'SceneExit', { run_id: uiWorldRunId });
  ok('D8 UI world receipt counts one accepted handoff', uiWorldExit.ok && uiWorldExit.receipt
    && uiWorldExit.receipt.status === 'completed' && uiWorldExit.receipt.candidates_accepted === 1, uiWorldExit.receipt);
  const uiLearnExit = await cmd(app1.app, 'SceneExit', { run_id: uiLearnRunId });
  const uiHev = uiLearnExit.receipt && uiLearnExit.receipt.handoff_evidence;
  ok('D8 UI target receipt links UI source run', uiLearnExit.ok && uiHev && uiHev.source_scene_id === 'world-cabin'
    && uiHev.source_run_id === uiWorldRunId && uiHev.source_candidate_id === uiCandidateId
    && uiHev.handoff_id && uiHev.handoff_id !== handoff.handoff_id, uiHev);

  // ------------------------------------------------------------------
  // D9: 冷重启回看完整来源链
  // ------------------------------------------------------------------
  const idsBeforeRestart = (await kernelState(win)).objectIds;
  await app1.app.close();
  const app2 = await launch(TMP, 'm5d-main');
  const afterRestart = await kernelState(app2.win);
  ok('D9 objects survive cold restart', JSON.stringify(afterRestart.objectIds) === JSON.stringify(idsBeforeRestart), { before: idsBeforeRestart.length, after: afterRestart.objectIds.length });
  const objs2 = await objectsOf(app2.win);
  const doc2 = objs2.find((o) => o.id === confirmed.citation_document_id);
  const act2 = objs2.find((o) => o.id === confirmed.action_id);
  const refl2 = objs2.find((o) => o.id === reflectionId);
  ok('D9 chain readable after restart', doc2 && act2 && refl2 && Array.isArray(act2.why) && act2.why.includes(doc2.id) && refl2.action_ref === act2.id, { doc2, act2, refl2 });
  const storageAfterRestart = storageFileMap(app2.ud);
  // 场景运行时工件（票据/草稿/会话/回执/原始信号正文）绝不落盘。
  // 注意：citation document 的 tags['world-cabin'] 与 metadata.world_signal_citation
  // （含 original_source_url）是用户确认后的设计内持久化产物，不算 residue。
  const residue = Object.keys(storageAfterRestart).filter((k) => /handoff|scene_draft|scene_session|scene_receipt|summary_or_excerpt/i.test(storageAfterRestart[k]));
  ok('D9 no scene residue in storage', residue.length === 0, residue);

  // ------------------------------------------------------------------
  // D10: JSON / Markdown 往返（先导出，再在全新 profile 导入）
  // ------------------------------------------------------------------
  // exportPortable 返回 {ok, data} 信封；v2 包在 data 里（与其他 E2E 的 unwrap 约定一致）。
  const exported = await app2.win.evaluate(async () => {
    const r = await window.electronAPI.gpData.exportPortable();
    return r && r.ok ? r.data : null;
  });
  const pkgJson = typeof exported === 'string' ? JSON.parse(exported) : exported;
  ok('D10 portable export v2', pkgJson && pkgJson.export_format_version === 2, exported && exported.export_format_version);
  const jsonFile = path.join(TMP, 'm5d-export.json');
  fs.writeFileSync(jsonFile, JSON.stringify(pkgJson));
  const mdBase = path.join(TMP, 'm5d-md');
  fs.mkdirSync(mdBase, { recursive: true });
  await invoke(app2.app, 'gp:data:export-markdown', null, mdBase, false);
  const mdEntries = fs.readdirSync(mdBase).filter((d) => !d.startsWith('.gp-md-export-tmp-'));
  ok('D10 markdown export produced', mdEntries.length >= 1, mdEntries);
  const mdDir = path.join(mdBase, mdEntries[0]);
  const pkgText = JSON.stringify(pkgJson);
  ok('D10 export carries no scene tickets/drafts', !/handoff_ticket|scene_draft|SceneHandoffTicket/i.test(pkgText));
  await app2.app.close();

  const imp = await launch(TMP, 'm5d-import');
  const impJson = await invoke(imp.app, 'gp:data:import-preview', null, jsonFile, false);
  ok('D10 json import preview', impJson && impJson.preview_id, impJson);
  await invoke(imp.app, 'gp:data:import-commit', { previewId: impJson.preview_id });
  const impMd = await invoke(imp.app, 'gp:data:import-markdown-preview', null, mdDir, false);
  ok('D10 markdown import preview', impMd && impMd.preview_id, impMd);
  await invoke(imp.app, 'gp:data:import-markdown-commit', { previewId: impMd.preview_id });
  const impIds = (await kernelState(imp.win)).objectIds;
  ok('D10 round trip preserves chain', impIds.includes(confirmed.citation_document_id)
    && impIds.includes(confirmed.action_id) && impIds.includes(reflectionId), impIds.length);
  await imp.app.close();

  // ------------------------------------------------------------------
  // D11: 擦除语义（citation / action / global hard）——在原 profile 冷重启实例上进行。
  // 擦除执行管线要求 triple_authoritative（否则 execute 报 ERR_ERASURE_NOT_READY），
  // 故先按 M4 同款入口激活到 triple，再冷重启。
  // ------------------------------------------------------------------
  await promoteToTripleInMain(path.join(TMP, 'm5d-main'), TMP);
  const app3 = await launch(TMP, 'm5d-main');
  await eraseSingle(app3.app, 'document:' + confirmed.citation_document_id, ['growth_object', 'content_body']);
  const afterDocErase = await objectsOf(app3.win);
  ok('D11a citation erased', !afterDocErase.some((o) => o.id === confirmed.citation_document_id));
  const actAfterDocErase = afterDocErase.find((o) => o.id === confirmed.action_id);
  ok('D11a action retained, citation unlinked', actAfterDocErase && Array.isArray(actAfterDocErase.why) && !actAfterDocErase.why.includes(confirmed.citation_document_id), actAfterDocErase);
  ok('D11a reflection retained', afterDocErase.some((o) => o.id === reflectionId));
  // 第三轮收口（P0-A）：erased 幂等墓碑不含归属元数据——重放已擦除命令的键
  // 必须统一掩蔽为 ERR_SCENE_DRAFT_UNKNOWN，不得泄露"该键曾存在并被擦除"。
  const genAfterErase = (await kernelState(app3.win)).generation;
  const erasedProbe = await cmd(app3.app, 'ConfirmSceneActionDraft', confirmInput, 'm5d-confirm-1', genAfterErase);
  ok('D11a erased idempotency key masked as UNKNOWN', erasedProbe.ok === false && erasedProbe.code === 'ERR_SCENE_DRAFT_UNKNOWN', erasedProbe);
  ok('D11a erased probe does not leak tombstone', !JSON.stringify(erasedProbe).includes('ERR_CONTENT_ERASED'), erasedProbe);

  await eraseSingle(app3.app, 'action:' + confirmed.action_id, ['growth_object', 'content_body']);
  const afterActionErase = await objectsOf(app3.win);
  ok('D11b action erased', !afterActionErase.some((o) => o.id === confirmed.action_id));
  ok('D11b citation stays erased (D11a 终态不复活)', !afterActionErase.some((o) => o.id === confirmed.citation_document_id));
  const reflAfterActionErase = afterActionErase.find((o) => o.id === reflectionId);
  ok('D11b reflection converges per closure', !reflAfterActionErase || !reflAfterActionErase.action_ref
    || !reflAfterActionErase.action_ref.includes(confirmed.action_id), reflAfterActionErase);

  // 同 eraseSingle：请求对象取自命令响应（视图通道无 type 字段）。
  const regGlobal = await cmd(app3.app, 'RequestErasure', {
    subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['all'], hard_delete: true,
  }, 'm5d-global-hard');
  const globalObj = ((regGlobal && regGlobal.objects) || (regGlobal && regGlobal.object ? [regGlobal.object] : [])).find((x) => x && x.type === 'erasure_request');
  ok('D11c global request registered', Boolean(globalObj && globalObj.id));
  const prevG = await invoke(app3.app, 'gp:data:erasure-preview', { requestId: globalObj.id, unmappedKeysPolicy: 'tombstone_all_confirmed' });
  if (!prevG || prevG.ok === false) throw new Error('global erasure-preview failed: ' + JSON.stringify(prevG).slice(0, 300));
  // hard_delete 产品链：逐字短语「永久删除全部数据」+ 预览引用绑定（preview_commitment）+ 一次性授权。
  const execG = await invoke(app3.app, 'gp:data:execute-erasure', {
    requestId: globalObj.id,
    confirmation: '永久删除全部数据',
    previewRef: prevG.preview_ref,
    unmappedKeysPolicy: 'tombstone_all_confirmed',
  });
  if (!execG || execG.ok === false) throw new Error('global execute-erasure failed: ' + JSON.stringify(execG).slice(0, 300));
  await waitErasureCompleted(app3.app, globalObj.id);
  const afterGlobal = await kernelState(app3.win);
  ok('D11c global hard removes chain', !afterGlobal.objectIds.includes(confirmed.citation_document_id)
    && !afterGlobal.objectIds.includes(confirmed.action_id) && !afterGlobal.objectIds.includes(reflectionId), afterGlobal.objectCount);
  await app3.app.close();
  const app4 = await launch(TMP, 'm5d-main');
  const afterGlobalRestart = await kernelState(app4.win);
  ok('D11c cold restart does not revive', !afterGlobalRestart.objectIds.includes(confirmed.action_id)
    && !afterGlobalRestart.objectIds.includes(confirmed.citation_document_id), afterGlobalRestart.objectCount);
  const storageFinal = storageFileMap(app4.ud);
  // 同 D9：只查场景运行时工件；citation/Action/Reflection 已被全局硬擦除，另有 objectIds 断言。
  const residue2 = Object.keys(storageFinal).filter((k) => /handoff|scene_draft|scene_session|scene_receipt|summary_or_excerpt/i.test(storageFinal[k]));
  ok('D11c zero scene residue', residue2.length === 0, residue2);
  await app4.app.close();

  console.log('\n=== live smoke: 真实外网（arXiv/GitHub 官方接口 → 世界舱 → 学习室 → 行动 → Reflection） ===');
  console.log('=== attack matrix（确定性，注入式反例）: ticket replay/wrong target/stale generation/forged draft/global hard ===');
  console.log(`VERIFY_M5D_SCENE_E2E_PASS (${pass} assertions)`);
  process.exitCode = 0;
})().catch((e) => {
  console.error('[M5D-E2E-FAIL]', e && e.message || e);
  process.exitCode = 1;
});
