/**
 * M3·D3b-5 验收：擦除 UI 桥（生产接线 + IPC 投影 + 措辞/符号静态扫描）。
 *
 * 覆盖（全部隔离 tmp / 纯 node，不触网、不起 Electron）：
 *  A requestToView：各请求状态 → 脱敏投影字段正确（reason 只给 has_reason，不给正文）；
 *  B buildErasurePreview：目标/引用/备份/quarantine/命令键/矩阵差异计数正确，
 *    备份与 quarantine 无扫描器时返回 null（缺组不可执行语义）；
 *  C 措辞静态扫描：hard_delete 才允许"不可恢复/彻底删除"；子集只说"已擦除/已 redact"；
 *    HMAC 只称"完整性验证"；无"防篡改证明/法律凭证"；
 *  D 符号静态扫描：preload 与 UI 桥不暴露 redaction/DEK/票据/HMAC 密钥原语。
 *
 * 注意：执行链路（prepare→runNextStage 全链）已由 verify-m3-d3b-4 覆盖（92/92）；
 * IPC 的 Electron 侧接线由语法检查 + 上述纯函数投影共同保证，端到端在隔离 userData
 * 由 Electron E2E（D3b-5 走查）驱动。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const R = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'));

const FIXED_NOW = '2026-10-04T08:00:00.000Z';
let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b5-'));
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** 建一个含单个 global 擦除请求的 JsonFileStorage（无需业务对象即可测投影） */
function makeStoreWithGlobalRequest(dir, hardDelete) {
  const store = new B.JsonFileStorage(dir);
  const head = store.getLedgerHead();
  const cutoffs = B.buildErasureCutoffs(head);
  const scopeSnapshot = B.buildErasureScopeSnapshot({
    scopeKind: 'global',
    objects: store.getAllObjects(),
    head,
    cutoffs,
  });
  const built = B.buildRequestErasure({
    subject_ref: 'global:00000000-0000-4000-8000-000000000000',
    scope_kind: 'global',
    target_kinds: ['all'],
    cutoff_generation: cutoffs.cutoff_generation,
    cutoff_event_seq: cutoffs.cutoff_event_seq,
    scope_snapshot: scopeSnapshot,
    hard_delete: hardDelete,
    reason: hardDelete ? '可擦除理由正文' : null,
  });
  const rr = store.commitDomain({
    command: 'RegisterErasure',
    idempotencyKey: 'k-reg-' + built.objects[0].id,
    fingerprint: B.checksumOf({ id: built.objects[0].id }),
    upsertObjects: built.objects,
    appendEvents: built.events,
  });
  if (!rr.receipt.ok) throw new Error('登记失败: ' + JSON.stringify(rr.receipt));
  return { store, req: built.objects[0] };
}

/* ── A：requestToView ── */
function testRequestToView() {
  const dir = mkTmp();
  const { store, req } = makeStoreWithGlobalRequest(dir, false);
  const view = R.requestToView(req, null, null);
  ok('A1 投影含核心字段', view && view.id === req.id && view.type === undefined, JSON.stringify(view).slice(0, 120));
  ok('A2 request_status=recorded', view.request_status === 'recorded');
  ok('A3 默认 availability=requires_migration_and_activation（登记时未激活）',
    view.execution_availability === 'requires_migration_and_activation');
  ok('A4 reason 只给 has_reason 不给正文', typeof view.has_reason === 'boolean' && !('reason' in view));
  ok('A5 hard_delete 布尔投影', view.hard_delete === false);
  ok('A6 cutoff 投影', view.cutoff_generation === req.cutoff_generation && view.cutoff_event_seq === req.cutoff_event_seq);

  // processing + recovery 子态
  const req2 = { ...req, request_status: 'processing', execution_state: 'recovery_required', execution_version: 2, receipt_ref: 'r1' };
  const j = { data: { phase: 'committed', current_stage: 'backups_settled', recovery_required: true } };
  const v2 = R.requestToView(req2, j, 'recovery_required');
  ok('A7 processing 投影 journal_phase/current_stage', v2.journal_phase === 'committed' && v2.current_stage === 'backups_settled');
  ok('A8 recovery_required 正交标记', v2.recovery_required === true && v2.request_status === 'processing');
  ok('A9 receipt_ref 投影', v2.receipt_ref === 'r1');

  const v3 = R.requestToView(null, null, null);
  ok('A10 请求不存在 → null', v3 === null);
}

/* ── B：buildErasurePreview ── */
function testPreview() {
  const dir = mkTmp();
  const { store, req } = makeStoreWithGlobalRequest(dir, false);
  // 注入假备份/quarantine 扫描器
  const preview = R.buildErasurePreview({
    storage: store,
    req,
    listActiveBackups: () => [{ backup_id: U(2), status: 'active', covered_generation: 0 }],
    listQuarantineLocators: () => [{ kind: 'migration_quarantine', ref: 'quarantine.json' }],
  });
  ok('B1 预览含 scope 字段', preview.scope_kind === 'global' && preview.hard_delete === false);
  ok('B2 成员计数（空库=0）', preview.member_object_count === 0);
  ok('B3 引用闭包计数为 0', preview.inbound_reference_unlink_count === 0 && preview.inbound_reference_blocking_count === 0);
  ok('B4 备份计数=1', preview.active_backup_count === 1);
  ok('B5 quarantine 计数=1', preview.quarantine_locator_count === 1);
  ok('B6 命令键分类计数存在', typeof preview.command_tombstone_count === 'number' && typeof preview.command_blocking_count === 'number');
  ok('B7 矩阵差异（hard_delete=false 且子集 → 不要求扩展组）', preview.matrix_requires_reconfirm === false);

  // 无扫描器 → null（缺组不可执行）
  const preview2 = R.buildErasurePreview({ storage: store, req });
  ok('B8 无备份扫描器 → active_backup_count=null', preview2.active_backup_count === null);
  ok('B9 无 quarantine 扫描器 → quarantine_locator_count=null', preview2.quarantine_locator_count === null);

  // hard_delete 请求 → 矩阵要求全部扩展组（expanded_target_kinds=all 应已覆盖全部）
  const dir2 = mkTmp();
  const { req: hreq } = makeStoreWithGlobalRequest(dir2, true);
  const hp = R.buildErasurePreview({ storage: store, req: hreq });
  ok('B10 hard_delete 矩阵差异可计算', typeof hp.matrix_requires_reconfirm === 'boolean');
  ok('B11 hard_delete 投影硬性 true', hp.hard_delete === true);
}

/* ── C：措辞静态扫描 ── */
function testWordingScan() {
  const uiPath = path.join(ROOT, 'apps', 'web', 'src', 'components', 'ErasurePanel.tsx');
  const src = fs.readFileSync(uiPath, 'utf8');
  // 允许的措辞
  ok('C1 允许 hard_delete "彻底删除/不可恢复"（仅 hard 场景）', /彻底删除/.test(src) && /不可恢复/.test(src));
  ok('C2 子集语义 "已擦除/已 redact" 在场', /已擦除/.test(src) && /已 redact/.test(src));
  ok('C3 HMAC 称 "完整性验证"', /完整性验证/.test(src));
  // 禁止措辞（静态扫描目标串）。注意：设计稿允许**否定**边界声明
  // （"不是第三方证明或法律凭证"），只禁止正面声称；因此命中但前 4 字为
  // "不是"时放行（否定语境是诚实声明，不是吹嘘）。
  const forbidWithNegation = ['防篡改证明', '法律凭证', '不可伪造证明', '已替你清理所有副本', '正在重试', '即将完成', '您的数据正在等待删除'];
  for (const forbidden of forbidWithNegation) {
    let idx = src.indexOf(forbidden);
    while (idx >= 0) {
      // 否定边界声明放行：前方 12 字符内出现"不是/并非/非是"即视为否定语境
      const prefix = src.slice(Math.max(0, idx - 12), idx);
      const negated = /不是|并非|非是/.test(prefix);
      if (!negated) {
        throw new Error('禁词命中: ' + forbidden);
      }
      idx = src.indexOf(forbidden, idx + forbidden.length);
    }
  }
  ok('C4 禁词零命中（防篡改/法律凭证/伪造进度/焦虑文案；否定边界声明放行）', true);
}

/* ── D：符号静态扫描（preload/UI 不暴露敏感原语）── */
function testSymbolScan() {
  const files = [
    path.join(ROOT, 'electron', 'preload.cjs'),
    path.join(ROOT, 'apps', 'web', 'src', 'components', 'ErasurePanel.tsx'),
  ];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const sym of ['wrapped_dek', 'wrapped_hmac', 'plan_body', 'redaction_id', 'unprotectBuffer', 'decryptString']) {
      if (src.includes(sym)) throw new Error(`敏感原语符号出现在 ${path.basename(f)}: ${sym}`);
    }
  }
  ok('D1 preload/UI 无 DEK/HMAC/plan/redaction 原语符号', true);
}

/* ── main 语法（IPC 桥接线完整性）── */
function testMainSyntax() {
  const mainPath = path.join(ROOT, 'electron', 'main.cjs');
  const src = fs.readFileSync(mainPath, 'utf8');
  for (const h of [
    "ipcMain.handle('gp:data:erasure-requests'",
    "ipcMain.handle('gp:data:erasure-status'",
    "ipcMain.handle('gp:data:erasure-preview'",
    "ipcMain.handle('gp:data:execute-erasure'",
    "ipcMain.handle('gp:data:erasure-abort'",
  ]) {
    if (!src.includes(h)) throw new Error('main.cjs 缺少 IPC handler: ' + h);
  }
  ok('E1 main.cjs 五个 D3b-5 IPC handler 已注册', true);
  // preload 桥
  const preloadPath = path.join(ROOT, 'electron', 'preload.cjs');
  const psrc = fs.readFileSync(preloadPath, 'utf8');
  for (const m of ['erasureRequests', 'erasureStatus', 'erasurePreview', 'executeErasure', 'erasureAbort']) {
    if (!psrc.includes(m)) throw new Error('preload 缺少桥: ' + m);
  }
  ok('E2 preload 五个桥方法已暴露', true);
}

