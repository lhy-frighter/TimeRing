'use strict';
/**
 * M3·D4-1 导入预览：主进程边界静态门 + 预览存储真实行为（专项验收）。
 *
 * 本脚本不启动 Electron（纯 Node 直调），覆盖：
 *  A. 通道与桥的边界（只增 import-preview，不暴露导入执行端口）
 *  B. 原生对话框 + 文件校验的静态事实（大小上限/普通文件/UTF-8 严格/脱敏错误）
 *  C. renderer 返回值形状（无路径、无原文、无内部对象）
 *  D. 生产生命周期（对话框在队列外、取得后进队列、擦除门）
 *  E. 预览存储真实行为（容量/有效期/窗口绑定/消费恰一次）
 *  F. 编码纪律（纯 LF、无 BOM）
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('[PASS] ' + name + (extra ? '  ' + extra : '')); }
  else { fail += 1; console.log('[FAIL] ' + name + (extra ? '  ' + extra : '')); }
}
function readSrc(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

const mainSrc = readSrc('electron/main.cjs');
const preloadSrc = readSrc('electron/preload.cjs');
const storeSrc = readSrc('electron/lib/transfer/import-preview-store.cjs');

/**
 * 精确截取 import-preview handler 正文：从 handler 起点到下一个
 * `ipcMain.handle(` 之前（避免固定字符窗口截断返回块）。
 */
function importPreviewHandlerSource() {
  const marker = "ipcMain.handle('gp:data:import-preview'";
  const start = mainSrc.indexOf(marker);
  if (start < 0) return '';
  const next = mainSrc.indexOf('ipcMain.handle(', start + marker.length);
  return next > start ? mainSrc.slice(start, next) : mainSrc.slice(start);
}
const importHandler = importPreviewHandlerSource();

/* ── A. 通道与桥边界 ── */
{
  const channels = [...new Set((mainSrc.match(/gp:data:[\w-]+/g) || []))];
  const importChannels = channels.filter((c) => /import/.test(c)).sort();
  // D4-6 演进：Canvas 双通道（import-canvas-preview/commit）加入后恰六个
  ok('A1 导入通道恰为 JSON/Markdown/Canvas 各 preview/commit 共六个（D4-6 演进）',
    JSON.stringify(importChannels)
      === JSON.stringify(['gp:data:import-canvas-commit', 'gp:data:import-canvas-preview', 'gp:data:import-commit', 'gp:data:import-markdown-commit', 'gp:data:import-markdown-preview', 'gp:data:import-preview']),
    'import 相关通道=' + JSON.stringify(importChannels));

  ok('A2 导入执行端口只收不透明 previewId（D4-2 演进：不接受路径/原文）',
    mainSrc.includes('gp:data:import-commit')
    && /importCommit:\s*\(previewId\)\s*=>\s*ipcRenderer\.invoke\('gp:data:import-commit',\s*\{\s*previewId\s*\}\)/
      .test(preloadSrc),
    '');

  ok('A3 preload 只暴露 importPreview（无参数、无路径入参）',
    /importPreview:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('gp:data:import-preview'\)/.test(preloadSrc),
    '');

  ok('A4 擦除五通道未被改动（F-F1 口径不受影响）',
    ['gp:data:erasure-requests', 'gp:data:erasure-status', 'gp:data:erasure-preview',
      'gp:data:execute-erasure', 'gp:data:erasure-abort']
      .every((c) => mainSrc.includes(c))
    && !mainSrc.includes('erasure-withdraw'),
    '');
}

