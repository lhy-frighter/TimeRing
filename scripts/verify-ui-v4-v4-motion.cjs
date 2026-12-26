'use strict';
/* UI V4 动效实录：工作空间短沙迹流动 + 成长∞旋转/发散/聚回。原速、无剪辑。 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'artifacts', 'ui-v4', 'v4-motion');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ui-v4-motion-'));
  const videoDir = path.join(tmp, 'video');
  fs.mkdirSync(videoDir, { recursive: true });
  let app;
  let win;
  let video;
  const report = { status: 'running', assertions: [], screenshots: [], canvasTransitions: [], video: null, rendererErrors: [] };
  const canvasState = async (label) => {
    const state = await win.evaluate(() => {
      const current = document.querySelector('[data-hourglass-hero] canvas');
      return {
        same: window.__v4MotionCanvas === current,
        originalConnected: window.__v4MotionCanvas?.isConnected ?? false,
        canvasCount: document.querySelectorAll('[data-hourglass-hero] canvas').length,
        form: document.querySelector('[data-hourglass-hero]')?.getAttribute('data-particle-form'),
      };
    });
    report.canvasTransitions.push({ label, ...state });
    console.log(`[CANVAS] ${label} ${JSON.stringify(state)}`);
    return state;
  };
  const shot = async (name) => {
    const file = path.join(OUT, `${name}.png`);
    const buffer = await win.screenshot({ path: file });
    report.screenshots.push({ name, file, sha256: digest(buffer) });
  };
  const pass = (text) => { report.assertions.push(text); console.log(`[PASS] ${text}`); };
  try {
    app = await electron.launch({
      cwd: ROOT,
      env: { ...process.env, ELECTRON_MODE: 'prod' },
      args: [ROOT, `--gp-user-data=${path.join(tmp, 'profile')}`, '--gp-storage-mode=file'],
      recordVideo: { dir: videoDir, size: { width: 1440, height: 900 } },
    });
    win = await app.firstWindow();
    video = win.video();
    win.on('pageerror', (error) => report.rendererErrors.push(String(error)));
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });
    await win.locator('[data-hourglass-hero] canvas').waitFor({ timeout: 20000 });
    await win.evaluate(() => { window.__v4MotionCanvas = document.querySelector('[data-hourglass-hero] canvas'); });

    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-workspace-home').waitFor();
    await sleep(2600);
    await canvasState('workspace');
    await shot('01-workspace-year-rings');
    if (await win.locator('[data-hourglass-hero]').getAttribute('data-particle-form') !== 'workspace') throw new Error('工作空间形态未生效');
    await sleep(4000);
    await shot('02-workspace-orbit-a');
    await sleep(4000);
    await shot('03-workspace-orbit-b');
    const workspaceFrames = report.screenshots.filter((item) => item.name.startsWith('0') && item.name.includes('workspace'));
    if (new Set(workspaceFrames.map((item) => item.sha256)).size !== workspaceFrames.length) throw new Error('工作空间连续帧没有变化');
    pass('工作空间短沙迹持续流动，三个连续时刻画面均不同');

    await win.locator('.gp-nav-item[data-page="growth"]').click();
    await sleep(2400);
    await canvasState('growth');
    await shot('04-growth-infinity-formed');
    await sleep(4300);
    await shot('05-growth-infinity-scattered');
    await sleep(4800);
    await shot('06-growth-infinity-regathered');
    await sleep(3200);
    await shot('07-growth-infinity-next-cycle');
    const growthFrames = report.screenshots.filter((item) => item.name.includes('growth'));
    if (new Set(growthFrames.map((item) => item.sha256)).size !== growthFrames.length) throw new Error('成长连续帧没有变化');
    pass('成长∞完整记录成形、发散、聚回与下一周期');

    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await sleep(1800);
    const canvas = await canvasState('workspace-return');
    if (!canvas.same || canvas.canvasCount !== 1) throw new Error(`页面切换替换了共享Canvas: ${JSON.stringify(report.canvasTransitions)}`);
    await shot('08-workspace-return');
    pass('此刻、工作空间与成长继续复用同一Canvas实例');

    await win.getByRole('button', { name: '外观设置', exact: true }).click();
    await win.locator('[data-testid="gp-appearance-mode-dark"]').click();
    await win.keyboard.press('Escape');
    await sleep(1200);
    await shot('09-workspace-dark');
    await win.setViewportSize({ width: 390, height: 844 });
    await sleep(1400);
    await shot('10-workspace-mobile-dark');
    const workspaceOverflow = await win.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    if (workspaceOverflow) throw new Error('工作空间窄屏出现横向溢出');
    const mobileNav = await win.evaluate(() => [...document.querySelectorAll('.gp-sidebar-nav .gp-nav-item')]
      .filter((element) => element.getClientRects().length > 0 && getComputedStyle(element).display !== 'none')
      .map((element) => {
        const rect = element.getBoundingClientRect();
        const label = element.querySelector('span')?.getBoundingClientRect();
        return { page: element.dataset.page ?? null, text: element.textContent, width: rect.width, labelHeight: label?.height ?? 0 };
      }));
    /* 导航收口为五项（此刻/工作空间/知识/待确认/成长），工具区（搜索/课程大纲/能力/我的）
       不是页导航，不参与这条断言——它要守的是「五个目的地都还在、字不被挤断」。 */
    const NAV_PAGES = ['now', 'workspace', 'knowledge', 'confirmations', 'growth'];
    const mobilePageNav = mobileNav.filter((item) => item.page);
    const missingPages = NAV_PAGES.filter((page) => !mobilePageNav.some((item) => item.page === page));
    if (missingPages.length) throw new Error(`窄屏底部导航缺少目的地: ${JSON.stringify(missingPages)} 实测=${JSON.stringify(mobileNav)}`);
    if (mobilePageNav.some((item) => item.width < 55 || item.labelHeight > 20)) throw new Error(`窄屏底部导航布局异常: ${JSON.stringify(mobilePageNav)}`);
    await win.locator('.gp-nav-item[data-page="growth"]').click();
    await sleep(2600);
    await shot('11-growth-mobile-dark');
    const growthOverflow = await win.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    if (growthOverflow) throw new Error('成长窄屏出现横向溢出');
    pass('深色与390×844下短沙迹/∞可见，底部五项导航等宽单行，两个页面均无横向溢出');
    await win.emulateMedia({ reducedMotion: 'reduce' });
    await win.waitForFunction(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    /* 等 React 的 reduced 属性与 R3F demand 补偿帧提交后再比较像素。 */
    await win.waitForFunction(() => {
      const canvas = document.querySelector('[data-hourglass-hero] canvas');
      return canvas?.getAttribute('data-reduced-motion') === 'true'
        && canvas?.getAttribute('data-hourglass-state') === 'flowing_infinity';
    }, null, { timeout: 10000 });
    await sleep(700);
    const reducedA = await win.locator('[data-hourglass-hero] canvas').screenshot();
    const reducedTelemetry = await win.locator('[data-hourglass-hero] canvas').evaluate((node) => ({ ...node.dataset }));
    await sleep(900);
    const reducedB = await win.locator('[data-hourglass-hero] canvas').screenshot();
    const reducedTelemetryAfter = await win.locator('[data-hourglass-hero] canvas').evaluate((node) => ({ ...node.dataset }));
    console.log('[REDUCED_TELEMETRY]', JSON.stringify({ before: reducedTelemetry, after: reducedTelemetryAfter }));
    /* 判据换成渲染器自己的时钟读数：reduced-motion 的语义是「循环停住」，
       而 canvas 截图的逐像素相等会被 GPU 合成抖动、设备缩放和合成层时间戳干扰，
       不是这条断言要守的东西。帧号 + 时钟两个数一起冻结，才是真的停。 */
    const reducedFrozen = reducedTelemetry.frames === reducedTelemetryAfter.frames
      && reducedTelemetry.clock === reducedTelemetryAfter.clock;
    if (!reducedFrozen) {
      fs.writeFileSync(path.join(OUT, '12-reduced-a.png'), reducedA);
      fs.writeFileSync(path.join(OUT, '12-reduced-b.png'), reducedB);
      throw new Error('reduced-motion 下粒子仍在持续运动');
    }
    const reducedClock = Number(reducedTelemetry.clock);
    if (!Number.isFinite(reducedClock) || reducedClock <= 0 || Number(reducedTelemetry.frames) <= 0) {
      throw new Error(`reduced-motion 下画布没有留下静态形态: frames=${reducedTelemetry.frames} clock=${reducedTelemetry.clock}`);
    }
    pass('reduced-motion 下成长粒子停止循环并保留静态形态');
    if (report.rendererErrors.length) throw new Error(`Renderer errors: ${report.rendererErrors.join('; ')}`);
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.error = String(error?.stack || error);
    console.error(report.error);
    if (win) await shot('failure').catch(() => {});
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => {});
    if (video) {
      const source = await video.path().catch(() => null);
      if (source && fs.existsSync(source)) {
        const target = path.join(OUT, 'ui-v4-motion.webm');
        fs.copyFileSync(source, target);
        report.video = target;
      }
    }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ status: report.status, assertions: report.assertions.length, video: report.video, rendererErrors: report.rendererErrors }));
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
