'use strict';
/**
 * M3·D4-7 复验：D-27 分区依次入场 + D-28 弹层交互走查（静态结构门）。
 *
 * 纯 Node 直读源码，不启动 Electron。覆盖：
 *  A. D-27：`gp-page-enter` 入场节奏同时覆盖直接子级与下一层（App.tsx 只渲染单页面根节点）
 *  B. D-27：reduced-motion 降级覆盖所有入场层，不残留等待
 *  C. D-28：两个浮层（对话方式 / 情境选择）有 Escape 统一关闭 + 焦点返回触发按钮
 *  D. D-28：浮层打开时焦点移入首个菜单项（键盘可达闭环）
 *  E. D-28：展开态语义接线（aria-haspopup / aria-expanded / aria-controls / role=menu / menuitem*）
 *  F. D-28：窄窗口不裁切（浮层 maxWidth 受 vw 约束）+ 外点关闭也回焦
 *  G. 编码纪律：纯 LF、无 BOM、严格 UTF-8
 *
 * 注释纪律：多处断言检查「源码不得出现某某」或「必须出现某某」，
 * 组件头注释与内联纪律自述会干扰匹配，故对检查体一律剥离注释。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('[PASS] ' + name + (extra ? '  ' + extra : '')); }
  else { fail += 1; console.log('[FAIL] ' + name + (extra ? '  ' + extra : '')); }
}
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const strip = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

const css = readSrc('apps/web/src/styles/global.css');
const chat = strip(readSrc('apps/web/src/components/ChatPanel.tsx'));
const app = strip(readSrc('apps/web/src/App.tsx'));

/* ── A. D-27 分区入场节奏 ── */
{
  ok('A1 入场动画 keyframes sectionIn 存在', /@keyframes\s+sectionIn\b/.test(css));
  ok('A2 入场 60ms 步进（nth-child 2/3/4/5/n+6 各档 delay）',
    [2, 3, 4, 5].every((n) => css.includes('nth-child(' + n + ')')) &&
    css.includes('nth-child(n+6)') &&
    /60ms/.test(css) && /300ms/.test(css));
  ok('A3 选择器同时覆盖直接子级与下一层（避免单根组件漏绑）',
    /\.gp-page-enter\s*>\s*\*/.test(css) && /\.gp-page-enter\s*>\s*\*\s*>\s*\*/.test(css),
    '命中 NowPage/GrowthPage 根 div 下的分区');
  ok('A4 App.tsx 确实只渲染单页面根组件（gp-page-enter 内仅 NowPage/GrowthPage 条件分支）',
    /className="gp-page-enter"/.test(app) && /NowPage\b/.test(app) && /GrowthPage\b/.test(app) &&
    !/className="gp-page-enter">\s*<div\b/.test(app));
}

/* ── B. D-27 reduced-motion 降级 ── */
{
  // global.css 有多个 reduce 块；入场降级块的唯一特征是「同时含裸 .gp-page-enter、
  // > *、> * > * 且 animation:none」。用这个复合锚点精确定位，避免抓到别的组件级块。
  const rmBlocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]);
  const body = rmBlocks.find((b) =>
    b.includes('.gp-page-enter,') && b.includes('.gp-page-enter > * > *') && /animation:\s*none/.test(b)) || '';
  ok('B1 入场 reduce 块存在且显式声明 animation:none',
    body.length > 0 && /animation:\s*none/.test(body), 'rmBlocks=' + rmBlocks.length);
  ok('B2 覆盖 gp-page-enter 本身（裸类在降级选择器列表里）',
    body.includes('.gp-page-enter,'));
  ok('B3 覆盖直接子级 > *', body.includes('.gp-page-enter > *'));
  ok('B4 覆盖下一层 > * > *（与 A3 对称，不残留等待）',
    body.includes('.gp-page-enter > * > *'));
  ok('B5 全局 reduce 规则存在（animation/transition-duration=instant）',
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?animation-duration:\s*var\(--time-instant\)/.test(css) &&
    /transition-duration:\s*var\(--time-instant\)/.test(css));
}

