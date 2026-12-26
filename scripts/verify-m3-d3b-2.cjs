'use strict';
/**
 * M3 D3b-2 ErasureCoordinator 整片全矩阵验收（设计 §8，31 条封板条件总入口）。
 *
 * 粒度矩阵（验收项 1–19、21–29）由 step3–step7 专项 verify 分片承载，本脚本：
 *   A. 依次以子进程跑 step3/4/5/6/7 五片专项，要求全部 exit=0（同次全绿）；
 *   B. 跨片静态门（验收项 28）：main/preload 无擦除 IPC、hardDelete 无可达入口、
 *      coordinator 不引用 loadDrafts/writeDrafts、不调用备份吊销/归档重密封/Receipt 写方法；
 *   C. 行尾/BOM（验收项 31）：electron/lib/erasure 七个 CJS 纯 LF、无 BOM。
 *
 * 验收项 20（终点冻结）的行为链路由 step7 testHappyPath 全量承载（prepare→阶段2–5、
 * 位图恰前 5 阶 true、results 1–5 在场、6–11 缺席、journal 仍 committing、无 event-ledger）；
 * 验收项 30（全量 vitest/双 tsc/全 verify/bundle 双跑）在本脚本外由交付流程统一复跑。
 *
 * 隔离 userData/tmp；逐文件 SHA-256 快照（禁用“文件大小相同”）原则在各 step 专项内执行。
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const NODE = process.execPath;

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) {
    throw new Error('[FAIL] ' + name + (extra !== undefined ? '  ' + String(extra) : ''));
  }
  pass += 1;
  console.log('[PASS] ' + name);
}
function readRel(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/* ───────────────────────── A. 五片粒度专项子矩阵 ───────────────────────── */
const STEP_VERIFIES = [
  'verify-m3-d3b-2-step3.cjs',
  'verify-m3-d3b-2-step4.cjs',
  'verify-m3-d3b-2-step5.cjs',
  'verify-m3-d3b-2-step6.cjs',
  'verify-m3-d3b-2-step7.cjs',
];
function runStepMatrix() {
  for (const v of STEP_VERIFIES) {
    let out = '';
    try {
      out = cp.execFileSync(NODE, [path.join(ROOT, 'scripts', v)], {
        stdio: 'pipe',
        encoding: 'utf8',
      });
    } catch (e) {
      const tail = (e.stdout || '').split('\n').slice(-3).join(' | ');
      throw new Error('子矩阵 ' + v + ' 失败：' + (e.message.split('\n')[0]) + ' :: ' + tail);
    }
    const m = out.match(/(\d+) 项断言 PASS/);
    ok('子矩阵 ' + v + ' 全过' + (m ? '（' + m[1] + ' 项）' : ''), true);
  }
}

