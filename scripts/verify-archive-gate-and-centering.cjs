/**
 * 回归：①「档案还没存到本机」在用户语言里出现，并且有一步到位的动作；
 *       ②「待确认」页在宽屏上居中（68ch 是阅读宽度，不是版面宽度）。
 *
 * 用法：node scripts/verify-archive-gate-and-centering.cjs
 *
 * 两段真实 Electron：
 *  A. legacy（不给 --gp-storage-mode=file，和用户日常启动一致）打开知识地图 →
 *     必须出现 gp-km-needs-archive，正文里不得出现 ERR_NOT_MIGRATED，
 *     按钮文案「把档案存到本机」→ 点击后落到「我的」页的「模型与数据」，档案位置可见。
 *  B. file 模式（隔离档案）打开待确认页 → 内容列在可见宽度里居中（左右留白差 ≤ 40px）。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const OUT = path.resolve(ROOT, 'artifacts/feedback-verify');
fs.mkdirSync(OUT, { recursive: true });

let passed = 0;
function ok(label, cond, detail) {
  if (cond) {
    passed += 1;
    console.log('  ok  ' + label);
  } else {
    console.log('  FAIL ' + label + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail).slice(0, 400)));
    throw new Error('assertion failed: ' + label);
  }
}

async function launch(extraArgs, tag) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-gate-' + tag + '-'));
  const ud = path.join(tmp, 'profile');
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud, ...extraArgs],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await win.setViewportSize({ width: 1440, height: 900 });
  await win.waitForTimeout(900);
  return { app, win, tmp };
}

async function openPage(win, group, child) {
  await win.locator(`.gp-nav-item[data-page="${group}"]`).first().click();
  await win.waitForTimeout(400);
  const direct = win.locator(`.gp-sidebar-children [data-page="${child}"]`).first();
  if (await direct.count()) await direct.click({ timeout: 5000 });
  await win.waitForTimeout(900);
}

async function main() {
  console.log('== A. legacy：知识地图不再甩错误码 ==');
  {
    const { app, win } = await launch([], 'legacy');
    try {
      await openPage(win, 'knowledge', 'knowledge-map');
      await win.waitForSelector('[data-testid="gp-km-needs-archive"]', { timeout: 15000 });
      ok('A1 出现「档案还没存到本机」面板', true);

      const mainText = await win.locator('[data-testid="gp-knowledge-map"]').innerText();
      ok('A2 正文不出现 ERR_NOT_MIGRATED', !mainText.includes('ERR_NOT_MIGRATED'), mainText.slice(0, 200));
      ok('A3 正文不出现「读取知识地图失败」', !mainText.includes('读取知识地图失败'), mainText.slice(0, 200));
      ok('A4 说明是说人话的', /档案存到本机/.test(mainText) && /浏览器/.test(mainText), mainText.slice(0, 300));

      const btn = win.locator('[data-testid="gp-km-open-archive"]');
      ok('A5 有一个动作按钮', (await btn.count()) === 1);
      ok('A6 按钮文案具体', (await btn.innerText()).includes('把档案存到本机'), await btn.innerText());

      const tech = win.locator('[data-testid="gp-km-needs-archive"] details summary');
      ok('A7 技术细节收在展开项里', (await tech.count()) === 1 && (await tech.innerText()) === '技术细节');

      await win.screenshot({ path: path.join(OUT, '01-knowledge-map-needs-archive.png') });

      await btn.click();
      await win.waitForTimeout(1200);
      const tabSelected = await win.locator('[data-testid="gp-profile-tab-model-data"]').getAttribute('aria-selected');
      ok('A8 点按钮落到「模型与数据」', tabSelected === 'true', tabSelected);
      const archiveVisible = await win.locator('[data-testid="gp-archive-location"]').isVisible();
      ok('A9 档案位置在那里可见', archiveVisible === true);
      await win.screenshot({ path: path.join(OUT, '02-jumped-to-archive-location.png') });
    } finally {
      await app.close();
    }
  }

  console.log('== B. 待确认页居中 ==');
  {
    const { app, win } = await launch(['--gp-storage-mode=file'], 'file');
    try {
      await win.locator('.gp-nav-item[data-page="confirmations"]').first().click();
      await win.waitForSelector('[data-testid="gp-confirmation-center"]', { timeout: 15000 });
      await win.waitForTimeout(700);

      const geo = await win.evaluate(() => {
        const el = document.querySelector('[data-testid="gp-confirmation-center"]');
        const host = el.parentElement;
        const r = el.getBoundingClientRect();
        const h = host.getBoundingClientRect();
        const s = getComputedStyle(el);
        return {
          left: r.left, right: r.right, width: r.width,
          hostLeft: h.left, hostRight: h.right,
          padLeft: parseFloat(s.paddingLeft || '0'), padRight: parseFloat(s.paddingRight || '0'),
        };
      });
      const leftGap = Math.round(geo.left - geo.hostLeft);
      const rightGap = Math.round(geo.hostRight - geo.right);
      console.log('  geo ' + JSON.stringify({ leftGap, rightGap, width: Math.round(geo.width) }));
      ok('B1 内容列不再贴左（左边留白 > 40px）', leftGap > 40, geo);
      ok('B2 左右留白基本相等（差 ≤ 40px）', Math.abs(leftGap - rightGap) <= 40, { leftGap, rightGap });
      await win.screenshot({ path: path.join(OUT, '03-confirmations-centered.png') });

      await win.setViewportSize({ width: 960, height: 640 });
      await win.waitForTimeout(600);
      const narrow = await win.evaluate(() => {
        const el = document.querySelector('[data-testid="gp-confirmation-center"]');
        const r = el.getBoundingClientRect();
        return { left: Math.round(r.left), width: Math.round(r.width), doc: document.documentElement.clientWidth };
      });
      console.log('  narrow ' + JSON.stringify(narrow));
      ok('B3 窄窗里不溢出', narrow.left >= 0 && narrow.left + narrow.width <= narrow.doc + 1, narrow);
      await win.screenshot({ path: path.join(OUT, '04-confirmations-960.png') });
    } finally {
      await app.close();
    }
  }

  console.log('== C. 其余四页同一道门、同一套话 ==');
  {
    const { app, win } = await launch([], 'legacy-pages');
    try {
      const pages = [
        ['长期场景', 'scenes', '[data-testid="gp-scene-needs-archive"]', '05-scenes-needs-archive.png'],
        ['跨场景汇总', 'synthesis', '[data-testid="gp-syn-needs-archive"]', '06-synthesis-needs-archive.png'],
        ['能力证据', 'evidence', '[data-testid="gp-cev-needs-archive"]', '07-evidence-needs-archive.png'],
        ['外部 Skill', 'skills', '[data-testid="gp-skill-needs-archive"]', '08-skills-needs-archive.png'],
      ];
      for (const [what, page, sel, shot] of pages) {
        if (page === 'skills') {
          await win.locator('.gp-nav-item[data-page="skills"]').first().click();
        } else {
          const group = page === 'evidence' ? 'growth' : 'workspace';
          await win.locator(`.gp-nav-item[data-page="${group}"]`).first().click();
          await win.waitForTimeout(400);
          await win.locator(`.gp-sidebar-children [data-page="${page}"]`).first().click();
        }
        await win.waitForSelector(sel, { timeout: 20000 });
        const panel = win.locator(sel);
        const text = await panel.innerText();
        ok(`C ${what}：出现「档案还没存到本机」面板`, true);
        ok(`C ${what}：说人话（档案存到本机 + 浏览器）`, /档案存到本机/.test(text) && /浏览器/.test(text), text.slice(0, 200));
        ok(`C ${what}：面板里不出现错误码`, !text.includes('ERR_NOT_MIGRATED'), text.slice(0, 200));
        const action = panel.locator('button');
        ok(`C ${what}：只有一个动作按钮`, (await action.count()) === 1);
        await win.screenshot({ path: path.join(OUT, shot) });

        await action.click();
        await win.waitForTimeout(1200);
        const tab = await win.locator('[data-testid="gp-profile-tab-model-data"]').getAttribute('aria-selected');
        const archive = await win.locator('[data-testid="gp-archive-location"]').isVisible();
        ok(`C ${what}：点按钮落到档案位置`, tab === 'true' && archive === true, { tab, archive });
      }
    } finally {
      await app.close();
    }
  }

  const notes = path.join(OUT, 'notes.txt');
  fs.writeFileSync(notes, [
    'ARCHIVE_GATE_AND_CENTERING',
    'A 知识地图：legacy 下给人话 + 一步到位的按钮，错误码收进「技术细节」。',
    'B 待确认页：68ch 阅读宽度居中，宽屏左右留白相等，960 窄窗不溢出。',
    'screenshots: 01..04',
  ].join('\n'), 'utf8');
  console.log('ARCHIVE_GATE_AND_CENTERING_PASS (' + passed + ' assertions)');
}

main().catch((e) => {
  console.error('ARCHIVE_GATE_AND_CENTERING_FAIL ' + (e && e.message));
  process.exit(1);
});
