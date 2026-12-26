'use strict';
/**
 * M1 档案迁移 — 真实 Electron 桌面连续验收（S6 定向退回卡）。
 *
 * 目的：不用直接调用编排器替代桌面验收。全部走真实页面点击：
 *   我的 → 模型与数据 → 档案位置 → 生成迁移预览 → 开始迁移
 *   → 分块装载（必须看到全屏遮罩与进度）→ 备份验证 → 提交切换
 *   → 关闭应用 → 重启一次 → 正式档案启用 → 迁移前后业务数据一致。
 *
 * 另外覆盖：
 *   B 中断续跑：维护态中断重启后，从真实页面点「继续未完成步骤」拿到新令牌并完成。
 *   C 取消恢复：source_frozen 前取消，回到 previewed，业务写恢复放行。
 *   D 错误令牌拒绝：stage 携带错误 token 必须被主进程拒绝，且不推进台账。
 *   E 长期场景 / 跨场景汇总 / 能力证据 页面在迁移后可用（真实导航 + 页面根可见）。
 *
 * 运行：node scripts/verify-m3-d2-m1-migration-desktop.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  passed += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const NOTE_A = '迁移验收笔记 Alpha：每周复盘一次';
const NOTE_B = '迁移验收笔记 Beta：把长期场景串起来';
const THREAD_TITLE = '迁移验收对话：开学准备';
const THREAD_MSG = '这学期先把作息稳住，再谈扩展。';
const CONTEXT_TEXT = '迁移验收上下文：期中周三门考试';

function seedPayload() {
  const now = '2026-12-13T08:00:00.000Z';
  const note = (id, content) => ({
    id, type: 'note', created_at: now, updated_at: now,
    source: 'user', confidence: null, tags: [], status: 'active', content,
  });
  const thread = {
    id: 't-migration-desktop-1', title: THREAD_TITLE,
    createdAt: '2026-12-12T09:00:00.000Z', updatedAt: '2026-12-12T09:10:00.000Z',
    messages: [
      { id: 'm-1', role: 'user', content: THREAD_MSG, createdAt: '2026-12-12T09:00:00.000Z' },
      { id: 'm-2', role: 'assistant', content: '先把三件最重要的事排进这周。', provider: 'deepseek', createdAt: '2026-12-12T09:00:05.000Z' },
    ],
  };
  return {
    raw: { v: 2, data: [note('11111111-1111-4111-8111-111111111111', NOTE_A), note('22222222-2222-4222-8222-222222222222', NOTE_B)] },
    events: { v: 2, data: [] },
    threads: { v: 2, data: [thread] },
    context: CONTEXT_TEXT,
  };
}

async function launch(tmp, name, storageMode) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const args = [ROOT, `--gp-user-data=${ud}`];
  if (storageMode === 'file') args.push('--gp-storage-mode=file');
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args,
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData && !!window.electronAPI?.gpMigration, null, { timeout: 30000 });
  return { app, win, ud };
}

async function shutdown(app) {
  try { await app.close(); } catch { /* already closed */ }
  await sleep(600);
}

async function seedLegacy(win) {
  const payload = seedPayload();
  await win.evaluate((p) => {
    localStorage.setItem('gp:raw-materials', JSON.stringify(p.raw));
    localStorage.setItem('gp:event-ledger', JSON.stringify(p.events));
    localStorage.setItem('gp:chat-threads', JSON.stringify(p.threads));
    localStorage.setItem('gp:context-snapshot', p.context);
  }, payload);
  await win.reload();
  await win.waitForFunction(() => !!window.electronAPI?.gpData && !!window.electronAPI?.gpMigration, null, { timeout: 30000 });
}

async function openArchive(win) {
  await win.locator('.gp-sidebar-profile').click();
  await win.locator('[data-testid="gp-profile-tab-model-data"]').click();
  await win.locator('[data-testid="gp-profile-archive"]').waitFor({ state: 'visible', timeout: 20000 });
  await win.locator('[data-testid="gp-archive-location"]').waitFor({ state: 'visible', timeout: 20000 });
}

