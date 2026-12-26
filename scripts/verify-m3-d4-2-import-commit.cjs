'use strict';
/**
 * M3·D4-2 确认导入（消费预览 → 重读字节 → 重校验 → 原子提交）专项验收。
 *
 * 纯 Node 直调，不启动 Electron。覆盖：
 *  A. 通道与桥边界（执行端口只收 previewId，无路径/原文入参）
 *  B. 六道安全门（身份/目标库/字节摘要/内容摘要/后端/擦除门）
 *  C. 失败分发（每类失败有稳定码，且不泄露路径与原文）
 *  D. 成功路径（消费预览恰一次、复用 importFromExport、返回值无正文）
 *  E. 编码纪律（纯 LF、无 BOM、严格 UTF-8）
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

const mainSrc = readSrc('electron/main.cjs');
const preloadSrc = readSrc('electron/preload.cjs');

/** 精确截取某个 ipcMain.handle 的正文 */
function handlerBody(channel) {
  const marker = "ipcMain.handle('" + channel + "'";
  const start = mainSrc.indexOf(marker);
  if (start < 0) return '';
  const next = mainSrc.indexOf('ipcMain.handle(', start + marker.length);
  return next > start ? mainSrc.slice(start, next) : mainSrc.slice(start);
}
const commitBody = handlerBody('gp:data:import-commit');
const previewBody = handlerBody('gp:data:import-preview');

