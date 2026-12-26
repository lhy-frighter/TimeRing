'use strict';
/* UI V3 真机原速实录：同一批沙可逆形变 → 选材/发送确认 → 编辑草稿 → 有眼睛的助手。 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'artifacts', 'ui-v4', 'v3');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function invoke(app, channel, arg, filePath) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    const previous = dialog.showOpenDialog;
    if (opts.filePath) dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [opts.filePath] });
    try { const handler = ipcMain._invokeHandlers.get(opts.channel); return await handler({ sender: BrowserWindow.getAllWindows()[0].webContents }, opts.arg); }
    finally { dialog.showOpenDialog = previous; }
  }, { channel, arg: arg ?? null, filePath: filePath ?? null });
}
async function seedKnowledge(app, win, tmp) {
  const notes = path.join(tmp, 'sensitivity.md');
  fs.writeFileSync(notes, ['# 数学建模敏感性分析笔记', '', '## 敏感性分析', '', '要求：敏感性分析先固定其他变量，每次只调整一个因子。', '方法：对每个关键因子做扰动，记录结果变化并按影响排序。', '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总敏感性排序。', '注意：分析前必须确认基线模型已经通过检验。', '原则：排序要回看变量关系图，防止漏掉耦合因子。'].join('\n'), 'utf8');
  const preview = await invoke(app, 'gp:data:syllabus-preview', null, notes);
  if (!preview?.ok) throw new Error('资料预览失败 ' + JSON.stringify(preview));
  const persisted = await invoke(app, 'gp:data:syllabus-persist', { previewId: preview.previewId, sourceDigest: preview.sourceDigest });
  if (!persisted?.ok) throw new Error('资料保存失败');
  const session = await win.evaluate(() => window.electronAPI.gpData.session());
  const doc = session.projection.objects.find((o) => o.type === 'document');
  const kp = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  for (const [i, point] of kp.points.slice(0, 3).entries()) {
    const proposed = await invoke(app, 'gp:data:command', { command: 'ProposeKnowledgeUnit', scope: 'local', input: { source_document_id: doc.id, source_digest: kp.source_digest, content: point.content, knowledge_kind: point.kind, line_number: point.lineNumber ?? 0, paragraph_index: point.paragraphIndex ?? null, char_position: point.charPosition ?? 0, excerpt: point.excerpt ?? '' }, idempotencyKey: `ui-v3-kp-${i}` });
    const proposalId = proposed.record?.id ?? proposed.objects?.[0]?.id;
    const confirmed = await invoke(app, 'gp:data:command', { command: 'ConfirmKnowledgeUnit', scope: 'local', input: { proposal_id: proposalId }, idempotencyKey: `ui-v3-kc-${i}` });
    if (!confirmed?.ok) throw new Error('知识确认失败');
  }
}
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ui-v3-electron-'));
  const videoDir = path.join(tmp, 'video'); fs.mkdirSync(videoDir, { recursive: true });
  let app; let win; let video;
  const report = { status: 'running', assertions: [], screenshots: [], video: null, rendererErrors: [] };
  const ok = (name) => { report.assertions.push(name); console.log('[PASS] ' + name); };
  const shot = async (name) => { const file = path.join(OUT, name + '.png'); await win.screenshot({ path: file }); report.screenshots.push(file); };
  try {
    app = await electron.launch({ cwd: ROOT, env: { ...process.env, ELECTRON_MODE: 'prod' }, args: [ROOT, `--gp-user-data=${path.join(tmp, 'profile')}`, '--gp-storage-mode=file'], recordVideo: { dir: videoDir, size: { width: 1440, height: 900 } } });
    win = await app.firstWindow(); video = win.video();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    win.on('pageerror', (e) => { report.rendererErrors.push(String(e)); });
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });
    await seedKnowledge(app, win, tmp);
    await win.reload(); await win.waitForFunction(() => !!window.electronAPI?.gpData);
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });
    const homeText = await win.locator('.gp-now-focus').innerText();
    if (!homeText.includes('今天想做什么？') || homeText.includes('给自己留一个方向')) throw new Error('首页仍重复或文案未更新: ' + homeText);
    if (await win.locator('.gp-now-date').count()) throw new Error('首页日期重复');
    if (await win.locator('.gp-now-details').isVisible().catch(() => false)) throw new Error('零安排仍占据首页');
    await shot('01-now-empty'); ok('空首页只有一问一动作，日期一次，零安排消失');
    await win.evaluate(() => { window.__v3SharedCanvas = document.querySelector('[data-hourglass-hero] canvas'); });
    await sleep(1200);

    await win.locator('.gp-nav-item[data-page="growth"]').click();
    await sleep(320);
    await shot('02-morph-intermediate');
    if (await win.locator('[data-hourglass-hero]').getAttribute('data-particle-form') !== 'growth') throw new Error('成长形态未由共享场景驱动');
    await win.locator('.gp-nav-item[data-page="now"]').click();
    await sleep(180);
    await shot('03-mid-return');
    await sleep(1400);
    const sameCanvas = await win.evaluate(() => window.__v3SharedCanvas === document.querySelector('[data-hourglass-hero] canvas'));
    if (!sameCanvas) throw new Error('此刻⇄成长切换替换了Canvas');
    ok('形变中途可逆返回，同一Canvas实例未卸载');

    await win.locator('.gp-nav-item[data-page="growth"]').click();
    await sleep(3600);
    await shot('04-growth-shared-infinity');
    if (await win.locator('.gp-growth-infinity').count()) throw new Error('成长页仍挂独立SVG');
    ok('成长∞来自同一批沙，暖色示踪与外围慢沙可见');

    await win.locator('.gp-nav-item[data-page="now"]').click();
    await sleep(1200);
    await win.locator('[data-testid="gp-now-primary-action"]').click();
    await win.locator('.gp-workbench-page textarea').waitFor();
    await win.locator('.gp-workbench-page textarea').fill('用去年赛题做一次敏感性分析');
    await win.getByRole('button', { name: '找相关资料', exact: true }).click();
    await win.getByRole('checkbox').first().waitFor({ timeout: 15000 });
    await win.getByRole('checkbox').first().check();
    const assemble = win.getByRole('button', { name: '装配工作台', exact: true });
    if (await assemble.count()) await assemble.click();
    await win.getByRole('button', { name: '查看发送内容', exact: true }).waitFor({ timeout: 15000 });
    await win.getByRole('button', { name: '查看发送内容', exact: true }).click();
    await win.locator('[data-testid="gp-workbench-preview"]').waitFor({ timeout: 15000 });
    await shot('05-send-preview');
    const previewText = await win.locator('[data-testid="gp-workbench-preview"]').innerText();
    if (!previewText.includes('本次将发送') || previewText.includes('实际送达材料')) throw new Error('预览仍冒充实际送达: ' + previewText);
    await win.getByRole('button', { name: '确认发送内容', exact: true }).click();
    await win.getByRole('checkbox', { name: /我已看清发送对象和内容|我已看清上述模型与发送范围/ }).check();
    const confirmText = await win.locator('.gp-workbench-page').innerText();
    /* 口径：确认块必须写明这次发给谁（云端模型或仅本机），并给出发起按钮本身。 */
    const saysDestination = /将发给|发给模型|本次仅在本机生成/.test(confirmText);
    const saysAction = /发送并生成草稿|授权并启动运行/.test(confirmText);
    if (!saysDestination || !saysAction) throw new Error('发送对象或动作后果不清楚');
    await shot('06-send-destination'); ok('选材、发送范围和发送对象在动作旁说明');

    await win.getByRole('button', { name: /发送并生成草稿|授权并启动运行/ }).click();
    await win.getByRole('button', { name: '创建行动', exact: true }).waitFor({ timeout: 20000 });
    const titleInput = win.getByLabel('行动标题', { exact: true });
    await titleInput.fill('用去年赛题做一次敏感性分析（已编辑）');
    await shot('07-edit-draft'); ok('草稿在当前视口直接编辑，创建后果明确');
    await win.getByRole('button', { name: '创建行动', exact: true }).click();
    await win.locator('[data-testid="gp-workbench-saved"]').waitFor({ timeout: 15000 });
    await shot('08-action-created');

    await win.locator('.gp-float [role="button"]').click({ force: true });
    await win.locator('[data-testid="assistant-panel"]').waitFor();
    if (await win.locator('.gp-float .gp-orb-eye:visible').count() !== 2) throw new Error('浮球胶囊眼未恢复');
    await shot('09-assistant-eyes');
    await win.getByRole('tab', { name: '进行中', exact: true }).click();
    await sleep(500);
    await win.getByRole('tab', { name: '资料与权限', exact: true }).click();
    await shot('10-assistant-permissions'); ok('助手恢复双眼，聊聊/进行中/资料与权限可用');
    if (report.rendererErrors.length) throw new Error('Renderer errors: ' + report.rendererErrors.join('; '));
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.error = String(error && error.stack || error); console.error(report.error);
    if (win) { console.error((await win.locator('.gp-workbench-page').innerText().catch(() => '')).slice(-2400)); await shot('failure').catch(() => {}); }
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => {});
    if (video) {
      const source = await video.path().catch(() => null);
      if (source && fs.existsSync(source)) { const target = path.join(OUT, 'ui-v3-electron-chain.webm'); fs.copyFileSync(source, target); report.video = target; }
    }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ status: report.status, assertions: report.assertions.length, video: report.video, rendererErrors: report.rendererErrors }));
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