/* ── B. 文件选择与校验的静态事实 ── */
{
  ok('B1 使用原生对话框 showOpenDialog（renderer 不提交路径）',
    /dialog\.showOpenDialog\(/.test(mainSrc)
    && !/gp:data:import-preview',\s*\(\s*e\s*,\s*\w+/.test(mainSrc),
    '');

  ok('B2 只接受普通文件（lstat + isFile，拒绝目录/符号链接）',
    // D4-2：读取逻辑抽为共用函数 readImportFile（预览与执行同一实现）
    /function readImportFile\(filePath\)[\s\S]{0,600}fs\.lstatSync\(filePath\)[\s\S]{0,200}\.isFile\(\)/
      .test(mainSrc),
    '');

  ok('B3 读取前检查大小上限，读后按实际字节复检',
    mainSrc.includes('IMPORT_MAX_BYTES')
    && /st\.size\s*>\s*IMPORT_MAX_BYTES/.test(mainSrc)
    && /rawBytes\.length\s*>\s*IMPORT_MAX_BYTES/.test(mainSrc),
    '');

  ok('B4 严格 UTF-8 解码（fatal:true，不猜测 GBK）',
    /new TextDecoder\('utf-8',\s*\{\s*fatal:\s*true\s*\}\)/.test(mainSrc),
    '');

  const stableCodes = ['ERR_IMPORT_PICK_FAILED', 'ERR_IMPORT_NOT_REGULAR_FILE',
    'ERR_IMPORT_FILE_TOO_LARGE', 'ERR_IMPORT_READ_FAILED', 'ERR_IMPORT_ENCODING_INVALID',
    'ERR_IMPORT_JSON_INVALID', 'ERR_IMPORT_UNSUPPORTED_BACKEND'];
  ok('B5 六类失败各有稳定脱敏错误码', stableCodes.every((c) => mainSrc.includes(c)),
    'missing=' + JSON.stringify(stableCodes.filter((c) => !mainSrc.includes(c))));

  // 脱敏：错误分支不得把 picked 路径或原始异常文本下发
  const leaksPath = /message:\s*String\(\s*picked\s*\)/.test(importHandler)
    || /message:\s*picked\b/.test(importHandler)
    || /picked\s*\+\s*'/.test(importHandler);
  ok('B6 错误分支不下发本地路径', !leaksPath, '');

  const rawExcLeak = /catch\s*\((\w+)\)\s*\{[^}]*message:\s*String\(\1\.message\)/.test(importHandler)
    || /message:\s*String\(err\.message\)/.test(importHandler);
  ok('B7 读取/选择阶段不把原始异常文本下发（仅校验阶段回传 kernel 脱敏文案）',
    !rawExcLeak, '');
}

/* ── C. renderer 返回值形状 ── */
{
  ok('C1 成功返回只含 preview_id / file 摘要 / preview 投影',
    /return\s*\{\s*ok:\s*true,\s*canceled:\s*false,\s*preview_id:\s*previewId,\s*file:\s*\{\s*name:\s*fileName,\s*size:\s*rawBytes\.length,\s*byte_sha256:\s*byteSha256,\s*\},\s*preview,\s*\};/
      .test(importHandler),
    '');
  // 只看成功返回块（preview 的 return 块），put({...}) 内部的 parsed/filePath 不算泄露
  const previewOkReturn = (() => {
    const m = importHandler.match(/return\s*\{\s*ok:\s*true,\s*canceled:\s*false,[\s\S]*?\n\s*\};/);
    return m ? m[0] : '';
  })();
  ok('C2 返回值不含原文（parsed）与完整路径（filePath）',
    previewOkReturn.length > 0
    && !/parsed/.test(previewOkReturn)
    && !/filePath/.test(previewOkReturn)
    && !/picked/.test(previewOkReturn),
    previewOkReturn ? '' : '未找到成功返回块');
  ok('C3 文件名只给 basename，不给完整路径',
    // D4-2：basename 计算在共用函数 readImportFile 内
    /fileName\s*=\s*path\.basename\(filePath\)/.test(mainSrc)
    && /name:\s*fileName/.test(importHandler),
    '');
  ok('C4 取消选择作为正常结果返回（不是错误）',
    /canceled:\s*true/.test(importHandler) && /ok:\s*true,\s*canceled:\s*true/.test(importHandler),
    '');
}

/* ── D. 生产生命周期 ── */
{
  const body = importHandler;
  const dialogPos = body.indexOf('showOpenDialog');
  const enqueuePos = body.indexOf('return enqueue(');
  ok('D1 对话框在串行队列之外（等待期间不占住单写队列）',
    dialogPos > 0 && enqueuePos > dialogPos, 'dialog@' + dialogPos + ' enqueue@' + enqueuePos);

  const enqueuedPart = body.slice(enqueuePos);
  ok('D2 取得文件后进队列，重新检查会话/擦除门/后端',
    enqueuedPart.includes('requireFileWritable()')
    && enqueuedPart.includes('assertErasureIdleForBusiness()')
    && enqueuedPart.includes('commitImportBatch'),
    '');

  ok('D3 预览调用真实只读校验链（previewImportFromExport），不是调 importer 再回滚',
    enqueuedPart.includes('previewImportFromExport')
    && !enqueuedPart.includes('importFromExport('),
    '');

  ok('D4 窗口关闭即作废该窗口预览；无窗口时清空',
    /revokeImportPreviewsForWindow\(previewWcId\)/.test(mainSrc)
    && /importPreviewStore\.clear\(\)/.test(mainSrc),
    '');

  ok('D5 预览记录绑定字节摘要/目标库身份/窗口身份/策略',
    ['byteSha256', 'targetIdentity', 'webContentsId', 'conflictPolicy']
      .every((k) => enqueuedPart.includes(k)),
    '');

  ok('D6 目标库身份由确定性事实构成（userData/storageMode/dataDir），不含随机值',
    /function currentTargetIdentity\(\)[\s\S]{0,600}userData[\s\S]{0,200}storageMode[\s\S]{0,200}dataDir/
      .test(mainSrc),
    '');
}

/* ── E. 预览存储真实行为（加载真实实现） ── */
{
  const { createImportPreviewStore, DEFAULT_MAX_ENTRIES } =
    require(path.join(ROOT, 'electron/lib/transfer/import-preview-store.cjs'));

  const clock = (() => { let t = 0; return { now: () => t, adv: (ms) => { t += ms; } }; })();
  const store = createImportPreviewStore({ maxEntries: 2, ttlMs: 1000, now: clock.now });

  const a = store.put({ tag: 'a', webContentsId: 1 });
  const b = store.put({ tag: 'b', webContentsId: 2 });
  store.put({ tag: 'c', webContentsId: 1 });
  ok('E1 超出上限淘汰最旧', store.get(a) === null && store.get(b) !== null, '');

  clock.adv(1000);
  ok('E2 过期后不可取出', store.get(b) === null, '');

  const s2 = createImportPreviewStore();
  const w1 = s2.put({ webContentsId: 11 });
  const w2 = s2.put({ webContentsId: 22 });
  const revoked = s2.revokeWhere((r) => r.webContentsId === 11);
  ok('E3 按窗口批量作废只影响该窗口', revoked === 1 && s2.get(w1) === null && s2.get(w2) !== null, '');

  const s3 = createImportPreviewStore();
  const once = s3.put({ tag: 'once' });
  ok('E4 consume 恰一次', s3.consume(once) !== null && s3.consume(once) === null, '');

  ok('E5 preview_id 随机且两次不同',
    (() => {
      const s4 = createImportPreviewStore();
      const x = s4.put({});
      const y = s4.put({});
      return typeof x === 'string' && x.length > 0 && x !== y;
    })(), '');

  ok('E6 默认容量为 4', DEFAULT_MAX_ENTRIES === 4, String(DEFAULT_MAX_ENTRIES));

  ok('E7 记录字段可原样取回（含 targetIdentity 与 preview）',
    (() => {
      const s5 = createImportPreviewStore();
      const rec = {
        byteSha256: 'sha256:' + 'a'.repeat(64), byteLength: 9, formatVersion: 1,
        targetIdentity: { userData: '/x', storageMode: 'file', dataDir: '/x/g' },
        webContentsId: 3, fileName: 'f.json',
        parsed: { schema_version: 4 }, preview: { content_digest: 'sha256:' + 'b'.repeat(64) },
        conflictPolicy: 'abort',
      };
      const got = s5.get(s5.put(rec));
      return got && got.byteSha256 === rec.byteSha256 && got.targetIdentity.storageMode === 'file'
        && got.preview.content_digest === rec.preview.content_digest
        && got.conflictPolicy === 'abort';
    })(), '');
}

/* ── F. 编码纪律 ── */
{
  for (const rel of ['electron/lib/transfer/import-preview-store.cjs',
    'packages/kernel/src/__tests__/d4-1-import-preview.test.ts',
    'packages/kernel/src/__tests__/d4-1-preview-store.test.ts']) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    let hasCr = false;
    for (let i = 0; i < buf.length; i += 1) { if (buf[i] === 0x0d) { hasCr = true; break; } }
    let utf8 = true;
    try { new TextDecoder('utf8', { fatal: true }).decode(buf); } catch { utf8 = false; }
    ok('F ' + rel + ' 纯 LF、无 BOM、严格 UTF-8', !hasBom && !hasCr && utf8,
      JSON.stringify({ bom: hasBom, crlf: hasCr, utf8, bytes: buf.length }));
  }
}

console.log('\nD4-1 专项：' + pass + ' PASS / ' + fail + ' FAIL');
if (fail > 0) process.exit(1);
console.log('VERIFY_M3_D4_1_PASS (' + pass + ' 项断言)');