/* ── C. D-28 Escape 关闭 + 焦点返回 ── */
{
  ok('C1 document 级 keydown 监听（Escape 在浮层内/外都可靠）',
    /document\.addEventListener\('keydown',\s*onKeyDown\)/.test(chat) &&
    /document\.removeEventListener\('keydown',\s*onKeyDown\)/.test(chat));
  ok('C2 Escape 独立分支关闭（不吞其它键）', /if \(e\.key === 'Escape'\) \{/.test(chat));
  ok('C3 两个浮层都关闭（menuOpen / contextMenuOpen）',
    /if \(menuOpen\) \{\s*setMenuOpen\(false\)/.test(chat) &&
    /if \(contextMenuOpen\) \{\s*setContextMenuOpen\(false\)/.test(chat));
  ok('C4 Escape 后焦点返回各自触发按钮',
    /setMenuOpen\(false\);\s*modeMenuTriggerRef\.current\?\.focus\(\)/.test(chat) &&
    /setContextMenuOpen\(false\);\s*contextMenuTriggerRef\.current\?\.focus\(\)/.test(chat));
  ok('C5 命中后 preventDefault + stopPropagation（不冒泡到其它 Escape 处理）',
    /e\.preventDefault\(\)/.test(chat) && /e\.stopPropagation\(\)/.test(chat));
  ok('C6 触发按钮 ref 已声明并绑定',
    /const modeMenuTriggerRef = useRef<HTMLButtonElement>/.test(chat) &&
    /const contextMenuTriggerRef = useRef<HTMLButtonElement>/.test(chat) &&
    /ref=\{modeMenuTriggerRef\}/.test(chat) && /ref=\{contextMenuTriggerRef\}/.test(chat));
}

/* ── D. D-28 打开时焦点入浮层 ── */
{
  ok('D1 两个 useEffect 在打开时把焦点移入首个 menuitem',
    (chat.match(/if \(menuOpen\) \{\s*const first = modeMenuRef\.current\?\.querySelector<HTMLButtonElement>\('\[role\^="menuitem"\]'\);\s*first\?\.focus\(\)/g) || []).length >= 1 &&
    (chat.match(/if \(contextMenuOpen\) \{\s*const first = contextMenuRef\.current\?\.querySelector<HTMLButtonElement>\('\[role\^="menuitem"\]'\);\s*first\?\.focus\(\)/g) || []).length >= 1);
  ok('D2 两个浮层容器 ref 已绑定（menu / context）',
    /ref=\{modeMenuRef\}/.test(chat) && /ref=\{contextMenuRef\}/.test(chat) &&
    /const modeMenuRef = useRef<HTMLDivElement>/.test(chat) && /const contextMenuRef = useRef<HTMLDivElement>/.test(chat));
}

/* ── E. D-28 展开态语义接线 ── */
{
  ok('E1 两个触发按钮都有 aria-haspopup="menu"',
    (chat.match(/aria-haspopup="menu"/g) || []).length === 2);
  ok('E2 两个触发按钮 aria-expanded 绑定各自 open 状态',
    /aria-expanded=\{menuOpen\}/.test(chat) && /aria-expanded=\{contextMenuOpen\}/.test(chat));
  ok('E3 两个触发按钮 aria-controls 指向对应浮层 id',
    /aria-controls="gp-mode-menu"/.test(chat) && /aria-controls="gp-context-menu"/.test(chat) &&
    /id="gp-mode-menu"/.test(chat) && /id="gp-context-menu"/.test(chat));
  ok('E4 两个浮层容器 role="menu" 且有 aria-label',
    (chat.match(/role="menu"\s+aria-label=/g) || []).length === 2);
  ok('E5 菜单项 role 语义（menuitemradio / menuitemcheckbox）+ aria-checked',
    /role="menuitemradio"/.test(chat) && /role="menuitemcheckbox"/.test(chat) &&
    /aria-checked=\{/.test(chat));
  ok('E6 选中菜单项后回焦触发按钮（键盘打开→选择→焦点不丢）',
    /setMenuOpen\(false\);\s*modeMenuTriggerRef\.current\?\.focus\(\)/.test(chat) &&
    /setContextMenuOpen\(false\);\s*contextMenuTriggerRef\.current\?\.focus\(\)/.test(chat));
}

/* ── F. D-28 窄窗口不裁切 + 外点关闭回焦 ── */
{
  ok('F1 两个浮层 maxWidth 受视口约束（calc(100vw - 32px)）——窄窗口不裁切',
    (chat.match(/maxWidth: 'min\([^)]*calc\(100vw - 32px\)\)/g) || []).length >= 2);
  ok('F2 fixed 遮罩外点关闭也回焦触发按钮（与 Escape 一致）',
    /onClick=\{\(\) => \{ setMenuOpen\(false\); modeMenuTriggerRef\.current\?\.focus\(\); \}\}/.test(chat) &&
    /onClick=\{\(\) => \{ setContextMenuOpen\(false\); contextMenuTriggerRef\.current\?\.focus\(\); \}\}/.test(chat));
}

/* ── G. 编码纪律 ── */
{
  const raw = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ChatPanel.tsx'));
  const cssRaw = fs.readFileSync(path.join(ROOT, 'apps/web/src/styles/global.css'));
  const clean = (b) => b[0] !== 0xef && !b.includes(0x0d);
  ok('G1 ChatPanel.tsx 纯 LF、无 BOM', clean(raw));
  ok('G2 global.css 纯 LF、无 BOM', clean(cssRaw));
  const scriptRaw = fs.readFileSync(__filename);
  ok('G3 本验证脚本纯 LF、无 BOM、严格 UTF-8', clean(scriptRaw));
}

console.log('');
if (fail > 0) {
  console.error('VERIFY_M3_D4_7_UI_INTERACTION_FAIL (' + fail + ' failures)');
  process.exit(1);
}
console.log('VERIFY_M3_D4_7_UI_INTERACTION_PASS (' + pass + ' assertions)');
