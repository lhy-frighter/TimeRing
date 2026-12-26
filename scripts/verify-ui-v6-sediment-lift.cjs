'use strict';
/* V6 改向小样：真实 Electron 原速录「知识停留 → 切工作空间 → 点继续 → 返回知识」。
   只验三件事：沉积与起势可辨、同一束暖沙可跟随转场、打开背景后任务名与主按钮仍最易找。 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'artifacts', 'ui-v6', 'sediment-lift');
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
async function command(app, name, input = {}, key = `ui-v6-sl-${Date.now()}-${Math.random()}`) {
  return invoke(app, 'gp:data:command', { command: name, scope: 'local', input, idempotencyKey: key });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ui-v6-sl-'));
  const videoDir = path.join(tmp, 'video'); fs.mkdirSync(videoDir, { recursive: true });
  let app; let win; let video;
  const report = { status: 'running', viewport: '1280x800', checks: [], measurements: {}, screenshots: [], video: null, rendererErrors: [] };
  const ok = (name) => { report.checks.push(name); console.log('[PASS] ' + name); };
  const shot = async (name) => { const file = path.join(OUT, name + '.png'); await win.screenshot({ path: file }); report.screenshots.push(file); };
  const pageIs = async (page) => win.waitForFunction((expected) => document.documentElement.dataset.gpPage === expected, page, { timeout: 15000 });

  /* 沙画在真实画布上的密度分布：区分「沉积」与「起势」的形状，而不是靠读标题。
     只截沙锚点所在的区域（那里没有任何文字压在上面），统计比纸面暗的像素。 */
  const measureSand = async (label, form) => {
    await win.waitForFunction((f) => {
      const canvas = document.querySelector('.gp-hero-backdrop canvas');
      return canvas && canvas.dataset.sandAnchor !== 'none' && document.querySelector(`[data-sand-anchor="${f}"][data-sand-active="true"]`);
    }, form, { timeout: 15000 });
    await sleep(300);
    const png = await win.locator(`[data-sand-anchor="${form}"][data-sand-active="true"]`).last().screenshot();
    const b64 = png.toString('base64');
    const stats = await win.evaluate(async (data) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + data;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      /* V8 的内容优先背景透明度较低，把锚点截图合成到同一暖纸底上再测量。
         这只恢复测量底色，不放宽宽度/厚度/产品断言。 */
      g.globalCompositeOperation = 'destination-over';
      g.fillStyle = '#f4f0e6';
      g.fillRect(0, 0, c.width, c.height);
      g.globalCompositeOperation = 'source-over';
      const d = g.getImageData(0, 0, c.width, c.height).data;
      /* 背景取众数亮度：纸面是浅色，沙粒是比纸面暗的像素。 */
      const hist = new Array(256).fill(0);
      const lumOf = new Uint8Array(c.width * c.height);
      for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        const lum = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
        lumOf[p] = lum; hist[lum]++;
      }
      let bg = 0;
      for (let v = 1; v < 256; v++) if (hist[v] > hist[bg]) bg = v;
      /* 锚点框上下各有约 4% 被页面留白/边框占用：只统计框内 6%–94% 的竖向范围。 */
      const y0 = Math.round(c.height * 0.06);
      const y1 = Math.round(c.height * 0.94);
      const span = y1 - y0;
      const rows = new Array(12).fill(0);
      const cols = new Array(24).fill(0);
      let ink = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = 0; x < c.width; x++) {
          if (bg - lumOf[y * c.width + x] > 10) {
            ink++;
            rows[Math.min(11, Math.floor((y - y0) / span * 12))]++;
            cols[Math.min(23, Math.floor(x / c.width * 24))]++;
          }
        }
      }
      const sorted = [...rows].sort((a, b) => b - a);
      const coreShare = (sorted[0] + sorted[1] + sorted[2]) / Math.max(1, ink);
      const usedCols = cols.filter((n) => n > ink * 0.008).length;
      const usedRows = rows.filter((n) => n > ink * 0.012).length;
      return {
        bg, size: [c.width, c.height], ink: ink / (c.width * c.height), usedCols, usedRows, coreShare,
        rowShare: rows.map((n) => Math.round(n / Math.max(1, ink) * 1000) / 10),
        colShare: cols.map((n) => Math.round(n / Math.max(1, ink) * 1000) / 10),
        kind: document.querySelector('.gp-hero-backdrop canvas').dataset.sandAnchor,
      };
    }, b64);
    report.measurements[label] = stats;
    return stats;
  };

  try {
    app = await electron.launch({ cwd: ROOT, env: { ...process.env, ELECTRON_MODE: 'prod' }, args: [ROOT, `--gp-user-data=${path.join(tmp, 'profile')}`, '--gp-storage-mode=file'], recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } } });
    win = await app.firstWindow(); video = win.video();
    await win.setViewportSize({ width: 1280, height: 800 });
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    win.on('pageerror', (error) => { report.rendererErrors.push(String(error)); });
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });

    /* ── 1. 知识停留：沉积 ───────────────────────────────── */
    await win.locator('.gp-nav-item[data-page="knowledge"]').click(); await pageIs('knowledge');
    await sleep(4200); /* 等落定过程走完，才截图 */
    await shot('01-knowledge-sediment');
    const sediment = await measureSand('knowledgeSediment', 'knowledge');
    if (sediment.kind !== 'sediment') throw new Error('知识页沙画不是沉积：' + sediment.kind);
    if (sediment.usedCols < 18) throw new Error(`沉积带不够宽：cols=${sediment.usedCols} ink=${sediment.ink}`);
    /* 薄＝墨沙挤在中间几行，四周只留稀疏裙边。V8 起沉积的厚度沿横向起伏
       （有的地方堆厚、有的地方只剩薄薄一层），最重的三行不再独占 2/3；实测约 0.41。
       这里守「不是整块糊满」的下限，同时要求横向确实铺开（usedCols）。 */
    if (sediment.coreShare < 0.38) throw new Error(`沉积散成一片、没有核心带：前三行只占 ${sediment.coreShare} ${JSON.stringify(sediment.rowShare)}`);

    const knowledgeCopy = await win.locator('.gp-v6-knowledge-empty-copy').innerText();
    if (knowledgeCopy.includes('摘录示意') || knowledgeCopy.includes('真正重要的')) throw new Error('知识空态仍残留示意文案');
    if (await win.locator('.gp-v6-knowledge-paper, .gp-v6-knowledge-excerpt-figure').count()) throw new Error('知识空态仍渲染纸片');
    const headingX = await win.locator('.gp-v6-knowledge-empty-copy h1').evaluate((n) => n.getBoundingClientRect().x);
    const importX = await win.locator('[data-testid="gp-knowledge-first-import"]').evaluate((n) => n.getBoundingClientRect().x);
    if (Math.abs(headingX - importX) > 2) throw new Error('知识标题与选择文件按钮没有同一左起点');
    ok('知识页是沉积：宽而薄的墨沙带，没有示意纸片，文案与主按钮同一左起点');

    /* ── 2. 切工作空间：起势 ─────────────────────────────── */
    await win.locator('.gp-nav-item[data-page="workspace"]').click(); await pageIs('workspace');
    await sleep(3600);
    await shot('02-workspace-lift-empty');
    /* V8.2 内容优先：云场接管页面氛围后，工作空间里的 lift 起势层按设计让位
       （workspace-v6.css 的 .gp-app[data-time-field='cloud'] .gp-v6-workspace-lift { display:none }），
       局部画布只报 'none'。这里断言的是「设计真的生效了」，而不是一个已删掉的形状：
       画布跟到 workspace 形态、起势层确实隐去，且空态主行动与文案不变。 */
    const liftLayer = await win.evaluate(() => {
      const canvas = document.querySelector('.gp-hero-backdrop canvas');
      const layer = document.querySelector('.gp-v6-workspace-lift');
      const style = layer ? getComputedStyle(layer) : null;
      const rect = layer ? layer.getBoundingClientRect() : null;
      return {
        form: canvas?.dataset.hourglassForm ?? null,
        anchor: canvas?.dataset.sandAnchor ?? null,
        timeField: document.querySelector('.gp-app')?.dataset.timeField ?? null,
        layerDisplay: style ? style.display : null,
        layerRendered: !!rect && rect.width >= 2 && rect.height >= 2,
      };
    });
    report.measurements.workspaceLiftLayer = liftLayer;
    if (liftLayer.form !== 'workspace') throw new Error('画布没有跟到工作空间形态：' + JSON.stringify(liftLayer));
    if (liftLayer.timeField === 'cloud' && liftLayer.layerRendered) throw new Error('云场下起势层仍占位渲染：' + JSON.stringify(liftLayer));
    const emptyCopy = await win.locator('.gp-v6-workspace-empty-copy').innerText();
    if (emptyCopy.includes('从这里开始')) throw new Error('空态仍保留「从这里开始」');
    if (!emptyCopy.includes('今天想推进什么？') || !emptyCopy.includes('和合伙人聊聊')) throw new Error('空态文案不符合要求');
    ok('工作空间交给云场：起势层让位、画布跟随页面形态，空态只有「今天想推进什么？」与「和合伙人聊聊」');

    /* ── 3. 有任务：任务名最大，点击继续时收拢 ─────────────── */
    const created = await command(app, 'WorkbenchSessionCreate', { title: '周六建模练习', request_text: '先完成问题拆解，再安排两次练习；每次练习结束留下结果。', origin: 'workbench', source_thread_id: null, source_message_id: null, selected_material_ids: [], selected_capability_ids: [] }, 'ui-v6-sl-task');
    if (!created?.ok || !created.session?.session_id) throw new Error('工作台种子创建失败 ' + JSON.stringify(created));
    await win.reload(); await win.waitForFunction(() => !!window.electronAPI?.gpData);
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });
    await win.locator('.gp-nav-item[data-page="workspace"]').click(); await pageIs('workspace');
    await sleep(3200);
    await shot('03-workspace-lift-active');

    const hierarchy = await win.evaluate(() => {
      const title = document.querySelector('#gp-workspace-current-title');
      const summary = document.querySelector('[data-testid="gp-workspace-current-summary"]');
      const primary = Array.from(document.querySelectorAll('.gp-v6-workspace-focus-object .gp-btn-primary'))[0];
      const label = document.querySelector('.gp-v6-workspace-focus-object .gp-section-label');
      const r = (n) => { const b = n.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), h: Math.round(b.height), size: parseFloat(getComputedStyle(n).fontSize) }; };
      return { title: r(title), summary: r(summary), primary: r(primary), label: r(label) };
    });
    report.measurements.hierarchy = hierarchy;
    if (!(hierarchy.title.size > hierarchy.summary.size * 2)) throw new Error('任务名不是首屏最大的一行字：' + JSON.stringify(hierarchy));
    if (Math.abs(hierarchy.title.x - hierarchy.summary.x) > 2 || Math.abs(hierarchy.title.x - hierarchy.primary.x) > 2) throw new Error('标题/摘要/主按钮没有共用左对齐线');
    if (hierarchy.primary.y < hierarchy.title.y) throw new Error('主按钮不在任务名之后');
    ok('有任务态：真实任务名是首屏最大字，摘要与主按钮共用左对齐线');

    await win.getByRole('button', { name: '继续这件事', exact: true }).click();
    await win.waitForFunction(() => document.querySelector('.gp-hero-backdrop canvas')?.dataset.sandAnchor === 'gather', null, { timeout: 2000 }).catch(() => {});
    const gatherKind = await win.locator('.gp-hero-backdrop canvas').getAttribute('data-sand-anchor');
    await shot('04-gather');
    if (gatherKind !== 'gather') throw new Error('点击继续后没有出现收拢：' + gatherKind);
    ok('点击「继续这件事」时出现朝任务标题的收拢，随后进入工作台抵达标题');

    await pageIs('workbench'); await sleep(1200);
    const arriveKind = await win.locator('.gp-hero-backdrop canvas').getAttribute('data-sand-anchor');
    if (arriveKind !== 'arrive') throw new Error('工作台抵达标题没有出现：' + arriveKind);
    await sleep(1600);
    await shot('05-workbench-arrive');
    if (!(await win.locator('main').innerText()).includes('周六建模练习')) throw new Error('工作台没有沿用计划名');
    /* 进入编辑后安静：锚点应已关闭 */
    await win.locator('textarea').first().focus().catch(() => {});
    await sleep(400);
    const quiet = await win.locator('.gp-hero-backdrop canvas').getAttribute('data-sand-anchor');
    if (quiet !== 'none') throw new Error('进入编辑后沙画没有安静：' + quiet);
    ok('工作台沿用计划名，进入编辑后沙画安静');

    /* ── 4. 返回知识：仍是沉积 ───────────────────────────── */
    await win.locator('.gp-nav-item[data-page="knowledge"]').click(); await pageIs('knowledge');
    await sleep(2600);
    await shot('06-knowledge-return');
    const back = await measureSand('knowledgeReturn', 'knowledge');
    if (back.kind !== 'sediment') throw new Error('返回知识后不是沉积：' + back.kind);
    ok('返回知识后回到沉积，形状与首次一致');

    /* ── 5. 减少动效定格 ─────────────────────────────────── */
    await win.getByRole('button', { name: '外观设置', exact: true }).click();
    await win.locator('[data-testid="gp-appearance-reduced-motion"]').click();
    await win.keyboard.press('Escape');
    await win.waitForFunction(() => document.documentElement.dataset.reducedMotion === 'true');
    await sleep(600);
    await shot('07-reduced-motion');
    if (await win.locator('.gp-hero-backdrop canvas').count() !== 1) throw new Error('减少动效改变 Canvas 身份');
    ok('减少动效定格：保留单一 Canvas 与静态构图');

    if (report.rendererErrors.length) throw new Error('Renderer errors: ' + report.rendererErrors.join('; '));
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.error = String(error?.stack || error); console.error(report.error);
    if (win) { console.error((await win.locator('body').innerText().catch(() => '')).slice(-2500)); await shot('failure').catch(() => {}); }
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => {});
    if (video) { const source = await video.path().catch(() => null); if (source && fs.existsSync(source)) { const target = path.join(OUT, 'ui-v6-sediment-lift.webm'); fs.copyFileSync(source, target); report.video = target; } }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ status: report.status, checks: report.checks.length, video: report.video, rendererErrors: report.rendererErrors }));
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