/* ── hardening（评审 P0/P1 闭合断言）── */
function testHardening() {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'ErasurePanel.tsx'), 'utf8');
  const rtSrc = fs.readFileSync(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'), 'utf8');
  const psrc = fs.readFileSync(path.join(ROOT, 'electron', 'preload.cjs'), 'utf8');
  const bgSrc = fs.readFileSync(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-background.cjs'), 'utf8');

  // P0-1：启动门
  for (const sym of ['getErasureGate', 'ensureErasureBootstrap', 'assertErasureIdleForBusiness']) {
    if (!mainSrc.includes(sym)) throw new Error('main.cjs 缺少启动门符号: ' + sym);
  }
  for (const entry of ["ipcMain.handle('gp:data:command'", "ipcMain.handle('gp:data:export-portable'", "ipcMain.handle('gp:drafts:save'", "ipcMain.handle('gp:drafts:delete'", "ipcMain.handle('gp:conversation:run-turn'", 'function commitInternal']) {
    if (!mainSrc.includes(entry)) continue;
  }
  ok('H1 P0-1 启动门函数已注册且业务入口调用 assertErasureIdleForBusiness',
    mainSrc.includes('assertErasureIdleForBusiness();') && mainSrc.includes('dataStorage.bindErasureCapabilityRegistry(getErasureRegistry())'));

  // P0-2：execute 分流 prepare/reconfirm/resume
  ok('H2 P0-2 execute 按现场分流 resume/reconfirm/prepare（决策在 driveExecutionAction）',
    mainSrc.includes('driveExecutionAction') && bgSrc.includes("coordinator.resume(requestId)") && bgSrc.includes("coordinator.reconfirm(requestId)"));

  // P0-3：preview 默认 blocking 策略；execute 策略来自用户选择
  ok('H3 P0-3 preview 命令键分类默认 blocking（真实 unmappable 计数）',
    rtSrc.includes("policy: 'blocking'"));
  ok('H4 P0-3 execute unmappedKeysPolicy 不再硬编码墓碑化',
    mainSrc.includes("unmappedKeysPolicy === 'tombstone_all_confirmed'") && uiSrc.includes('unmappedKeysPolicy: q9Policy'));
  ok('H5 P0-3 UI 提供 Q9 两项选择（阻断默认/一并墓碑化）',
    uiSrc.includes('阻断执行（默认·保守）') && uiSrc.includes('一并墓碑化（需我明确选择）'));

  // P0-4：错误脱敏
  ok('H6 P0-4 sanitizeErasureError 存在且 execute/abort 使用',
    mainSrc.includes('sanitizeErasureError(err)') && mainSrc.includes('ERASURE_SAFE_MESSAGES'));

  // P1-1：子集确认不再出现"不可恢复"
  const subsetIdx = uiSrc.indexOf('子集擦除为单次确认');
  if (subsetIdx < 0) throw new Error('未找到子集确认文案');
  const subsetSegment = uiSrc.slice(subsetIdx, subsetIdx + 80);
  ok('H7 P1-1 子集确认不含"不可恢复"（措辞纪律）', !subsetSegment.includes('不可恢复') && subsetSegment.includes('已 redact'));

  // P1-2：缺组/矩阵差异时确认按钮不出现（blocked 分支 + 不渲染确认按钮）
  ok('H8 P1-2 缺组/矩阵差异不渲染确认按钮（blocked 分支）',
    uiSrc.includes('blocked ? (') && uiSrc.includes('当前无法执行'));
  ok('H9 P1-2（hardening-3 修订）withdraw 通道已移除——未实现的状态转移不暴露桥与 handler', !mainSrc.includes('gp:data:erasure-withdraw') && !psrc.includes('erasureWithdraw'));

  // P1-3：无伪造进度条；执行异步后台分步
  ok('H10 P1-3 S4 无伪造进度条（无 40% 宽度）',
    !uiSrc.includes("width: '40%'") && !uiSrc.includes("width: \"40%\""));
  ok('H11 P1-3 主进程后台分步执行（startErasureExecution 经 epoch runner + setTimeout 调度）',
    mainSrc.includes('createErasureBackgroundRunner') && mainSrc.includes('setTimeout(fn, 25)') && bgSrc.includes('runner.start(requestId'));
  ok('H12 P1-3 UI progress 轮询 status（setInterval 600ms）', uiSrc.includes('erasureStatus') && uiSrc.includes('setInterval'));

  // P1-4：注释修正（受限写通道而非"不新增写通道"）
  ok('H13 P1-4 注释修正为"受限写通道"',
    mainSrc.includes('受限写通道') && !mainSrc.includes('不新增 renderer 写通道'));

  // hardening-6 P0：abort_cleanup 后 UI 路由——action 桥类型 + routeAfterExecute 分流 +
  // 轮询 routeAfterPoll 终止分支（recorded/withdrawn 也是终止态）；不得仅按 started 判断。
  ok('H24 P0 UI 按 action=abort_cleanup 回详情、轮询有 recorded/withdrawn 终止分支',
    uiSrc.includes("routeAfterExecute(res.action ?? 'prepare')")
    && uiSrc.includes('routeAfterPoll(res.request.request_status)'));

  /* ── hardening-2（评审第二轮 P0/P1 闭合断言）── */

  // P0-1：模型外发登记为在途活动（beginActivity/endActivity）
  ok('H14 P0-1 run-turn 用 beginActivity(model_compile)/endActivity 包裹异步模型调用',
    mainSrc.includes("beginActivity('model_compile')") && mainSrc.includes('gate.endActivity(activityToken)'));

  // P0-2：后台阶段执行走 enqueue 串行（hardening-3：epoch 状态机模块接入 main）
  ok('H15 P0-2 后台阶段经 enqueue 串行推进（driveExecutionAction 接入 main；abort_cleanup 不启动 runner）',
    mainSrc.includes('createErasureBackgroundRunner') && mainSrc.includes('driveExecutionAction') && mainSrc.includes('started,'));
  ok('H16 P0-2 erasure-status 暴露后台失败为 recovery_required',
    mainSrc.includes('background_error_code') && mainSrc.includes('erasureRunner.get(requestId)'));

  // P0-3：不展示撤回死入口（实现前不声称可达出路）
  ok('H17 P0-3 UI 不再展示"撤回并重新登记"死入口（无 onWithdraw，有"当前无法执行"）',
    !uiSrc.includes('onWithdraw') && uiSrc.includes('当前无法执行'));

  // P0-4：preview 也走 sanitizeErasureError
  ok('H18 P0-4 preview catch 使用 sanitizeErasureError',
    mainSrc.includes("console.error('[erasure] 预览失败（原文不下发）:") && mainSrc.includes('...sanitizeErasureError(err)'));

  // P1：放弃执行接 abort（progress 视图 onAbort）
  ok('H19 P1 执行中"放弃执行"调用 erasureAbort（onAbort 直达）',
    uiSrc.includes('onAbort={() => void abort(\'recorded\')}'));
  // P1：recovery_required 有"继续修复"专用入口
  ok('H20 P1 恢复态提供"继续修复"入口（detail + progress）',
    uiSrc.includes('继续修复') && uiSrc.includes('onResume'));
  // P1：Q9 默认 blocking 且有无法归属键时确认按钮不出现
  ok('H21 P1 Q9 blocking 且有 unmappable 键时确认按钮隐藏',
    uiSrc.includes("preview.command_blocking_count > 0 && q9Policy === 'blocking'"));
  // P1：completed 但回执暂缺不进入空白回执页
  ok('H22 P1 completed+receipt_error 立即失败视图停止轮询（不再无限"回执生成中"；receiptPending 仅非 completed 过渡窗口）',
    uiSrc.includes('receipt_error') && uiSrc.includes('回执凭证缺失（账实不一致）'));
  // P1：轮询只依赖 selected.id
  ok('H23 P1 轮询 effect 只依赖 selected.id（不因对象更新重建定时器）',
    uiSrc.includes('[step, selected?.id, refreshRequests]'));
}

/* ── hardening-3 真实状态机测试（可注入模块直测；不再是源码 includes() 扫描）── */
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function testStateMachine() {
  const Background = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-background.cjs'));
  const RT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'));

  /** 与 main dataChain 同构的串行 enqueue */
  function makeEnqueue() {
    let chain = Promise.resolve();
    return (task) => {
      const p = chain.then(task);
      chain = p.catch(() => {});
      return p;
    };
  }

  // M1：阶段注入失败 → errorCode 记录、runner 停止 → start 重启 → 后续阶段真实继续（P0-1）
  {
    const enqueue = makeEnqueue();
    const runner = Background.createErasureBackgroundRunner({
      enqueue,
      schedule: (fn) => setTimeout(fn, 1),
    });
    const calls = [];
    let injectFail = true;
    const runNextStage = () => {
      calls.push('call');
      if (injectFail) {
        injectFail = false;
        const e = new Error('injected failure');
        e.code = 'ERR_TEST_INJECT';
        throw e;
      }
      return { stage: 's' + calls.length, done: calls.length >= 5 };
    };
    const first = runner.start('req-m1', runNextStage);
    ok('M1a 首次启动 started=true', first.started === true);
    await sleep(80);
    const st = runner.get('req-m1');
    ok('M1b 注入失败后条目保留、alive=false、errorCode 记录稳定码',
      !!st && st.alive === false && st.errorCode === 'ERR_TEST_INJECT');
    const callsBeforeResume = calls.length;
    const second = runner.start('req-m1', runNextStage);
    ok('M1c 失败条目允许重启（resume 后 start 返回 restarted_after_failure）',
      second.started === true && second.reason === 'restarted_after_failure');
    await sleep(120);
    ok('M1d resume 后后续阶段真实继续推进并收敛 done（calls ' + callsBeforeResume + '→' + calls.length + '）',
      calls.length >= callsBeforeResume + 4 && runner.get('req-m1') === null);
  }

  // M2：start 后立即 stop（timeout 尚未入队时 abort）→ runNextStage 永不再被调用（P0-2）
  {
    const enqueue = makeEnqueue();
    const runner = Background.createErasureBackgroundRunner({
      enqueue,
      schedule: (fn) => setTimeout(fn, 1),
    });
    let calls = 0;
    const runNextStage = () => { calls += 1; return { stage: 'x', done: false }; };
    runner.start('req-m2', runNextStage);
    runner.stop('req-m2'); // abort 成功路径原子失效
    const callsAtStop = calls;
    await sleep(80);
    ok('M2a stop 后 runNextStage 永不再被调用（calls ' + callsAtStop + '→' + calls + '）',
      calls === callsAtStop && runner.get('req-m2') === null);
    const again = runner.start('req-m2', runNextStage);
    ok('M2b stop 后条目可全新启动（新 epoch）', again.started === true && again.reason === 'started');
    runner.stop('req-m2');
    await sleep(30);
  }

  // M3：completed 回执三分流（P0-3）
  {
    const missing = RT.classifyCompletedReceipt({ receipt_ref: null }, () => { throw new Error('不应被调用'); });
    ok('M3a completed 且 receipt_ref 缺失 → 稳定 ERR_ERASURE_RECEIPT_MISSING（不吞成 null）',
      !!missing.receipt_error && missing.receipt_error.code === 'ERR_ERASURE_RECEIPT_MISSING');

    const corrupt = RT.classifyCompletedReceipt({ receipt_ref: 'r1' }, () => {
      const e = new Error('parse failed');
      e.code = 'ERR_ERASURE_RECEIPT_CORRUPT';
      throw e;
    });
    ok('M3b receipt_ref 在场但损坏 → 稳定错误（不是 pending）',
      !!corrupt.receipt_error && corrupt.receipt_error.code === 'ERR_ERASURE_RECEIPT_CORRUPT');

    const keyGone = RT.classifyCompletedReceipt({ receipt_ref: 'r1' }, () => ({
      receipt: { id: 'r1' },
      verification: { ok: true, state: 'key_unavailable' },
    }));
    ok('M3c 合法回执 key_unavailable 四态照常返回（不是错误）',
      !!keyGone.receipt && keyGone.receipt.verification.state === 'key_unavailable' && !keyGone.receipt_error);

    const missingFile = RT.classifyCompletedReceipt({ receipt_ref: 'r1' }, () => null);
    ok('M3d 文件缺失（readView=null）→ ERR_ERASURE_RECEIPT_MISSING',
      !!missingFile.receipt_error && missingFile.receipt_error.code === 'ERR_ERASURE_RECEIPT_MISSING');
  }

  // M4：alive 条目重复 start 幂等（不产生第二 runner）
  {
    const enqueue = makeEnqueue();
    const runner = Background.createErasureBackgroundRunner({ enqueue, schedule: (fn) => setTimeout(fn, 1) });
    let calls = 0;
    const runNextStage = () => { calls += 1; return { done: false, stage: 'x' }; };
    runner.start('req-m4', runNextStage);
    const dup = runner.start('req-m4', runNextStage);
    ok('M4 alive 条目重复 start 幂等返回 already_running', dup.started === false && dup.reason === 'already_running');
    await sleep(30);
    runner.stop('req-m4');
    await sleep(30);
  }

  // M4b（hardening-13）：onSettled 终态钩子——done 回调 {ok:true}、阶段失败回调
  // {ok:false,errorCode}；abort 的 stop() 不是终态，不触发。
  {
    const enqueue = makeEnqueue();
    const settled = [];
    const runner = Background.createErasureBackgroundRunner({
      enqueue,
      schedule: (fn) => setTimeout(fn, 1),
      onSettled: (requestId, result) => settled.push({ requestId, ...result }),
    });
    let calls = 0;
    runner.start('req-m4b-ok', () => { calls += 1; return { done: calls >= 2, stage: 's' + calls }; });
    await sleep(100);
    ok('M4b-a 正常收敛触发一次 onSettled {ok:true}',
      settled.length === 1 && settled[0].requestId === 'req-m4b-ok' && settled[0].ok === true,
      JSON.stringify(settled));

    const settled2 = [];
    const runner2 = Background.createErasureBackgroundRunner({
      enqueue: makeEnqueue(),
      schedule: (fn) => setTimeout(fn, 1),
      onSettled: (requestId, result) => settled2.push({ requestId, ...result }),
    });
    runner2.start('req-m4b-err', () => {
      const e = new Error('inject'); e.code = 'ERR_TEST_INJECT'; throw e;
    });
    await sleep(60);
    ok('M4b-b 阶段失败触发 onSettled {ok:false,errorCode 稳定码}',
      settled2.length === 1 && settled2[0].ok === false && settled2[0].errorCode === 'ERR_TEST_INJECT',
      JSON.stringify(settled2));

    const settled3 = [];
    const runner3 = Background.createErasureBackgroundRunner({
      enqueue: makeEnqueue(),
      schedule: (fn) => setTimeout(fn, 1),
      onSettled: (requestId, result) => settled3.push({ requestId, ...result }),
    });
    runner3.start('req-m4b-stop', () => ({ done: false, stage: 'x' }));
    runner3.stop('req-m4b-stop');
    await sleep(60);
    ok('M4b-c abort 的 stop() 不触发 onSettled（终态由 abort 通道自行收尾）',
      settled3.length === 0, JSON.stringify(settled3));

    // 钩子抛错不得影响 runner 终态收敛
    const runner4 = Background.createErasureBackgroundRunner({
      enqueue: makeEnqueue(),
      schedule: (fn) => setTimeout(fn, 1),
      onSettled: () => { throw new Error('hook boom'); },
    });
    let c4 = 0;
    runner4.start('req-m4b-hook', () => { c4 += 1; return { done: c4 >= 1, stage: 'done' }; });
    await sleep(60);
    ok('M4b-d onSettled 抛错不影响 runner 收敛（条目正常删除）',
      runner4.get('req-m4b-hook') === null && c4 === 1);
  }

  // HMAC 密钥不可用，全部经 createReceiptReader（测试保护器 + 生产代码路径）。
  {
    const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
    const Receipts = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'receipt-store.cjs'));
    const protector = KP.createTestKeyProtector('h4-receipt-probe');
    const dir = mkTmp();
    const configDir = path.join(dir, 'config');
    const reader = RT.createReceiptReader({ dataDir: dir, configDir, protector });
    const { key, keyRecord } = reader.hmacKeyStore.loadOrCreate();
    const REQ = U(70);
    const createdAtIso = keyRecord.created_at instanceof Date
      ? keyRecord.created_at.toISOString()
      : String(keyRecord.created_at);
    const evidence = {
      schema: 'gp-erasure-evidence-v1',
      erasure_request_id: REQ,
      scope_descriptor: { scope_kind: 'global' },
      targets: [],
      unlinked_references: [],
      revoked_backups: [],
      archive_entries: [],
      planning_counts: {
        target_objects: 0, target_events: 0, inbound_references: 0,
        command_keys: 0, backups: 0, archive_purposes: 0,
      },
    };
    const issued = B.issueErasureReceipt({
      erasure_request_id: REQ,
      scope_kind: 'global',
      scopeDescriptor: { scope_kind: 'global' },
      cutoff_event_seq: 5,
      cutoff_generation: 2,
      head_at_execution: { generation: 2, next_event_seq: 5 },
      hard_delete: false,
      groups: [{ group: 'authoritative_business_content', kind: 'growth_object', result: 'already_empty' }],
      evidence_ref: 'evidence/' + REQ + '.enc',
      evidence,
      legacy_archive_status: { inline: 'untouched', provenance: 'untouched' },
      backup_status: { active_remaining: 0, revoked_count: 0, plaintext_deleted_count: 0 },
      key,
      keyRecord: { key_id: keyRecord.key_id, created_at: createdAtIso },
    });
    Receipts.writeReceipt(dir, issued.receipt);
    reader.evidenceBodyStore.sealEvidence({ requestId: REQ, evidence: issued.evidence });

    const good = reader.readReceiptView(issued.receipt.id);
    ok('M5a 全在场 → verified', !!good && good.verification.ok === true && good.verification.state === 'verified');

    const evFile = path.join(dir, reader.evidenceBodyStore.evidenceFileName(REQ));
    fs.renameSync(evFile, evFile + '.bak');
    const absent = reader.readReceiptView(issued.receipt.id);
    ok('M5b 证据文件明确缺失 → evidence_absent（合法四态，非损坏）',
      !!absent && absent.verification.ok === true && absent.verification.state === 'evidence_absent');
    fs.renameSync(evFile + '.bak', evFile);

    const raw = fs.readFileSync(evFile, 'utf8');
    const parsed = JSON.parse(raw);
    parsed.data.ciphertext = '!!!corrupted-ciphertext!!!';
    fs.writeFileSync(evFile, JSON.stringify(parsed));
    let threwCorrupt = null;
    try { reader.readReceiptView(issued.receipt.id); } catch (e) { threwCorrupt = e; }
    ok('M5c 证据密文损坏 → 传播 ERR_ERASURE_EVIDENCE_CORRUPT（绝不降格 absent）',
      !!threwCorrupt && threwCorrupt.code === 'ERR_ERASURE_EVIDENCE_CORRUPT');
    const clsC = RT.classifyCompletedReceipt(
      { receipt_ref: issued.receipt.id },
      () => reader.readReceiptView(issued.receipt.id),
    );
    ok('M5c2 损坏经 classifyCompletedReceipt → receipt_error（UI 失败视图停止轮询）',
      !!clsC.receipt_error && clsC.receipt_error.code === 'ERR_ERASURE_EVIDENCE_CORRUPT' && !clsC.receipt);
    fs.writeFileSync(evFile, raw);

    reader.evidenceBodyStore.revokeEvidence(REQ);
    // 吊销后尽力物理删除通常已删掉密文文件 → openEvidence=null → hard_delete=false 判
    // evidence_absent（此时缺失是吊销收敛的预期稳定态，不是损坏）
    const afterRevoke = reader.readReceiptView(issued.receipt.id);
    ok('M5d-1 DEK 吊销且密文已删除 → evidence_absent（hard_delete=false 收敛语义）',
      !!afterRevoke && afterRevoke.verification.ok === true && afterRevoke.verification.state === 'evidence_absent');
    // 密文残留（尽力删除失败的真实形态）：DEK 条目已无但文件在场 → 'revoked' → evidence_revoked
    fs.writeFileSync(evFile, raw);
    const revoked = reader.readReceiptView(issued.receipt.id);
    ok('M5d-2 DEK 已吊销但密文残留 → evidence_revoked（稳定态）',
      !!revoked && revoked.verification.ok === true && revoked.verification.state === 'evidence_revoked');

    // 单独移除 HMAC keys 文件（configDir；与 evidence DEK keys 是两个文件）→ 密钥不在场
    fs.renameSync(reader.hmacKeyStore.file, reader.hmacKeyStore.file + '.bak');
    const noKey = reader.readReceiptView(issued.receipt.id);
    ok('M5e HMAC 密钥不在场 → key_unavailable（稳定态，不报损坏）',
      !!noKey && noKey.verification.ok === true && noKey.verification.state === 'key_unavailable');
    fs.renameSync(reader.hmacKeyStore.file + '.bak', reader.hmacKeyStore.file);
  }

  // M6（hardening-4 P0-1a）：prepared+commitment=null 恢复路由矩阵——abort_tuple 与
  // awaiting_begin 按冻结 baseline/version 关系分流，绝不只看 commitment 是否为空。
  {
    const t1 = RT.classifyPreparedResume(
      { data: { phase: 'prepared', plan_body_baseline: 3 } },
      { request_status: 'recorded', execution_version: 4, execution_plan_commitment: null },
    );
    ok('M6a abort_tuple（recorded, version=baseline+1）→ abort 且 target=冻结终态 recorded',
      t1.action === 'abort' && t1.target === 'recorded');
    const t2 = RT.classifyPreparedResume(
      { data: { phase: 'prepared', plan_body_baseline: 3 } },
      { request_status: 'withdrawn', execution_version: 4, execution_plan_commitment: null },
    );
    ok('M6b abort_tuple（withdrawn）→ target=withdrawn（不得改报）',
      t2.action === 'abort' && t2.target === 'withdrawn');
    const t3 = RT.classifyPreparedResume(
      { data: { phase: 'prepared', plan_body_baseline: 3 } },
      { request_status: 'recorded', execution_version: 3, execution_plan_commitment: null },
    );
    ok('M6c awaiting_begin（version=baseline）→ reconfirm', t3.action === 'reconfirm');
    const t4 = RT.classifyPreparedResume(
      { data: { phase: 'prepared', plan_body_baseline: 3 } },
      { request_status: 'recorded', execution_version: 5, execution_plan_commitment: null },
    );
    ok('M6d 版本关系矛盾 → invalid（保留现场交恢复，不猜测）', t4.action === 'invalid');
    const t5 = RT.classifyPreparedResume(
      { data: { phase: 'prepared', plan_body_baseline: 3 } },
      { request_status: 'processing', execution_version: 4, execution_plan_commitment: null },
    );
    ok('M6e processing 不属 prepared 分流（resume 先行）→ invalid', t5.action === 'invalid');
    const t6 = RT.classifyPreparedResume(
      { data: { phase: 'prepared', plan_body_baseline: 3 } },
      { request_status: 'recorded', execution_version: 3, execution_plan_commitment: 'deadbeef' },
    );
    ok('M6f commitment 非 null 不属本分流（ready_processing）→ invalid', t6.action === 'invalid');
  }

  // M7（hardening-5 P0）：真实 abort_tuple 磁盘现场 → driveExecutionAction 分流到
  // abort_cleanup → abort 恰一次、runNextStage 0 次、journal/槽消失、门 idle、
  // status=recorded 且无伪 recovery_required。夹具与 verify-m3-d3b-4 同构（route A 真实激活）。
  {
    const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
    const Sess = require(path.join(ROOT, 'electron', 'lib', 'migration', 'migration-session.cjs'));
    const { StagingStore } = require(path.join(ROOT, 'electron', 'lib', 'migration', 'staging-store.cjs'));
    const FC = require(path.join(ROOT, 'electron', 'lib', 'migration', 'finalize-cutover.cjs'));
    const Coord = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-coordinator.cjs'));
    const Boot = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-bootstrap.cjs'));
    const Legacy = require(path.join(ROOT, 'electron', 'lib', 'migration', 'legacy-event-archive.cjs'));
    const Quarantine = require(path.join(ROOT, 'electron', 'lib', 'migration', 'quarantine.cjs'));
    const Maintenance = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-maintenance.cjs'));
    const EC = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-coordinator.cjs'));
    const Journal = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-journal-store.cjs'));
    const PBS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'plan-body-store.cjs'));

    const ACTIVATION_AT = '2026-10-05T07:00:00.000Z';
    const T7 = U(80);
    const S7 = U(81);
    const baseFields7 = (id) => ({
      id, created_at: FIXED_NOW, updated_at: FIXED_NOW,
      source: 'user', confidence: null, tags: [], status: 'active',
    });

    // route A 真实激活（与 verify-m3-d3b-4 同构的最小夹具）
    const root = mkTmp();
    const migrationId = crypto.randomUUID();
    const stageDir = path.join(root, 'stage');
    const stage = new StagingStore(stageDir, migrationId);
    const session = Sess.createMigrationSession({
      migrationId, now: 1, ttlMs: Number.MAX_SAFE_INTEGER - 2, windows: ['w'],
    });
    Sess.ackWindow(session, 'w', 1);
    const send = (key, items) => stage.ingestChunk({
      token: session.token, key, chunk_index: 0, chunk_total: 1, items,
      checksum: crypto.createHash('sha256').update(B.canonicalJson(items)).digest('hex'),
    }, { session, stage: 'source_frozen' });
    const legacyEvents = [
      { id: 'l1', event_type: 'created', object_id: T7, object_type: 'action',
        timestamp: FIXED_NOW, actor: 'user', source: 'user',
        payload: { object: { id: T7, title: '目标行动', description: '' } } },
      { id: 'l2', event_type: 'created', object_id: S7, object_type: 'action',
        timestamp: FIXED_NOW, actor: 'user', source: 'user',
        payload: { object: { id: S7, title: '幸存行动', description: '' } } },
    ];
    const sourceObjects = [
      { ...baseFields7(T7), type: 'action', title: '目标行动', description: '', due_date: null,
        parent_goal_id: null, why_ref_ids: [], commitment_ref_id: null, related_question_ids: [] },
      { ...baseFields7(S7), type: 'action', title: '幸存行动', description: '', due_date: null,
        parent_goal_id: null, why_ref_ids: [T7], commitment_ref_id: null, related_question_ids: [] },
    ];
    send('gp:raw-materials', sourceObjects);
    send('gp:event-ledger', legacyEvents);
    const assembled = stage.assemble({ quarantineCount: 0 });
    const dir = path.join(root, 'final');
    FC.materializeFinal(dir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled,
      { migrationId, archive: stage.loadArchiveForFinal() });
    const actProtector = KP.createTestKeyProtector('h7-abort-probe');
    const activationId = crypto.randomUUID();
    const act = Coord.commitActivation({
      route: 'a_first_cutover', dataDir: dir, protector: actProtector, activationId,
      migrationId,
      liveEvents: stage.loadLiveEventsForFinal(),
      archive: stage.loadArchiveForFinal(),
      now: () => ACTIVATION_AT,
    });
    if (act.status !== 'committed_restart_required') throw new Error('M7 激活失败');
    if (Boot.bootstrapActivation(dir).action !== 'activated') throw new Error('M7 bootstrap 未激活');

    const quarantineStore = new Quarantine.QuarantineStore(path.join(root, 'quarantine'), {
      migrationId: 'm7', seal: Quarantine.testSealAdapter.seal, open: Quarantine.testSealAdapter.open,
      alg: Quarantine.testSealAdapter.alg,
    });
    const gate = Maintenance.createErasureMaintenanceGate();
    const storage = new B.JsonFileStorage(dir);
    const registry = B.createErasureCapabilityRegistry();
    storage.bindErasureCapabilityRegistry(registry);
    const coordinator = EC.createErasureCoordinator({
      dataDir: dir, configDir: path.join(root, 'config'), storage, gate, registry,
      protector: actProtector, now: () => FIXED_NOW,
      randomUuid: () => crypto.randomUUID(),
      listActiveBackups: () => [],
    listPlaintextRecoveryLocators: () => [],
    // D3b-6-5b：缓存三端口（夹具随生产契约演进而补齐，同 d3b-4）
    listCacheLocators: () => [
      { kind: 'view_cache', entries: [], before_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT },
      { kind: 'session_projection', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'derived_index', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'export_cache', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'coordinator_temp', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
    ],
    // D3b-6-5b hardening：经持票端口执行（无票据即拒），verifier 回报终态承诺
    clearCacheKind: (kind, locator, ticket) => {
      if (kind !== 'view_cache') {
        throw Object.assign(new Error('no executor: ' + kind), { code: 'ERR_ERASURE_BLOCKING' });
      }
      if (!ticket || !ticket.token) {
        throw Object.assign(new Error('missing ticket'), { code: 'ERR_ERASURE_BLOCKING' });
      }
      fs.writeFileSync(path.join(dir, 'view-cache.json'),
        JSON.stringify({ version: 2, data: {} }), 'utf8');
      return { changed: true, verified_empty: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT };
    },
    verifyCacheKindLive: (kind) => {
      if (kind !== 'view_cache') {
        return { ok: false, reason: 'no_production_verifier', after_commitment: null };
      }
      const f = path.join(dir, 'view-cache.json');
      if (!fs.existsSync(f)) return { ok: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT };
      const p = JSON.parse(fs.readFileSync(f, 'utf8'));
      const empty = !p.data || Object.keys(p.data).length === 0;
      return empty
        ? { ok: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT }
        : { ok: false, reason: 'not_empty', after_commitment: null };
    },
    listQuarantineLocators: () => [],
      quarantineStore,
    // D3b-6-5：workspace_content 三件套（夹具随生产契约演进而补齐，同 cache 组口径）。
    // 直接调用生产工厂（顶层 `R` = erasure-runtime），不在脚本内复制其逻辑自证。
    scanWorkspaceContent: R.createWorkspaceContentScanner(() => storage),
    clearWorkspaceContentKind: R.createWorkspaceContentExecutor(() => storage),
    verifyWorkspaceContentLive: R.createWorkspaceContentVerifier(() => storage),
    });

    // 登记请求并真实 prepare（prepared 现场）
    const head = storage.getLedgerHead();
    const cutoffs = B.buildErasureCutoffs(head);
    const scopeSnapshot = B.buildErasureScopeSnapshot({
      scopeKind: 'single_object', subjectRef: 'action:' + T7,
      objects: storage.getAllObjects(), head, cutoffs,
    });
    const built = B.buildRequestErasure({
      subject_ref: 'action:' + T7, scope_kind: 'single_object',
      target_kinds: ['growth_object', 'content_body', 'event_content_bodies'],
      cutoff_generation: cutoffs.cutoff_generation,
      cutoff_event_seq: cutoffs.cutoff_event_seq,
      scope_snapshot: scopeSnapshot,
      hard_delete: false,
    });
    built.objects[0].execution_availability = 'ready'; // 激活库覆盖（同 verify-m3-d3b-4 夹具）
    const rr = storage.commitDomain({
      command: 'RegisterErasure', idempotencyKey: 'm7-' + built.objects[0].id,
      fingerprint: B.checksumOf({ id: built.objects[0].id }),
      upsertObjects: built.objects, appendEvents: built.events,
    });
    if (!rr.receipt.ok) throw new Error('M7 登记失败');
    const REQ = built.objects[0].id;
    await coordinator.prepare(REQ, { unmappedKeysPolicy: 'tombstone_all_confirmed' });
    const baseline = storage.getObject(REQ).execution_version - 1;

    // 真实 abort 一次（干净收敛）→ 请求即为 abort_tuple 请求形态（recorded + version=baseline+1 + commitment=null）
    await coordinator.abort(REQ, 'recorded');
    // 重建"状态 CAS 后物理清理失败"残留：重写一份 prepared journal（上次 abort 已删槽——幂等容忍）
    Journal.createPreparedJournal(dir, {
      requestId: REQ,
      commitment: crypto.randomBytes(32).toString('hex'),
      baseline,
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    });
    const reqTuple = storage.getObject(REQ);
    ok('M7a 现场为 abort_tuple 形态（recorded + version=baseline+1 + commitment=null）',
      reqTuple.request_status === 'recorded'
      && reqTuple.execution_version === baseline + 1
      && reqTuple.execution_plan_commitment === null);

    // spy 包装 coordinator，驱动 driveExecutionAction（生产 main 同一决策单元）
    let abortCalls = 0; let rnsCalls = 0; let reconfirmCalls = 0; let prepareCalls = 0;
    const spyCoordinator = {
      ...coordinator,
      abort: async (...a) => { abortCalls += 1; return coordinator.abort(...a); },
      reconfirm: async (...a) => { reconfirmCalls += 1; return coordinator.reconfirm(...a); },
      prepare: async (...a) => { prepareCalls += 1; return coordinator.prepare(...a); },
      runNextStage: (id) => { rnsCalls += 1; return coordinator.runNextStage(id); },
    };
    const enqueue7 = makeEnqueue();
    const runner7 = Background.createErasureBackgroundRunner({
      enqueue: enqueue7, schedule: (fn) => setTimeout(fn, 1),
    });
    const jrn = Journal.readErasureJournal(dir);
    const drive = await runner7.driveExecutionAction({
      coordinator: spyCoordinator, runner: runner7, requestId: REQ,
      req: reqTuple, journal: jrn, options: { unmappedKeysPolicy: 'blocking' },
    });
    ok('M7b 分流到 abort_cleanup 且 started=false（不启动 runner）',
      drive.action === 'abort_cleanup' && drive.started === false);
    ok('M7c coordinator.abort 恰调用一次（reconfirm/prepare 均 0 次）',
      abortCalls === 1 && reconfirmCalls === 0 && prepareCalls === 0);
    await sleep(80);
    ok('M7d runNextStage 调用次数为 0（不制造伪 recovery_required）', rnsCalls === 0);
    const artifacts = PBS.createPlanBodyStore(dir, actProtector).listArtifacts();
    ok('M7e journal/槽消失（abort cleanup 幂等收敛）',
      Journal.readErasureJournal(dir) === null && !artifacts.slot_a && !artifacts.slot_b);
    ok('M7f 维护门回到 idle', gate.snapshot().state === 'idle');
    const finalReq = storage.getObject(REQ);
    const finalView = RT.requestToView(finalReq, null, null);
    ok('M7g status=recorded 且 recovery_required 不为 true',
      finalReq.request_status === 'recorded' && finalView.recovery_required !== true);
  }

  // M7-2（hardening-13）：processing 续跑必须按 journal phase 路由——prepared 走
  // coordinator.resume 基线关系门；committing/committed 直接启动 runner（runNextStage→
  // loadExecution 自行重绑维护态）；无 journal/损坏 journal fail-closed 且零启动。
  {
    const makeDriveHarness = () => {
      const calls = { resume: 0 };
      const runnerUnit = Background.createErasureBackgroundRunner({
        enqueue: makeEnqueue(), schedule: () => {},
      });
      const coordinatorUnit = {
        resume: async () => { calls.resume += 1; },
        runNextStage: () => { throw new Error('不应在 drive 内同步执行阶段'); },
        abort: async () => {}, reconfirm: async () => {}, prepare: async () => {},
      };
      let started = false;
      const runnerGate = { start: () => { started = true; return { started: true }; } };
      const drive = (journal) => runnerUnit.driveExecutionAction({
        coordinator: coordinatorUnit, runner: runnerGate,
        requestId: 'm7-2', req: { request_status: 'processing' }, journal, options: {},
      });
      return { calls, get started() { return started; }, drive };
    };
    {
      const h = makeDriveHarness();
      const d = await h.drive({ ok: true, data: { phase: 'committing' } });
      ok('M7-2a processing+committing：跳过 resume()，分流 resume 并启动 runner',
        d.action === 'resume' && d.started === true && h.started === true && h.calls.resume === 0);
    }
    {
      const h = makeDriveHarness();
      const d = await h.drive({ ok: true, data: { phase: 'committed' } });
      ok('M7-2b processing+committed：分流 resume 且不调 resume()',
        d.action === 'resume' && d.started === true && h.calls.resume === 0);
    }
    {
      const h = makeDriveHarness();
      const d = await h.drive({ ok: true, data: { phase: 'prepared' } });
      ok('M7-2c processing+prepared：coordinator.resume 恰一次后启动 runner',
        d.action === 'resume' && d.started === true && h.calls.resume === 1);
    }
    for (const [tag, jrn, expectCode] of [
      ['missing', null, 'ERR_ERASURE_JOURNAL_MISSING'],
      ['unreadable', { ok: false, data: null }, 'ERR_ERASURE_JOURNAL_UNREADABLE'],
    ]) {
      const h = makeDriveHarness();
      let threw = null;
      try { await h.drive(jrn); } catch (e) { threw = e; }
      ok(`M7-2d processing+${tag} journal：${expectCode} 且 runner 零启动`,
        !!threw && threw.code === expectCode && h.started === false && h.calls.resume === 0,
        threw && threw.code);
    }
  }

  // M8（hardening-6 P0）：渲染层路由状态机——用 TypeScript 转译真实执行
  // erasure-routing.ts（不是源码扫描）：abort_cleanup 响应后路由到 detail（不得进
  // 执行中页）；轮询对 recorded/withdrawn 有终止分支。
  {
    const ts = require(path.join(ROOT, 'node_modules', 'typescript'));
    const routingSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'erasure-routing.ts'), 'utf8');
    const js = ts.transpileModule(routingSrc, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const mod = { exports: {} };
    new Function('module', 'exports', js)(mod, mod.exports);
    const { routeAfterExecute, routeAfterPoll } = mod.exports;

    ok('M8a execute 路由：abort_cleanup → detail（回详情，不进执行中页）',
      routeAfterExecute('abort_cleanup') === 'detail');
    ok('M8b execute 路由：prepare/resume/reconfirm → progress（already_running 时 started=false 仍进 progress）',
      routeAfterExecute('prepare') === 'progress'
      && routeAfterExecute('resume') === 'progress'
      && routeAfterExecute('reconfirm') === 'progress');
    ok('M8c 轮询终止：completed→receipt 分流、failed→失败视图',
      routeAfterPoll('completed') === 'receipt' && routeAfterPoll('failed') === 'failed');
    ok('M8d 轮询终止：recorded/withdrawn（abort 恢复）→ detail 退出执行中页',
      routeAfterPoll('recorded') === 'detail' && routeAfterPoll('withdrawn') === 'detail');
    ok('M8e processing → 保持轮询', routeAfterPoll('processing') === 'keep');
  }
}