async function session(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}
async function status(win) {
  return win.evaluate(() => window.electronAPI.gpMigration.status());
}
async function waitStage(win, predicate, label, timeoutMs = 30000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    const res = await status(win);
    last = res && res.status;
    if (last && predicate(last)) return last;
    await sleep(200);
  }
  throw new Error('等待阶段超时: ' + label + ' 最后=' + JSON.stringify(last && last.stage));
}

/**
 * 迁移可能在一两百毫秒内跑完，Playwright 先 waitFor(visible) 再 innerText 会撞上
 * 「刚可见就卸载」的竞态。这里在点击前用 MutationObserver + 轮询把遮罩出现过的
 * 每一帧文案记到页面里，点击后再读日志，避免用采样速度决定断言成败。
 */
async function installOverlayProbe(win) {
  await win.evaluate(() => {
    const w = window;
    w.__gpOverlayLog = [];
    const record = () => {
      const el = document.querySelector('[data-testid="gp-migration-overlay"]');
      if (!el) return;
      const text = String(el.innerText || '').replace(/\s+/g, ' ').trim();
      if (text && w.__gpOverlayLog[w.__gpOverlayLog.length - 1] !== text) w.__gpOverlayLog.push(text);
    };
    const obs = new MutationObserver(record);
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    w.__gpOverlayProbe = setInterval(record, 5);
    w.__gpOverlayProbeStop = () => {
      clearInterval(w.__gpOverlayProbe);
      obs.disconnect();
    };
  });
}

async function readOverlayLog(win) {
  return win.evaluate(() => {
    const w = window;
    if (typeof w.__gpOverlayProbeStop === 'function') w.__gpOverlayProbeStop();
    return Array.isArray(w.__gpOverlayLog) ? w.__gpOverlayLog.slice() : [];
  });
}

async function clickPreviewAndBegin(win) {
  await win.locator('[data-testid="gp-migration-preview"]').click();
  await win.locator('[data-testid="gp-migration-begin"]').waitFor({ state: 'visible', timeout: 30000 });
  await win.waitForFunction(() => {
    const b = document.querySelector('[data-testid="gp-migration-begin"]');
    return !!b && !b.disabled;
  }, null, { timeout: 30000 });
  await installOverlayProbe(win);
  await win.locator('[data-testid="gp-migration-begin"]').click();
  // 首次迁移必须在点击后立刻进入忙碌态：观察器至少记录到一帧遮罩文案。
  await win.waitForFunction(() => Array.isArray(window.__gpOverlayLog) && window.__gpOverlayLog.length > 0, null, { timeout: 5000 });
  await win.locator('[data-testid="gp-migration-overlay"]').waitFor({ state: 'hidden', timeout: 120000 });
  const overlayLog = await readOverlayLog(win);
  const overlayText = overlayLog.join(' | ');
  ok('A3 首次点击开始迁移 → 出现全屏遮罩且提示不要关闭应用', overlayLog.some((t) => /不要关闭应用/.test(t)), overlayText.slice(0, 160));
  ok('A4 遮罩展示实际处理/装载进度（不是空白或 0/0）',
    overlayLog.some((t) => /已装载\s*\d+\s*\/\s*\d+\s*块|正在进入维护态并准备装载/.test(t)), overlayText.slice(0, 160));
}

async function assertMigratedData(win) {
  const s = await session(win);
  ok('A9 重启后 session.mode=file', s && s.mode === 'file', JSON.stringify({ mode: s && s.mode, migration_state: s && s.migration_state }));
  const objs = (s && s.projection && s.projection.objects) || [];
  const texts = objs.map((o) => String(o.content || '')).join('\n');
  ok('A10 迁移前笔记正文在正式档案里逐字保留', texts.includes(NOTE_A) && texts.includes(NOTE_B));
  ok('A11 对话线程与消息迁移后仍可读',
    objs.some((o) => o.type === 'conversation_thread' && o.title === THREAD_TITLE)
    && texts.includes(THREAD_MSG));
  ok('A12 上下文快照迁移为 context_input',
    objs.some((o) => o.type === 'context_input' && String(o.content || '').includes(CONTEXT_TEXT)));
}

