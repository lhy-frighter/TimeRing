'use strict';
/* TimeRing V8 四页桌面/窄屏视觉证据：隔离 userData + 真实 file/IPC。 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'artifacts', 'timering-v8', 'visual');
fs.mkdirSync(OUT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-timering-v8-visual-'));
const userData = path.join(tmp, 'ud');
fs.mkdirSync(userData, { recursive: true });
const checks = [];
const errors = [];
const pages = [];
function ok(name, condition, extra) {
  checks.push({ name, pass: !!condition, extra: extra || '' });
  console.log(`${condition ? '[PASS]' : '[FAIL]'} ${name}${extra ? ' ' + extra : ''}`);
  if (!condition) throw new Error(name);
}
async function invoke(app, channel, arg, filePath) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    const previous = dialog.showOpenDialog;
    if (opts.filePath) dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [opts.filePath] });
    try {
      const handler = ipcMain._invokeHandlers.get(opts.channel);
      return await handler({ sender: BrowserWindow.getAllWindows()[0].webContents }, opts.arg);
    } finally { dialog.showOpenDialog = previous; }
  }, { channel, arg: arg ?? null, filePath: filePath ?? null });
}
async function command(app, name, input, key) {
  const r = await invoke(app, 'gp:data:command', { command: name, scope: 'local', input, idempotencyKey: key });
  if (!r?.ok) throw new Error(`${name}: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}
const objects = (s) => s?.projection?.objects || [];
const first = (s, type) => objects(s).find((o) => o.type === type);
async function nav(win, page) {
  await win.locator(`.gp-nav-item[data-page="${page}"]`).click();
  await win.waitForFunction((p) => document.documentElement.dataset.gpPage === p, page);
  await win.waitForTimeout(1400);
}
async function capture(win, page, suffix, cta, fixture = {}) {
  await nav(win, page);
  if (suffix === 'desktop' && page === 'growth') {
    await win.waitForFunction(() => {
      const canvas = document.querySelector('canvas');
      const state = canvas?.dataset.hourglassState;
      return (state === 'flowing_infinity' || state === 'steady_or_reversed') && Number(canvas?.dataset.morphProgress) >= 0.999;
    }, null, { timeout: 15000 });
  }
  if (page === 'knowledge') {
    const doc = win.locator(`[data-knowledge-doc="${fixture.documentId}"]`);
    await doc.waitFor({ state: 'visible', timeout: 5000 });
    await doc.click();
    const unit = win.locator(`[data-knowledge-unit="${fixture.unitId}"]`);
    await unit.waitFor({ state: 'visible', timeout: 5000 });
    await unit.click();
    await win.locator('[data-testid="gp-knowledge-return-source"]').waitFor({ state: 'visible', timeout: 5000 });
    try {
      await win.waitForFunction(() => {
        const canvas = document.querySelector('canvas');
        return canvas?.dataset.hourglassForm === 'knowledge' && Number(canvas.dataset.particleCount) > 0;
      }, null, { timeout: 5000 });
    } catch (error) {
      const debug = await win.evaluate(() => ({
        anchors: [...document.querySelectorAll('[data-sand-anchor]')].map((el) => {
          const rect = el.getBoundingClientRect(); const style = getComputedStyle(el);
          return { anchor: el.getAttribute('data-sand-anchor'), kind: el.getAttribute('data-sand-kind'), active: el.getAttribute('data-sand-active'), rect: { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width, height: rect.height }, position: style.position, transform: style.transform, opacity: style.opacity };
        }),
        canvas: (() => { const c = document.querySelector('canvas'); return c ? { ...c.dataset } : null; })(),
        viewport: { width: innerWidth, height: innerHeight }, scrollY,
      }));
      console.log('[DEBUG] knowledge anchors', JSON.stringify(debug));
      throw error;
    }
  }
  const metrics = await win.evaluate(() => {
    const canvas = document.querySelector('canvas');
    return {
      width: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      canvasCount: document.querySelectorAll('canvas').length,
      canvas: canvas ? { ...canvas.dataset } : null,
      main: !!document.querySelector('main'),
    };
  });
  ok(`${suffix}/${page} 无横向溢出`, metrics.scrollWidth <= metrics.width + 1, JSON.stringify(metrics));
  ok(`${suffix}/${page} 同一WebGL画布`, metrics.canvasCount === 1);
  if (suffix === 'desktop' && ['workspace', 'workbench', 'scenes', 'synthesis', 'knowledge', 'evidence', 'skills', 'profile'].includes(page)) {
    const quiet = await win.evaluate(() => {
      const app = document.querySelector('.gp-app');
      const bg = app?.querySelector('.gp-bgfx');
      const hero = app?.querySelector('.gp-hero-backdrop');
      return {
        timeField: app?.getAttribute('data-time-field'),
        bgHidden: bg ? getComputedStyle(bg).display === 'none' : false,
        heroOpacity: hero ? getComputedStyle(hero).opacity : null,
      };
    });
    ok(`${suffix}/${page} 云场可见且旧几何底纹已隐藏`, quiet.timeField === 'cloud' && quiet.bgHidden && Number(quiet.heroOpacity) > 0, JSON.stringify(quiet));
  }
  if (suffix === 'desktop') {
    if (page === 'now') {
      ok('此刻保持可辨的直立沙漏', metrics.canvas?.glassVisible === 'true' && Number(metrics.canvas?.morphProgress) < 0.1, JSON.stringify(metrics.canvas));
    }
    if (page === 'growth') ok('成长已进入无限形态', Number(metrics.canvas?.morphProgress) >= 0.999, JSON.stringify(metrics.canvas));
    if (page === 'workspace') {
      ok('workspace 汇流态可见', metrics.canvas?.hourglassForm === 'workspace' && metrics.canvas?.glassVisible === 'false');
      const current = await win.locator('.gp-v6-workspace-focus-object').innerText();
      ok('workspace 显示真实任务与上次摘要', current.includes('敏感性分析迭代') && current.includes('继续比较每组参数对结果的影响'), current.slice(0, 240));
    }
    if (page === 'now') ok('此刻显示真实当前行动', (await win.locator('#gp-now-focus-title').innerText()).includes('验证一组变量并记录结果'));
    if (page === 'growth') {
      await win.locator(`[data-testid="gp-experience-link-${fixture.targetId}"]`).waitFor({ state: 'visible', timeout: 10000 });
      ok('成长∞不被沙漏翻转动画带走', Math.abs(Number(metrics.canvas?.infinityFlip || 0)) < 0.001, JSON.stringify(metrics.canvas));
    }
  }
  if (cta) await win.locator(cta).first().click({ trial: true, timeout: 5000 });
  if (suffix === 'reduced') {
    let before = await win.evaluate(() => ({ ...document.querySelector('canvas')?.dataset }));
    await win.waitForTimeout(350);
    let after = await win.evaluate(() => ({ ...document.querySelector('canvas')?.dataset }));
    /* demand 模式允许锚点/折叠变化触发一帧补偿；必须随后稳定，且时间源不得前进。 */
    for (let attempt = 0; attempt < 3 && before.frames !== after.frames; attempt += 1) {
      before = after;
      await win.waitForTimeout(350);
      after = await win.evaluate(() => ({ ...document.querySelector('canvas')?.dataset }));
    }
    ok(`${page} reduced-motion 停止连续时钟`, after.reducedMotion === 'true' && before.frames === after.frames && before.clock === after.clock, JSON.stringify({ before, after }));
  }
  const file = `${suffix}-${page}.png`;
  await win.screenshot({ path: path.join(OUT, file), fullPage: false });
  pages.push({ page, suffix, file, metrics });
}
async function captureWorkspaceSubpage(win, page) {
  await nav(win, 'workspace');
  const item = win.locator(`button[data-page="${page}"]`).first();
  await item.waitFor({ state: 'visible', timeout: 5000 });
  await item.click();
  await win.waitForFunction((p) => document.documentElement.dataset.gpPage === p, page);
  await win.waitForTimeout(900);
  const metrics = await win.evaluate(() => {
    const canvas = document.querySelector('canvas');
    return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth, canvasCount: document.querySelectorAll('canvas').length, canvas: canvas ? { ...canvas.dataset } : null };
  });
  ok(`desktop/${page} 无横向溢出`, metrics.scrollWidth <= metrics.width + 1, JSON.stringify(metrics));
  ok(`desktop/${page} 有独立时间场`, metrics.canvasCount === 1 && Number(metrics.canvas?.particleCount || 0) > 0 && metrics.canvas?.hourglassForm === page);
  await win.screenshot({ path: path.join(OUT, `desktop-${page}.png`), fullPage: false });
  pages.push({ page, suffix: 'desktop', file: `desktop-${page}.png`, metrics });
}
async function exerciseDesktopInteractions(win, fixture) {
  await nav(win, 'now');
  await win.locator('[data-testid="gp-now-primary-action"]').click();
  await win.waitForFunction(() => document.querySelector('.gp-now-details')?.open === true);
  const nowDetails = win.locator('.gp-now-details');
  await nowDetails.scrollIntoViewIfNeeded();
  ok('真实点击此刻继续展开今日安排', (await nowDetails.innerText()).includes('验证一组变量并记录结果'));
  await win.screenshot({ path: path.join(OUT, 'interaction-now-expanded.png') });

  await nav(win, 'workspace');
  await win.locator('.gp-v6-workspace-focus-object .gp-btn-primary').click();
  await win.waitForFunction(() => document.documentElement.dataset.gpPage === 'workbench', null, { timeout: 8000 });
  await win.waitForTimeout(850);
  ok('真实点击继续进入同一真实任务', (await win.locator('main').innerText()).includes('敏感性分析迭代'));
  await win.screenshot({ path: path.join(OUT, 'interaction-workbench.png') });

  await nav(win, 'knowledge');
  await win.locator(`[data-knowledge-doc="${fixture.documentId}"]`).click();
  await win.locator(`[data-knowledge-unit="${fixture.unitId}"]`).click();
  const returnSource = win.locator('[data-testid="gp-knowledge-return-source"]');
  await returnSource.waitFor({ state: 'visible' });
  await returnSource.click();
  const origin = win.locator('.gp-knowledge-origin-active');
  await origin.waitFor({ state: 'visible' });
  await win.waitForTimeout(700);
  const originState = await origin.evaluate((el) => ({ focused: document.activeElement === el, highlighted: el.classList.contains('gp-knowledge-origin-active'), text: el.textContent || '', rect: el.getBoundingClientRect().toJSON(), viewport: innerHeight }));
  ok('真实点击知识回原文同源聚焦且高亮', originState.focused && originState.highlighted && originState.text.includes('固定其他变量，只调整一个因子。') && originState.rect.bottom > 0 && originState.rect.top < originState.viewport, JSON.stringify(originState));
  await win.screenshot({ path: path.join(OUT, 'interaction-knowledge-origin.png') });

  await nav(win, 'growth');
  const link = win.locator(`[data-testid="gp-experience-link-${fixture.targetId}"]`);
  await link.scrollIntoViewIfNeeded();
  await link.locator('summary').click();
  await link.locator('.gp-experience-link-source-note').waitFor({ state: 'visible' });
  const linkText = await link.innerText();
  ok('真实展开成长联系保留来源/后来行动/旧复盘', linkText.includes('完成敏感性分析基线') && linkText.includes('验证一组变量并记录结果') && linkText.includes('先固定变量再调整，结果更稳定。下一轮只改变一个因子。'), linkText.slice(0, 500));
  await win.screenshot({ path: path.join(OUT, 'interaction-growth-link.png'), fullPage: true });
}
async function main() {
  let app;
  let win;
  let video;
  let videoFile = null;
  let failure = null;
  try {
    app = await electron.launch({ executablePath: require('electron'), cwd: ROOT, env: { ...process.env, ELECTRON_MODE: 'prod' }, args: [ROOT, `--gp-user-data=${userData}`, '--gp-storage-mode=file'], recordVideo: { dir: OUT, size: { width: 1440, height: 900 }, showActions: { duration: 500, position: 'top-right', fontSize: 18 } }, timeout: 45000 });
    win = await app.firstWindow();
    video = win.video();
    await win.setViewportSize({ width: 1440, height: 900 });
    win.on('pageerror', (e) => errors.push(String(e.message || e)));
    win.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    win.on('requestfailed', (r) => errors.push(`${r.url()} ${r.failure()?.errorText || 'REQUEST_FAILED'}`));
    // 隔离验链没有 Ollama；在首个页面业务请求前注册可选模型探测空列表。
    await win.route('http://localhost:11434/api/tags', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"models":[]}' }));
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await win.waitForTimeout(1600);
    const empty = await win.evaluate(() => ({ ...document.querySelector('canvas')?.dataset, hidden: String(document.hidden), visibility: document.visibilityState, reducedSetting: document.documentElement.dataset.reducedMotion }));
    ok('V-1 全新档案已有真实粒子', Number(empty.particleCount) > 0 && empty.hourglassForm === 'now', JSON.stringify(empty));
    await win.screenshot({ path: path.join(OUT, 'desktop-empty-now.png') });

    await command(app, 'CreateAction', { title: '完成敏感性分析基线', due_date: '2026-06-08' }, 'visual-source');
    const seededActions = await win.evaluate(() => window.electronAPI.gpData.session());
    const sourceId = objects(seededActions).find((o) => o.type === 'action' && o.title === '完成敏感性分析基线')?.id;
    await command(app, 'CompleteAction', { action_id: sourceId, completion_mode: 'direct' }, 'visual-complete');
    await command(app, 'AddReflectionToCompletedAction', { action_id: sourceId, content: '先固定变量再调整，结果更稳定。下一轮只改变一个因子。' }, 'visual-reflection');
    const savedDraft = await win.evaluate((sourceActionId) => window.electronAPI.gpData.saveDraft({
      draft_id: 'visual-linked-draft', submission_idempotency_key: 'visual-target',
      title: '验证一组变量并记录结果', due_date: '2026-06-12', source_action_ref: sourceActionId,
    }), sourceId);
    ok('视觉夹具来源草稿保存成功', savedDraft?.ok === true, JSON.stringify(savedDraft).slice(0, 300));
    await command(app, 'CreateAction', { title: '验证一组变量并记录结果', due_date: '2026-06-12' }, 'visual-target');
    const linkedSession = await win.evaluate(() => window.electronAPI.gpData.session());
    const target = objects(linkedSession).find((o) => o.type === 'action' && o.title === '验证一组变量并记录结果');
    const targetId = target?.id;
    ok('视觉夹具后来行动保留真实来源', !!targetId && Array.isArray(target.why_ref_ids) && target.why_ref_ids.includes(sourceId), JSON.stringify(target?.why_ref_ids));
    const workbench = await command(app, 'WorkbenchSessionCreate', { title: '敏感性分析迭代', request_text: '继续比较每组参数对结果的影响。', input_kind: 'other' }, 'visual-workbench');
    const workbenchId = workbench.session?.session_id;
    ok('视觉夹具工作台有真实ID', !!workbenchId);
    const file = path.join(tmp, 'notes.md');
    fs.writeFileSync(file, '# 实验笔记\n\n方法：固定其他变量，只调整一个因子。\n注意：每轮保留原始记录。\n', 'utf8');
    const preview = await invoke(app, 'gp:data:syllabus-preview', null, file);
    ok('视觉夹具资料预览可用', !!preview?.previewId && !!preview?.sourceDigest);
    const persisted = await invoke(app, 'gp:data:syllabus-persist', { previewId: preview.previewId, sourceDigest: preview.sourceDigest });
    ok('视觉夹具资料持久化成功', persisted?.ok !== false, JSON.stringify(persisted).slice(0, 240));
    const session = await win.evaluate(() => window.electronAPI.gpData.session());
    const documentId = first(session, 'document')?.id;
    ok('视觉夹具资料有真实ID', !!documentId);
    const kp = await invoke(app, 'gp:data:knowledge-preview', { document_id: documentId });
    const point = kp.points?.[0];
    ok('视觉夹具知识预览有真实来源点', !!point && point.lineNumber > 0 && !!point.excerpt);
    const proposed = await command(app, 'ProposeKnowledgeUnit', { source_document_id: documentId, source_digest: kp.source_digest, content: point.content, knowledge_kind: point.kind, line_number: point.lineNumber, paragraph_index: point.paragraphIndex, char_position: point.charPosition, excerpt: point.excerpt }, 'visual-kp');
    const proposalId = proposed.record?.id ?? proposed.objects?.[0]?.id;
    const confirmed = await command(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, 'visual-ku');
    const unitId = confirmed.objects?.find((o) => o.type === 'knowledge_unit')?.id;
    ok('视觉夹具知识单元确认成功', !!unitId);
    const fixture = { sourceId, targetId, workbenchId, documentId, unitId };
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });

    await capture(win, 'now', 'desktop', '[data-testid="gp-now-primary-action"]', fixture);
    await capture(win, 'workspace', 'desktop', '.gp-v6-workspace-focus-object .gp-btn-primary', fixture);
    await capture(win, 'knowledge', 'desktop', '[data-testid="gp-knowledge-return-source"]', fixture);
    await capture(win, 'growth', 'desktop', '.gp-stats-actions .gp-btn-primary', fixture);
    await captureWorkspaceSubpage(win, 'workbench');
    await captureWorkspaceSubpage(win, 'scenes');
    await captureWorkspaceSubpage(win, 'synthesis');
    await exerciseDesktopInteractions(win, fixture);

    await win.setViewportSize({ width: 960, height: 640 });
    await capture(win, 'now', 'compact', null, fixture);
    await capture(win, 'workspace', 'compact', null, fixture);
    await capture(win, 'knowledge', 'compact', null, fixture);
    await capture(win, 'growth', 'compact', null, fixture);

    await win.setViewportSize({ width: 390, height: 844 });
    await capture(win, 'now', 'mobile', null, fixture);
    await capture(win, 'workspace', 'mobile', null, fixture);
    await capture(win, 'knowledge', 'mobile', null, fixture);
    await capture(win, 'growth', 'mobile', null, fixture);
    await win.emulateMedia({ reducedMotion: 'reduce' });
    await capture(win, 'now', 'reduced', null, fixture);
    await capture(win, 'workspace', 'reduced', null, fixture);
    await capture(win, 'knowledge', 'reduced', null, fixture);
    await capture(win, 'growth', 'reduced', null, fixture);
    ok('V-3 四页与窄屏无renderer错误', errors.length === 0, errors.join(' | ').slice(0, 500));
  } catch (e) {
    failure = String(e.stack || e);
    console.error(failure);
    if (win) await win.screenshot({ path: path.join(OUT, 'failure.png') }).catch(() => {});
  } finally {
    if (app) await app.close().catch(() => {});
    app = null;
    if (video) {
      videoFile = path.join(OUT, failure ? 'failure.webm' : 'V8-four-page-walkthrough.webm');
      await video.saveAs(videoFile).catch((error) => { failure ||= `VIDEO_SAVE: ${String(error.stack || error)}`; });
      video = null;
    }
  }
  const report = { suite: 'timering-v8-visual', checks, pages, errors, userData, video: videoFile, failure };
  fs.writeFileSync(path.join(OUT, 'visual-report.json'), JSON.stringify(report, null, 2));
  console.log(failure ? 'VERIFY_TIMERING_V8_VISUAL_FAIL' : 'VERIFY_TIMERING_V8_VISUAL_PASS');
  console.log(`[artifacts] ${OUT}`);
  process.exitCode = failure ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