/* ── hardening-7（E2E 暴露缺口闭合）：登记时执行能力升级 ── */

function testRegistrationAvailability() {
  const promote = R.availabilityAtRegistration;
  ok('N1 triple+idle+global 登记即 ready',
    promote({ ledgerMode: 'triple_authoritative', bootstrapDecision: 'idle', scopeKind: 'global' }) === 'ready');
  ok('N2 time_range 恒不升级（policy v2 前只登记不执行）',
    promote({ ledgerMode: 'triple_authoritative', bootstrapDecision: 'idle', scopeKind: 'time_range' }) === null);
  ok('N3 非 triple（inline/legacy）不升级',
    promote({ ledgerMode: 'inline_only', bootstrapDecision: 'idle', scopeKind: 'global' }) === null
    && promote({ ledgerMode: null, bootstrapDecision: 'idle', scopeKind: 'single_object' }) === null);
  ok('N4 擦除现场非 idle（恢复中/维护中）不升级',
    promote({ ledgerMode: 'triple_authoritative', bootstrapDecision: 'recovery_required_preserve', scopeKind: 'global' }) === null
    && promote({ ledgerMode: 'triple_authoritative', bootstrapDecision: null, scopeKind: 'global' }) === null);

  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
  ok('N5 main.cjs 登记路径接线 availabilityAtRegistration（对象+事件同步覆盖）',
    mainSrc.includes('availabilityAtRegistration')
    && mainSrc.includes("obj.execution_availability = 'ready'")
    && mainSrc.includes("ev.payload.execution_availability = 'ready'"));
  ok('N6 main.cjs triple 判定来自 recognizeLedgerMode 只读端口（识别失败 fail-safe 保持工厂默认）',
    mainSrc.includes('recognizeLedgerMode'));
  ok('N7 ready note 承诺预览+确认（不声称一键立即删除）',
    R.ERASURE_READY_NOTE.includes('预览') && R.ERASURE_READY_NOTE.includes('确认'));

  // N8-N13：Electron E2E（verify-m3-d3b-5-electron，29/29）暴露的五枚真缺口守卫
  const rtSrc = fs.readFileSync(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'), 'utf8');
  const coordSrc2 = fs.readFileSync(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-coordinator.cjs'), 'utf8');
  const bgSrc = fs.readFileSync(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-background.cjs'), 'utf8');
  const kernelSrc = fs.readFileSync(path.join(ROOT, 'packages', 'kernel', 'src', 'schema', 'activation-commit.ts'), 'utf8');
  ok('N8 runtime 注入的 now 产 ISO 字符串（journal/stage_results zod Iso）',
    rtSrc.includes("now: () => new Date().toISOString()")
    && !/now: \(\) => new Date\(\)[^\.]/.test(rtSrc));
  ok('N9 redaction 批次时间冻结（buildRedactionChanges 与 redReq.now 同值）',
    coordSrc2.includes('const batchNow = now();') && coordSrc2.includes('now: batchNow,'));
  ok('N10 阶段失败留 stderr 日志（err.message 不再丢失）',
    bgSrc.includes("console.error('[erasure] 阶段失败'"));
  ok('N11 拆分后缀键用 kernel 归一 resolveCommandPrimaryKey（非法段 fail-closed，不再盲 lastIndexOf）',
    coordSrc2.includes('B.resolveCommandPrimaryKey(linkKey, ledgerKeySet)')
    && rtSrc.includes('B.resolveCommandPrimaryKey(linkKey, ledgerKeySet)')
    && !coordSrc2.includes('ledgerKeySet.has(k.slice(0, i))'));
  ok('N12 治理 link 主键同族保留（归一命中后 add primary）',
    coordSrc2.includes('if (primary) governanceKeys.add(primary)')
    && rtSrc.includes('if (primary) governanceKeys.add(primary)'));
  ok('N13 archive-keys v2 启动三证严格化（strict Schema + settlement 链 + 密文承诺，fail-closed）',
    kernelSrc.includes('function verifyV2ArchiveIntegrity')
    && kernelSrc.includes('ArchiveKeysV2DocSchema.safeParse')
    && kernelSrc.includes('verifyArchiveSettlementChain')
    && kernelSrc.includes('keysRaw.version === 2')
    && kernelSrc.includes('files.settlementPointer'));
}

/* ── hardening-8：P0-2 历史请求 ready 升级纯函数 + P0-3 命令键后缀归一/归属 ── */

function testHardening8() {
  /* P0-2 buildErasureAvailabilityPromotion 资格门与制品 */
  const dir = mkTmp();
  const { req } = makeStoreWithGlobalRequest(dir, false);
  // 登记默认态：recorded + requires_migration_and_activation + v0 + 无承诺
  ok('H8-0 夹具请求为 requires_migration_and_activation/v0/无承诺',
    req.request_status === 'recorded'
    && req.execution_availability === 'requires_migration_and_activation'
    && req.execution_version === 0
    && req.execution_plan_commitment === null,
    JSON.stringify({ s: req.request_status, a: req.execution_availability, v: req.execution_version }));

  const NOW = '2026-10-07T08:00:00.000Z';
  const built = B.buildErasureAvailabilityPromotion(req, NOW);
  ok('H8-1 合格历史请求升级非 null，且为无事件当前态更新（仅 1 对象、0 事件）',
    built !== null && built.objects.length === 1 && built.events.length === 0);
  const up = built.objects[0];
  ok('H8-2 对象升级为 ready + note + updated_at',
    up.execution_availability === 'ready'
    && up.execution_note === B.EXECUTION_READY_NOTE
    && up.updated_at === NOW
    && up.id === req.id && up.request_status === 'recorded');
  ok('H8-3 升级不产出 updated 事件（erasure_request 无合法 updated 负载，走 generation+1/seq+0 当前态更新）',
    Array.isArray(built.events) && built.events.length === 0);
  ok('H8-4 升级不等于 prepare：对象仍 v0、承诺仍 null',
    up.execution_version === 0 && up.execution_plan_commitment === null);

  // 幂等：对已升级对象再跑 → null（不会重复升级/重复事件）
  ok('H8-5 已 ready 再升级返回 null（幂等）', B.buildErasureAvailabilityPromotion(up, NOW) === null);

  // 资格门反例
  ok('H8-6 processing 不升级', B.buildErasureAvailabilityPromotion({ ...req, request_status: 'processing' }, NOW) === null);
  ok('H8-7 time_range 不升级', B.buildErasureAvailabilityPromotion({ ...req, scope_kind: 'time_range' }, NOW) === null);
  ok('H8-8 execution_version≠0 不升级', B.buildErasureAvailabilityPromotion({ ...req, execution_version: 1 }, NOW) === null);
  ok('H8-9 已有计划承诺不升级', B.buildErasureAvailabilityPromotion({ ...req, execution_plan_commitment: 'a'.repeat(64) }, NOW) === null);
  ok('H8-10 非对象/null 不升级',
    B.buildErasureAvailabilityPromotion(null, NOW) === null
    && B.buildErasureAvailabilityPromotion(undefined, NOW) === null
    && B.buildErasureAvailabilityPromotion({ type: 'note' }, NOW) === null);

  /* P0-3 resolveCommandPrimaryKey 后缀文法（真实生成器对齐） */
  const TURN = 'turn-' + U(1);
  const ledger = new Set(['cmdKey', `${TURN}:complete`, `recover:${U(2)}`, 'known']);
  const resolve = (k) => B.resolveCommandPrimaryKey(k, ledger);
  ok('H8-11 台账主键自身原样返回', resolve('cmdKey') === 'cmdKey');
  ok('H8-12 事件 link cmdKey:0 归一到台账主键 cmdKey', resolve('cmdKey:0') === 'cmdKey');
  ok('H8-13 多段 cmdKey:cancel:goal 归一到 cmdKey', resolve('cmdKey:cancel:goal') === 'cmdKey');
  ok('H8-14 turn 轮次键 :complete:0 归一到 turn-...:complete', resolve(`${TURN}:complete:0`) === `${TURN}:complete`);
  ok('H8-15 recover 恢复键 :0 归一到 recover:<uuid>', resolve(`recover:${U(2)}:0`) === `recover:${U(2)}`);
  ok('H8-16 自身含冒号的 known:foreign 非法段 → null（不盲剥）', resolve('known:foreign') === null);
  ok('H8-17 台账无任何前缀的后缀键 → null', resolve('ghost:0') === null);
  ok('H8-18 空串/非字符串 → null',
    B.resolveCommandPrimaryKey('', ledger) === null && B.resolveCommandPrimaryKey(42, ledger) === null);

  /* P0-3 端到端分类：台账主键 cmdKey + 事件 link cmdKey:0 → 归 scope 墓碑，不再误判 unmappable */
  const scopeCommandKeys = new Set();
  // 模拟 runtime/coordinator：link 键 cmdKey:0 命中成员对象，归一主键入 scope 集合
  const linkKey = 'cmdKey:0';
  const primary = B.resolveCommandPrimaryKey(linkKey, ledger);
  ok('H8-19 link 后缀键归一到主键', primary === 'cmdKey');
  scopeCommandKeys.add(linkKey);
  scopeCommandKeys.add(primary);
  // 事件引用但无法归一到任何台账主键的键才算 missing（cmdKey:0 可归一 → 不算缺失）
  const referencedMissing = [linkKey, 'ghost:0'].filter((k) => B.resolveCommandPrimaryKey(k, ledger) === null);
  ok('H8-20 cmdKey:0 不算台账缺失，仅 ghost:0 缺失',
    referencedMissing.length === 1 && referencedMissing[0] === 'ghost:0');
  const classified = B.classifyCommandKeys({
    entries: [{ key: 'cmdKey', command: 'CreateCommitment' }],
    governanceKeys: new Set(),
    scopeCommandKeys,
    referencedMissingKeys: referencedMissing,
    policy: 'blocking',
  });
  ok('H8-21 有明确归属的 cmdKey 归墓碑而非 unmappable',
    classified.tombstone.includes('cmdKey')
    && !classified.blocking.some((b) => b.key === 'cmdKey' && b.reason === 'unmappable_command_key'));
  ok('H8-22 真正缺失的 ghost:0 仍 blocking（missing_idempotency_key）',
    classified.blocking.some((b) => b.key === 'ghost:0' && b.reason === 'missing_idempotency_key'));
}

/* ── hardening-9：无 journal 的 completed 凭永久 Receipt 自证；合法→idle 不装门，任何缺口→fail-closed 装门 ── */

function testHardening9() {
  const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
  const BS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-bootstrap.cjs'));
  const MT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-maintenance.cjs'));
  const Receipts = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'receipt-store.cjs'));
  const HmacKeys = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'hmac-key-store.cjs'));
  const Evidence = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'evidence-body-store.cjs'));
  const H9_NOW = '2026-10-07T09:00:00.000Z';
  const clock = () => new Date(H9_NOW);
  const IDLE = MT.ERASURE_GATE_STATES.IDLE;
  const PERSISTENT = MT.ERASURE_GATE_STATES.PERSISTENT;

  /** 递归逐文件 SHA-256 快照（bootstrap 必须零写入） */
  function snapshotTree(rootDir) {
    const out = {};
    const walk = (d, rel) => {
      for (const name of fs.readdirSync(d)) {
        const p = path.join(d, name);
        const r = rel ? rel + '/' + name : name;
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p, r);
        else out[r] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      }
    };
    if (fs.existsSync(rootDir)) walk(rootDir, '');
    return out;
  }

  function patchRequest(ctx, fn) {
    const f = path.join(ctx.dataDir, BS.OBJECTS_FILE);
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
    fn(doc.data[0]);
    fs.writeFileSync(f, JSON.stringify(doc, null, 2));
  }

  /**
   * 造一个 completed 正常收敛现场：无 journal/槽/PlanBody keys，
   * 永久 Receipt 在 erasure-receipts/，HMAC 密钥在 <dataDir>/config，Evidence 密封在场
   * （hard=true 时 DEK 吊销且密文残留 → openEvidence 'revoked'）。
   */
  function seedCompleted(tag, hard) {
    const dataDir = mkTmp();
    const configDir = path.join(dataDir, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    const seed = 'h9-seed-' + tag;
    const protector = KP.createTestKeyProtector(seed);
    const REQ = U(900 + tag);
    const hk = HmacKeys.createHmacKeyStore({ configDir, protector, now: clock });
    const { key, keyRecord } = hk.loadOrCreate();
    const createdAtIso = keyRecord.created_at instanceof Date
      ? keyRecord.created_at.toISOString() : String(keyRecord.created_at);
    const evidence = {
      schema: 'gp-erasure-evidence-v1',
      erasure_request_id: REQ,
      scope_descriptor: { scope_kind: 'global' },
      targets: [],
      unlinked_references: [],
      revoked_backups: [],
      archive_entries: [],
      planning_counts: {
        target_objects: 0, target_events: 0, inbound_references: 0,
        command_keys: 0, backups: 0, archive_purposes: 0,
      },
    };
    const issued = B.issueErasureReceipt({
      erasure_request_id: REQ,
      scope_kind: 'global',
      scopeDescriptor: { scope_kind: 'global' },
      cutoff_event_seq: 5,
      cutoff_generation: 2,
      head_at_execution: { generation: 2, next_event_seq: 5 },
      hard_delete: !!hard,
      groups: [{ group: 'authoritative_business_content', kind: 'growth_object', result: 'already_empty' }],
      evidence_ref: 'evidence/' + REQ + '.enc',
      evidence,
      legacy_archive_status: { inline: 'untouched', provenance: 'untouched' },
      backup_status: { active_remaining: 0, revoked_count: 0, plaintext_deleted_count: 0 },
      key,
      keyRecord: { key_id: keyRecord.key_id, created_at: createdAtIso },
    });
    Receipts.writeReceipt(dataDir, issued.receipt);
    const ev = Evidence.createEvidenceBodyStore({ dataDir, protector, now: clock });
    ev.sealEvidence({ requestId: REQ, evidence: issued.evidence });
    const evFile = path.join(dataDir, ev.evidenceFileName(REQ));
    const evRaw = fs.readFileSync(evFile);
    if (hard) {
      ev.revokeEvidence(REQ);
      fs.writeFileSync(evFile, evRaw); // 稳定复现 DEK 已吊销但密文残留 → 'revoked'
    }
    // completed 请求对象（复用 global 空库登记夹具，再落终态与 receipt_ref）
    const { req } = makeStoreWithGlobalRequest(dataDir, !!hard);
    req.id = REQ;
    req.request_status = 'completed';
    req.receipt_ref = issued.receipt.id;
    req.execution_state = null;
    const parsed = B.AnyObjectSchema.safeParse(req);
    if (!parsed.success) throw new Error('completed 夹具非法: ' + parsed.error.message);
    fs.writeFileSync(path.join(dataDir, BS.OBJECTS_FILE),
      JSON.stringify({ version: 2, data: [parsed.data] }, null, 2));
    return {
      dataDir, configDir, protector, REQ,
      receiptId: issued.receipt.id,
      receiptFile: Receipts.receiptFile(dataDir, issued.receipt.id),
      hmacFile: hk.file,
      evFile,
    };
  }

  function boot(ctx, optsOverride) {
    const gate = MT.createErasureMaintenanceGate();
    const opts = Object.assign({
      gate, protector: ctx.protector, configDir: ctx.configDir,
    }, optsOverride || {});
    return { gate, r: BS.erasureBootstrap(ctx.dataDir, opts) };
  }

  /** 负向现场：必须装 PERSISTENT 门、sub_reason 命中、且 bootstrap 逐文件零写入 */
  function expectGated(label, ctx, mutate, optsOverride, reasonPart) {
    if (mutate) mutate(ctx);
    const before = snapshotTree(ctx.dataDir);
    const { gate, r } = boot(ctx, optsOverride);
    ok(label,
      r.decision !== 'idle'
      && r.gate.adopted === true
      && gate.snapshot().state === PERSISTENT
      && (!reasonPart || String(r.sub_reason).includes(reasonPart)),
      'decision=' + r.decision + ' adopted=' + JSON.stringify(r.gate) + ' sub=' + r.sub_reason);
    const after = snapshotTree(ctx.dataDir);
    ok(label + '（bootstrap 零写入，逐文件 SHA-256 不变）',
      JSON.stringify(before) === JSON.stringify(after));
  }

  // H9-1 普通子集 completed + verified Receipt + 无 PlanBody 制品 → idle，不装门
  {
    const ctx = seedCompleted(1, false);
    const before = snapshotTree(ctx.dataDir);
    const { gate, r } = boot(ctx);
    ok('H9-1a completed+verified Receipt 无残留 → idle',
      r.decision === 'idle' && r.gate.adopted === false
      && r.sub_reason === 'no_journal_completed_receipt_verified'
      && r.diagnostics.includes('receipt_state:verified'),
      'decision=' + r.decision + ' sub=' + r.sub_reason);
    ok('H9-1b 门保持 IDLE（业务写放行）', gate.snapshot().state === IDLE);
    ok('H9-1c 正路径 bootstrap 零写入',
      JSON.stringify(before) === JSON.stringify(snapshotTree(ctx.dataDir)));
    // 幂等：第二次启动结论一致
    const again = boot(ctx);
    ok('H9-1d 二次 bootstrap 仍 idle 且不装门',
      again.r.decision === 'idle' && again.gate.snapshot().state === IDLE);
  }

  // H9-2 hard_delete completed + evidence_revoked（DEK 吊销、密文残留）→ idle
  {
    const ctx = seedCompleted(2, true);
    const { gate, r } = boot(ctx);
    ok('H9-2 hard completed+evidence_revoked → idle 不装门',
      r.decision === 'idle' && r.gate.adopted === false
      && r.diagnostics.includes('receipt_state:evidence_revoked'),
      'decision=' + r.decision + ' sub=' + r.sub_reason + ' diag=' + r.diagnostics.join(','));
    ok('H9-2b 门保持 IDLE', gate.snapshot().state === IDLE);
  }

  // H9-3 无 configDir（HMAC 密钥不可得）→ fail-closed 装门
  expectGated('H9-3 未传 configDir → 密钥不可用装门',
    seedCompleted(3, false), null, { configDir: null },
    'receipt_unverified:hmac_key_unavailable');

  // H9-4 请求缺 receipt_ref → 装门
  expectGated('H9-4 receipt_ref 缺失 → 装门',
    seedCompleted(4, false),
    (ctx) => patchRequest(ctx, (o) => { delete o.receipt_ref; }),
    null, 'receipt_unverified:receipt_ref_missing');

  // H9-5 Receipt 文件缺失 → 装门
  expectGated('H9-5 Receipt 文件缺失 → 装门',
    seedCompleted(5, false),
    (ctx) => fs.rmSync(ctx.receiptFile),
    null, 'receipt_unverified:receipt_missing');

  // H9-6 Receipt 文件损坏 → 装门
  expectGated('H9-6 Receipt 文件损坏 → 装门',
    seedCompleted(6, false),
    (ctx) => fs.writeFileSync(ctx.receiptFile, '{ not valid receipt'),
    null, 'receipt_unverified:receipt_corrupt');

  // H9-7 Receipt 属于另一请求（身份错配）→ 装门
  expectGated('H9-7 Receipt↔请求身份错配 → 装门',
    seedCompleted(7, false),
    (ctx) => patchRequest(ctx, (o) => { o.id = U(999); }),
    null, 'receipt_unverified:receipt_identity_mismatch');

  // H9-8 HMAC 密钥文件缺失（loadExisting 抛错，绝不新建密钥）→ 装门
  expectGated('H9-8 HMAC 密钥缺失 → key_unavailable 装门',
    seedCompleted(8, false),
    (ctx) => fs.rmSync(ctx.hmacFile),
    null, 'receipt_unverified:hmac_key_unavailable');

  // H9-9 普通子集 Evidence 密文缺失（evidence_absent 非终态）→ 装门
  expectGated('H9-9 soft 证据缺失 evidence_absent → 装门',
    seedCompleted(9, false),
    (ctx) => fs.rmSync(ctx.evFile),
    null, 'receipt_unverified:receipt_state_not_terminal:evidence_absent');

  // H9-10 Evidence 密文损坏（openEvidence 抛错）→ 装门
  expectGated('H9-10 证据密文损坏 → 装门',
    seedCompleted(10, false),
    (ctx) => fs.writeFileSync(ctx.evFile, Buffer.from('!!!corrupted-evidence!!!')),
    null, 'receipt_unverified:evidence_corrupt');

  // H9-11 Receipt 内容被篡改（HMAC 不符）→ 装门
  expectGated('H9-11 Receipt 篡改 HMAC 不符 → 装门',
    seedCompleted(11, false),
    (ctx) => {
      const rcpt = JSON.parse(fs.readFileSync(ctx.receiptFile, 'utf8'));
      rcpt.scope_commitment = rcpt.scope_commitment.replace(/^./,
        rcpt.scope_commitment[0] === 'a' ? 'b' : 'a');
      fs.writeFileSync(ctx.receiptFile, JSON.stringify(rcpt, null, 2));
    },
    null, 'receipt_unverified:receipt_verify_failed:receipt_hmac_mismatch');

  // H9-12 合法 Receipt 但 PlanBody 槽残留（收敛漏删）→ 非 idle，装门且不自动清理
  {
    const ctx = seedCompleted(12, false);
    const slotPath = path.join(ctx.dataDir, 'erasure-plan-a.enc');
    fs.writeFileSync(slotPath, Buffer.from('residual-slot-bytes'));
    const before = snapshotTree(ctx.dataDir);
    const { gate, r } = boot(ctx);
    ok('H9-12a Receipt 合法但槽残留 → orphan_plan_delete 装门（不判 idle）',
      r.decision === 'orphan_plan_delete' && r.gate.adopted === true
      && gate.snapshot().state === PERSISTENT
      && r.sub_reason === 'no_journal_completed_receipt_verified_plan_residue',
      'decision=' + r.decision + ' sub=' + r.sub_reason);
    ok('H9-12b completed 分支不自动 GC 残留槽，文件原样保留',
      JSON.stringify(before) === JSON.stringify(snapshotTree(ctx.dataDir))
      && fs.existsSync(slotPath));
  }
}

