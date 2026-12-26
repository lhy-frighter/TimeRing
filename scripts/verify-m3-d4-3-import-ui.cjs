'use strict';
/**
 * M3·D4-3 导入 UI 专项验收（静态结构门 + 措辞纪律）。
 *
 * 纯 Node 直读源码，不启动 Electron。覆盖：
 *  A. 三阶段状态机存在（idle/previewing/previewed→committing→done/failed）
 *  B. 确认只能从"已预览"进入（不允许点了就直接写）
 *  C. 冲突策略只有 abort（不渲染 skip/clone/overwrite 控件）
 *  D. 措辞纪律：portable 缺正文不得称"完整备份恢复"
 *  E. 只消费摘要投影（不读路径/原文/内部对象）
 *  F. 错误只用主进程固定文案（不拼接 err.message）
 *  G. 已接入数据设置页
 *  H. 编码纪律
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

const uiSrc = readSrc('apps/web/src/components/ImportSettings.tsx');
/**
 * 剥离注释后的源码：多处断言检查「界面不得出现某某词」，
 * 而组件头注释里正会写「不得出现 skip/clone」「不能称为完整备份恢复」这类自述。
 * 若不剥离，断言会把纪律说明本身当成违规。
 */
const uiCode = uiSrc
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '');
const panelSrc = readSrc('apps/web/src/components/AppearancePanel.tsx');

/* ── A. 三阶段状态机 ── */
{
  ok('A1 状态机含 idle/previewing/previewed/committing/done/failed 六态',
    ['idle', 'previewing', 'previewed', 'committing', 'done', 'failed']
      .every((s) => uiSrc.includes("kind: '" + s + "'")),
    '');
  ok('A2 初始态为 idle（不自动预览）',
    /useState<Phase>\(\{\s*kind:\s*'idle'\s*\}\)/.test(uiSrc),
    '');
  ok('A3 预览与确认是两个独立异步动作',
    /startPreview/.test(uiSrc) && /confirmImport/.test(uiSrc),
    '');
}

/* ── B. 确认只能从"已预览"进入 ── */
{
  ok('B1 confirmImport 首行即校验当前处于 previewed',
    /const confirmImport[\s\S]{0,400}phase\.kind !== 'previewed'[\s\S]{0,80}return;/.test(uiSrc),
    '');
  ok('B2 确认按钮只在 previewed/committing 分支渲染',
    (() => {
      const i = uiCode.indexOf('确认导入');
      if (i < 0) return false;
      // 向上找最近的「预览详情」分支守卫
      const j = uiCode.lastIndexOf('p && (phase.kind ===', i);
      if (j < 0) return false;
      const guard = uiCode.slice(j, i);
      return /'previewed'\s*\|\|\s*phase\.kind === 'committing'/.test(guard);
    })(), '');
  ok('B3 导入中禁用按钮（防双击）',
    /disabled=\{phase\.kind === 'committing'\}/.test(uiSrc),
    '');
}

/* ── C. 冲突策略只有 abort ── */
{
  ok('C1 界面不出现 skip/clone/overwrite 任何控件或文案',
    !/skip_conflicts|clone_conflicts|overwrite|跳过冲突|克隆冲突|覆盖冲突/i.test(uiCode),
    '');
  ok('C2 明示冲突会整体取消（与 abort 语义一致）',
    uiSrc.includes('整体取消'),
    '');
  ok('C3 预览投影含 conflict_policy 且类型限于 abort',
    /conflict_policy:\s*'abort'/.test(uiSrc),
    '');
}

/* ── D. 措辞纪律 ── */
{
  ok('D1 portable 缺正文被说明为格式特性',
    uiSrc.includes('本就不含事件正文原文') && uiSrc.includes('这不代表文件损坏'),
    '');
  ok('D2 明示不是"完整备份恢复"',
    uiSrc.includes('也不是完整备份恢复'),
    '');
  ok('D3 不出现"完整备份"/"已全部恢复"等误导性表述',
    !/完整备份[^恢]|已全部恢复|数据已完整迁移/.test(uiCode),
    '');
}

