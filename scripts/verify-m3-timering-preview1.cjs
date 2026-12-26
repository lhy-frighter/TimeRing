'use strict';
/**
 * 时之环 Preview 1 静态门：复盘权威保存接线 + 字段契约 + 「接上一次」只读入口。
 *
 * 不启动 Electron，只做源码/构建产物断言，跑得快、可频繁重跑。
 * 真机链路（隔离 profile 冷重启、真实擦除后失效）见 verify-m3-timering-preview1-electron.cjs。
 *
 * 运行：node scripts/verify-m3-timering-preview1.cjs
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

async function main() {
  console.log('\n── 时之环 Preview 1 静态门 ──');

  /* ── A. 内核字段契约：行动出处只走 action_ref_id，trigger_event_ids 是事件引用 ── */
  const dc = read('packages/kernel/src/schema/domain-commands.ts');
  ok('A1 makeReflectionObject 不再把行动 ID 塞进 trigger_event_ids',
    /trigger_event_ids:\s*\[\],/.test(dc) && !/trigger_event_ids:\s*\[\s*opts\.actionRefId\s*\]/.test(dc));
  ok('A2 makeReflectionObject 仍正确写 action_ref_id', /action_ref_id:\s*opts\.actionRefId/.test(dc));
  ok('A3 存在 buildAddReflectionToCompletedAction 权威命令构造器',
    /export function buildAddReflectionToCompletedAction/.test(dc));
  ok('A4 AddReflection 输入契约含 action_id 与受限 content 长度',
    /AddReflectionInputSchema/.test(dc) && /action_id/.test(dc) && /content:\s*z\.string\(\)/.test(dc));

  /* ── B. WeeklyReview 复盘权威保存接线 ── */
  const wr = read('apps/web/src/components/WeeklyReview.tsx');
  ok('B1 WeeklyReview 引入权威复盘命令客户端', /addReflectionToCompletedAction/.test(wr));
  ok('B2 file 模式有 experimentalFileStorage 守卫（legacy recordObject 仅限内存模式）',
    /if \(experimentalFileStorage\)/.test(wr));
  ok('B3 file 模式走 addReflectionToCompletedAction 且锚定所选行动',
    /addReflectionToCompletedAction\(\s*\{[\s\S]{0,200}action_id:\s*reflectionAnchorId/.test(wr));
  ok('B4 幂等键由行动+正文派生（重放只落一条）', /weekly-reflection-/.test(wr) && /fnv1a/.test(wr));
  ok('B5 保存后用回执合并读模型（applyRemoteCommit）', /applyRemoteCommit\(\{[\s\S]{0,120}receipt/.test(wr));
  ok('B6 复盘保存失败按稳定码提示，不回传路径/原始异常',
    /保存失败（\$\{e\.code\}）/.test(wr) && !/e\.stack/.test(wr));
  ok('B7 file 模式未选出处不允许保存（保存门 + 按钮禁用均限定 file）',
    /if \(experimentalFileStorage && !reflectionAnchorId\) return;/.test(wr) &&
    /disabled=\{[^}]*experimentalFileStorage && !reflectionAnchorId/.test(wr));
  ok('B10 legacy 保留自由复盘（出处可空，仍写 action_ref_id 不塞事件字段）',
    /action_ref_id: reflectionAnchorId,/.test(wr) && !/trigger_event_ids:\s*\[/.test(wr));
  ok('B8 提供出处选择器（chips，aria-pressed）', /aria-pressed/.test(wr) && /这条复盘来自哪一次行动/.test(wr));
  ok('B9 legacy 路径不再把行动 ID 塞 trigger_event_ids',
    !/trigger_event_ids:\s*weekData\.completedActions/.test(wr));

  /* ── C. ReflectionRecall 只读「接上一次」 ── */
  const rrPath = 'apps/web/src/components/ReflectionRecall.tsx';
  const rr = read(rrPath);
  ok('C1 ReflectionRecall 全程零写口（不落库/不生成行动）',
    !/recordObject|insertObject|commitDomain|applyRemoteCommit|appendEvent|createAction|completeAction/.test(rr));
  ok('C2 只列仍可解析且 active 的出处（来源失效不再显示）',
    /action_ref_id/.test(rr) && /readContext\(/.test(rr) && /status !== 'active'/.test(rr));
  ok('C3 没有可选经验时保持安静（return null）', /if \(items\.length === 0\) return null;/.test(rr));
  ok('C4 提供参考 / 这次不用 / 查看出处 三个只读操作', /参考/.test(rr) && /这次不用/.test(rr) && /查看出处/.test(rr));
  ok('C5 不持久化「带回/不用」标记（无 localStorage/写盘调用）',
    !/localStorage\.(get|set|remove)Item|sessionStorage\.|window\.localStorage|writeFileSync?\(/.test(rr));
  ok('C6 不复制正文到新桶/缓存（仅原位渲染）', !/upsertObjects|commit\(/.test(rr));

  /* ── C7. 读模型保鲜：擦除收敛后无需手动刷新，且刷新只更新读模型（不重跑启动对账） ── */
  const kctx = read('apps/web/src/lib/kernel-context.tsx');
  const aIdx = kctx.indexOf('const applySnapshot = useCallback(');
  const eIdx = kctx.indexOf('}, [desktop, experimental, applySnapshot]);');
  const pollRegion = aIdx >= 0 && eIdx > aIdx ? kctx.slice(aIdx, eIdx) : '';
  ok('C7 仅 file 模式轮询 generation；变化时直接应用已读快照 applySessionSnapshot（不重跑启动草稿对账）',
    /generationRef/.test(kctx) && /setInterval/.test(kctx)
    && /if \(!desktop \|\| !experimental\) return;/.test(pollRegion)
    && /applySessionSnapshot\(s\)/.test(pollRegion)
    && !/rehydrateSession/.test(pollRegion));
  ok('C8 后台读取失败保留当前页面下轮重试（失败即早退，不置 bootError、不重置基线）',
    /if \(!s\?\.ok \|\| s\.mode !== 'file' \|\| !s\.projection\) return;/.test(pollRegion));
  const mps = read('apps/web/src/lib/mp-storage.ts');
  const ssStart = mps.indexOf('applySessionSnapshot(session: StorageSession)');
  const ssEnd = mps.indexOf('// ── D3a-3-2 hardening-3', ssStart);
  const ssBody = ssStart >= 0 && ssEnd > ssStart ? mps.slice(ssStart, ssEnd) : '';
  ok('C9 applySessionSnapshot 原地重建读模型且零写口（不删草稿/不重跑对账/不发命令），并保留 8A 派生',
    ssBody.length > 0
    && /this\.objects\.clear\(\)/.test(ssBody) && /deriveReflectionDisplay/.test(ssBody)
    && !/deleteActionDraft|reconcileDrafts|gp:data:command|setBootError/.test(ssBody));

  /* ── D. 「此刻」页挂载 ── */
  const np = read('apps/web/src/pages/NowPage.tsx');
  ok('D1 NowPage 引入 ReflectionRecall', /import \{ ReflectionRecall \}/.test(np));
  ok('D2 NowPage 渲染 <ReflectionRecall />', /<ReflectionRecall \/>/.test(np));

  /* ── E. 构建产物与清单 ── */
  const bundle = read('electron/vendor/kernel-main.cjs');
  ok('E1 kernel bundle 已含字段契约修复（trigger_event_ids: []）', /trigger_event_ids:\s*\[\]/.test(bundle));
  ok('E2 kernel bundle 仍含行动出处字段', /action_ref_id/.test(bundle));
  const manifest = JSON.parse(read('electron/vendor/erasure-persistence-manifest.json'));
  // 不写死文件数：清单每加一个持久化写点就会增长，写死数字只会让这条门在
  // 无关改动上误报。真正的「清单与源码一致」由 E4 的 --verify 保证。
  ok('E3 持久化清单在位且覆盖全部写点', Array.isArray(manifest.files) && manifest.files.length >= 100,
    'files=' + (manifest.files ? manifest.files.length : 'none'));
  try {
    execFileSync(process.execPath, ['scripts/build-erasure-persistence-manifest.cjs', '--verify'],
      { cwd: ROOT, stdio: 'pipe' });
    ok('E4 清单 --verify 通过（构建输入与产物一致）', true);
  } catch (e) {
    ok('E4 清单 --verify 通过（构建输入与产物一致）', false, String(e.message).slice(0, 120));
  }

  /* ── F. 边界：不翻总开关、Canvas 继续隐藏、行尾卫生 ── */
  const mainCjs = read('electron/main.cjs');
  ok('F1 未翻 MIGRATION_COMPLETE 总开关（保持 false）', !/MIGRATION_COMPLETE\s*=\s*true/.test(mainCjs));
  ok('F2 未新增 Canvas 暴露（入口继续隐藏）', !/gp:data:canvas|canvasImport/i.test(mainCjs));
  ok('F3 未新增通用对象插入命令（仍只有行动绑定复盘族）', !/command === 'InsertObject'/.test(mainCjs));
  for (const f of ['apps/web/src/components/ReflectionRecall.tsx', 'apps/web/src/components/WeeklyReview.tsx',
    'apps/web/src/pages/NowPage.tsx', 'packages/kernel/src/schema/domain-commands.ts']) {
    const t = read(f);
    const crlf = (t.match(/\r\n/g) || []).length;
    const lf = (t.match(/\n/g) || []).length;
    const bom = t.charCodeAt(0) === 0xfeff;
    // 仓库为混合行尾（部分文件原生 CRLF）。只要求：无 BOM，且不引入混合行尾（全 LF 或全 CRLF）。
    ok('F4 ' + path.basename(f) + ' 无 BOM 且行尾一致', !bom && (crlf === 0 || lf === crlf),
      'crlf=' + crlf + ' lf=' + lf);
  }

  console.log('\nVERIFY_M3_TIMERING_PREVIEW1_PASS (' + pass + ' assertions)');
}

main().catch((e) => { console.error('[FAIL] ' + (e && e.message)); process.exit(1); });
