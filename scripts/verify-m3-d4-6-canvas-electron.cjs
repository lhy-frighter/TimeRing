'use strict';
/**
 * M3·D4-7 复验：JSON Canvas 真机 handler 端到端。
 *
 * 背景：Canvas 三通道（export/import-preview/import-commit）在 D4-6 已实现，
 * 但 preload 白名单有意不开放（E2 静态门固化），专项脚本此前只覆盖纯函数、
 * kernel 时间门反例与静态门。本脚本在**真实 Electron 主进程**内通过
 * ipcMain._invokeHandlers 驱动已注册 handler，补上真机链路证据。
 *
 * 覆盖（全部隔离 tmp userData / 空库直接业务可写，不触生产库、不触网）：
 *   T1  三通道已注册
 *   T2  取消 → canceled:true，零落桶
 *   T3/T4  两个"同 content 不同字节"的 .canvas 分别 preview，各得 preview_id
 *   T5  commit(B) 成功导入 → imported=1 / 新 UUID
 *   T6  commit(A) 命中提交期 dup 再查 → duplicate:true / imported:0
 *   T6b/T7  两个 preview 均一次性（dup 分支与成功分支都 revoke）
 *   T8  落桶读回：恰好 1 条 mindmap、content===SAMPLE、新 UUID、created_at=now
 *   T9  同 .canvas 再 preview → preview 期 dup（无 preview_id）
 *   T10/T11  preview(C) 后篡改字节 → ERR_IMPORT_FILE_CHANGED
 *   T12 非法 .canvas → 稳定 ERR_ 码
 *   T13 全部错误响应不泄漏 tmp 绝对路径
 *
 * ── 来源与反复活契约裁定（本复验的核心结论，与 F 段静态对照门互证）──
 * 生产 Canvas commit 强制 crypto.randomUUID() + new Date().toISOString()，
 * 且包 event_triples 恒空 ⇒ 对象层 global-hard 时间门（依赖 created_at < hard
 * 时刻）与事件层「已擦内容禁止复活」整包拒绝（依赖 body 关联）对 Canvas 生产
 * 路径**结构性不适用**。verify-m3-d4-6-canvas.cjs 的 D1 ERR_CONTENT_ERASED
 * 证明的是通用 importFromExport 门收到"携带历史 created_at 的包"时的正确拒绝，
 * **不是** Canvas 生产路径的承诺；二者不可混淆。
 * 因此 Canvas = 单向新建草案通道：无来源凭证、无事件层、不承诺反复活，无法
 * 区分「hard 前导出的旧副本」与「hard 后新建的第三方文件」。在产品引入来源
 * 绑定/反复活立法之前，产品入口（preload + UI）保持不开放；global hard 前
 * 导出的副本经此路径回灌会被当作当前新建放行，属已知且被接受的边界（与 D3b
 * 四边界第 2 条「用户带走的导出副本属外部残留」一致）。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));

const SAMPLE = '- 根节点\n  - 子一\n    - 孙\n  - 子二';
const SAMPLE2 = '- 另一个根\n  - 叶子';
const CH_PREVIEW = 'gp:data:import-canvas-preview';
const CH_COMMIT = 'gp:data:import-canvas-commit';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

/** 在主进程内驱动已注册 handler（Canvas 无 preload 桥，只能主进程内触发）。 */
async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    dialog.showOpenDialog = async () => (opts.canceled
      ? { canceled: true, filePaths: [] }
      : { canceled: false, filePaths: [opts.filePath] });
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath, canceled: !!canceled });
}