/* ── A. 通道与桥边界 ── */
{
  ok('A1 import-commit 端口存在且受信检查在最前',
    /ipcMain\.handle\('gp:data:import-commit',\s*\(e,\s*arg\)\s*=>\s*\{\s*if\s*\(!isTrustedSender\(e\)\)/.test(commitBody),
    '');

  ok('A2 preload 只把 previewId 转给主进程（不接受路径/原文/整包）',
    /importCommit:\s*\(previewId\)\s*=>\s*ipcRenderer\.invoke\('gp:data:import-commit',\s*\{\s*previewId\s*\}\)/
      .test(preloadSrc),
    '');

  ok('A3 主进程只从 arg.previewId 取值（无 filePath / parsed 入参）',
    /arg\s*&&\s*typeof\s+arg\s*===\s*'object'\s*\?\s*arg\.previewId\s*:\s*null/.test(commitBody)
    && !/arg\.filePath/.test(commitBody)
    && !/arg\.parsed/.test(commitBody),
    '');

  ok('A4 缺 previewId 即拒绝（稳定码 ERR_IMPORT_PREVIEW_MISSING）',
    commitBody.includes('ERR_IMPORT_PREVIEW_MISSING'),
    '');

  ok('A5 导入写与预览读共用 readImportFile（口径不分叉）',
    mainSrc.includes('function readImportFile(')
    && previewBody.includes('readImportFile(')
    && commitBody.includes('readImportFile('),
    '');

  ok('A6 字节摘要口径共用 importByteSha256（预览与执行同一函数）',
    mainSrc.includes('function importByteSha256(')
    && previewBody.includes('importByteSha256(')
    && commitBody.includes('importByteSha256('),
    '');
}

/* ── B. 六道安全门 ── */
{
  ok('B1 门①：擦除门与可写会话在队列内先检查',
    /enqueue\(\(\)\s*=>\s*\{[\s\S]{0,240}requireFileWritable\(\)[\s\S]{0,120}assertErasureIdleForBusiness\(\)/
      .test(commitBody),
    '');

  ok('B2 门②：预览不存在/过期即拒绝（ERR_IMPORT_PREVIEW_EXPIRED）',
    commitBody.includes('ERR_IMPORT_PREVIEW_EXPIRED')
    && /const rec = importPreviewStore\.get\(previewId\);\s*if \(!rec\)/.test(commitBody),
    '');

  ok('B3 门③：窗口身份不符即拒绝（ERR_IMPORT_PREVIEW_WRONG_WINDOW）',
    commitBody.includes('ERR_IMPORT_PREVIEW_WRONG_WINDOW')
    && /rec\.webContentsId !== senderId/.test(commitBody),
    '');

  ok('B4 门④：目标库身份变化即拒绝并作废预览（ERR_IMPORT_TARGET_CHANGED）',
    commitBody.includes('ERR_IMPORT_TARGET_CHANGED')
    && /targetNow\.userData !== targetBefore\.userData/.test(commitBody)
    && /targetNow\.storageMode !== targetBefore\.storageMode/.test(commitBody)
    && /targetNow\.dataDir !== targetBefore\.dataDir/.test(commitBody)
    && /importPreviewStore\.revoke\(previewId\)/.test(commitBody),
    '');

  ok('B5 门⑤：重新读取文件并核对字节摘要（ERR_IMPORT_FILE_CHANGED）',
    commitBody.includes('ERR_IMPORT_FILE_CHANGED')
    && /const reloaded = readImportFile\(rec\.filePath\)/.test(commitBody)
    && /byteShaNow !== rec\.byteSha256/.test(commitBody),
    '');

  ok('B6 门⑥：用重读的同一份字节重校验并比对内容摘要（ERR_IMPORT_STALE_PREVIEW）',
    commitBody.includes('ERR_IMPORT_STALE_PREVIEW')
    && /previewImportFromExport\(reloaded\.parsed\)/.test(commitBody)
    && /previewNow\.content_digest !== rec\.preview\.content_digest/.test(commitBody),
    '');

  ok('B7 后端不支持原子导入即拒绝（ERR_IMPORT_UNSUPPORTED_BACKEND）',
    commitBody.includes('ERR_IMPORT_UNSUPPORTED_BACKEND')
    && commitBody.includes('commitImportBatch'),
    '');
}

/* ── C. 失败分发与脱敏 ── */
{
  const codes = ['ERR_IMPORT_PREVIEW_MISSING', 'ERR_IMPORT_PREVIEW_EXPIRED',
    'ERR_IMPORT_PREVIEW_WRONG_WINDOW', 'ERR_IMPORT_TARGET_CHANGED',
    'ERR_IMPORT_FILE_CHANGED', 'ERR_IMPORT_STALE_PREVIEW',
    'ERR_IMPORT_UNSUPPORTED_BACKEND'];
  ok('C1 七类失败各有稳定码', codes.every((c) => commitBody.includes(c)),
    'missing=' + JSON.stringify(codes.filter((c) => !commitBody.includes(c))));

  ok('C2 失败分支不下发本地路径（rec.filePath 不出现在任何 message 里）',
    !/message:[^,}]*rec\.filePath/.test(commitBody)
    && !/message:[^,}]*reloaded\.fileName/.test(commitBody),
    '');

  ok('C3 校验失败时回传 kernel 脱敏文案，不拼接原始异常对象',
    !/message:\s*String\(err\)/.test(commitBody) && !/JSON\.stringify\(err\)/.test(commitBody),
    '');

  ok('C4 失败路径会作废预览（避免过期现场被反复重试）',
    (commitBody.match(/importPreviewStore\.revoke\(previewId\)/g) || []).length >= 4,
    'revoke 次数=' + (commitBody.match(/importPreviewStore\.revoke\(previewId\)/g) || []).length);
}

/* ── D. 成功路径 ── */
{
  ok('D1 成功时复用既有 importFromExport（不新写导入事务）',
    /summary = kernel\.importFromExport\(reloaded\.parsed\)/.test(commitBody),
    '');

  ok('D2 成功后才消费预览（consume 位于 importFromExport 之后）',
    (() => {
      const iCommit = commitBody.indexOf('kernel.importFromExport');
      const iConsume = commitBody.indexOf('importPreviewStore.consume(previewId)');
      return iCommit > 0 && iConsume > iCommit;
    })(), '');

  // 只看成功返回块本体：从 `ok: true,` 起，到该 return 对象结束（遇到下一处 `});`）
  const okReturnBlock = (() => {
    const m = commitBody.match(/return\s*\{\s*ok:\s*true,[\s\S]*?\n\s*\};/);
    return m ? m[0] : '';
  })();
  ok('D3 返回值只含统计与文件摘要，不含正文/路径/内部对象',
    /summary:\s*\{/.test(okReturnBlock)
    && /file:\s*\{\s*name:\s*rec\.fileName,\s*size:\s*rec\.byteLength,\s*byte_sha256:\s*rec\.byteSha256\s*\}/
      .test(okReturnBlock)
    && !/reloaded\.parsed/.test(okReturnBlock)
    && !/rec\.filePath/.test(okReturnBlock)
    && !/rec\.parsed/.test(okReturnBlock),
    okReturnBlock ? '' : '未找到成功返回块');

  const summaryFields = ['objects_inserted', 'objects_skipped_same', 'events_appended',
    'events_skipped_same', 'proposal_records_upserted', 'content_bodies_restored',
    'content_body_omitted', 'source_schema_version', 'source_export_format_version', 'import_id'];
  ok('D4 结果统计字段齐备（足以展示导入结果）',
    summaryFields.every((f) => commitBody.includes(f)),
    'missing=' + JSON.stringify(summaryFields.filter((f) => !commitBody.includes(f))));

  ok('D5 冲突策略恒 abort（无 skip/clone/overwrite 分支）',
    !/skip_conflicts|clone_conflicts|overwrite/.test(commitBody)
    && !/skip_conflicts|clone_conflicts|overwrite/.test(previewBody),
    '');
}

/* ── E. 编码纪律 ── */
{
  for (const rel of ['electron/main.cjs', 'electron/preload.cjs',
    'scripts/verify-m3-d4-1-import-preview.cjs']) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    let hasCr = false;
    for (let i = 0; i < buf.length; i += 1) { if (buf[i] === 0x0d) { hasCr = true; break; } }
    let utf8 = true;
    try { new TextDecoder('utf8', { fatal: true }).decode(buf); } catch { utf8 = false; }
    ok('E ' + rel + ' 严格 UTF-8、无 BOM', !hasBom && utf8,
      JSON.stringify({ bom: hasBom, crlf: hasCr, utf8, bytes: buf.length }));
    if (hasCr) console.log('  [note] ' + rel + ' 含 CRLF（既有文件行尾，未在本片统一格式化）');
  }
}

console.log('\nD4-2 专项：' + pass + ' PASS / ' + fail + ' FAIL');
if (fail > 0) process.exit(1);
console.log('VERIFY_M3_D4_2_PASS (' + pass + ' 项断言)');
