'use strict';

/**
 * 回归：用户报告的两个「点了没反应」（2026-12-17）。
 *
 * 1) 底部待确认浮条的「再暂缓」在**暂缓到期**项上点不动：
 *    暂缓到期项走 deferred→deferred 自转移，`ALLOWED_TRANSITIONS.deferred` 曾经不含
 *    'deferred'，`transitionProposalRecord` 抛 ERR_PROPOSAL_INVALID_STATE，onClick 未捕获。
 * 2) 「我的 → 连接与模型 → TimeRing MCP → 开启共享」在未迁移（legacy）档案上永远失败：
 *    `gp:mcp:enable` 曾沿用文件权威门（ERR_NOT_MIGRATED），而共享快照只活在主进程内存。
 *
 * 本脚本刻意**不加 `--gp-storage-mode=file`**，跑的就是用户真实所处的 legacy 档案模式。
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

let passed = 0;
function ok(name, cond, extra) {
  if (cond) { passed += 1; console.log('[PASS] ' + name + (extra ? ' :: ' + extra : '')); }
  else { throw new Error('[FAIL] ' + name + (extra ? ' :: ' + extra : '')); }
}

async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try { return await handler({ sender: wc }, opts.arg); } catch (e) { return { __threw: String((e && e.message) || e) }; }
  }, { channel, arg: arg === undefined ? null : arg });
}

const NOW = () => new Date().toISOString();

/** 合法最小 insight 候选对象（InsightSchema） */
function minimalInsight() {
  const id = crypto.randomUUID();
  const at = NOW();
  return {
    id,
    type: 'insight',
    created_at: at,
    updated_at: at,
    source: 'ai-proposal',
    status: 'active',
    confidence: 0.7,
    tags: [],
    content: '回归用候选认识',
    supporting_evidence_ids: [],
    insight_status: 'candidate',
  };
}

/** 一条「暂缓已到期」的 ProposalRecord（review_after 在 1 小时前） */
function dueDeferredRecord() {
  const at = NOW();
  const past = new Date(Date.now() - 3600_000).toISOString();
  return {
    id: crypto.randomUUID(),
    type: 'proposal_record',
    record_domain: 'workspace_candidate',
    schema_version: 'gp-proposal-record-v1',
    object_type: 'insight',
    proposed_object: minimalInsight(),
    rationale: '暂缓到期回归项',
    impact: 'low',
    proposal_status: 'deferred',
    deferred_at: past,
    review_after: past,
    created_at: past,
    updated_at: past,
  };
}