async function main() {
  console.log('\n── D4-7：JSON Canvas 真机 handler 端到端 ──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d4-6-canvas-e2e-'));
  const ud = path.join(tmp, 'ud');
  fs.mkdirSync(ud, { recursive: true });

  // A 与 B：节点/边结构相同、仅坐标不同 ⇒ 转出的大纲 content 相同、文件字节不同。
  const canvasA = B.outlineToCanvas(SAMPLE).canvas;
  const fileA = path.join(tmp, 'a.canvas');
  fs.writeFileSync(fileA, JSON.stringify(canvasA, null, 2), 'utf8');
  const canvasB = JSON.parse(JSON.stringify(canvasA));
  for (const n of canvasB.nodes) n.x += 1;
  const fileB = path.join(tmp, 'b.canvas');
  fs.writeFileSync(fileB, JSON.stringify(canvasB, null, 2), 'utf8');
  // C：不同大纲（库内无同 content），用于文件变化反例。
  const fileC = path.join(tmp, 'c.canvas');
  fs.writeFileSync(fileC, JSON.stringify(B.outlineToCanvas(SAMPLE2).canvas, null, 2), 'utf8');
  // bad：未规范字段，第一道门即拒。
  const badFile = path.join(tmp, 'bad.canvas');
  fs.writeFileSync(badFile, '{"nodes":[],"edges":[],"x":1}', 'utf8');

  let app = null;
  const allResp = [];
  try {
    app = await electron.launch({
      cwd: ROOT,
      env: { ...process.env, ELECTRON_MODE: 'prod' },
      args: [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'],
    });
    const win = await app.firstWindow();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    const session = () => win.evaluate(() => window.electronAPI.gpData.session());
    const derivedOf = (s) => ((s && s.projection && s.projection.objects) || [])
      .filter((o) => o.type === 'derived_artifact' && o.artifact_type === 'mindmap');

    /* T1 通道注册 */
    const keys = await app.evaluate(({ ipcMain }) =>
      [...ipcMain._invokeHandlers.keys()].filter((k) => k.includes('canvas')), null);
    ok('T1 三通道已注册',
      keys.length === 3 && keys.includes(CH_PREVIEW) && keys.includes(CH_COMMIT)
      && keys.includes('gp:data:export-mindmap-canvas'), keys.join(','));

    /* T2 取消零落桶 */
    const cancel = await invoke(app, CH_PREVIEW, null, null, true);
    allResp.push(cancel);
    ok('T2 取消 → canceled:true 且无 preview_id', cancel.canceled === true && !cancel.preview_id);
    const s0 = await session();
    ok('T2b 取消零落桶', s0.ok === true && derivedOf(s0).length === 0);

    /* T3/T4 两个 preview（都在任何 commit 之前，库内尚无同 content 对象） */
    const t0 = Date.now();
    const pA = await invoke(app, CH_PREVIEW, null, fileA, false);
    allResp.push(pA);
    ok('T3 preview(A) → ok + preview_id + stats(4/3/1)',
      pA.ok === true && typeof pA.preview_id === 'string' && pA.preview_id.length > 0
      && pA.stats && pA.stats.nodes === 4 && pA.stats.edges === 3 && pA.stats.roots === 1,
      JSON.stringify(pA));
    const pB = await invoke(app, CH_PREVIEW, null, fileB, false);
    allResp.push(pB);
    ok('T4 preview(B) 同 content 不同字节仍独立成预览',
      pB.ok === true && typeof pB.preview_id === 'string' && pB.preview_id !== pA.preview_id,
      JSON.stringify(pB));

    /* T5 commit(B) 正常落桶 */
    const cB = await invoke(app, CH_COMMIT, { previewId: pB.preview_id }, fileB, false);
    allResp.push(cB);
    ok('T5 commit(B) → imported=1 + 新 UUID',
      cB.ok === true && cB.imported === 1 && cB.object && UUID_RE.test(cB.object.id)
      && cB.summary && cB.summary.objects_inserted === 1,
      JSON.stringify(cB));
    const t1 = Date.now();

    /* T6 commit(A) → 提交期 dup 再查命中（B 已插入同 content） */
    const cA = await invoke(app, CH_COMMIT, { previewId: pA.preview_id }, fileA, false);
    allResp.push(cA);
    ok('T6 commit(A) 命中提交期幂等 → duplicate:true / imported:0',
      cA.ok === true && cA.duplicate === true && cA.imported === 0
      && cA.existing && cA.existing.id === cB.object.id,
      JSON.stringify(cA));

    /* T6b/T7 一次性：dup 分支与成功分支都 revoke */
    const cA2 = await invoke(app, CH_COMMIT, { previewId: pA.preview_id }, fileA, false);
    const cB2 = await invoke(app, CH_COMMIT, { previewId: pB.preview_id }, fileB, false);
    allResp.push(cA2, cB2);
    ok('T6b dup 分支 revoke 后同预览二次 → ERR_IMPORT_PREVIEW_EXPIRED',
      cA2.ok === false && cA2.code === 'ERR_IMPORT_PREVIEW_EXPIRED', JSON.stringify(cA2));
    ok('T7 成功分支 revoke 后同预览二次 → ERR_IMPORT_PREVIEW_EXPIRED',
      cB2.ok === false && cB2.code === 'ERR_IMPORT_PREVIEW_EXPIRED', JSON.stringify(cB2));

    /* T8 落桶读回：新身份 + 生产时间（对照「来源与反复活契约」） */
    const s1 = await session();
    const derived = derivedOf(s1);
    ok('T8 落桶恰好 1 条 mindmap 且 content===SAMPLE',
      s1.ok === true && s1.mode === 'file' && derived.length === 1
      && derived[0].content === SAMPLE,
      'count=' + derived.length);
    const d = derived[0];
    ok('T8b 生产强制新 UUID（id 不等于 .canvas 内任何节点 id）',
      UUID_RE.test(d.id) && canvasA.nodes.every((n) => n.id !== d.id), d.id);
    ok('T8c created_at 为生产当前时刻（now，非历史时间 ⇒ 时间门不适用）',
      Number.isFinite(new Date(d.created_at).getTime())
      && new Date(d.created_at).getTime() >= t0 - 2000
      && new Date(d.created_at).getTime() <= t1 + 2000, d.created_at);

    /* T9 同 .canvas 再 preview → preview 期 dup */
    const pA2 = await invoke(app, CH_PREVIEW, null, fileA, false);
    allResp.push(pA2);
    ok('T9 预览期幂等 → duplicate:true 且无 preview_id',
      pA2.ok === true && pA2.duplicate === true && !pA2.preview_id
      && pA2.existing && pA2.existing.id === d.id, JSON.stringify(pA2));

    /* T10/T11 preview(C) 后篡改字节 → 文件变化拒绝 */
    const pC = await invoke(app, CH_PREVIEW, null, fileC, false);
    allResp.push(pC);
    ok('T10 preview(C) 不同大纲独立成预览',
      pC.ok === true && typeof pC.preview_id === 'string', JSON.stringify(pC));
    fs.appendFileSync(fileC, ' ', 'utf8'); // 字节变化，sha 失配
    const cC = await invoke(app, CH_COMMIT, { previewId: pC.preview_id }, fileC, false);
    allResp.push(cC);
    ok('T11 预览后文件字节变化 → ERR_IMPORT_FILE_CHANGED',
      cC.ok === false && cC.code === 'ERR_IMPORT_FILE_CHANGED', JSON.stringify(cC));

    /* T12 非法 Canvas → 稳定 ERR_ 码 */
    const pBad = await invoke(app, CH_PREVIEW, null, badFile, false);
    allResp.push(pBad);
    ok('T12 非法 .canvas → 稳定 ERR_ 码且无 preview_id',
      pBad.ok === false && /^ERR_/.test(String(pBad.code)) && !pBad.preview_id,
      JSON.stringify(pBad));

    /* T13 错误响应不泄漏 tmp 绝对路径 */
    const blob = JSON.stringify(allResp);
    const leaked = blob.includes(tmp) || blob.includes(tmp.replace(/\\/g, '/'))
      || blob.includes(String(ud).replace(/\\/g, '\\\\'));
    ok('T13 全部响应不泄漏 tmp 绝对路径', !leaked);
  } finally {
    if (app) { try { await app.close(); } catch { /* 已退出 */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('\nVERIFY_M3_D4_6_CANVAS_ELECTRON_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_M3_D4_6_CANVAS_ELECTRON_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