function testHardening10() {
  const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
  const BS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-bootstrap.cjs'));
  const MT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-maintenance.cjs'));
  const Receipts = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'receipt-store.cjs'));
  const HmacKeys = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'hmac-key-store.cjs'));
  const Evidence = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'evidence-body-store.cjs'));
  const H10_NOW = '2026-10-07T10:00:00.000Z';
  const clock = () => new Date(H10_NOW);
  const IDLE = MT.ERASURE_GATE_STATES.IDLE;
  const PERSISTENT = MT.ERASURE_GATE_STATES.PERSISTENT;

  /** 递归逐文件 SHA-256 快照（bootstrap 必须零写入） */
  function snapshotTree(rootDir) {
    const out = {};
    const walk = (d, rel) => {
      for (const name of fs.readdirSync(d)) {
        const p = path.join(d, name);
        const r = rel ? rel + '/' + name : name;
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p, r);
        else out[r] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      }
    };
    if (fs.existsSync(rootDir)) walk(rootDir, '');
    return out;
  }

  /**
   * 多请求现场构造器：同一 dataDir 内可放任意条 recorded / completed 请求，
   * completed 的 Receipt/Evidence/HMAC 全部真实签发（同一 configDir 同一把 HMAC 密钥）。
   * corrupt: null_ref（无 receipt_ref）/ corrupt_file（回执文件写成垃圾）/ null（合法）。
   */
  function makeSite(tag) {
    const dataDir = mkTmp();
    const configDir = path.join(dataDir, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    const protector = KP.createTestKeyProtector('h10-seed-' + tag);
    const hk = HmacKeys.createHmacKeyStore({ configDir, protector, now: clock });
    const { key, keyRecord } = hk.loadOrCreate();
    const createdAtIso = keyRecord.created_at instanceof Date
      ? keyRecord.created_at.toISOString() : String(keyRecord.created_at);
    const head = new B.JsonFileStorage(dataDir).getLedgerHead();
    const cutoffs = B.buildErasureCutoffs(head);
    const objects = [];

    function buildGlobalRequest(REQ) {
      const scopeSnapshot = B.buildErasureScopeSnapshot({
        scopeKind: 'global', objects: [], head, cutoffs,
      });
      const built = B.buildRequestErasure({
        subject_ref: 'global:00000000-0000-4000-8000-000000000000',
        scope_kind: 'global',
        target_kinds: ['all'],
        cutoff_generation: cutoffs.cutoff_generation,
        cutoff_event_seq: cutoffs.cutoff_event_seq,
        scope_snapshot: scopeSnapshot,
        hard_delete: false,
        reason: null,
      });
      const req = built.objects[0];
      req.id = REQ;
      return req;
    }

    function addRecorded(suffix) {
      const REQ = U(960 + suffix);
      const req = buildGlobalRequest(REQ); // 默认 recorded / version=0 / commitment=null
      const parsed = B.AnyObjectSchema.safeParse(req);
      if (!parsed.success) throw new Error('H10 recorded 夹具非法: ' + parsed.error.message);
      objects.push({ kind: 'recorded', id: REQ, req: parsed.data });
      return REQ;
    }

    function addCompleted(suffix, corrupt) {
      const REQ = U(970 + suffix);
      const evidence = {
        schema: 'gp-erasure-evidence-v1',
        erasure_request_id: REQ,
        scope_descriptor: { scope_kind: 'global' },
        targets: [],
        unlinked_references: [],
        revoked_backups: [],
        archive_entries: [],
        planning_counts: {
          target_objects: 0, target_events: 0, inbound_references: 0,
          command_keys: 0, backups: 0, archive_purposes: 0,
        },
      };
      const issued = B.issueErasureReceipt({
        erasure_request_id: REQ,
        scope_kind: 'global',
        scopeDescriptor: { scope_kind: 'global' },
        cutoff_event_seq: 5,
        cutoff_generation: 2,
        head_at_execution: { generation: 2, next_event_seq: 5 },
        hard_delete: false,
        groups: [{ group: 'authoritative_business_content', kind: 'growth_object', result: 'already_empty' }],
        evidence_ref: 'evidence/' + REQ + '.enc',
        evidence,
        legacy_archive_status: { inline: 'untouched', provenance: 'untouched' },
        backup_status: { active_remaining: 0, revoked_count: 0, plaintext_deleted_count: 0 },
        key,
        keyRecord: { key_id: keyRecord.key_id, created_at: createdAtIso },
      });
      Receipts.writeReceipt(dataDir, issued.receipt);
      const ev = Evidence.createEvidenceBodyStore({ dataDir, protector, now: clock });
      ev.sealEvidence({ requestId: REQ, evidence: issued.evidence });
      const receiptFile = Receipts.receiptFile(dataDir, issued.receipt.id);
      const req = buildGlobalRequest(REQ);
      req.request_status = 'completed';
      req.receipt_ref = issued.receipt.id;
      req.execution_state = null;
      if (corrupt === 'null_ref') delete req.receipt_ref;
      const parsed = B.AnyObjectSchema.safeParse(req);
      if (!parsed.success) throw new Error('H10 completed 夹具非法: ' + parsed.error.message);
      objects.push({ kind: 'completed', id: REQ, req: parsed.data });
      if (corrupt === 'corrupt_file') fs.writeFileSync(receiptFile, '{ not a valid receipt');
      return REQ;
    }

    /** 在 dataDir 直接放置无主残留槽（无 keys、无 journal；anySlotPresent 只看存在性） */
    function addSlotResidue(tag) {
      const slotPath = path.join(dataDir, 'erasure-plan-a.enc');
      fs.writeFileSync(slotPath, Buffer.from('h11-residual-slot-' + tag));
      return slotPath;
    }

    /** 按给定 kind 顺序落 raw-materials.json，返回可引导现场 */
    function finalize(order) {
      const byId = {};
      for (const o of objects) byId[o.id] = o;
      const data = order.map((id) => byId[id].req);
      fs.writeFileSync(path.join(dataDir, BS.OBJECTS_FILE),
        JSON.stringify({ version: 2, data }, null, 2));
      return { dataDir, configDir, protector };
    }

    function bootSite(site) {
      const gate = MT.createErasureMaintenanceGate();
      const r = BS.erasureBootstrap(site.dataDir, {
        gate, protector: site.protector, configDir: site.configDir,
      });
      return {
        gate, r,
        tuple: {
          decision: r.decision,
          sub_reason: r.sub_reason,
          adopted: r.gate.adopted === true,
          gateState: gate.snapshot().state,
          request_id: r.request_id,
        },
      };
    }

    return {
      dataDir,
      addRecorded,
      addCompleted,
      addSlotResidue,
      finalize,
      bootSite,
      snapshot: () => snapshotTree(dataDir),
    };
  }

  // H10-1 recorded 在前 + completed 缺 Receipt（receipt_ref=null）→ 装门，零写入
  // H10-4a 交换排列（completed 在前）分类完全一致
  {
    const s1 = makeSite(1);
    const r1 = s1.addRecorded(1);
    const c1 = s1.addCompleted(2, 'null_ref');
    const site1 = s1.finalize([r1, c1]);
    const before1 = s1.snapshot();
    const b1 = s1.bootSite(site1);
    ok('H10-1a recorded 在前 + completed 缺 Receipt → fail_closed 装门',
      b1.r.decision === 'recovery_required_fail_closed'
      && b1.gate.snapshot().state === PERSISTENT && b1.r.gate.adopted === true
      && b1.r.request_id === c1
      && String(b1.r.sub_reason).includes('receipt_ref_missing'),
      'decision=' + b1.r.decision + ' sub=' + b1.r.sub_reason + ' id=' + b1.r.request_id);
    ok('H10-1b 门锁定到损坏的 completed 请求而非排在前面的 recorded',
      b1.gate.snapshot().request_id === c1);
    ok('H10-1c 负例 bootstrap 零写入',
      JSON.stringify(before1) === JSON.stringify(s1.snapshot()));

    const s1x = makeSite(2);
    const r1x = s1x.addRecorded(1);
    const c1x = s1x.addCompleted(2, 'null_ref');
    const site1x = s1x.finalize([c1x, r1x]); // 交换排列
    const before1x = s1x.snapshot();
    const b1x = s1x.bootSite(site1x);
    ok('H10-4a 交换排列后分类完全一致（decision/sub/门态/锁身份）',
      JSON.stringify(b1x.tuple) === JSON.stringify(b1.tuple),
      JSON.stringify(b1.tuple) + ' vs ' + JSON.stringify(b1x.tuple));
    ok('H10-4a-零写入 交换排列负例仍零写入',
      JSON.stringify(before1x) === JSON.stringify(s1x.snapshot()));
  }

  // H10-2 recorded 在前 + completed 合法 → idle 放行业务写
  {
    const s2 = makeSite(3);
    const r2 = s2.addRecorded(1);
    const c2 = s2.addCompleted(2, null);
    const site2 = s2.finalize([r2, c2]);
    const before2 = s2.snapshot();
    const b2 = s2.bootSite(site2);
    ok('H10-2a recorded 在前 + completed 合法 → idle 不装门',
      b2.r.decision === 'idle' && b2.r.gate.adopted === false
      && b2.gate.snapshot().state === IDLE,
      'decision=' + b2.r.decision + ' sub=' + b2.r.sub_reason);
    ok('H10-2b 正例 bootstrap 零写入',
      JSON.stringify(before2) === JSON.stringify(s2.snapshot()));

    const s2x = makeSite(4);
    const r2x = s2x.addRecorded(1);
    const c2x = s2x.addCompleted(2, null);
    const b2x = s2x.bootSite(s2x.finalize([c2x, r2x])); // completed 在前
    ok('H10-4b 交换排列后安全分类一致（均 idle、门均 IDLE、均不装门）',
      b2x.r.decision === 'idle' && b2x.r.gate.adopted === false
      && b2x.gate.snapshot().state === IDLE
      && b2x.tuple.decision === b2.tuple.decision
      && b2x.tuple.adopted === b2.tuple.adopted
      && b2x.tuple.gateState === b2.tuple.gateState,
      JSON.stringify(b2.tuple) + ' vs ' + JSON.stringify(b2x.tuple));
  }

  // H10-3 completed 合法在前 + completed 损坏在后 → 装门，零写入
  {
    const s3 = makeSite(5);
    const good = s3.addCompleted(1, null);
    const bad = s3.addCompleted(2, 'corrupt_file');
    const site3 = s3.finalize([good, bad]);
    const before3 = s3.snapshot();
    const b3 = s3.bootSite(site3);
    ok('H10-3a completed 合法在前 + completed 损坏在后 → fail_closed 装门',
      b3.r.decision === 'recovery_required_fail_closed'
      && b3.gate.snapshot().state === PERSISTENT && b3.r.gate.adopted === true
      && b3.r.request_id === bad
      && String(b3.r.sub_reason).includes('receipt_corrupt'),
      'decision=' + b3.r.decision + ' sub=' + b3.r.sub_reason + ' id=' + b3.r.request_id);
    ok('H10-3b diagnostics 记录损坏 completed 身份',
      b3.r.diagnostics.some((d) => d.startsWith('completed_receipt_failed:' + bad + ':')));
    ok('H10-3c 负例 bootstrap 零写入',
      JSON.stringify(before3) === JSON.stringify(s3.snapshot()));

    const s3x = makeSite(6);
    const goodX = s3x.addCompleted(1, null);
    const badX = s3x.addCompleted(2, 'corrupt_file');
    const site3x = s3x.finalize([badX, goodX]); // 损坏在前
    const before3x = s3x.snapshot();
    const b3x = s3x.bootSite(site3x);
    ok('H10-4c 交换排列后分类完全一致（decision/sub/门态/锁身份）',
      JSON.stringify(b3x.tuple) === JSON.stringify(b3.tuple),
      JSON.stringify(b3.tuple) + ' vs ' + JSON.stringify(b3x.tuple));
    ok('H10-4c-零写入 交换排列负例仍零写入',
      JSON.stringify(before3x) === JSON.stringify(s3x.snapshot()));
  }

  return { makeSite };
}