function readProposals(page, id) {
  return page.evaluate((pid) => {
    const raw = localStorage.getItem('gp:proposals');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const data = parsed && parsed.data ? parsed.data : parsed;
    return data[pid] || null;
  }, id);
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-defer-legacy-'));
  const ud = path.join(tmp, 'ud');
  fs.mkdirSync(ud, { recursive: true });

  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud], // 注意：不带 --gp-storage-mode=file
  });
  const win = await app.firstWindow();
  const pageErrors = [];
  win.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await win.waitForTimeout(1500);

  // ── 0) 确认这次跑的就是 legacy 档案（用户真实环境） ──
  const session = await win.evaluate(async () => {
    const s = await window.electronAPI.gpData.session();
    return { ok: s && s.ok, mode: s && s.mode, code: s && s.code };
  });
  ok('L1 未迁移档案（legacy）下运行', session.mode === 'legacy', JSON.stringify(session));

  // ── 1) 种入一条「暂缓已到期」候选，重载后在「待确认」页出现 ──
  const record = dueDeferredRecord();
  await win.evaluate((rec) => {
    const raw = localStorage.getItem('gp:proposals');
    const parsed = raw ? JSON.parse(raw) : null;
    const wrapped = parsed && parsed.data ? parsed : { v: 2, data: {} };
    wrapped.data[rec.id] = rec;
    localStorage.setItem('gp:proposals', JSON.stringify(wrapped));
  }, record);
  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  // v8 之后：页面常驻浮条取消，待确认只从侧栏「待确认」进（导航徽标是唯一的数字）。
  await win.locator('.gp-nav-item[data-page="confirmations"]').first().click();
  await win.waitForSelector('[data-testid="gp-confirmation-center"]', { timeout: 15000 });
  const row = win.locator(`[data-confirmation-key]`).first();
  await row.waitFor({ state: 'visible', timeout: 15000 });
  const rowText = (await row.innerText()).replace(/\s+/g, ' ');
  ok('L2 暂缓到期项在「待确认」页里可见（标着暂缓到期）', /暂缓到期/.test(rowText), rowText.slice(0, 90));

  // 打开这一条的门面板，用其中的「暂缓」重新暂缓（原浮条的「再暂缓」已取消）
  await row.getByRole('button', { name: '看看' }).click({ timeout: 8000 });
  const deferBtn = win.getByRole('button', { name: '暂缓', exact: true });
  await deferBtn.waitFor({ state: 'visible', timeout: 10000 });
  ok('L3 「暂缓」按钮在门面板里可点（未 disabled）', await deferBtn.isEnabled(), '');

  // ── 2) 第一次点「暂缓」：不再抛 ERR_PROPOSAL_INVALID_STATE ──
  pageErrors.length = 0;
  await deferBtn.click({ timeout: 8000 });
  await win.waitForTimeout(900);
  const afterFirst = await readProposals(win, record.id);
  ok(
    'L4 再暂缓成功：状态仍为 deferred（自转移不再被拒）',
    afterFirst && afterFirst.proposal_status === 'deferred',
    JSON.stringify(afterFirst && afterFirst.proposal_status),
  );
  const reviewAfter = afterFirst && afterFirst.review_after ? Date.parse(afterFirst.review_after) : NaN;
  ok(
    'L5 再暂缓刷新了回看时间（推到未来约 7 天）',
    Number.isFinite(reviewAfter) && reviewAfter > Date.now() + 6 * 86400_000,
    afterFirst && afterFirst.review_after,
  );
  ok('L6 再暂缓没有把领域异常抛到页面（无 pageerror）', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 160));
  const errBox = win.locator('[data-testid="gp-confirm-error"]');
  ok('L7 门面板没有显示错误提示', (await errBox.count()) === 0, (await errBox.count()) ? await errBox.innerText() : '');
  ok(
    'L8 暂缓后这一条从列表里退场（不再催促）',
    (await win.locator(`[data-confirmation-key]`).count()) === 0,
    await win.locator('[data-testid="gp-confirmation-center"]').innerText().then((t) => t.slice(0, 120)),
  );

  // ── 3) 再暂缓没有次数上限：重新到期后仍能再暂缓一次 ──
  await win.evaluate((rec) => {
    const raw = localStorage.getItem('gp:proposals');
    const parsed = raw ? JSON.parse(raw) : null;
    const wrapped = parsed && parsed.data ? parsed : { v: 2, data: {} };
    const cur = wrapped.data[rec.id];
    cur.review_after = new Date(Date.now() - 60_000).toISOString();
    wrapped.data[rec.id] = cur;
    localStorage.setItem('gp:proposals', JSON.stringify(wrapped));
  }, record);
  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await win.locator('.gp-nav-item[data-page="confirmations"]').first().click();
  await win.waitForSelector('[data-testid="gp-confirmation-center"]', { timeout: 15000 });
  const row2 = win.locator('[data-confirmation-key]').first();
  await row2.waitFor({ state: 'visible', timeout: 15000 });
  await row2.getByRole('button', { name: '看看' }).click({ timeout: 8000 });
  pageErrors.length = 0;
  const defer2 = win.getByRole('button', { name: '暂缓', exact: true });
  await defer2.waitFor({ state: 'visible', timeout: 10000 });
  await defer2.click({ timeout: 8000 });
  await win.waitForTimeout(900);
  const afterSecond = await readProposals(win, record.id);
  ok(
    'L9 第二次再暂缓同样成功（无次数上限）',
    afterSecond && afterSecond.proposal_status === 'deferred' && Date.parse(afterSecond.review_after) > Date.now(),
    afterSecond && afterSecond.review_after,
  );
  ok('L10 第二次也没有 pageerror', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 160));

  // ── 4) legacy 档案下「开启共享」真的能开 ──
  await win.locator('button.gp-sidebar-profile').first().click();
  await win.waitForSelector('[data-testid="gp-profile-page"]', { timeout: 15000 });
  await win.locator('[data-testid="gp-profile-tab-model-data"]').click();
  await win.waitForSelector('[data-testid="gp-mcp-panel"]', { timeout: 15000 });
  const panel = win.locator('[data-testid="gp-mcp-panel"]');
  ok('L11 面板能读到本机共享通道（data-bridge=ok）', (await panel.getAttribute('data-bridge')) === 'ok', '');
  ok('L12 初始为默认关闭', /默认关闭/.test(await win.locator('[data-testid="gp-mcp-state"]').innerText()), '');

  await win.locator('[data-testid="gp-mcp-toggle"]').click();
  await win.waitForSelector('[data-testid="gp-mcp-endpoint"]', { timeout: 15000 });
  const stateAfter = (await win.locator('[data-testid="gp-mcp-state"]').innerText()).trim();
  ok('L13 legacy 档案下开启共享成功（不再是 ERR_NOT_MIGRATED）', /共享已开启/.test(stateAfter), stateAfter);
  const mcpError = win.locator('[data-testid="gp-mcp-error"]');
  ok('L14 开启过程没有错误文案', (await mcpError.count()) === 0, (await mcpError.count()) ? await mcpError.innerText() : '');
  const endpoint = (await win.locator('[data-testid="gp-mcp-endpoint"]').innerText()).trim();
  ok('L15 拿到本机端点', /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(endpoint), endpoint);
  ok('L16 首次开启显示一次性令牌', (await win.locator('[data-testid="gp-mcp-token"]').count()) === 1, '');

  // ── 5) legacy 下发布与暂停都走同一条内存快照路径 ──
  const publish = await invoke(app, 'gp:mcp:publish', { time_zone: 'Asia/Shanghai', plans: [] });
  ok('L17 legacy 下发布被接受（快照只在内存，不依赖文件权威）', publish && publish.ok === true, JSON.stringify(publish).slice(0, 120));
  const status = await invoke(app, 'gp:mcp:status');
  ok('L18 状态可见且已开启', status && status.enabled === true && !!status.endpoint, JSON.stringify({ enabled: status.enabled, endpoint: status.endpoint }));

  await win.locator('[data-testid="gp-mcp-toggle"]').click();
  await win.waitForTimeout(900);
  const paused = (await win.locator('[data-testid="gp-mcp-state"]').innerText()).trim();
  ok('L19 暂停共享在 legacy 下同样生效', /默认关闭/.test(paused), paused);

  await app.close();
  console.log(`VERIFY_CONFIRM_DEFER_MCP_LEGACY_PASS (${passed} assertions)`);
  console.log('TMP=' + tmp);
}

main().catch((err) => {
  console.log('VERIFY_CONFIRM_DEFER_MCP_LEGACY_FAIL');
  console.log(err && err.stack);
  process.exitCode = 1;
});