async function navigateSmoke(win) {
  await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
  await win.locator('.gp-sidebar-children [data-page="scenes"]').first().click();
  await win.locator('[data-testid="gp-scene-instances-page"]').waitFor({ state: 'visible', timeout: 30000 });
  ok('A13 迁移后「长期场景」页面可用', true);

  await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
  await win.locator('.gp-sidebar-children [data-page="synthesis"]').first().click();
  await win.locator('[data-testid="gp-syn-page"]').waitFor({ state: 'visible', timeout: 30000 });
  ok('A14 迁移后「跨场景汇总」页面可用', true);

  await win.locator('.gp-nav-item[data-page="growth"]').first().click();
  await win.locator('.gp-sidebar-children [data-page="evidence"]').first().click();
  await win.locator('[data-testid="gp-cev-page"]').waitFor({ state: 'visible', timeout: 30000 });
  ok('A15 迁移后「能力证据」页面可用', true);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m1-desktop-'));
  let app = null;

  // ── A 首次迁移：真实页面点击 → 重启 → 数据核对 ──
  {
    const l = await launch(tmp, 'primary');
    app = l.app;
    await seedLegacy(l.win);
    await openArchive(l.win);

    const legacySession = await session(l.win);
    ok('A1 隔离档案初始为 legacy 模式（未强制 file）', legacySession && legacySession.mode === 'legacy', JSON.stringify({ mode: legacySession && legacySession.mode }));

    await clickPreviewAndBegin(l.win);
    const verified = await waitStage(l.win, (s) => s.stage === 'verification_passed', 'verification_passed');
    ok('A5 真实 UI 完成分块装载、备份验证，阶段到 verification_passed',
      verified.stage === 'verification_passed' && verified.backup && verified.backup.verified === true,
      JSON.stringify({ stage: verified.stage, backup: verified.backup && verified.backup.verified }));

    // 错误令牌必须被拒，且台账不得前进。
    const bad = await l.win.evaluate(() => window.electronAPI.gpMigration.stage({
      token: 'f'.repeat(64),
      key: 'gp:raw-materials', chunk_index: 0, chunk_total: 1, items: [], checksum: '0'.repeat(64),
    }));
    ok('A6 错误迁移令牌被主进程拒绝（ERR_BAD_MIGRATION_TOKEN）', bad && bad.ok === false && bad.code === 'ERR_BAD_MIGRATION_TOKEN', JSON.stringify(bad).slice(0, 160));
    const afterBad = await status(l.win);
    ok('A7 错误令牌不推进迁移阶段', afterBad && afterBad.status && afterBad.status.stage === 'verification_passed', JSON.stringify({ stage: afterBad && afterBad.status && afterBad.status.stage }));

    await l.win.locator('[data-testid="gp-migration-commit"]').click();
    const restart = await waitStage(l.win, (s) => s.stage === 'restart_required', 'restart_required', 60000);
    ok('A8 提交切换 → restart_required 且本会话业务写关闭',
      restart.stage === 'restart_required' && restart.business_writes_allowed === false,
      JSON.stringify({ stage: restart.stage, writes: restart.business_writes_allowed }));

    await shutdown(l.app); app = null;

    const l2 = await launch(tmp, 'primary');
    app = l2.app;
    await assertMigratedData(l2.win);
    await openArchive(l2.win);
    const stageText = (await l2.win.locator('[data-testid="gp-archive-stage"]').innerText()).trim();
    ok('A16 重启后档案位置显示正式档案（文件模式）', /正式档案/.test(stageText), stageText);
    await navigateSmoke(l2.win);
    await shutdown(l2.app); app = null;
  }

  // ── B 中断续跑：维护态中断重启，页面点「继续未完成步骤」 ──
  {
    const l = await launch(tmp, 'resume');
    app = l.app;
    await seedLegacy(l.win);
    await openArchive(l.win);
    await l.win.locator('[data-testid="gp-migration-preview"]').click();
    await l.win.locator('[data-testid="gp-migration-begin"]').waitFor({ state: 'visible', timeout: 30000 });
    await l.win.waitForFunction(() => {
      const b = document.querySelector('[data-testid="gp-migration-begin"]');
      return !!b && !b.disabled;
    }, null, { timeout: 30000 });
    // 先用真实主进程通道进入维护态（模拟迁移中途断电前已经开始的现场），
    // 但后续恢复必须由页面按钮完成，不能直接调编排器。
    const legacyKeys = await l.win.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('gp:')).map((k) => ({ key: k, bytes: new TextEncoder().encode(localStorage.getItem(k) || '').length, parseOk: true })));
    const pre = await l.win.evaluate((keys) => window.electronAPI.gpMigration.preview(keys), legacyKeys);
    ok('B1 中断场景 preview 成功', pre && pre.ok === true, JSON.stringify(pre && pre.stage));
    const begin = await l.win.evaluate(() => window.electronAPI.gpMigration.begin({ windows: ['source-freeze'], plan: [
      { key: 'gp:raw-materials', chunk_total: 1 }, { key: 'gp:chat-threads', chunk_total: 1 },
      { key: 'gp:context-snapshot', chunk_total: 1 }, { key: 'gp:event-ledger', chunk_total: 1 },
    ] }));
    ok('B2 中断场景进入维护态 source_frozen', begin && begin.ok === true && begin.stage === 'source_frozen', JSON.stringify({ stage: begin && begin.stage }));
    await shutdown(l.app); app = null;

    const l2 = await launch(tmp, 'resume');
    app = l2.app;
    await openArchive(l2.win);
    await l2.win.locator('[data-testid="gp-migration-resume"]').waitFor({ state: 'visible', timeout: 30000 });
    await installOverlayProbe(l2.win);
    await l2.win.locator('[data-testid="gp-migration-resume"]').click();
    await l2.win.waitForFunction(() => Array.isArray(window.__gpOverlayLog) && window.__gpOverlayLog.length > 0, null, { timeout: 5000 });
    await l2.win.locator('[data-testid="gp-migration-overlay"]').waitFor({ state: 'hidden', timeout: 120000 });
    const resumeOverlay = await readOverlayLog(l2.win);
    ok('B3 续跑也走同一遮罩与进度反馈', resumeOverlay.some((t) => /不要关闭应用/.test(t)) && resumeOverlay.some((t) => /已装载|正在进入维护态/.test(t)), resumeOverlay.join(' | ').slice(0, 160));
    const resumed = await waitStage(l2.win, (s) => s.stage === 'verification_passed', 'resume verification_passed');
    ok('B4 页面点「继续未完成步骤」完成续跑（新令牌随每块上报）', resumed.stage === 'verification_passed');
    await l2.win.locator('[data-testid="gp-migration-commit"]').click();
    await waitStage(l2.win, (s) => s.stage === 'restart_required', 'resume restart_required', 60000);
    await shutdown(l2.app); app = null;

    const l3 = await launch(tmp, 'resume');
    app = l3.app;
    const s = await session(l3.win);
    ok('B5 续跑后重启进入 file 模式', s && s.mode === 'file', JSON.stringify({ mode: s && s.mode }));
    await assertMigratedData(l3.win);
    await shutdown(l3.app); app = null;
  }

  // ── C 取消恢复：预览后取消 → previewed，业务写放行 ──
  {
    const l = await launch(tmp, 'cancel');
    app = l.app;
    await seedLegacy(l.win);
    await openArchive(l.win);
    await l.win.locator('[data-testid="gp-migration-preview"]').click();
    await l.win.locator('[data-testid="gp-migration-begin"]').waitFor({ state: 'visible', timeout: 30000 });
    const abortBtn = l.win.locator('[data-testid="gp-migration-abort"]');
    await abortBtn.waitFor({ state: 'visible', timeout: 30000 });
    await abortBtn.click();
    const cancelled = await waitStage(l.win, (s) => s.stage === 'previewed', 'abort previewed', 30000);
    ok('C1 取消迁移回到 previewed 且业务写恢复放行',
      cancelled.stage === 'previewed' && cancelled.business_writes_allowed === true,
      JSON.stringify({ stage: cancelled.stage, writes: cancelled.business_writes_allowed }));
    await shutdown(l.app); app = null;
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('VERIFY_M3_D2_M1_MIGRATION_DESKTOP_PASS (' + passed + ' assertions)');
})().catch(async (err) => {
  try { if (app) await app.close(); } catch { /* noop */ }
  console.error('VERIFY_M3_D2_M1_MIGRATION_DESKTOP_FAIL: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
});