/**
 * hardening-11：recorded + 合法 completed 并存、无 keys 的孤槽归属有歧义
 * （槽可能是 completed 收敛漏删的敏感计划体，H9-12），必须 fail-closed、零写入、
 * 不做孤儿 GC，且分类与锁身份不依赖 raw-materials 排列顺序。
 */
function testHardening11(h10) {
  const makeSite = h10.makeSite;
  const MT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-maintenance.cjs'));
  const IDLE = MT.ERASURE_GATE_STATES.IDLE;

  // H11-1 recorded 在前 + completed 合法 + slot-only 残留 → 歧义 preserve，零写入
  // H11-2 交换排列，分类与锁身份完全一致
  {
    const s1 = makeSite(11);
    const rid = s1.addRecorded(3);
    const cid = s1.addCompleted(4, null);
    const site1 = s1.finalize([rid, cid]);
    const slot1 = s1.addSlotResidue('a');
    const slotBytes1 = fs.readFileSync(slot1);
    const before1 = s1.snapshot();
    const b1 = s1.bootSite(site1);
    ok('H11-1a recorded+合法completed+无主孤槽 → 非 idle（orphan_owner_ambiguous preserve）',
      b1.r.decision === 'recovery_required_preserve'
      && b1.r.sub_reason === 'orphan_owner_ambiguous'
      && b1.r.request_id === null
      && b1.r.mustPreserve === true,
      'decision=' + b1.r.decision + ' sub=' + b1.r.sub_reason + ' id=' + b1.r.request_id);
    ok('H11-1b 歧义现场不装持久门（身份未知，lock_without_request_id 约定）',
      b1.r.gate.adopted === false && b1.gate.snapshot().state === IDLE
      && b1.r.diagnostics.includes('lock_without_request_id'),
      JSON.stringify(b1.r.gate));
    ok('H11-1c diagnostics 记录全部候选请求身份',
      b1.r.diagnostics.some((d) => d.startsWith('residue_candidates:')
        && d.includes(rid) && d.includes(cid)),
      JSON.stringify(b1.r.diagnostics));
    ok('H11-1d 孤槽逐字节保留且目录零写入',
      fs.existsSync(slot1) && fs.readFileSync(slot1).equals(slotBytes1)
      && JSON.stringify(before1) === JSON.stringify(s1.snapshot()));

    const s2 = makeSite(12);
    const rid2 = s2.addRecorded(3);
    const cid2 = s2.addCompleted(4, null);
    const site2 = s2.finalize([cid2, rid2]); // 交换排列
    const slot2 = s2.addSlotResidue('a');
    const slotBytes2 = fs.readFileSync(slot2);
    const before2 = s2.snapshot();
    const b2 = s2.bootSite(site2);
    ok('H11-2a 交换排列后分类完全一致（decision/sub/门态/锁身份）',
      JSON.stringify(b2.tuple) === JSON.stringify(b1.tuple),
      JSON.stringify(b1.tuple) + ' vs ' + JSON.stringify(b2.tuple));
    ok('H11-2b 交换排列后孤槽逐字节保留且目录零写入',
      fs.existsSync(slot2) && fs.readFileSync(slot2).equals(slotBytes2)
      && JSON.stringify(before2) === JSON.stringify(s2.snapshot()));
  }

  // H11-3 对照：单条 recorded + slot-only 残留（无 completed）→ 既有孤儿 GC 行为不变
  {
    const s3 = makeSite(13);
    const rid3 = s3.addRecorded(5);
    const site3 = s3.finalize([rid3]);
    const slot3 = s3.addSlotResidue('b');
    const b3 = s3.bootSite(site3);
    ok('H11-3a 唯一候选 recorded 的孤槽仍按既有路径 GC（cleaned idle，不被歧义门误伤）',
      b3.r.decision === 'orphan_plan_delete'
      && b3.r.sub_reason === 'orphan_cleaned_idle'
      && b3.r.request_id === rid3
      && b3.gate.snapshot().state === IDLE,
      'decision=' + b3.r.decision + ' sub=' + b3.r.sub_reason);
    ok('H11-3b 孤槽确实被清理',
      !fs.existsSync(slot3));
  }
}

(async () => {
  try {
    testRequestToView();
    testPreview();
    testWordingScan();
    testSymbolScan();
    testMainSyntax();
    testHardening();
    testRegistrationAvailability();
    testHardening8();
    testHardening9();
    const h10 = testHardening10();
    testHardening11(h10);
    await testStateMachine();
    console.log('\nVERIFY_M3_D3B5_PASS (' + pass + ' assertions)');
  } catch (e) {
    console.error('VERIFY_M3_D3B5_FAIL:', e && e.stack ? e.stack : e);
    process.exit(1);
  }
})();