/* ───────────────────────── B. 跨片静态门（验收项 28） ───────────────────────── */
function staticGates() {
  const mainSrc = readRel(path.join('electron', 'main.cjs'));
  const preloadSrc = readRel(path.join('electron', 'preload.cjs'));
  const coordRel = path.join('electron', 'lib', 'erasure', 'erasure-coordinator.cjs');
  const coordSrc = readRel(coordRel);

  // B-1 D3b-2 时点立法（无擦除 IPC）已被 D3b-5 演进（0f68a28 起，六轮评审通过的受限写通道）：
  // main 现有五通道（requests/status/preview/execute/abort），withdraw 死通道已移除且不得复活。
  const erasureIpc = /execute-erasure|erasure-status|executeErasure|erasureStatus/;
  ok('main.cjs 擦除桥五通道在场且无 withdraw 死通道（D3b-5 演进后口径）',
    erasureIpc.test(mainSrc) && mainSrc.includes("'gp:data:erasure-abort'")
    && !mainSrc.includes('erasure-withdraw'));
  ok('preload.cjs 擦除桥在场且无 erasureWithdraw（D3b-5 演进后口径）',
    erasureIpc.test(preloadSrc) && !preloadSrc.includes('erasureWithdraw'));

  // B-2 hardDelete 无可达入口：coordinator 不得定义/调用 hardDelete 写方法
  ok('coordinator 无 hardDelete 写方法（仅读 hard_delete 策略位）',
    !/(?:^|[.\s])hardDelete\s*[=(]|\.hardDelete\s*\(/.test(coordSrc));

  // B-3 coordinator 不得引用草稿 loadDrafts/writeDrafts（草稿只经 erasure-drafts 严格模块）
  ok('coordinator 不引用 loadDrafts/writeDrafts',
    !/loadDrafts|writeDrafts/.test(coordSrc));

  // B-4 D3b-2 时期"不执行备份吊销/归档重密封/Receipt"的边界，已随 D3b-3-3-1/3-2 与
  //     D3b-4（9f39ca6）解除：协调器现在**必须**持票接线五个 committed 端口。
  //     门从"禁止出现"反转为"必须出现且逐处持票"，防止接线被静默删掉；
  //     同时保留真正未变的边界：主链不得走备份的旧单记录宽松接口。
  const committedWiring = [
    ['batchRevokeBackups', /issueStageToken\(ctx,\s*'batchRevokeBackups'\)/],
    ['settleLegacyArchives', /issueStageToken\(ctx,\s*'settleLegacyArchives'\)/],
    ['cleanQuarantine', /issueStageToken\(ctx,\s*'cleanQuarantine'\)/],
    ['selfCleanGovernanceEvents', /issueStageToken\(ctx,\s*'selfCleanGovernanceEvents'\)/],
    ['updateErasureRequest', /issueStageToken\(ctx,\s*'updateErasureRequest'\)/],
  ];
  for (const [portName, portRe] of committedWiring) {
    ok('coordinator 已持票接线 ' + portName + '（D3b-4 committed）', portRe.test(coordSrc));
  }
  ok('coordinator 不走旧单记录备份吊销接口',
    !/revokeBackupKey|attachErasureCredential/.test(coordSrc));

  // B-5 通用 FileTransaction 白名单与 txn/ 非激活行为零 diff：
  //     coordinator 不得引用通用 FileTransaction（激活/擦除走独立严格写盘序列）
  ok('coordinator 不引用通用 FileTransaction',
    !/FileTransaction/.test(coordSrc));
}

/* ───────────────────────── C. 行尾 / BOM（验收项 31） ───────────────────────── */
const ERASURE_CJS = [
  'plan-body-store.cjs',
  'erasure-journal-store.cjs',
  'erasure-drafts.cjs',
  'erasure-maintenance.cjs',
  'erasure-bootstrap.cjs',
  'erasure-fs.cjs',
  'erasure-coordinator.cjs',
];
function lineEndingGates() {
  for (const name of ERASURE_CJS) {
    const buf = fs.readFileSync(
      path.join(ROOT, 'electron', 'lib', 'erasure', name),
    );
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    let hasCr = false;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 0x0d) { hasCr = true; break; }
    }
    ok('erasure/' + name + ' 纯 LF、无 BOM', !hasBom && !hasCr,
      JSON.stringify({ bom: hasBom, crlf: hasCr }));
  }

  // HANDOVER：fatal UTF-8 解码成功、无 BOM（防止追加块编码损坏被漏过）
  const handover = fs.readFileSync(path.join(ROOT, 'docs', 'HANDOVER.md'));
  const handoverBom = handover.length >= 3
    && handover[0] === 0xef && handover[1] === 0xbb && handover[2] === 0xbf;
  let handoverUtf8 = true;
  try {
    new TextDecoder('utf8', { fatal: true }).decode(handover);
  } catch {
    handoverUtf8 = false;
  }
  ok('docs/HANDOVER.md fatal UTF-8、无 BOM', handoverUtf8 && !handoverBom,
    JSON.stringify({ utf8: handoverUtf8, bom: handoverBom, bytes: handover.length }));
}

function main() {
  runStepMatrix();
  staticGates();
  lineEndingGates();
  console.log(`\nD3b-2 整片全矩阵验收通过：${pass} 项 PASS`);
}

main();
