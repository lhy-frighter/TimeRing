'use strict';
/* UI V6：真实Electron构图验收。局部沙画绑定纸页摘录、任务标题和真实结果列；业务身份沿用V5。 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'artifacts', 'ui-v6', 'composition');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
async function command(app, name, input = {}, key = `ui-v6-${Date.now()}-${Math.random()}`) {
  return invoke(app, 'gp:data:command', { command: name, scope: 'local', input, idempotencyKey: key });
}
async function seedKnowledge(app, win, tmp) {
  const notes = path.join(tmp, 'sensitivity.md');
  fs.writeFileSync(notes, ['# 数学建模敏感性分析笔记', '', '## 敏感性分析', '', '要求：敏感性分析先固定其他变量，每次只调整一个因子。', '方法：对每个关键因子做扰动，记录结果变化并按影响排序。', '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总敏感性排序。', '注意：分析前必须确认基线模型已经通过检验。'].join('\n'), 'utf8');
  const preview = await invoke(app, 'gp:data:syllabus-preview', null, notes);
  if (!preview?.ok) throw new Error('资料预览失败 ' + JSON.stringify(preview));
  const persisted = await invoke(app, 'gp:data:syllabus-persist', { previewId: preview.previewId, sourceDigest: preview.sourceDigest });
  if (!persisted?.ok) throw new Error('资料保存失败');
  const session = await win.evaluate(() => window.electronAPI.gpData.session());
  const doc = session.projection.objects.find((object) => object.type === 'document');
  const knowledgePreview = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  for (const [index, point] of knowledgePreview.points.slice(0, 2).entries()) {
    const proposed = await command(app, 'ProposeKnowledgeUnit', { source_document_id: doc.id, source_digest: knowledgePreview.source_digest, content: point.content, knowledge_kind: point.kind, line_number: point.lineNumber ?? 0, paragraph_index: point.paragraphIndex ?? null, char_position: point.charPosition ?? 0, excerpt: point.excerpt ?? '' }, `ui-v6-kp-${index}`);
    const proposalId = proposed.record?.id ?? proposed.objects?.[0]?.id;
    const confirmed = await command(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, `ui-v6-kc-${index}`);
    if (!confirmed?.ok) throw new Error('知识确认失败');
  }
}
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ui-v6-'));
  const videoDir = path.join(tmp, 'video'); fs.mkdirSync(videoDir, { recursive: true });
  let app; let win; let video;
  const report = { status: 'running', viewport: '1280x800', assertions: [], measurements: {}, screenshots: [], video: null, rendererErrors: [] };
  const ok = (name) => { report.assertions.push(name); console.log('[PASS] ' + name); };
  const shot = async (name) => { const file = path.join(OUT, name + '.png'); await win.screenshot({ path: file }); report.screenshots.push(file); };
  const pageIs = async (page) => win.waitForFunction((expected) => document.documentElement.dataset.gpPage === expected, page, { timeout: 15000 });
  const measureAnchor = async (form, expectedKind) => {
    /* V8.2 内容优先：云场开启时页面内的 lift/沉积层按设计让位（display:none），
       局部画布只报 'none'。这里断言「同一张画布跟到了本页形态」；只有锚点真的可见时
       才要求形态与锚点一致、锚点落在内容列内——不再要求一个被设计隐藏的起势层必须存在。 */
    await win.waitForFunction(({ form: expectedForm, kind }) => {
      const canvas = document.querySelector('.gp-hero-backdrop canvas');
      if (!canvas) return false;
      const anchor = document.querySelector(`[data-sand-anchor="${expectedForm}"][data-sand-active="true"]`);
      const rect = anchor?.getBoundingClientRect();
      const anchorVisible = !!rect && rect.width >= 2 && rect.height >= 2;
      if (anchorVisible) return canvas.dataset.sandAnchor === kind;
      const timeField = document.querySelector('.gp-app')?.dataset.timeField ?? null;
      return canvas.dataset.hourglassForm === expectedForm && (timeField === 'cloud' || !!anchor);
    }, { form, kind: expectedKind }, { timeout: 15000 });
    const measurement = await win.evaluate(({ form: currentForm, kind }) => {
      const anchor = document.querySelector(`[data-sand-anchor="${currentForm}"][data-sand-active="true"]`);
      const rect = anchor?.getBoundingClientRect();
      const main = document.querySelector('main').getBoundingClientRect();
      const canvas = document.querySelector('.gp-hero-backdrop canvas');
      const anchorVisible = !!rect && rect.width >= 2 && rect.height >= 2;
      const anchorCenter = anchorVisible ? rect.x + rect.width / 2 : null;
      return {
        kind: canvas?.dataset.sandAnchor ?? null,
        form: canvas?.dataset.hourglassForm ?? null,
        anchorVisible,
        anchor: anchorVisible ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
        main: { x: main.x, width: main.width },
        centered: anchorCenter === null ? null : anchorCenter >= main.x && anchorCenter <= main.x + main.width,
        canvasCount: document.querySelectorAll('.gp-hero-backdrop canvas').length,
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    }, { form, kind: expectedKind });
    if (measurement.canvasCount !== 1 || measurement.overflow) throw new Error(`${form} 画布数量或横向溢出异常`);
    /* 锚点允许向两侧出血到视口边缘（墨沙薄层不该像内容列里的一个组件），
       但中心必须落在内容列内，否则就是脱页。 */
    if (measurement.centered === false) throw new Error(`${form} 沙画锚点脱离内容列`);
    if (measurement.anchorVisible && measurement.kind !== expectedKind) throw new Error(`${form} 形态与锚点不一致：canvas=${measurement.kind} 期望=${expectedKind}`);
    return measurement;
  };
  /* 窄屏知识页此时已有真实资料：空态沉积锚点不再出现，改为断言「当前生效的形态与真实内容一致」。 */
  const measureAnyAnchor = async (form) => {
    const measurement = await win.evaluate((currentForm) => {
      const anchor = document.querySelector(`[data-sand-anchor="${currentForm}"][data-sand-active="true"]`);
      const canvas = document.querySelector('.gp-hero-backdrop canvas');
      const main = document.querySelector('main').getBoundingClientRect();
      const rect = anchor?.getBoundingClientRect();
      const center = rect ? rect.x + rect.width / 2 : null;
      return {
        kind: canvas?.dataset.sandAnchor ?? null,
        anchorKind: anchor?.dataset.sandKind ?? null,
        centered: center === null ? null : center >= main.x && center <= main.x + main.width,
        canvasCount: document.querySelectorAll('.gp-hero-backdrop canvas').length,
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    }, form);
    if (measurement.canvasCount !== 1 || measurement.overflow) throw new Error(`${form} 窄屏画布数量或横向溢出异常`);
    if (measurement.centered === false) throw new Error(`${form} 窄屏沙画锚点脱离内容列`);
    if (measurement.anchorKind && measurement.kind !== measurement.anchorKind) throw new Error(`${form} 窄屏生效形态与锚点不一致：canvas=${measurement.kind} anchor=${measurement.anchorKind}`);
    return measurement;
  };
  try {
    app = await electron.launch({ cwd: ROOT, env: { ...process.env, ELECTRON_MODE: 'prod' }, args: [ROOT, `--gp-user-data=${path.join(tmp, 'profile')}`, '--gp-storage-mode=file'], recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } } });
    win = await app.firstWindow(); video = win.video();
    await win.setViewportSize({ width: 1280, height: 800 });
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    win.on('pageerror', (error) => { report.rendererErrors.push(String(error)); });
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });

    await win.locator('.gp-nav-item[data-page="workspace"]').click(); await pageIs('workspace'); await sleep(1400);
    await shot('01-workspace-empty');
    report.measurements.workspaceEmpty = await measureAnchor('workspace', 'lift');
    const emptyWorkspace = await win.locator('.gp-v6-workspace-empty').innerText();
    if (!emptyWorkspace.includes('今天想推进什么？') || !emptyWorkspace.includes('和合伙人聊聊') || await win.locator('.gp-workspace-recent').count()) throw new Error('工作空间空态没有前置唯一开始动作，或仍暴露零任务列表');
    await win.getByRole('button', { name: '手动写目标', exact: true }).click(); await pageIs('workbench'); await sleep(1300);
    await shot('02-workbench-manual');
    await win.waitForFunction(() => document.querySelector('[data-sand-anchor="workbench"]')?.dataset.sandActive === 'false');
    const workbenchInput = win.locator('textarea[placeholder="例如，写出小说第一章的初稿"]');
    await workbenchInput.focus();
    await win.waitForFunction(() => document.querySelector('[data-sand-anchor="workbench"]')?.dataset.sandActive === 'false');
    await shot('03-workbench-editing');
    ok('工作空间空态主行动前置；手动工作台只问一次想做什么，不用沙画干扰输入');

    await win.locator('.gp-nav-item[data-page="knowledge"]').click(); await pageIs('knowledge'); await sleep(1200);
    await shot('04-knowledge-empty');
    report.measurements.knowledgeEmpty = await measureAnchor('knowledge', 'sediment');
    const headingX = await win.locator('.gp-v6-knowledge-empty-copy h1').evaluate((node) => node.getBoundingClientRect().x);
    const importX = await win.locator('[data-testid="gp-knowledge-first-import"]').evaluate((node) => node.getBoundingClientRect().x);
    if (Math.abs(headingX - importX) > 2) throw new Error('知识标题与选择文件按钮没有同一左起点');
    if (await win.locator('.gp-v6-knowledge-paper, .gp-v6-knowledge-excerpt-figure').count()) throw new Error('知识空态仍渲染示意纸页');
    await win.locator('.gp-v6-knowledge-format summary').click();
    if (await win.locator('.gp-v6-knowledge-format').getAttribute('open') === null || !(await win.locator('.gp-v6-knowledge-format').innerText()).includes('Markdown')) throw new Error('格式说明没有按请求展开');
    ok('知识空态是单一左起点的导入引导加沉积沙带，没有示意纸页，格式说明默认折叠');

    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar [data-page="synthesis"]').click(); await pageIs('synthesis'); await sleep(700);
    await shot('05-synthesis-empty');
    const synthesisEmpty = await win.locator('main').innerText();
    if (!synthesisEmpty.includes('创建长期场景') || synthesisEmpty.includes('去匹配场景')) throw new Error('汇总空态没有明确创建长期场景');
    if (await win.locator('[data-sand-anchor="synthesis"][data-sand-active="true"]').count()) throw new Error('无两列结果仍出现证据流锚点');
    ok('汇总按真实状态给出创建长期场景，无结果不显示证据流');

    await seedKnowledge(app, win, tmp);
    const created = await command(app, 'WorkbenchSessionCreate', { title: '周六建模练习', request_text: '先完成问题拆解，再安排两次练习；每次练习结束留下结果。', origin: 'workbench', source_thread_id: null, source_message_id: null, selected_material_ids: [], selected_capability_ids: [] }, 'ui-v6-workspace-task');
    if (!created?.ok || !created.session?.session_id) throw new Error('工作台种子创建失败 ' + JSON.stringify(created));
    const sessionId = created.session.session_id;
    await win.reload(); await win.waitForFunction(() => !!window.electronAPI?.gpData);
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });

    await win.locator('.gp-nav-item[data-page="workspace"]').click(); await pageIs('workspace'); await sleep(1400);
    await shot('06-workspace-active');
    report.measurements.workspaceActive = await measureAnchor('workspace', 'lift');
    const activeWorkspace = await win.locator('.gp-v6-workspace-focus-object').innerText();
    if (!activeWorkspace.includes('周六建模练习') || !activeWorkspace.includes('每次练习结束留下结果')) throw new Error('工作空间首屏没有真实任务名与摘要');
    await win.getByRole('button', { name: '继续这件事', exact: true }).click();
    /* 点击后先出现朝任务标题的收拢，460ms 后才导航；期间形态从 lift 变为 gather。 */
    await win.waitForFunction(() => document.querySelector('.gp-v6-workspace-lift')?.dataset.sandKind === 'gather', null, { timeout: 3000 });
    await pageIs('workbench');
    await win.locator(`[data-testid="gp-workspace-workbench-${sessionId}"]`).count();
    await shot('07-workbench-named');
    if (!(await win.locator('main').innerText()).includes('周六建模练习')) throw new Error('工作台没有沿用计划名');
    ok('工作空间有任务态突出真实任务名/摘要/阶段，点击继续先收拢再打开同一对象');

    await win.locator('.gp-nav-item[data-page="knowledge"]').click(); await pageIs('knowledge'); await sleep(800);
    await shot('08-knowledge-library');
    const documentButton = win.locator('[data-knowledge-doc]').first();
    await documentButton.waitFor(); await documentButton.click(); await sleep(700);
    await shot('09-knowledge-source');
    if (!(await win.locator('main').innerText()).includes('敏感性分析')) throw new Error('知识有资料态没有真实来源内容');
    ok('知识导入后纸页空态退场，真实文档列表与出处内容可用');

    await win.locator('.gp-float [role="button"]').click({ force: true });
    await win.locator('[data-testid="assistant-panel"]').waitFor(); await shot('10-assistant');
    const eyeBounds = await win.locator('.gp-float svg rect[width][height]').evaluateAll((nodes) => nodes.map((node) => ({ centerX: Number(node.getAttribute('x')) + Number(node.getAttribute('width')) / 2, centerY: Number(node.getAttribute('y')) + Number(node.getAttribute('height')) / 2 })));
    if (eyeBounds.length < 2 || eyeBounds.some((eye) => Math.abs(eye.centerY - 38) > 3.3 || eye.centerX < 32 || eye.centerX > 68)) throw new Error('助手眼睛超出安全轮廓');
    await win.getByRole('button', { name: '关闭助手', exact: true }).click();
    ok('助手双眼保持可见，主操作与关闭入口可达');

    await win.setViewportSize({ width: 390, height: 844 });
    await win.locator('.gp-nav-item[data-page="workspace"]').click(); await sleep(1000);
    await shot('11-mobile-workspace'); await measureAnchor('workspace', 'lift');
    await win.locator('.gp-nav-item[data-page="knowledge"]').click(); await sleep(900);
    await shot('12-mobile-knowledge');
    /* V8：只有真实选中摘录才由 excerpt 接管；浏览资料/知识单元时保留常驻 sediment。
       这里不把未发生的摘录伪称成出处，仍要求 Canvas 与实际锚点一致。 */
    const mobileKnowledge = await measureAnyAnchor('knowledge');
    report.measurements.mobileKnowledge = mobileKnowledge;
    if (mobileKnowledge.anchorKind && !['excerpt', 'sediment'].includes(mobileKnowledge.anchorKind)) throw new Error('窄屏知识生效锚点不是真实出处或常驻沉积：' + mobileKnowledge.anchorKind);
    if (await win.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error('390px知识页横向溢出');
    ok('1280×800与390×844共用局部锚点，无横向溢出');

    await win.setViewportSize({ width: 1280, height: 800 }); await sleep(400);
    await win.getByRole('button', { name: '外观设置', exact: true }).click();
    await win.locator('[data-testid="gp-appearance-reduced-motion"]').click();
    await win.keyboard.press('Escape');
    await win.waitForFunction(() => document.documentElement.dataset.reducedMotion === 'true');
    await shot('13-reduced-motion');
    if (await win.locator('.gp-hero-backdrop canvas').count() !== 1) throw new Error('减少动效改变Canvas身份');
    ok('减少动效保留静态内容锚点与单一Canvas');

    if (report.rendererErrors.length) throw new Error('Renderer errors: ' + report.rendererErrors.join('; '));
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.error = String(error?.stack || error); console.error(report.error);
    if (win) { console.error((await win.locator('body').innerText().catch(() => '')).slice(-3000)); await shot('failure').catch(() => {}); }
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => {});
    if (video) { const source = await video.path().catch(() => null); if (source && fs.existsSync(source)) { const target = path.join(OUT, 'ui-v6-composition.webm'); fs.copyFileSync(source, target); report.video = target; } }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ status: report.status, assertions: report.assertions.length, video: report.video, rendererErrors: report.rendererErrors }));
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