/* ── E. 只消费摘要投影 ── */
{
  ok('E1 只从预览返回值取 file/preview/preview_id 三类字段',
    /res\.preview_id/.test(uiSrc) && /res\.file/.test(uiSrc) && /res\.preview/.test(uiSrc),
    '');
  ok('E2 不向前端传递路径（不出现 filePath/picked/path.join 写到界面）',
    !/filePath/.test(uiSrc) && !/picked/.test(uiSrc),
    '');
  ok('E3 界面不渲染包内原文（无 event_triples / parsed / payload 整形）',
    !/event_triples/.test(uiSrc) && !/\bparsed\b/.test(uiSrc),
    '');
  ok('E4 不出现 dangerouslySetInnerHTML（无 HTML 注入面）',
    !/dangerouslySetInnerHTML/.test(uiSrc),
    '');
}

/* ── F. 错误只用主进程固定文案 ── */
{
  ok('F1 失败态直接使用主进程 message，不拼接 err.message',
    /message:\s*res\.message/.test(uiCode) && !/err\.message/.test(uiCode),
    '');
  ok('F2 renderer 侧 catch 给出固定可读文案（不展开异常对象）',
    // 剥离注释后，catch 块内紧邻的应是固定字符串文案，而不是异常对象插值
    /catch\s*\{\s*setPhase\(\{\s*kind:\s*'failed',\s*message:\s*'[^']+'/.test(uiCode)
    && !/catch\s*\(\s*\w+\s*\)/.test(uiCode.replace(/catch\s*\{[\s\S]{0,120}?\}/g, '')),
    '');
  ok('F3 失败态展示稳定错误码（便于报障定位）',
    /错误码：\{phase\.code\}/.test(uiSrc),
    '');
}

/* ── G. 已接入数据设置页 ── */
{
  ok('G1 AppearancePanel 导入 ImportSettings',
    /import \{ ImportSettings \} from '\.\/ImportSettings'/.test(panelSrc),
    '');
  ok('G2 数据设置页渲染「导入」区',
    panelSrc.includes('<SectionLabel>导入</SectionLabel>') && panelSrc.includes('<ImportSettings />'),
    '');
  ok('G3 导入区位于导出区之后、数据清除之前',
    (() => {
      const iExport = panelSrc.indexOf('<SectionLabel>导出</SectionLabel>');
      const iImport = panelSrc.indexOf('<SectionLabel>导入</SectionLabel>');
      const iClear = panelSrc.indexOf('数据清除（分范围');
      return iExport > 0 && iImport > iExport && iClear > iImport;
    })(), '');
}

/* ── H. 桥接可用性判定 ── */
{
  ok('H1 无桥时给出「当前运行方式不支持」而非假装可用',
    uiSrc.includes('当前运行方式不支持从文件导入'),
    '');
  ok('H2 只调用 importPreview / importCommit 两个已有端口',
    (() => {
      const calls = [...new Set((uiSrc.match(/api\.\w+/g) || []))];
      return calls.every((c) => c === 'api.importPreview' || c === 'api.importCommit');
    })(),
    '');
}

/* ── I. 编码纪律 ── */
{
  for (const rel of ['apps/web/src/components/ImportSettings.tsx']) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    let hasCr = false;
    for (let i = 0; i < buf.length; i += 1) { if (buf[i] === 0x0d) { hasCr = true; break; } }
    let utf8 = true;
    try { new TextDecoder('utf8', { fatal: true }).decode(buf); } catch { utf8 = false; }
    ok('I ' + rel + ' 纯 LF、无 BOM、严格 UTF-8', !hasBom && !hasCr && utf8,
      JSON.stringify({ bom: hasBom, crlf: hasCr, utf8, bytes: buf.length }));
  }
}

console.log('\nD4-3 专项：' + pass + ' PASS / ' + fail + ' FAIL');
if (fail > 0) process.exit(1);
console.log('VERIFY_M3_D4_3_PASS (' + pass + ' 项断言)');
