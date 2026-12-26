'use strict';
/* TimeRing V8 E2：真实 Electron / file / IPC；已收录摘录回到同源同偏移预览，不额外写入。 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'artifacts', 'timering-v8', 'knowledge');
fs.mkdirSync(OUT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-timering-v8-knowledge-'));
const userData = path.join(tmp, 'ud');
fs.mkdirSync(userData, { recursive: true });
const checks = [];
const browserErrors = [];
function ok(name, condition, extra) {
  checks.push({ name, pass: !!condition, extra: extra || '' });
  console.log(`${condition ? '[PASS]' : '[FAIL]'} ${name}${extra ? ' ' + extra : ''}`);
  if (!condition) throw new Error(`断言失败: ${name}`);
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
  const result = await invoke(app, 'gp:data:command', { command: name, scope: 'local', input, idempotencyKey: key });
  if (!result || result.ok !== true) throw new Error(`${name}: ${JSON.stringify(result).slice(0, 400)}`);
  return result;
}
async function launch(recordVideo) {
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${userData}`, '--gp-storage-mode=file'],
    ...(recordVideo ? { recordVideo: { dir: OUT, size: { width: 1440, height: 900 } } } : {}),
  });
  const win = await app.firstWindow();
  await win.setViewportSize({ width: 1440, height: 900 });
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  win.on('pageerror', (e) => browserErrors.push(String(e && e.message || e)));
  win.on('console', (m) => { if (m.type() === 'error') browserErrors.push(m.text()); });
  win.on('requestfailed', (r) => browserErrors.push(`${r.url()} ${r.failure()?.errorText || 'REQUEST_FAILED'}`));
  await win.route('http://localhost:11434/api/tags', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"models":[]}' }));
  return { app, win };
}
async function nav(win, page) {
  await win.locator(`.gp-nav-item[data-page="${page}"]`).click();
  await win.waitForFunction((expected) => document.documentElement.dataset.gpPage === expected, page);
  await win.waitForTimeout(300);
}
const objects = (s) => s?.projection?.objects || [];
const countByType = (s, type) => objects(s).filter((o) => o.type === type).length;

async function main() {
  let app;
  let win;
  let video;
  let failure = null;
  let documentId;
  let unitId;
  let targetText;
  try {
    ({ app, win } = await launch(true));
    video = win.video();
    const sourceFile = path.join(tmp, 'sensitivity.md');
    const lines = ['# 敏感性分析练习', ''];
    for (let i = 1; i <= 18; i += 1) lines.push(`方法：第 ${i} 组先固定其他变量，只调整因子 ${i}，记录结果变化。`);
    fs.writeFileSync(sourceFile, lines.join('\n'), 'utf8');
    const preview = await invoke(app, 'gp:data:syllabus-preview', null, sourceFile);
    ok('E2-1 真实来源文件完成只读预览', !!preview?.ok);
    const persisted = await invoke(app, 'gp:data:syllabus-persist', { previewId: preview.previewId, sourceDigest: preview.sourceDigest });
    ok('E2-2 用户确认后来源文档真实落库', !!persisted?.ok);
    let session = await win.evaluate(() => window.electronAPI.gpData.session());
    documentId = objects(session).find((o) => o.type === 'document')?.id;
    const knowledgePreview = await invoke(app, 'gp:data:knowledge-preview', { document_id: documentId });
    const point = knowledgePreview.points[12];
    targetText = point.content;
    const proposed = await command(app, 'ProposeKnowledgeUnit', {
      source_document_id: documentId, source_digest: knowledgePreview.source_digest,
      content: point.content, knowledge_kind: point.kind, line_number: point.lineNumber,
      paragraph_index: point.paragraphIndex, char_position: point.charPosition, excerpt: point.excerpt,
    }, 'timering-v8-e2-propose');
    const proposalId = proposed.record?.id ?? proposed.objects?.[0]?.id;
    const confirmed = await command(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, 'timering-v8-e2-confirm');
    unitId = confirmed.objects.find((o) => o.type === 'knowledge_unit')?.id;
    ok('E2-3 已确认知识保留真实来源位置', !!unitId && point.lineNumber > 0 && point.excerpt.length > 0);
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await nav(win, 'knowledge');
    await win.locator(`[data-knowledge-doc="${documentId}"]`).click();
    await win.locator(`[data-knowledge-unit="${unitId}"]`).click();
    const detail = win.locator('.gp-v6-knowledge-detail');
    ok('E2-4 选中知识显示原始摘录', (await detail.innerText()).includes(point.excerpt));
    await win.screenshot({ path: path.join(OUT, '01-knowledge-selected.png'), fullPage: true });
    session = await win.evaluate(() => window.electronAPI.gpData.session());
    const before = { documents: countByType(session, 'document'), units: countByType(session, 'knowledge_unit'), proposals: (session.projection.proposals || []).length };
    await win.locator('[data-testid="gp-knowledge-return-source"]').click();
    const origin = win.locator('.gp-knowledge-origin-active');
    await origin.waitFor({ state: 'visible', timeout: 20000 });
    await win.waitForTimeout(700);
    const originBox = await origin.boundingBox();
    ok('E2-5 回到同一原文候选并高亮', (await origin.innerText()).includes(targetText));
    ok('E2-6 原文锚点已滚入当前视口', !!originBox && originBox.y >= 0 && originBox.y + originBox.height <= 900, originBox ? `y=${Math.round(originBox.y)}` : 'no-box');
    ok('E2-7 焦点落到原文锚点', await origin.evaluate((el) => document.activeElement === el));
    session = await win.evaluate(() => window.electronAPI.gpData.session());
    const after = { documents: countByType(session, 'document'), units: countByType(session, 'knowledge_unit'), proposals: (session.projection.proposals || []).length };
    ok('E2-8 回原文只定位，不新增知识/文档/候选', JSON.stringify(before) === JSON.stringify(after), JSON.stringify(after));
    await win.screenshot({ path: path.join(OUT, '02-knowledge-origin.png'), fullPage: true });
  } catch (error) {
    failure = String(error && error.stack || error);
    console.error(failure);
    if (win) await win.screenshot({ path: path.join(OUT, 'failure.png'), fullPage: true }).catch(() => {});
  } finally {
    if (app) await app.close().catch(() => {});
    if (video) await video.saveAs(path.join(OUT, 'E2-excerpt-to-origin.webm')).catch((e) => console.error('video:', e));
  }

  if (unitId && documentId && !failure) {
    try {
      const cold = await launch(false);
      await nav(cold.win, 'knowledge');
      await cold.win.locator(`[data-knowledge-doc="${documentId}"]`).click();
      await cold.win.locator(`[data-knowledge-unit="${unitId}"]`).click();
      await cold.win.locator('[data-testid="gp-knowledge-return-source"]').click();
      const origin = cold.win.locator('.gp-knowledge-origin-active');
      await origin.waitFor({ state: 'visible', timeout: 20000 });
      ok('E2-9 冷重启后仍能回到同源同偏移摘录', (await origin.innerText()).includes(targetText));
      await cold.win.screenshot({ path: path.join(OUT, '03-knowledge-cold-restart.png'), fullPage: true });
      await cold.app.close();
    } catch (error) {
      failure = String(error && error.stack || error);
      console.error(failure);
    }
  }
  if (!failure) ok('E2-10 主链与冷重启无 renderer 错误', browserErrors.length === 0, browserErrors.join(' | ').slice(0, 500));
  const report = { suite: 'timering-v8-e2', checks, browserErrors, userData, documentId, unitId, failure };
  fs.writeFileSync(path.join(OUT, 'E2-report.json'), JSON.stringify(report, null, 2));
  console.log(failure ? 'VERIFY_TIMERING_V8_E2_FAIL' : 'VERIFY_TIMERING_V8_E2_PASS');
  console.log(`[artifacts] ${OUT}`);
  process.exitCode = failure ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
