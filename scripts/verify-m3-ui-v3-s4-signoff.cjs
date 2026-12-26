/**
 * UI v3 · S4 签验（m03008 开工卡）
 *
 * 目的：用真实 Electron 主进程 + 真实键盘操作，给「数据页旧文案收口 / 数据面板更实底色 /
 * 对话弹层方向键」三项做一轮明暗截图与实际走查。按用户裁决，键盘这项看实际操作，
 * 不往 D4-7 静态门里再加断言（C2 已同步为 Escape 独立分支，方向键分支与之共存）。
 *
 * 落位更新（外观收敛后）：数据管理不再是「外观设置」浮层的 tab —— 浮层只留主题/动效/浮球，
 * DataSettings 搬到「我的 → 模型与数据」。本脚本的 A/B 两段因此改走 ProfilePage，
 * 断言主体从「模态面板玻璃 vs 内容区实底」改为「顶栏玻璃 vs 实底块」：
 * 原来的 `.gp-settings-content[data-tab="data"]` 与 `.gp-panel-frosted > div` 标题栏
 * 随浮层一起退役，不再作为断言对象；设计意图（chrome 留玻璃、阅读块必须实底）
 * 仍用真实锚点守住。
 *
 * 覆盖：
 *   A 浅色数据面板：实底块全覆盖 / 顶栏保留玻璃 / 旧文案消失 / 新文案到位
 *   B 暗色数据面板：.dark 生效、令牌切换、实底块仍全覆盖、顶栏仍玻璃
 *   C 对话弹层真实键盘：Ctrl+J 唤出助手 →「展开对话」进全屏对话 → focus+Enter 打开 →
 *     首个 menuitem 获焦 → ArrowDown/ArrowUp/Home/End 在 menuitem 间循环 →
 *     Enter 选中回焦 → 重开 Escape 回焦 → 情境菜单方向键（条件）→ Escape 回焦
 *   D 截图产物存在且非空
 *
 * 全程专属临时 userData（os.tmpdir 内），绝不触生产自用库；
 * 截图落 .ui-shots/ui-v3-s4/（gitignore）。prod 模式加载 apps/web/dist，
 * 运行前需先 `cd apps/web && tsc -b && vite build`。
 *
 * 运行：node scripts/verify-m3-ui-v3-s4-signoff.cjs
 */
const { _electron: electron } = require('playwright');
const path = require('path');
const fs = require('fs');
const os = require('os');

// GUI 自愈：外层若继承 ELECTRON_RUN_AS_NODE=1，electron.launch 会把 GUI 子进程当 node 起，
// 加载后立刻清除，保证任何宿主下都启动真正的 Electron 窗口。
if (process.env.ELECTRON_RUN_AS_NODE) {
  console.error('[env] 检测到 ELECTRON_RUN_AS_NODE，已清除以保证 GUI 子进程正常启动');
  delete process.env.ELECTRON_RUN_AS_NODE;
}

const ROOT = path.resolve(__dirname, '..');
const SHOTS = path.join(ROOT, '.ui-shots', 'ui-v3-s4');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) pass += 1;
  else fail += 1;
  console.log('[%s] %s%s', cond ? 'PASS' : 'FAIL', name, extra ? '  ' + extra : '');
}

