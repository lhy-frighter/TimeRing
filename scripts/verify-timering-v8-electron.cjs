'use strict';
/**
 * V8 E1：来源经验 → 当前视口草稿 → 确认新行动 → 从成长页回看旧行动与旧复盘。
 * 使用生产构建、隔离 file userData、真实渲染与 IPC；只播种输入行动/复盘。
 * 运行：node scripts/verify-timering-v8-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'artifacts', 'timering-v8', 'electron');
fs.mkdirSync(OUT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-v8-e1-'));
const userData = path.join(tmp, 'ud');
fs.mkdirSync(userData, { recursive: true });
const checks = [];
const browserErrors = [];
function ok(name, condition, extra) {
  checks.push({ name, pass: !!condition, extra: extra || '' });
  console.log(`${condition ? '[PASS]' : '[FAIL]'} ${name}${extra ? ' ' + extra : ''}`);
  if (!condition) throw new Error(`断言失败: ${name}`);
}
const objects = (s) => ((s && s.projection && s.projection.objects) || []);
const actions = (s) => objects(s).filter((o) => o.type === 'action' && o.status === 'active');
const session = (win) => win.evaluate(() => window.electronAPI.gpData.session());
async function command(win, command, input, key) {
  const result = await win.evaluate(async (payload) => window.electronAPI.gpData.command(payload), {
    command, scope: 'local', input, idempotencyKey: key,
  });
  if (!result || result.ok !== true) throw new Error(`${command}: ${JSON.stringify(result).slice(0, 400)}`);
  return result;
}
async function launch(recordVideo) {
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${userData}`, '--gp-storage-mode=file'],
    ...(recordVideo ? { recordVideo: { dir: OUT, size: { width: 1440, height: 900 }, showActions: { duration: 500, position: 'top-right', fontSize: 18 } } } : {}),
  });
  const win = await app.firstWindow();
  await win.setViewportSize({ width: 1440, height: 900 });
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  win.on('pageerror', (e) => browserErrors.push(String(e && e.message || e)));
  win.on('console', (m) => { if (m.type() === 'error') browserErrors.push(m.text()); });
  win.on('requestfailed', (request) => browserErrors.push(`${request.url()} ${request.failure()?.errorText || 'REQUEST_FAILED'}`));
  // 隔离验链没有 Ollama；仅让可选模型探测返回空列表，不替代任何业务 IPC 或数据。
  await win.route('http://localhost:11434/api/tags', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"models":[]}' }));
  return { app, win };
}
function readWrap(name) {
  const p = path.join(userData, 'growth-data', name);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')).data : null;
}
async function nav(win, label) {
  await win.locator('.gp-nav-item', { hasText: label }).first().click();
  await win.waitForTimeout(250);
}

async function main() {
  const sourceTitle = '检查参数变化对结果的影响';
  const sourceReflection = '上次先固定其他变量，再逐组调整参数，最后比较误差。模型参数灵敏度要逐组记录。';
  const targetTitle = '检验模型参数灵敏度';
  const confirmedTitle = '逐组检验模型参数并记录误差';
  let app;
  let win;
  let video;
  let newActionId = null;
  let failure = null;
  try {
    ({ app, win } = await launch(true));
    video = win.video();
    const old = await command(win, 'CreateAction', { title: sourceTitle }, 'v8-e1-source-create');
    const sourceActionId = old.object.id;
    await command(win, 'CompleteAction', { action_id: sourceActionId, completion_mode: 'direct' }, 'v8-e1-source-done');
    await command(win, 'AddReflectionToCompletedAction', { action_id: sourceActionId, content: sourceReflection }, 'v8-e1-source-reflection');
    const target = await command(win, 'CreateAction', { title: targetTitle }, 'v8-e1-target-create');
    const targetActionId = target.object.id;
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });

    await nav(win, '此刻');
    const longer = win.locator('details.gp-now-details');
    if (await longer.count() > 0 && (await longer.getAttribute('open')) === null) {
      await longer.locator('summary').first().click();
    }
    await win.waitForSelector('#gp-recall-task-pick', { timeout: 20000 });
    await win.selectOption('#gp-recall-task-pick', targetActionId);
    await win.waitForSelector('#gp-experience-reference', { timeout: 20000 });
    const before = await session(win);
    const beforeCount = actions(before).length;
    await win.locator('#gp-experience-reference').scrollIntoViewIfNeeded();
    await win.screenshot({ path: path.join(OUT, '01-source-card.png') });
    await win.locator('#gp-experience-reference').click();
    const afterReference = await session(win);
    ok('E1-1 参考这条不创建行动', actions(afterReference).length === beforeCount, `actions=${beforeCount}`);
    await win.locator('#gp-experience-adopt').click();
    const drawer = win.locator('#gp-experience-recall [data-testid="gp-draft-drawer"]');
    await drawer.waitFor({ state: 'visible', timeout: 10000 });
    await win.waitForTimeout(350);
    ok('E1-2 编辑区就地出现在经验卡内', await drawer.count() === 1 && await win.locator('[data-testid="gp-draft-drawer"]').count() === 1);
    const input = drawer.locator('[data-testid="gp-draft-title-input"]');
    const box = await input.boundingBox();
    ok('E1-3 标题输入在当前视口可见', !!box && box.y >= 0 && box.y + box.height <= 900, box ? `y=${Math.round(box.y)}` : 'no-box');
    ok('E1-4 文案如实说明保存的是草稿', (await drawer.innerText()).includes('已加入草稿') && (await drawer.innerText()).includes('确认后才会创建行动'));
    await input.fill(confirmedTitle);
    await win.screenshot({ path: path.join(OUT, '02-inline-draft.png') });
    await drawer.locator('[data-testid="gp-draft-retry"]').click();
    await win.waitForSelector('[data-testid="gp-now-action-confirmed"]', { state: 'attached', timeout: 20000 });
    await win.waitForSelector('[data-testid="gp-now-action-confirmed"]', { timeout: 20000 });
    const pageConfirmation = win.locator('[data-testid="gp-now-action-confirmed"]');
    const confirmationBox = await pageConfirmation.boundingBox();
    ok('E1-5a 创建回执仍在当前视口可见', await pageConfirmation.isVisible() && !!confirmationBox && confirmationBox.y >= 0 && confirmationBox.y + confirmationBox.height <= 900, confirmationBox ? `y=${Math.round(confirmationBox.y)}` : 'no-box');
    const afterCreate = await session(win);
    ok('E1-5 确认后只新增一条行动', actions(afterCreate).length === beforeCount + 1);
    const created = actions(afterCreate).find((a) => a.title === confirmedTitle);
    ok('E1-6 新行动有真实持久 ID', !!created && /^[0-9a-f-]{36}$/i.test(created.id));
    newActionId = created.id;
    ok('E1-7 新行动 why_ref_ids 指向旧行动', Array.isArray(created.why_ref_ids) && created.why_ref_ids.includes(sourceActionId), JSON.stringify(created.why_ref_ids));
    const drafts = readWrap('action-drafts.json') || {};
    ok('E1-8 已确认草稿不再残留', !Object.values(drafts).some((d) => d && d.title === confirmedTitle));
    await win.screenshot({ path: path.join(OUT, '03-action-confirmed.png') });

    await nav(win, '成长');
    const link = win.locator(`[data-testid="gp-experience-link-${newActionId}"]`);
    await link.waitFor({ state: 'visible', timeout: 20000 });
    await link.scrollIntoViewIfNeeded();
    await link.locator('summary').click();
    await link.locator('.gp-experience-link-source-note').waitFor({ state: 'visible' });
    const linkText = await link.innerText();
    ok('E1-9 从后来行动回看来源行动', linkText.includes(sourceTitle) && linkText.includes(confirmedTitle));
    ok('E1-10 回看包含旧经验原文而非生成总结', linkText.includes(sourceReflection));
    ok('E1-11 复盘缺失不误报有帮助', linkText.includes('尚未记录这次行动的复盘'));
    await win.screenshot({ path: path.join(OUT, '04-growth-source-trace.png'), fullPage: true });
  } catch (error) {
    failure = String(error && error.stack || error);
    console.error(failure);
    if (win) {
      const diagnostic = await win.evaluate(() => {
        const select = document.querySelector('#gp-recall-task-pick');
        const hero = document.querySelector('[aria-hidden="true"] > div');
        const canvas = document.querySelector('canvas');
        const chain = [];
        let node = select;
        while (node) {
          const s = getComputedStyle(node);
          chain.push({ tag: node.tagName, id: node.id, cls: node.className, display: s.display, visibility: s.visibility, opacity: s.opacity, height: s.height, overflow: s.overflow });
          node = node.parentElement;
        }
        const styleOf = (el) => el ? { rect: el.getBoundingClientRect().toJSON(), opacity: getComputedStyle(el).opacity, zIndex: getComputedStyle(el).zIndex, position: getComputedStyle(el).position, transform: getComputedStyle(el).transform } : null;
        return { chain, hero: styleOf(hero), canvas: styleOf(canvas), bodyText: document.body.innerText.slice(0, 1600) };
      }).catch((e) => ({ diagnosticError: String(e) }));
      fs.writeFileSync(path.join(OUT, 'failure-dom.json'), JSON.stringify(diagnostic, null, 2));
      await win.screenshot({ path: path.join(OUT, 'failure.png'), fullPage: true }).catch(() => {});
    }
  } finally {
    if (app) await app.close().catch(() => {});
    if (video) await video.saveAs(path.join(OUT, 'E1-source-to-action.webm')).catch((e) => console.error('video:', e));
  }

  // 冷重启：同一份隔离数据仍能回看，证明不是内存态。
  if (newActionId && !failure) {
    try {
      const cold = await launch(false);
      await nav(cold.win, '成长');
      const persisted = cold.win.locator(`[data-testid="gp-experience-link-${newActionId}"]`);
      await persisted.waitFor({ state: 'visible', timeout: 20000 });
      await persisted.locator('summary').click();
      ok('E1-13 冷重启后来源联系与经验仍可回看', (await persisted.innerText()).includes(sourceReflection));
      await cold.win.screenshot({ path: path.join(OUT, '05-growth-cold-restart.png'), fullPage: true });
      await cold.app.close();
    } catch (error) {
      failure = String(error && error.stack || error);
      console.error(failure);
    }
  }
  if (!failure) ok('E1-12 主链与冷重启无 renderer 错误', browserErrors.length === 0, browserErrors.join(' | ').slice(0, 500));
  const report = { suite: 'timering-v8-e1', checks, browserErrors, userData, newActionId, failure };
  fs.writeFileSync(path.join(OUT, 'E1-report.json'), JSON.stringify(report, null, 2));
  console.log(failure ? 'VERIFY_TIMERING_V8_E1_FAIL' : 'VERIFY_TIMERING_V8_E1_PASS');
  console.log(`[artifacts] ${OUT}`);
  process.exitCode = failure ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