function launch(userData) {
  return electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${userData}`, '--gp-storage-mode=file'],
  });
}
async function firstWindowReady(app) {
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return win;
}

/** Node 侧解析 computed backgroundColor 的 alpha，兼容 rgb/rgba/color(srgb … / a)/transparent。 */
function alphaOf(s) {
  if (!s) return 0;
  s = String(s).trim();
  if (s === 'transparent' || s === 'rgba(0, 0, 0, 0)') return 0;
  let m = /color\(srgb[^)]*\/\s*([\d.]+)\s*\)/.exec(s);
  if (m) return parseFloat(m[1]);
  if (/^color\(srgb/.test(s)) return 1;
  m = /rgba\(([^)]+)\)/.exec(s);
  if (m) { const p = m[1].split(',').map(Number); return p.length >= 4 ? p[3] : 1; }
  if (/^rgb\(/.test(s)) return 1;
  return 1;
}

/** 读取一次数据设置面板的 computed 底色与文本（返回可序列化字符串，Node 侧再解析）。 */
async function readDataPanel(win) {
  return win.evaluate(() => {
    const content = document.querySelector('[data-testid="gp-profile-view-model-data"]');
    const topbar = document.querySelector('.gp-topbar');
    const solids = Array.from(document.querySelectorAll('.gp-settings-solid'));
    return {
      exists: !!content,
      contentBg: content ? getComputedStyle(content).backgroundColor : null,
      topbarBg: topbar ? getComputedStyle(topbar).backgroundColor : null,
      solidCount: solids.length,
      solidBgs: solids.map((e) => getComputedStyle(e).backgroundColor),
      text: content ? content.textContent.replace(/\s+/g, '') : '',
      dark: document.documentElement.classList.contains('dark'),
    };
  });
}

/** 数据管理落位：「我的 → 模型与数据」tab（原外观浮层的 data tab 已退役）。 */
async function openDataTab(win) {
  await win.locator('[aria-label="我的"]:visible').first().click();
  await win.locator('[data-testid="gp-profile-tabs"]').waitFor({ state: 'visible', timeout: 15000 });
  await win.getByRole('tab', { name: '模型与数据', exact: true }).click();
  await win.locator('[data-testid="gp-profile-view-model-data"]').waitFor({ state: 'visible', timeout: 15000 });
  await sleep(450);
}
/** 离开数据设置（回到「此刻」），用于在明暗两段之间重置视图。 */
async function closeSettings(win) {
  await win.locator('.gp-nav-item[data-page="now"]').first().click();
  await sleep(260);
}
/** 通过外观浮层切换明暗（顶栏旧的「切换深色模式」按钮已并入浮层）。 */
async function setDark(win, dark) {
  await win.getByRole('button', { name: '外观设置', exact: true }).click();
  await win.locator(`[data-testid="gp-appearance-mode-${dark ? 'dark' : 'light'}"]`).click();
  await win.keyboard.press('Escape');
  await sleep(320);
}
async function shot(win, name) {
  try { await win.screenshot({ path: path.join(SHOTS, name), fullPage: true }); } catch { /* 截图失败不阻断断言 */ }
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ui-v3-s4-'));
  const userData = path.join(tmp, 'ud');
  fs.mkdirSync(userData, { recursive: true });
  let app;
  try {
    app = await launch(userData);
    const win = await firstWindowReady(app);
    await sleep(600);

    /* ── A 浅色数据面板 ── */
    await openDataTab(win);
    const light = await readDataPanel(win);
    ok('A1 数据设置锚点存在（gp-profile-view-model-data）且当前浅色', light.exists && light.dark === false);
    ok('A2 阅读区实底块全部不透明（solid 块 >=3 且 alpha>=0.9）',
      light.solidCount >= 3 && light.solidBgs.every((c) => alphaOf(c) >= 0.9),
      `count=${light.solidCount}`);
    ok('A3 顶栏保留玻璃（alpha 明显低于实底块）',
      alphaOf(light.topbarBg) < 0.9,
      `topbar=${alphaOf(light.topbarBg)} topbarBg=${light.topbarBg}`);
    ok('A4 旧文案已收掉（无「没有导入界面」「M3 八处擦除」「认证级永久删除」）',
      !/没有导入界面|M3八处擦除|认证级永久删除|验证通过前保持关闭/.test(light.text));
    ok('A5 新文案到位（便携导出 / 便携包范围 / 经确认的彻底删除 / 擦除请求 / 本机重置）',
      /便携导出/.test(light.text) && /不是完整备份恢复/.test(light.text) &&
      /经确认的彻底删除/.test(light.text) && /擦除请求/.test(light.text) && /本机重置/.test(light.text));
    await shot(win, '01-data-light-top.png');
    await win.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(320);
    await shot(win, '02-data-light-bottom.png');

    /* ── B 暗色数据面板（经外观浮层真实点击切换） ── */
    await closeSettings(win);
    await setDark(win, true);
    await openDataTab(win);
    const dark = await readDataPanel(win);
    ok('B1 切到深色后 documentElement.dark 生效', dark.dark === true);
    ok('B2 暗色实底块仍全覆盖（solid 块 >=3 且全部非透明）',
      dark.solidCount >= 3 && dark.solidBgs.every((c) => alphaOf(c) >= 0.9),
      `count=${dark.solidCount}`);
    ok('B3 暗色顶栏仍保留玻璃（alpha 明显低于实底块）',
      alphaOf(dark.topbarBg) < 0.9,
      `topbar=${alphaOf(dark.topbarBg)} topbarBg=${dark.topbarBg}`);
    ok('B4 明暗令牌切换生效（实底块 computed 底色不同）',
      light.solidBgs.join('|') !== dark.solidBgs.join('|'),
      `light=${light.solidBgs[0] || '—'} dark=${dark.solidBgs[0] || '—'}`);
    ok('B5 暗色下数据文案仍完整（不是空壳）',
      /便携导出/.test(dark.text) && /擦除请求/.test(dark.text));
    await shot(win, '03-data-dark-top.png');
    await win.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(320);
    await shot(win, '04-data-dark-bottom.png');

    /* ── C 对话弹层真实键盘走查 ── */
    await closeSettings(win);
    await win.keyboard.press('Control+j');
    // Ctrl+J 现在先唤出助手浮层（保留当前页），点「展开对话」才进入全屏对话页
    let chatReady = true;
    try {
      await win.locator('[data-testid="assistant-panel"]').waitFor({ state: 'visible', timeout: 10000 });
      await win.locator('.gp-assistant-main[data-page="chat"]').click();
      await win.locator('button[aria-controls="gp-mode-menu"]').waitFor({ state: 'visible', timeout: 10000 });
    } catch { chatReady = false; }
    const modeTrigger = win.locator('button[aria-controls="gp-mode-menu"]');
    ok('C1 Ctrl+J 唤出助手 →「展开对话」→「··· 对话方式」触发按钮可见', chatReady);

    if (chatReady) {
      // 键盘打开：focus 触发按钮 → Enter
      await modeTrigger.focus();
      await win.keyboard.press('Enter');
      await sleep(220);
      const activeIndex = () => win.evaluate(() => {
        const items = Array.from(document.querySelectorAll('#gp-mode-menu [role^="menuitem"]'));
        return items.indexOf(document.activeElement);
      });
      const menuInfo = () => win.evaluate(() => {
        const menu = document.querySelector('#gp-mode-menu');
        const items = menu ? Array.from(menu.querySelectorAll('[role^="menuitem"]')) : [];
        const ae = document.activeElement;
        return {
          open: !!menu,
          count: items.length,
          activeRole: ae ? ae.getAttribute('role') : null,
          activeControls: ae ? ae.getAttribute('aria-controls') : null,
          activeText: ae ? ae.textContent.replace(/\s+/g, '').trim() : '',
        };
      });
      let m = await menuInfo();
      ok('C2 Enter 打开菜单，焦点移入首个 menuitemradio', m.open && m.activeRole === 'menuitemradio' && await activeIndex() === 0,
        `count=${m.count} role=${m.activeRole}`);
      const n = m.count;

      await win.keyboard.press('ArrowDown');
      m = await menuInfo();
      ok('C3 ArrowDown → 焦点到下一 menuitem', m.activeRole === 'menuitemradio' && await activeIndex() === 1, `index=${await activeIndex()}`);
      await win.keyboard.press('ArrowDown');
      ok('C4 ArrowDown → 继续前进', await activeIndex() === 2, `index=${await activeIndex()}`);
      await win.keyboard.press('ArrowUp');
      ok('C5 ArrowUp → 回退上一项', await activeIndex() === 1, `index=${await activeIndex()}`);
      await win.keyboard.press('Home');
      ok('C6 Home → 首项', await activeIndex() === 0, `index=${await activeIndex()}`);
      await win.keyboard.press('End');
      ok('C7 End → 末项', await activeIndex() === n - 1, `index=${await activeIndex()} last=${n - 1}`);
      await shot(win, '05-mode-menu-open.png');

      // Enter 选中 → 菜单关闭 + 回焦触发按钮
      await win.keyboard.press('Enter');
      await sleep(200);
      m = await menuInfo();
      ok('C8 Enter 选中后菜单关闭并回焦触发按钮', !m.open && m.activeControls === 'gp-mode-menu',
        `open=${m.open} controls=${m.activeControls}`);

      // 重开 → Escape → 关闭 + 回焦（本轮 D-28 重点）
      await modeTrigger.focus();
      await win.keyboard.press('Enter');
      await sleep(200);
      m = await menuInfo();
      ok('C9a 重新键盘打开菜单，焦点在 menuitem', m.open && m.activeRole === 'menuitemradio');
      await win.keyboard.press('Escape');
      await sleep(200);
      m = await menuInfo();
      ok('C9b Escape 关闭菜单并回焦触发按钮', !m.open && m.activeControls === 'gp-mode-menu',
        `open=${m.open} controls=${m.activeControls}`);

      // 情境菜单方向键（file 模式才渲染，条件走查）
      const ctxTrigger = win.locator('button[aria-controls="gp-context-menu"]');
      if (await ctxTrigger.count() > 0) {
        await ctxTrigger.focus();
        await win.keyboard.press('Enter');
        await sleep(200);
        const ctxInfo = () => win.evaluate(() => {
          const menu = document.querySelector('#gp-context-menu');
          const items = menu ? Array.from(menu.querySelectorAll('[role^="menuitem"]')) : [];
          const ae = document.activeElement;
          return {
            open: !!menu, count: items.length,
            activeRole: ae ? ae.getAttribute('role') : null,
            activeControls: ae ? ae.getAttribute('aria-controls') : null,
            activeIndex: items.indexOf(ae),
          };
        });
        let c = await ctxInfo();
        ok('C10a 情境菜单 Enter 打开，焦点在 menuitem', c.open && c.activeIndex === 0 && /menuitem/.test(c.activeRole || ''),
          `count=${c.count} role=${c.activeRole}`);
        await win.keyboard.press('ArrowDown');
        c = await ctxInfo();
        ok('C10b 情境菜单 ArrowDown 后焦点仍在 menuitem', /menuitem/.test(c.activeRole || '') && c.activeIndex >= 0,
          `index=${c.activeIndex}`);
        await win.keyboard.press('Escape');
        await sleep(200);
        c = await ctxInfo();
        ok('C10c 情境菜单 Escape 关闭并回焦触发按钮', !c.open && c.activeControls === 'gp-context-menu',
          `open=${c.open} controls=${c.activeControls}`);
      } else {
        ok('C10 情境菜单（非 file 模式，跳过条件走查）', true, 'skipped');
      }
    }

    /* ── D 截图产物 ── */
    const expected = ['01-data-light-top.png', '02-data-light-bottom.png', '03-data-dark-top.png', '04-data-dark-bottom.png', '05-mode-menu-open.png'];
    const shotsOk = expected.every((f) => {
      const p = path.join(SHOTS, f);
      return fs.existsSync(p) && fs.statSync(p).size > 1000;
    });
    ok('D1 明暗数据面板 + 菜单打开截图均落盘且非空', shotsOk, expected.join(','));
  } finally {
    if (app) { try { await app.close(); } catch { /* 已退出 */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清理失败不阻断 */ }
  }
  return { pass, fail };
}

main()
  .then(({ pass, fail }) => {
    console.log(fail === 0
      ? `VERIFY_M3_UI_V3_S4_SIGNOFF_PASS (${pass} assertions)`
      : `VERIFY_M3_UI_V3_S4_SIGNOFF_FAIL (${fail} failed / ${pass} passed)`);
    process.exit(fail === 0 ? 0 : 1);
  })
  .catch((e) => {
    console.error('VERIFY_M3_UI_V3_S4_SIGNOFF_ERROR', (e && e.stack) || e);
    process.exit(1);
  });
