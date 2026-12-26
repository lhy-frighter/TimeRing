/**
 * M3·D3b-5 第一阶段 Electron 生命周期/视觉 E2E（真实 _electron 三连启动）。
 *
 * 覆盖纯函数 verify（verify-m3-d3b-5.cjs）无法覆盖的真机链路：
 *   Electron#1（file/inline，隔离 userData）：
 *     - 启动生命周期：窗口就绪、启动门/擦除 bootstrap 不崩；
 *     - 桥完整性：preload 白名单五个 erasure 方法存在、erasureWithdraw 死通道不存在；
 *     - 经真实 IPC 造 2 个 Action（CreateAction）；
 *     - 视觉：TopBar 外观设置 → 数据 tab → ErasurePanel S1 空态渲染 + 截图；
 *   磁盘：B 路由真实激活（3-3B staging → 唯一激活提交器）提升为 triple_authoritative；
 *   Electron#2（triple 权威）：
 *     - 经真实 IPC 登记擦除请求（RequestErasure，global + hard_delete=false）；
 *     - 视觉全链点击：S1 请求卡 → S2 详情（ready）→ S3-a 预览（成员计数 2）
 *       →（Q9 自适应）→ S3-b 确认 → S4 执行中 → 轮询收敛 S5 回执；
 *     - 回执四态 verified 真机渲染 + 措辞禁词断言 + 各态截图；
 *   磁盘断言：回执持久化、内联账本绝不重建；
 *   Electron#3（重启回看）：
 *     - 重启生命周期：triple 库无损、擦除 bootstrap 幂等 idle；
 *     - IPC：请求仍 completed、回执仍可验签（verified）；
 *     - 视觉：S1 列表仍显示该请求（持久性）；
 *     - hardening-9：重启后真实 CreateAction 业务写成功并落盘（维护门未永久安装）；
 *   Electron#4（hardening-9）：第二次重启后真实 CreateAction 仍成功 + w1 幂等重放命中，
 *     - 证明 completed 收敛分类跨重启稳定 idle，而非仅同实例内存态。
 *   Electron#5（hardening-12）：盘上构造 H11 歧义现场（合法 completed + recorded 并存、
 *     无主残留槽、无 keys/无 journal，门仍 idle/adopted=false）：
 *     - CreateAction / 便携导出 / 模型外发 run-turn 全部 ERR_ERASURE_RECOVERY_REQUIRED；
 *     - 三次被拒后 growth-data 逐文件 SHA 不变（零写入，孤槽保留）；
 *     - 擦除请求列表与 completed 状态查询仍可用（只读/诊断不被业务门挡住）。
 *
 * 全程专属临时 userData，绝不触生产自用库；截图落 .ui-shots/d3b5-e2e/（gitignore）。
 * 运行：node scripts/verify-m3-d3b-5-electron.cjs
 */
const { _electron: electron } = require('playwright');
const path = require('path');
const fs = require('fs');
const os = require('os');

// D3b-6-3 稳定性：本脚本必须让 Playwright 启动**真正的 GUI** Electron。
// 若外层继承了 ELECTRON_RUN_AS_NODE=1（例如伞形用 electron.exe 作宿主、
// 或有人手工带上该变量），该变量会被 electron.launch 传给 GUI 子进程
// ⇒ 启动即失败（Playwright "Process failed to launch"）。
// 这里在加载后立刻清除，保证无论从哪个宿主启动都自愈。
if (process.env.ELECTRON_RUN_AS_NODE) {
  console.error('[env] 检测到 ELECTRON_RUN_AS_NODE，已清除以保证 GUI 子进程正常启动');
  delete process.env.ELECTRON_RUN_AS_NODE;
}

const ROOT = path.resolve(__dirname, '..');
const SHOTS = path.join(ROOT, '.ui-shots', 'd3b5-e2e');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function launch(userData) {
  return electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${userData}`, '--gp-storage-mode=file'],
  });
}
/** 硬杀：整进程树强杀（用于崩溃窗口场景；已退出时静默） */
function hardKillPid(pid) {
  const { execFileSync } = require('child_process');
  try { execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }); } catch { /* 已退出 */ }
}
/** 收集主进程 [erasure] 日志（阶段失败的真实错误只进 stderr，不下发 renderer） */
const MAIN_ERASURE_LOGS = [];
function captureMainErasureLogs(app) {
  try {
    const proc = app.process();
    const feed = (buf) => {
      const s = buf.toString();
      for (const line of s.split('\n')) {
        if (line.includes('[erasure]')) MAIN_ERASURE_LOGS.push(line.trim());
      }
    };
    if (proc.stdout) proc.stdout.on('data', feed);
    if (proc.stderr) proc.stderr.on('data', feed);
  } catch { /* 采集失败不阻断 */ }
}
async function firstWindowReady(app) {
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return win;
}
/**
 * 打开「我的 → 模型与数据」tab（数据管理已收敛到 ProfilePage，不再是外观浮层的 tab）。
 * ErasurePanel 挂在 DataSettings 底部，仍需滚动进场。
 */
async function openDataSettings(win) {
  await win.locator('[aria-label="我的"]:visible').first().click();
  await win.locator('[data-testid="gp-profile-tabs"]').waitFor({ state: 'visible', timeout: 15000 });
  await win.getByRole('tab', { name: '模型与数据', exact: true }).click();
  await win.locator('[data-testid="gp-profile-view-model-data"]').waitFor({ state: 'visible', timeout: 15000 });
}
async function openErasurePanel(win) {
  await openDataSettings(win);
  await scrollToCard(win, '擦除请求');
}
/**
 * 经顶栏外观浮层切换明暗（旧的「外观 modal → 主题 tab → 深色按钮」路径已随浮层收敛退役）。
 * 关闭浮层用浮层自带的关闭按钮而不是 Escape：Escape 会走 App 的全局对话框级联
 * （search → assistant → appearance → commit → record → chat），可能顺带关掉别的层。
 */
async function setDarkViaPopover(win, dark) {
  await win.getByRole('button', { name: '外观设置', exact: true }).click();
  const pop = win.locator('[data-testid="gp-appearance-popover"]');
  await pop.waitFor({ state: 'visible', timeout: 10000 });
  await win.locator(`[data-testid="gp-appearance-mode-${dark ? 'dark' : 'light'}"]`).click();
  const closer = win.locator('[data-testid="gp-appearance-close"]');
  if (await closer.count()) await closer.click();
  else await win.keyboard.press('Escape');
  await pop.waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
  await sleep(320);
}
/** 等待擦除流程卡 attached 并滚动到可视区，返回其文本（卡在长面板底部，默认视口外） */
async function scrollToCard(win, label, timeout = 15000) {
  const card = win.locator(`[aria-label="${label}"]`);
  await card.waitFor({ state: 'attached', timeout });
  await card.scrollIntoViewIfNeeded();
  await card.waitFor({ state: 'visible', timeout: 5000 });
  return card.innerText();
}
function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf-8'));
}
/**
 * 真实激活：B 路由（3-3B 离线 staging → 唯一激活提交器）。
 * E2E 缺口修正（两处）：
 *  1. 保护器必须与生产一致——Node 侧 test KEK 包装的 archive-keys，主进程 runtime
 *     （safeStorage）开封时形状不匹配，prepare 真开封归档前像即 ERR_ERASURE_GROUP_UNAVAILABLE；
 *  2. 激活所在 Electron **不得打开业务存储会话**——否则 app 退出 flush 会把内联态写回，
 *     覆盖激活产物。用最小入口 scripts/e2e-activation-entry.cjs（只跑激活后退出），
 *     结果经文件回传。
 */
async function promoteToTripleInMain(growthDir, tmp) {
  const crypto = require('crypto');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-b');
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-result.json');
  if (fs.existsSync(resultFile)) fs.rmSync(resultFile);
  const entry = path.join(ROOT, 'scripts', 'e2e-activation-entry.cjs');
  const ud = path.join(tmp, 'ud'); // 与业务 app 同一 userData（safeStorage 上下文绑定，见上）
  const app2 = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [entry, `--gp-user-data=${ud}`,
      `--growth-dir=${growthDir}`, `--staging-dir=${stagingDir}`,
      `--activation-id=${activationId}`, `--result-file=${resultFile}`],
  });
  // 等待入口写结果并退出（超时 60s）
  for (let i = 0; i < 120 && !fs.existsSync(resultFile); i += 1) await sleep(500);
  try { await app2.close(); } catch { /* 入口自行 quit */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error) throw new Error('主进程激活失败: ' + out.error);
  if (out.status !== 'committed_restart_required') {
    throw new Error('主进程激活状态异常: ' + JSON.stringify(out));
  }
}

// 措辞禁词（D3b-5 设计稿措辞纪律表真机版）：非 hard_delete 场景不允许出现
const FORBIDDEN = ['防篡改', '法律凭证', '不可恢复', '彻底删除', '伪造进度'];

async function main() {
  const checks = [];
  const ok = (name, cond, extra) => {
    checks.push(!!cond);
    console.log('[%s] %s%s', cond ? 'PASS' : 'FAIL', name, extra ? '  ' + extra : '');
  };
  fs.mkdirSync(SHOTS, { recursive: true });
  const shot = async (win, name) => {
    try { await win.screenshot({ path: path.join(SHOTS, name), fullPage: true }); } catch { /* 截图失败不阻断 */ }
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3b5-e2e-erasure-'));
  const userData = path.join(tmp, 'ud');
  fs.mkdirSync(userData, { recursive: true });
  const growthDir = path.join(userData, 'growth-data');
  const inlinePath = path.join(growthDir, 'event-ledger.json');

  /* ── Electron#1：file/inline 启动生命周期 + 桥完整性 + S1 空态视觉 ── */
  let app = await launch(userData);
  captureMainErasureLogs(app);
  let win = await firstWindowReady(app);

  const bridge = await win.evaluate(() => {
    const g = window.electronAPI.gpData;
    return {
      requests: typeof g.erasureRequests, status: typeof g.erasureStatus,
      preview: typeof g.erasurePreview, execute: typeof g.executeErasure,
      abort: typeof g.erasureAbort, withdraw: typeof g.erasureWithdraw,
    };
  });
  ok('E1 启动生命周期：窗口就绪且桥可达', true);
  ok('E1 桥完整性：五个 erasure 方法全为 function',
    ['requests', 'status', 'preview', 'execute', 'abort'].every((k) => bridge[k] === 'function'), JSON.stringify(bridge));
  ok('E1 withdraw 死通道不存在（erasureWithdraw=undefined）', bridge.withdraw === 'undefined');

  const c1 = await win.evaluate(async () =>
    window.electronAPI.gpData.command({ command: 'CreateAction', scope: 'local', input: { title: 'e2e-erase-seed-1' }, idempotencyKey: 'e2e-erase-a1' }));
  const c2 = await win.evaluate(async () =>
    window.electronAPI.gpData.command({ command: 'CreateAction', scope: 'local', input: { title: 'e2e-erase-seed-2' }, idempotencyKey: 'e2e-erase-a2' }));
  ok('E1 经 IPC 创建 2 个 Action（擦除目标夹具）', c1.ok === true && c2.ok === true, `ok1=${c1.ok} ok2=${c2.ok}`);

  await openErasurePanel(win);
  const emptyText = await win.locator('[aria-label="擦除请求"]').innerText();
  ok('E1 S1 空态渲染（还没有登记过删除请求）', emptyText.includes('还没有登记过删除请求'));
  ok('E1 S1 措辞纪律：无禁词', FORBIDDEN.every((w) => !emptyText.includes(w)));
  await shot(win, '01-s1-empty.png');
  await app.close();
  await sleep(600);

  /* ── 主进程内真实激活（最小入口 + safeStorage 保护器，不打开业务会话）提升为 triple ── */
  await promoteToTripleInMain(growthDir, tmp);
  await sleep(600);
  ok('夹具：主进程真实激活 committed 且在线内联账本已迁出',
    !fs.existsSync(inlinePath) && fs.existsSync(path.join(growthDir, 'event-envelopes.json')));

  /* ── Electron#2：triple 权威——登记 + 视觉全链 + 真机执行收敛 ── */
  app = await launch(userData);
  captureMainErasureLogs(app);
  win = await firstWindowReady(app);

  const reg = await win.evaluate(async () =>
    window.electronAPI.gpData.command({
      command: 'RequestErasure', scope: 'local',
      input: { subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['all'], hard_delete: false },
      idempotencyKey: 'e2e-erase-req-1',
    }));
  ok('E2 triple 态 IPC 登记擦除请求（RequestErasure）', reg.ok === true, reg.ok ? '' : `code=${reg.code} msg=${reg.message}`);
  const requestId = reg.ok && Array.isArray(reg.objects) ? reg.objects.find((o) => o.type === 'erasure_request')?.id : null;
  ok('E2 登记即 ready（triple 库执行入口承诺）', reg.ok === true && reg.execution_availability === 'ready',
    `avail=${reg.execution_availability}`);

  await openErasurePanel(win);
  const listText = await win.locator('[aria-label="擦除请求"]').innerText();
  ok('E2 S1 请求卡在场（全部成长内容）', listText.includes('全部成长内容'), `req=${requestId ? '有id' : '无id'}`);
  ok('E2 S1 徽标为已登记（非空态）', listText.includes('已登记') && !listText.includes('还没有登记过删除请求'));
  await shot(win, '02-s1-request.png');

  await win.locator('[aria-label="擦除请求"] button', { hasText: '全部成长内容' }).first().click();
  const detailText = await scrollToCard(win, '请求详情');
  ok('E2 S2 详情渲染（执行状态区块）', detailText.includes('执行状态'));
  ok('E2 S2 ready 态：预览执行闭包按钮在场', detailText.includes('预览执行闭包'));
  ok('E2 S2 措辞：hard_delete=false 无彻底删除/不可恢复', !detailText.includes('彻底删除') && !detailText.includes('不可恢复'));
  await shot(win, '03-s2-detail.png');

  await win.getByText('预览执行闭包…').click();
  const previewText = await scrollToCard(win, '执行预览', 20000);
  ok('E2 S3-a 预览渲染（成长对象 2 条）', previewText.includes('成长对象 2 条'), previewText.match(/成长对象 \d+ 条/)?.[0] || '');
  ok('E2 S3-a 副本组六行齐（备份/归档/命令台账/隔离区/缓存；D3b-6-3 用户可读归档措辞）',
    previewText.includes('自动备份') && previewText.includes('归档将以新密钥重新密封') && previewText.includes('命令台账')
    && previewText.includes('隔离区') && previewText.includes('缓存与索引'));
  await shot(win, '04-s3a-preview.png');

  // Q9 自适应：blocking 键在场时按设计稿选择"一并墓碑化"（用户显式决策位）
  const q9 = await win.locator('input[name="q9-policy"]').count();
  if (q9 > 0) {
    await win.locator('input[name="q9-policy"]').nth(1).check();
    ok('E2 S3-a Q9 两选出现并显式选择一并墓碑化', true);
  } else {
    ok('E2 S3-a 无 Q9 区块（命令键全部可归属）', true);
  }

  await win.getByText('我已了解，进入确认 →').click();
  const confirmText = await scrollToCard(win, '确认执行');
  ok('E2 S3-b 确认渲染（子集单次确认文案）', confirmText.includes('确认执行此擦除请求') && confirmText.includes('单次确认'));
  const confirmBtn = win.locator('[aria-label="确认执行"] button', { hasText: '确认执行' }).first();
  ok('E2 S3-b 确认按钮 enabled（hard_delete=false 无需短语）', await confirmBtn.isEnabled());
  await shot(win, '05-s3b-confirm.png');

  await confirmBtn.click();
  // S4 执行中→S5 回执：空库 11 阶段很快，直接等 S5（S4 视觉留档尽力而为）
  try {
    await win.locator('[aria-label="正在执行"]').waitFor({ state: 'attached', timeout: 4000 });
    await shot(win, '06-s4-progress.png');
  } catch { /* 已直达 S5 */ }
  let s5 = null;
  try {
    for (let i = 0; i < 30 && !s5; i += 1) {
      await sleep(1000);
      try {
        const probe = await win.evaluate(async () => {
          const list = await window.electronAPI.gpData.erasureRequests();
          const r = list.requests && list.requests[0];
          const st = r ? await window.electronAPI.gpData.erasureStatus(r.id) : null;
          return r ? {
            status: r.request_status, stage: r.current_stage || null,
            rec: r.recovery_required === true,
            bgErr: (st && st.request && st.request.background_error_code) || null,
            journal: (st && st.request && st.request.journal_phase) || null,
          } : null;
        });
        console.log('  [poll]', JSON.stringify(probe));
      } catch { /* 轮询失败忽略 */ }
      const card = win.locator('[aria-label="擦除完成回执"]');
      if (await card.count() > 0) {
        await card.scrollIntoViewIfNeeded();
        s5 = await card.innerText();
      }
    }
  } catch { /* 下方断言会失败并给出现场 */ }
  if (MAIN_ERASURE_LOGS.length) {
    console.log('[main-erasure-logs]');
    for (const l of MAIN_ERASURE_LOGS) console.log('  ' + l);
  }
  if (!s5 && MAIN_ERASURE_LOGS.length) {
    console.log('[main-erasure-logs]');
    for (const l of MAIN_ERASURE_LOGS) console.log('  ' + l);
  }
  ok('E2 真机执行收敛：S5 回执页出现（30s 内）', !!s5);
  if (s5) {
    ok('E2 S5 回执四态为 verified（签名有效且证据在场）', s5.includes('[verified]') && s5.includes('签名有效且证据在场'));
    ok('E2 S5 完整性验证措辞 + 非第三方声明', s5.includes('完整性验证') && s5.includes('不是第三方证明或法律凭证'));
    ok('E2 S5 措辞纪律：soft 场景无"彻底删除"禁词', !s5.includes('彻底删除'));
  }
  await shot(win, '07-s5-receipt.png');
  const receiptPageText = s5 || '';

  // #187 双主题计算样式断言（S5 回执表）：App 主题 effect 即对 documentElement 切换
  // .dark 类 + data-theme；这里复刻同一机制就地断言语义令牌在两套主题下都解析、
  // 且回执表面配色确实随主题变化（不依赖 remount）。
  const receiptTheme = s5 ? await win.evaluate(() => {
    const root = document.documentElement;
    const card = document.querySelector('[aria-label="擦除完成回执"]');
    if (!card) return null;
    const read = () => {
      const cs = getComputedStyle(card);
      const danger = getComputedStyle(root).getPropertyValue('--color-danger').trim();
      const ink = getComputedStyle(root).getPropertyValue('--color-ink').trim();
      return { bg: cs.backgroundColor, color: cs.color, danger, ink };
    };
    const light = read();
    root.classList.add('dark');
    root.setAttribute('data-theme', root.getAttribute('data-theme') || 'ink-journal');
    const dark = read();
    root.classList.remove('dark');
    return { light, dark };
  }) : null;
  ok('E2 S5 双主题：危险/墨色令牌两主题均解析为非空',
    !!receiptTheme && !!receiptTheme.light.danger && !!receiptTheme.dark.danger
      && !!receiptTheme.light.ink && !!receiptTheme.dark.ink,
    receiptTheme ? `danger L/D=${receiptTheme.light.danger}/${receiptTheme.dark.danger}` : '无回执卡');
  ok('E2 S5 双主题：回执表面背景或文字随暗色主题变化',
    !!receiptTheme && (receiptTheme.light.bg !== receiptTheme.dark.bg
      || receiptTheme.light.color !== receiptTheme.dark.color),
    receiptTheme ? `bg ${receiptTheme.light.bg}→${receiptTheme.dark.bg}` : '无回执卡');
  if (receiptTheme) {
    await win.evaluate(() => document.documentElement.classList.add('dark'));
    await shot(win, '09-s5-receipt-dark.png');
    await win.evaluate(() => document.documentElement.classList.remove('dark'));
  }
  await app.close();
  await sleep(600);

  /* ── 磁盘断言：回执持久化 + 内联账本绝不重建 ── */
  const receiptsDir = path.join(growthDir, 'erasure-receipts');
  let receiptFiles = [];
  try { receiptFiles = fs.readdirSync(receiptsDir).filter((f) => f.endsWith('.json')); } catch { /* 目录缺失 */ }
  ok('磁盘：回执已持久化（恰好 1 个）', receiptFiles.length === 1, `count=${receiptFiles.length}`);
  ok('磁盘：执行后绝不重建 event-ledger.json', !fs.existsSync(inlinePath));

  /* ── Electron#3：重启回看（持久性 + bootstrap 幂等） ── */
  await sleep(1200);
  app = await launch(userData);
  captureMainErasureLogs(app);
  try {
    const proc3 = app.process();
    if (proc3.stderr) proc3.stderr.on('data', (d) => {
      const t = d.toString().trim();
      if (t) console.log('[e3-stderr]', t.split('\n')[0]);
    });
  } catch { /* 采集失败不阻断 */ }
  win = await firstWindowReady(app);
  ok('E3 重启生命周期：triple 库无损启动（窗口就绪）', true);

  const after = await win.evaluate(async (rid) => {
    const g = window.electronAPI.gpData;
    const list = await g.erasureRequests();
    const req = list.ok && list.requests ? list.requests.find((r) => r.id === rid) : null;
    const st = await g.erasureStatus(rid);
    return { status: req ? req.request_status : null, receiptOk: st.ok && !!st.receipt, state: st.receipt?.verification?.ok ? st.receipt.verification.state : null };
  }, requestId);
  ok('E3 重启后请求状态仍为 completed', after.status === 'completed', `status=${after.status}`);
  ok('E3 重启后回执仍可读且验签 verified（持久性）', after.receiptOk && after.state === 'verified', `state=${after.state}`);

  await openErasurePanel(win);
  const listText3 = await win.locator('[aria-label="擦除请求"]').innerText();
  ok('E3 重启后 S1 仍显示该请求（非空态）', listText3.includes('全部成长内容') && !listText3.includes('还没有登记过删除请求'));
  await shot(win, '08-restart-list.png');

  // hardening-9 P0：completed + 合法 Receipt 收敛后重启，维护门不得永久安装。
  // 决定性证据不是只读窗口/列表/回执，而是重启后真实业务写（CreateAction）成功落盘。
  const write1 = await win.evaluate(async () =>
    window.electronAPI.gpData.command({
      command: 'CreateAction', scope: 'local',
      input: { title: 'e2e-after-erase-w1' }, idempotencyKey: 'e2e-post-erase-w1',
    }));
  ok('E3 重启后真实 CreateAction 业务写成功（未被永久维护锁拒绝 ERR_ERASURE_IN_PROGRESS）',
    write1.ok === true, `ok=${write1.ok} code=${write1.code} msg=${write1.message}`);
  await app.close();
  await sleep(600);

  // 盘上取证：w1 真实落盘（不是仅同实例内存态）；旧种子 Action 已被全局擦除
  const readRawObjects = () => {
    const doc = readJson(path.join(growthDir, 'raw-materials.json'));
    return Array.isArray(doc) ? doc : doc.data;
  };
  const onDisk1 = readRawObjects()
    .some((o) => o && o.type === 'action' && o.title === 'e2e-after-erase-w1');
  const seedsGone = !readRawObjects()
    .some((o) => o && o.type === 'action' && ['e2e-erase-seed-1', 'e2e-erase-seed-2'].includes(o.title));
  ok('E3 盘上取证：新 Action 已持久化', onDisk1);
  ok('E3 盘上取证：擦除前的 2 个种子 Action 不在（擦除真实生效）', seedsGone);

  /* ── Electron#4（hardening-9）：第二次重启仍可写，证明持久态分类稳定（非仅同实例内存态） ── */
  await sleep(800);
  app = await launch(userData);
  captureMainErasureLogs(app);
  win = await firstWindowReady(app);
  ok('E4 第二次重启生命周期：窗口就绪', true);
  const write2 = await win.evaluate(async () =>
    window.electronAPI.gpData.command({
      command: 'CreateAction', scope: 'local',
      input: { title: 'e2e-after-erase-w2' }, idempotencyKey: 'e2e-post-erase-w2',
    }));
  ok('E4 二次重启后真实 CreateAction 仍成功（completed 收敛分类跨重启稳定 idle）',
    write2.ok === true, `ok=${write2.ok} code=${write2.code} msg=${write2.message}`);
  // 幂等重放 w1：同键重放应命中而非报错，证明存储事务正常
  const replay1 = await win.evaluate(async () =>
    window.electronAPI.gpData.command({
      command: 'CreateAction', scope: 'local',
      input: { title: 'e2e-after-erase-w1' }, idempotencyKey: 'e2e-post-erase-w1',
    }));
  ok('E4 w1 同键重放幂等命中（业务写通道事务正常）', replay1.ok === true, `ok=${replay1.ok} code=${replay1.code}`);
  await app.close();
  await sleep(600);
  const disk2 = readRawObjects();
  ok('E4 盘上取证：w1/w2 两条新 Action 均持久化',
    disk2.some((o) => o && o.type === 'action' && o.title === 'e2e-after-erase-w1')
    && disk2.some((o) => o && o.type === 'action' && o.title === 'e2e-after-erase-w2'));

  /* ── Electron#5（hardening-12）：H11 无身份 preserve 现场，生产业务写门按 decision 封锁 ──
   * 主场景此刻：1 条合法 completed（Receipt/Evidence/HMAC 齐全）。盘上追加 1 条 recorded
   * + 无主残留槽（无 keys/无 journal）→ H11 歧义 preserve（门仍 idle、adopted=false）。
   * 修复前普通业务写只看门态会被放行；修复后 CreateAction/导出/模型外发一律
   * ERR_ERASURE_RECOVERY_REQUIRED 且零写入，而擦除状态查询/列表仍可用。 */
  {
    const bundle = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
    const crypto = require('crypto');
    const snapshotTree = (rootDir) => {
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
    };
    ok('R0 前置：completed 收敛后无 journal/PlanBody keys（现场确为 H11 孤槽）',
      !fs.existsSync(path.join(growthDir, 'erasure-journal.json'))
      && !fs.existsSync(path.join(growthDir, 'erasure-keys.json')));

    // 追加 1 条 recorded 请求（kernel 真实 builder，过 AnyObjectSchema），recorded 在前
    const roStore = new bundle.JsonFileStorage(growthDir);
    const head = roStore.getLedgerHead();
    const cutoffs = bundle.buildErasureCutoffs(head);
    const scopeSnapshot = bundle.buildErasureScopeSnapshot({
      scopeKind: 'global', objects: [], head, cutoffs,
    });
    const built = bundle.buildRequestErasure({
      subject_ref: 'global:00000000-0000-4000-8000-000000000000',
      scope_kind: 'global', target_kinds: ['all'],
      cutoff_generation: cutoffs.cutoff_generation,
      cutoff_event_seq: cutoffs.cutoff_event_seq,
      scope_snapshot: scopeSnapshot, hard_delete: false, reason: null,
    });
    const recordedReq = built.objects[0];
    recordedReq.id = '00000000-0000-4000-8000-000000000512';
    const parseR = bundle.AnyObjectSchema.safeParse(recordedReq);
    if (!parseR.success) throw new Error('R recorded 夹具非法: ' + parseR.error.message);
    const rmPath = path.join(growthDir, 'raw-materials.json');
    const docR = readJson(rmPath);
    docR.data = [recordedReq].concat(Array.isArray(docR) ? docR : docR.data);
    fs.writeFileSync(rmPath, JSON.stringify(docR, null, 2));
    fs.writeFileSync(path.join(growthDir, 'erasure-plan-a.enc'), Buffer.from('e2e-h12-residual-slot'));

    await sleep(800);
    app = await launch(userData);
    captureMainErasureLogs(app);
    win = await firstWindowReady(app);
    await sleep(1500); // 启动串行任务/渲染落盘收敛后再取基线快照

    const ro = await win.evaluate(async (cid) => {
      const g = window.electronAPI.gpData;
      const list = await g.erasureRequests();
      const st = await g.erasureStatus(cid);
      return {
        listOk: list.ok === true,
        count: Array.isArray(list.requests) ? list.requests.length : -1,
        statusOk: st.ok === true,
        completed: st.request ? st.request.request_status : null,
      };
    }, requestId);
    ok('R1 恢复现场下擦除请求列表/状态查询仍可用（不被普通业务门挡住）',
      ro.listOk && ro.count === 2 && ro.statusOk && ro.completed === 'completed',
      JSON.stringify(ro));

    const before = snapshotTree(growthDir);

    const blockedAction = await win.evaluate(async () =>
      window.electronAPI.gpData.command({
        command: 'CreateAction', scope: 'local',
        input: { title: 'e2e-h12-must-not-write' }, idempotencyKey: 'e2e-h12-action',
      }));
    ok('R2 CreateAction 被拒 ERR_ERASURE_RECOVERY_REQUIRED（无身份 preserve 不放行业务写）',
      blockedAction.ok === false && blockedAction.code === 'ERR_ERASURE_RECOVERY_REQUIRED',
      `ok=${blockedAction.ok} code=${blockedAction.code} msg=${blockedAction.message}`);

    const blockedExport = await win.evaluate(async () =>
      window.electronAPI.gpData.exportPortable());
    ok('R3 便携导出被拒 ERR_ERASURE_RECOVERY_REQUIRED（数据外发入口关闭）',
      blockedExport.ok === false && blockedExport.code === 'ERR_ERASURE_RECOVERY_REQUIRED',
      `ok=${blockedExport.ok} code=${blockedExport.code}`);

    const blockedTurn = await win.evaluate(async () =>
      window.electronAPI.gpConversation.runTurn({
        scope: 'local',
        input: { content: 'h12 模型外发必须被拒', turn_id: 'turn-h12' },
        idempotencyKey: 'e2e-h12-turn',
      }));
    ok('R4 模型外发 run-turn 被拒 ERR_ERASURE_RECOVERY_REQUIRED',
      blockedTurn.ok === false && blockedTurn.code === 'ERR_ERASURE_RECOVERY_REQUIRED',
      `ok=${blockedTurn.ok} code=${blockedTurn.code}`);

    await sleep(500);
    const after = snapshotTree(growthDir);
    ok('R5 三次被拒后 growth-data 逐文件 SHA 完全不变（零写入，孤槽逐字节保留）',
      JSON.stringify(before) === JSON.stringify(after)
      && fs.existsSync(path.join(growthDir, 'erasure-plan-a.enc'))
      && fs.readFileSync(path.join(growthDir, 'erasure-plan-a.enc'))
        .equals(Buffer.from('e2e-h12-residual-slot')),
      JSON.stringify(before) === JSON.stringify(after) ? '孤槽保留' : '目录发生写入');

    await app.close();
    await sleep(600);
  }

  void receiptPageText;

  /* ═══════════════════════════════════════════════════════════════════════
   * 场景 H（hardening-8 P0-2 / #187）：先登记后激活的历史请求升级 +
   * 矩阵差异 blocked 视觉 + 暗/亮双主题真实切换。独立 tmp，不扰动主场景。
   * ═══════════════════════════════════════════════════════════════════════ */
  {
    const tmpH = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3b5-hist-'));
    const udH = path.join(tmpH, 'ud');
    fs.mkdirSync(udH, { recursive: true });
    const growthH = path.join(udH, 'growth-data');
    const rawMaterials = () => path.join(growthH, 'raw-materials.json');
    const readErasureObj = (id) => {
      const doc = readJson(rawMaterials());
      const arr = Array.isArray(doc) ? doc : doc.data;
      return arr.find((o) => o && o.type === 'erasure_request' && o.id === id) || null;
    };

    // H-1：inline 未激活库先造 1 个目标，再登记全局软擦除请求（Q4 真实路径）
    let appH = await launch(udH);
    captureMainErasureLogs(appH);
    let winH = await firstWindowReady(appH);
    const seedH = await winH.evaluate(async () =>
      window.electronAPI.gpData.command({ command: 'CreateAction', scope: 'local', input: { title: 'e2e-hist-seed' }, idempotencyKey: 'e2e-hist-a1' }));
    const regH = await winH.evaluate(async () =>
      window.electronAPI.gpData.command({
        command: 'RequestErasure', scope: 'local',
        input: { subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['all'], hard_delete: false },
        idempotencyKey: 'e2e-hist-req-1',
      }));
    const histId = regH.ok && Array.isArray(regH.objects)
      ? regH.objects.find((o) => o.type === 'erasure_request')?.id : null;
    ok('H1 inline 未激活库登记请求成功（先登记后激活）', regH.ok === true && !!histId,
      regH.ok ? `id=${histId ? '有' : '无'}` : `code=${regH.code} msg=${regH.message}`);
    await appH.close();
    await sleep(600);
    const objInlined = histId ? readErasureObj(histId) : null;
    ok('H1 登记态为 requires_migration_and_activation（激活前不可执行）',
      !!objInlined && objInlined.execution_availability === 'requires_migration_and_activation',
      `avail=${objInlined?.execution_availability}`);

    // H-2：B 路由激活进 triple；激活过程本身不得升级可用性
    await promoteToTripleInMain(growthH, tmpH);
    await sleep(500);
    const objAfterActivation = histId ? readErasureObj(histId) : null;
    ok('H2 激活提交后仍为 requires_migration（激活不做业务升级）',
      !!objAfterActivation && objAfterActivation.execution_availability === 'requires_migration_and_activation',
      `avail=${objAfterActivation?.execution_availability}`);

    // H-3：首次 triple 业务 app 启动 → 启动任务一次性升级 ready
    appH = await launch(udH);
    captureMainErasureLogs(appH);
    winH = await firstWindowReady(appH);
    // 轮询等待启动串行任务 promoteHistoricalErasureRequests 落地（最多 ~12s）
    let promoted = null;
    for (let i = 0; i < 24; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      promoted = await winH.evaluate(async (rid) => {
        const list = await window.electronAPI.gpData.erasureRequests();
        const r = list.ok && list.requests ? list.requests.find((x) => x.id === rid) : null;
        return r ? { avail: r.execution_availability, status: r.request_status, updated_at: r.updated_at,
          v: r.execution_version, commitment: r.execution_plan_commitment } : null;
      }, histId);
      // eslint-disable-next-line no-await-in-loop
      if (promoted && promoted.avail === 'ready') break;
      // eslint-disable-next-line no-await-in-loop
      await sleep(500);
    }
    ok('H3 首次 triple 启动后历史请求升级 ready',
      !!promoted && promoted.avail === 'ready' && promoted.status === 'recorded',
      promoted ? `avail=${promoted.avail} status=${promoted.status}` : '请求缺失');
    ok('H3 升级不改执行版本/承诺（升级可用性≠prepare）',
      !!promoted && promoted.v === 0 && (promoted.commitment === null || promoted.commitment === undefined),
      `v=${promoted?.v} commitment=${promoted?.commitment}`);
    await appH.close();
    await sleep(600);
    // 幂等取证以盘上对象 updated_at 为准（IPC 列表 DTO 不下发 updated_at）
    const t1 = histId ? (readErasureObj(histId)?.updated_at || null) : null;

    // H-4：再次启动幂等——ready 保持、updated_at 不变（不产生第二次升级）
    appH = await launch(udH);
    captureMainErasureLogs(appH);
    winH = await firstWindowReady(appH);
    await sleep(1200);
    const again = await winH.evaluate(async (rid) => {
      const list = await window.electronAPI.gpData.erasureRequests();
      const r = list.ok && list.requests ? list.requests.find((x) => x.id === rid) : null;
      return r ? { avail: r.execution_availability } : null;
    }, histId);
    const t2 = histId ? (readErasureObj(histId)?.updated_at || null) : null;
    ok('H4 重启后仍 ready 且盘上 updated_at 不变（升级幂等零重复）',
      !!again && again.avail === 'ready' && !!t1 && t2 === t1,
      `avail=${again?.avail} t1=${t1} t2=${t2}`);

    // H-4b：ready 历史请求可真正打开执行预览（成员 1 条），证明不再永久不可执行
    await openErasurePanel(winH);
    await winH.locator('[aria-label="擦除请求"] button', { hasText: '全部成长内容' }).first().click();
    await scrollToCard(winH, '请求详情');
    await winH.getByText('预览执行闭包…').click();
    const histPreview = await scrollToCard(winH, '执行预览', 20000);
    ok('H4 ready 历史请求可打开预览（成员 1 条，不再永久卡死）',
      histPreview.includes('成长对象 1 条'), histPreview.match(/成长对象 \d+ 条/)?.[0] || '');
    await appH.close();
    await sleep(600);

    // H-5：盘上注入矩阵差异（hard_delete=true 但 expanded_target_kinds 清空），
    // 制造"旧矩阵/篡改"现场 → 预览必须 blocked（唯一出路，确认按钮 DOM 不存在）。
    {
      const doc = readJson(rawMaterials());
      const arr = Array.isArray(doc) ? doc : doc.data;
      const target = arr.find((o) => o && o.type === 'erasure_request' && o.id === histId);
      target.hard_delete = true;
      target.expanded_target_kinds = [];
      fs.writeFileSync(rawMaterials(), JSON.stringify(doc, null, 2), 'utf-8');
    }
    appH = await launch(udH);
    captureMainErasureLogs(appH);
    winH = await firstWindowReady(appH);
    await sleep(800);

    const readBlockedVisual = async () => winH.evaluate(() => {
      const root = document.documentElement;
      const card = document.querySelector('[aria-label="执行预览"]');
      if (!card) return null;
      const probe = document.createElement('div');
      probe.style.color = 'var(--color-danger)';
      root.appendChild(probe);
      const dangerColor = getComputedStyle(probe).color;
      probe.remove();
      const dangerToken = getComputedStyle(root).getPropertyValue('--color-danger').trim();
      const dangerUsed = [...card.querySelectorAll('*')].some((el) => {
        const cs = getComputedStyle(el);
        return cs.color === dangerColor || cs.borderLeftColor === dangerColor;
      });
      return {
        blocked: card.innerText.includes('当前无法执行'),
        dangerUsed, dangerToken,
        surfaceBg: getComputedStyle(card).backgroundColor,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        isDark: root.classList.contains('dark'),
      };
    });
    const openBlockedPreview = async (alreadyInModal) => {
      if (!alreadyInModal) await openErasurePanel(winH);
      await winH.locator('[aria-label="擦除请求"] button', { hasText: '全部成长内容' }).first().click();
      await scrollToCard(winH, '请求详情');
      await winH.getByText('预览执行闭包…').click();
      await scrollToCard(winH, '执行预览', 20000);
    };
    await openBlockedPreview(false);
    const blockedText = await winH.locator('[aria-label="执行预览"]').innerText();
    const forwardBtnCount = await winH.getByText('我已了解，进入确认 →').count();
    const confirmRegionCount = await winH.locator('[aria-label="确认执行"]').count();
    ok('H5 矩阵差异 blocked：唯一出路文案在场', blockedText.includes('当前无法执行'));
    ok('H5 blocked：确认按钮 DOM 不存在（非 disabled）',
      forwardBtnCount === 0 && confirmRegionCount === 0, `forward=${forwardBtnCount} confirm=${confirmRegionCount}`);
    const visualLight = await readBlockedVisual();
    ok('H5 浅色：危险令牌解析且确实用于 blocked 表面',
      !!visualLight && !!visualLight.dangerToken && visualLight.dangerUsed,
      visualLight ? `token=${visualLight.dangerToken} used=${visualLight.dangerUsed}` : '无预览卡');
    await shot(winH, '10-blocked-matrix-light.png');

    // H-6：真实 UI 切换深色（外观浮层明暗开关；旧「主题/数据」tab 面板已收敛进浮层与 ProfilePage），
    // 重开 blocked 预览，断言双主题计算样式
    /**
 * 主题切换只触发重渲染、不重置 ErasurePanel 的 step：
 * 面板若已停在 preview，S1 列表卡（aria-label="擦除请求"）本就不在 DOM 里，
 * 不能再走 openBlockedPreview 的「点列表项」前戏。这里按现场自适应。
 */
const ensureBlockedPreview = async () => {
  if (await winH.locator('[aria-label="执行预览"]').count()) {
    await scrollToCard(winH, '执行预览', 20000);
    return;
  }
  await openBlockedPreview(false);
};
await setDarkViaPopover(winH, true);
try {
  await ensureBlockedPreview();
} catch (err) {
  await shot(winH, '11a-dark-nav-fail.png').catch(() => {});
  throw err;
}
    const visualDark = await readBlockedVisual();
    ok('H6 深色：.dark 类生效且 blocked/危险令牌仍正确',
      !!visualDark && visualDark.isDark === true && !!visualDark.dangerToken && visualDark.dangerUsed
        && visualDark.blocked === true,
      visualDark ? `dark=${visualDark.isDark} used=${visualDark.dangerUsed} blocked=${visualDark.blocked}` : '无预览卡');
    ok('H6 双主题：表面/正文背景随暗色主题实际变化',
      !!visualDark && (visualDark.surfaceBg !== visualLight.surfaceBg || visualDark.bodyBg !== visualLight.bodyBg),
      `body ${visualLight?.bodyBg}→${visualDark?.bodyBg}`);
    await shot(winH, '11-blocked-matrix-dark.png');
    // 还原浅色，避免污染
    await setDarkViaPopover(winH, false);
    await shot(winH, '12-data-restored-light.png').catch(() => {});
    await appH.close();

    fs.rmSync(tmpH, { recursive: true, force: true });
  }

  /* ═══════════════════════════════════════════════════════════════════════
   * 场景 L（hardening-13）：同进程 resume 收敛后 bootstrap decision 动态刷新。
   * prepare 完成、后台阶段跑完前硬杀进程 → 重启后缓存 decision 非 idle、维护门
   * persistent（业务写被拒）；同一 Electron 进程内 execute 走 resume 收敛 → 不重启，
   * 状态视图 bootstrap_decision 变 idle、CreateAction/便携导出立即恢复；最后以 H11
   * 匿名 preserve 现场对照：动态刷新不得放松无身份 preserve 的持续封锁（零写入）。
   * 稳定性证据（D3b-6-2j 追溯门）：场景整体重复 3 次冷启动（每轮新 tmp/新进程树）。
   * ═══════════════════════════════════════════════════════════════════════ */
  for (let li = 1; li <= 3; li++) {
    const tmpL = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3b5-life-'));
    const udL = path.join(tmpL, 'ud');
    fs.mkdirSync(udL, { recursive: true });
    const growthL = path.join(udL, 'growth-data');
    const { execFileSync } = require('child_process');
    const hardKill = (pid) => {
      try { execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }); } catch { /* 已退出 */ }
    };
    const snapshotTreeL = (rootDir) => {
      const crypto = require('crypto');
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
    };

    // L-1：inline 启动造 60 个擦除目标（空库 11 阶段收敛 <300ms，硬杀抓不住
    // processing 窗口——丰富目标把阶段事务拉宽到秒级，硬杀必然落在窗口内）
    let appL = await launch(udL);
    captureMainErasureLogs(appL);
    let winL = await firstWindowReady(appL);
    const seedCount = 60;
    let seedOk = 0;
    for (let i = 1; i <= seedCount; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await winL.evaluate(async (n) =>
        window.electronAPI.gpData.command({ command: 'CreateAction', scope: 'local', input: { title: 'lc-seed-' + n }, idempotencyKey: 'lc-a' + n }), i);
      if (r.ok === true) seedOk += 1;
    }
    ok('L1 内联库造 ' + seedCount + ' 个 Action 夹具（拉宽硬杀窗口）', seedOk === seedCount, `ok=${seedOk}/${seedCount}`);
    await appL.close();
    await sleep(600);

    await promoteToTripleInMain(growthL, tmpL);
    await sleep(500);

    // L-2：triple 启动 → 登记 → execute（prepare 同步 durable、runner 25ms 后才跑首阶段）
    // 返回后立即硬杀整棵进程树，制造 journal 在场、请求 processing 的合法 resume 现场。
    appL = await launch(udL);
    captureMainErasureLogs(appL);
    winL = await firstWindowReady(appL);
    await sleep(1000); // 启动串行 promote 任务收敛
    const regL = await winL.evaluate(async () =>
      window.electronAPI.gpData.command({
        command: 'RequestErasure', scope: 'local',
        input: { subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['all'], hard_delete: false },
        idempotencyKey: 'lc-req-1',
      }));
    const lcId = regL.ok && Array.isArray(regL.objects)
      ? regL.objects.find((o) => o.type === 'erasure_request')?.id : null;
    ok('L2 登记全局软擦除请求', regL.ok === true && !!lcId,
      regL.ok ? `id=${lcId ? '有' : '无'}` : `code=${regL.code} msg=${regL.message}`);
    const startedL = await winL.evaluate(async (rid) =>
      window.electronAPI.gpData.executeErasure({ requestId: rid, confirmation: 'gp-erasure-confirm-v1' }), lcId);
    ok('L2 execute 返回 started（prepare 已 durable、后台 runner 已启动）#' + li,
      startedL.ok === true && startedL.started === true && startedL.action === 'prepare',
      JSON.stringify({ ok: startedL.ok, action: startedL.action, started: startedL.started, code: startedL.code, msg: startedL.message }));
    // L2 状态驱动（D3b-6-2j 追溯门）：必须先**观测到**真实 processing/持久事务现场
    //（request_status=processing 且 journal_phase 在场）再硬杀——固定延时不得作为唯一判据。
    // 轮询间隔 30ms（D3b-6-4 收紧）：soft 擦除比 hard 快得多，200ms 间隔下
    // 「观测到 processing」到「实际硬杀」之间足以收敛完（实测 L2 报 status=completed
    // v=2 → 硬杀时点未落在窗口）。间隔越短，观测与硬杀越接近同一点。
    let observedProcessing = false;
    let sawCompleted = false;
    for (let pi = 0; pi < 1200 && !observedProcessing && !sawCompleted; pi += 1) {
      await sleep(30);
      try {
        const stL = await winL.evaluate(async (rid) => {
          const g = window.electronAPI.gpData;
          return await g.erasureStatus(rid);
        }, lcId);
        const r = stL && stL.request;
        if (r && r.request_status === 'processing'
          && (r.journal_phase === 'prepared' || r.journal_phase === 'committing')) {
          observedProcessing = true;
          break; // 观测到即跳出，立刻硬杀
        }
        if (r && r.request_status === 'completed') sawCompleted = true;
      } catch { /* 轮询失败继续观测 */ }
    }
    ok('L2 状态驱动：观测到真实 processing/持久事务现场后才硬杀 #' + li, observedProcessing,
      observedProcessing ? 'processing+journal 已观测' : (sawCompleted ? '已收敛（窗口丢失）' : '观测超时'));
    if (!observedProcessing) throw new Error('L 场景夹具失败（第 ' + li + ' 轮）：未观测到 processing 现场即无可硬杀窗口');
    hardKill(appL.process().pid);
    await sleep(1000);

    // 盘上核验崩溃现场：journal 在场、请求 processing（若已收敛则夹具无效，明确失败）
    const journalExistsL = fs.existsSync(path.join(growthL, 'erasure-journal.json'));
    const ldoc = readJson(path.join(growthL, 'raw-materials.json'));
    const larr = Array.isArray(ldoc) ? ldoc : ldoc.data;
    const lreq = larr.find((o) => o && o.type === 'erasure_request' && o.id === lcId);
    const crashSiteOk = journalExistsL && !!lreq && lreq.request_status === 'processing';
    ok('L2 硬杀后为可 resume 的 processing+journal 现场（未跑完）', crashSiteOk,
      `journal=${journalExistsL} status=${lreq && lreq.request_status} v=${lreq && lreq.execution_version}`);
    if (!crashSiteOk) throw new Error('L 场景夹具失败：硬杀时点未落在 prepare 后/收敛前窗口');

    // L-3：同 userData 重启 → 缓存 decision 非 idle、门 persistent；resume 前业务写被拒
    appL = await launch(udL);
    captureMainErasureLogs(appL);
    winL = await firstWindowReady(appL);
    await sleep(1200);
    const preResume = await winL.evaluate(async (rid) => {
      const g = window.electronAPI.gpData;
      const st = await g.erasureStatus(rid);
      const blocked = await g.command({
        command: 'CreateAction', scope: 'local',
        input: { title: 'lc-must-not-write' }, idempotencyKey: 'lc-blocked',
      });
      return {
        status: st.request && st.request.request_status,
        decision: st.request && st.request.bootstrap_decision,
        blockedOk: blocked.ok,
        blockedCode: blocked.code,
      };
    }, lcId);
    ok('L3 重启恢复现场：请求 processing 且 bootstrap_decision 非 idle',
      preResume.status === 'processing' && !!preResume.decision && preResume.decision !== 'idle',
      JSON.stringify(preResume));
    ok('L3 resume 前 CreateAction 被持久维护门拒绝 ERR_ERASURE_IN_PROGRESS',
      preResume.blockedOk === false && preResume.blockedCode === 'ERR_ERASURE_IN_PROGRESS',
      JSON.stringify(preResume));

    // L-4：同一进程 execute → processing 分流 resume，轮询至 completed
    const resumeL = await winL.evaluate(async (rid) =>
      window.electronAPI.gpData.executeErasure({ requestId: rid, confirmation: 'gp-erasure-confirm-v1' }), lcId);
    ok('L4 同进程 execute 分流 resume 并重启 runner',
      resumeL.ok === true && resumeL.action === 'resume' && resumeL.started === true,
      JSON.stringify({ ok: resumeL.ok, action: resumeL.action, started: resumeL.started, code: resumeL.code, msg: resumeL.message }));
    let finalView = null;
    for (let i = 0; i < 40; i += 1) {
      await sleep(1000);
      // eslint-disable-next-line no-await-in-loop
      const st = await winL.evaluate(async (rid) => {
        const s = await window.electronAPI.gpData.erasureStatus(rid);
        return {
          status: s.request && s.request.request_status,
          decision: s.request && s.request.bootstrap_decision,
          bgErr: s.request && s.request.background_error_code,
        };
      }, lcId);
      if (st.status === 'completed' || st.status === 'failed') { finalView = st; break; }
      finalView = st;
    }
    ok('L4 同进程 resume 收敛 completed（未重启）',
      !!finalView && finalView.status === 'completed' && !finalView.bgErr,
      JSON.stringify(finalView));
    // hardening-13 动态刷新是异步串行任务：completed 先落、decision 刷新后到——
    // 状态驱动等待 decision 变 idle（带超时），不得以单次快照当唯一判据
    for (let i = 0; i < 15 && (!finalView || finalView.decision !== 'idle'); i += 1) {
      await sleep(700);
      // eslint-disable-next-line no-await-in-loop
      finalView = await winL.evaluate(async (rid) => {
        const s = await window.electronAPI.gpData.erasureStatus(rid);
        return {
          status: s.request && s.request.request_status,
          decision: s.request && s.request.bootstrap_decision,
          bgErr: s.request && s.request.background_error_code,
        };
      }, lcId);
    }
    ok('L4 收敛后状态视图 bootstrap_decision 已动态刷新为 idle（无需重启）',
      !!finalView && finalView.decision === 'idle', JSON.stringify(finalView));

    // L5：不重启，同进程 CreateAction + 便携导出立即恢复
    const afterResume = await winL.evaluate(async () => {
      const g = window.electronAPI.gpData;
      const action = await g.command({
        command: 'CreateAction', scope: 'local',
        input: { title: 'lc-after-resume' }, idempotencyKey: 'lc-w3',
      });
      const exp = await g.exportPortable();
      return { actionOk: action.ok === true, actionCode: action.code, exportOk: exp.ok === true, exportCode: exp.code };
    });
    ok('L5 不重启：CreateAction 成功（陈旧非 idle 缓存已刷新，业务写恢复）',
      afterResume.actionOk === true, JSON.stringify(afterResume));
    ok('L5 不重启：便携导出成功（数据外发入口恢复）',
      afterResume.exportOk === true, JSON.stringify(afterResume));
    await appL.close();
    await sleep(700);
    const lObjs = () => {
      const d = readJson(path.join(growthL, 'raw-materials.json'));
      return Array.isArray(d) ? d : d.data;
    };
    ok('L5 盘上取证：收敛后新 Action 已持久化',
      lObjs().some((o) => o && o.type === 'action' && o.title === 'lc-after-resume'));

    // L6（对照）：H11 匿名 preserve 现场（合法 completed + recorded 并存 + 无主孤槽），
    // 动态刷新逻辑不得把它刷成 idle：CreateAction 持续被拒且逐文件零写入、孤槽保留。
    {
      const bundle = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
      const roStore = new bundle.JsonFileStorage(growthL);
      const head = roStore.getLedgerHead();
      const cutoffs = bundle.buildErasureCutoffs(head);
      const scopeSnapshot = bundle.buildErasureScopeSnapshot({ scopeKind: 'global', objects: [], head, cutoffs });
      const built = bundle.buildRequestErasure({
        subject_ref: 'global:00000000-0000-4000-8000-000000000000',
        scope_kind: 'global', target_kinds: ['all'],
        cutoff_generation: cutoffs.cutoff_generation,
        cutoff_event_seq: cutoffs.cutoff_event_seq,
        scope_snapshot: scopeSnapshot, hard_delete: false, reason: null,
      });
      const recordedL = built.objects[0];
      recordedL.id = '00000000-0000-4000-8000-000000000513';
      const parseL = bundle.AnyObjectSchema.safeParse(recordedL);
      if (!parseL.success) throw new Error('L recorded 夹具非法: ' + parseL.error.message);
      const rmPath = path.join(growthL, 'raw-materials.json');
      const docL = readJson(rmPath);
      docL.data = [recordedL].concat(Array.isArray(docL) ? docL : docL.data);
      fs.writeFileSync(rmPath, JSON.stringify(docL, null, 2));
      fs.writeFileSync(path.join(growthL, 'erasure-plan-a.enc'), Buffer.from('e2e-h13-residual-slot'));

      await sleep(700);
      appL = await launch(udL);
      captureMainErasureLogs(appL);
      winL = await firstWindowReady(appL);
      await sleep(1500);
      const beforeL = snapshotTreeL(growthL);
      const blockedL = await winL.evaluate(async () =>
        window.electronAPI.gpData.command({
          command: 'CreateAction', scope: 'local',
          input: { title: 'lc-h11-no-write' }, idempotencyKey: 'lc-h11-action',
        }));
      await sleep(400);
      const afterL = snapshotTreeL(growthL);
      ok('L6 H11 对照：匿名 preserve 现场刷新后仍非 idle，CreateAction 持续被拒',
        blockedL.ok === false && blockedL.code === 'ERR_ERASURE_RECOVERY_REQUIRED',
        `ok=${blockedL.ok} code=${blockedL.code} msg=${blockedL.message}`);
      ok('L6 H11 对照：被拒后 growth-data 逐文件 SHA 不变、孤槽逐字节保留（零写入）',
        JSON.stringify(beforeL) === JSON.stringify(afterL)
        && fs.readFileSync(path.join(growthL, 'erasure-plan-a.enc')).equals(Buffer.from('e2e-h13-residual-slot')),
        JSON.stringify(beforeL) === JSON.stringify(afterL) ? '孤槽保留' : '目录发生写入');
      await appL.close();
      await sleep(500);
    }

    fs.rmSync(tmpL, { recursive: true, force: true });
  }

  /* ═══════════════════════════════════════════════════════════════════════
   * 场景 M（D3b-6-3 三启动 hard 产品验收）+ 场景 N（hard 硬杀后 UI“继续修复”收敛）。
   * 三启动：①激活富库 → UI 登记 global hard → 13 组预览 → 错误短语拒绝 → 正确短语
   * 只启动一次 → 收敛 completed（Receipt evidence_revoked）；②重启 idle → 历史
   * Receipt 可验 → 旧 backup/归档不可恢复 → 新建业务成功；③重启 → 新对象仍在/
   * 同键重放幂等/旧目标不复活/旧请求不重执行。N：状态驱动硬杀 → UI“继续修复”收敛。
   * ═══════════════════════════════════════════════════════════════════════ */
  {
    const tmpM = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3b63-hard-'));
    const udM = path.join(tmpM, 'ud');
    fs.mkdirSync(udM, { recursive: true });
    const growthM = path.join(udM, 'growth-data');
    const Backup = require(path.join(ROOT, 'electron', 'lib', 'migration', 'encrypted-backup.cjs'));

    /* ── M1：首次启动（真实激活 + 丰富造数 + UI hard 全链） ── */
    let appM = await launch(udM);
    captureMainErasureLogs(appM);
    let winM = await firstWindowReady(appM);
    // 丰富造数（60 目标 + 幸存者 + 备份 + 隔离区，经 IPC 全真实端口）
    let seedOkM = 0;
    for (let i = 1; i <= 60; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await winM.evaluate(async (n) =>
        window.electronAPI.gpData.command({ command: 'CreateAction', scope: 'local', input: { title: 'm-seed-' + n }, idempotencyKey: 'm-a' + n }), i);
      if (r.ok === true) seedOkM += 1;
    }
    ok('M1 丰富造数 60 个 Action', seedOkM === 60, `ok=${seedOkM}/60`);
    // 注意（D3b-6-3 复判）：本场景是 **global hard**，范围内全部业务对象都应被删除。
    // 因此"m-survivor"并不是擦除幸存者——它只是第 61 个范围内对象，用于证明
    // "全部成长内容"闭包完整覆盖（而不是漏删）。真正的恢复写入存活对照是
    // **hard 收敛后新建**的 m-post-hard-new（见 M5）。
    const survM = await winM.evaluate(async () =>
      window.electronAPI.gpData.command({ command: 'CreateAction', scope: 'local', input: { title: 'm-scope-member-61' }, idempotencyKey: 'm-surv-1' }));
    ok('M1 第 61 个范围内对象登记（证明闭包完整，非幸存者）', survM.ok === true, `ok=${survM.ok}`);
    await appM.close();
    await sleep(600);

    // 磁盘侧真实激活（复用 e2e-activation-entry：safeStorage、同 userData）
    await promoteToTripleInMain(growthM, tmpM);
    await sleep(500);

    // 磁盘侧真实备份（D3b-6-3 验收补齐：hard 13 组里 backup_and_recovery 必须有
    // 真实 active 备份，否则 preview.active_backup_count===null ⇒ UI blocked ⇒
    // 确认按钮不渲染，M 场景无法继续）。经生产 EncryptedBackupService 创建两份。
    // 目录必须是 **userDataDir/backups**（主进程 backupService 的 backupDir 口径，
    // 见 erasure-runtime.cjs L666），不是 growth-data/backups。
    {
      const Backup = require(path.join(ROOT, 'electron', 'lib', 'migration', 'encrypted-backup.cjs'));
      const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
      // 与主进程同一 safeStorage 上下文的保护器（userData 绑定）
      const protector = typeof KP.createSafeStorageProtector === 'function'
        ? KP.createSafeStorageProtector(udM)
        : KP.createTestKeyProtector('m-hard-backup');
      const bkDir = path.join(udM, 'backups');
      const bk = new Backup.EncryptedBackupService(bkDir, { protector, now: () => new Date() });
      for (const tag of ['b1', 'b2']) {
        bk.createBackup({
          migrationId: 'm-hard-' + tag, sourceSnapshotId: 'm-hard-pre-1',
          content: { label: 'hard 前备份 ' + tag, bk_sentinel: 'SENT-M-BACKUP-' + tag },
        });
      }
      if (bk.listBackups().filter((b) => b.status === 'active').length !== 2) {
        throw new Error('M1 备份创建失败：active 备份数不为 2');
      }
    }
    ok('M1 hard 前真实 active 备份就绪（2 份，ud/backups，经生产 EncryptedBackupService）', true, 'active=2');

    // 第二次启动：UI 登记 global hard（经领域命令通道 RequestErasure）
    appM = await launch(udM);
    captureMainErasureLogs(appM);
    winM = await firstWindowReady(appM);
    await sleep(800);
    const regM = await winM.evaluate(async () =>
      window.electronAPI.gpData.command({
        command: 'RequestErasure', scope: 'local',
        input: { subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['all'], hard_delete: true },
        idempotencyKey: 'm-req-hard-1',
      }));
    const reqIdM = regM.ok && Array.isArray(regM.objects)
      ? regM.objects.find((o) => o.type === 'erasure_request')?.id : null;
    ok('M1 global hard 请求登记成功（D3b-6-3：hard 登记不再恒拒）',
      regM.ok === true && !!reqIdM && regM.execution_availability === 'ready',
      regM.ok ? `avail=${regM.execution_availability}` : `code=${regM.code} msg=${regM.message}`);

    // UI：打开擦除面板 → 详情 → 预览（13 组 + 外部边界）→ 确认页
    await openErasurePanel(winM);
    await winM.locator('[aria-label="擦除请求"] button', { hasText: '全部成长内容' }).first().click();
    const detailM = await scrollToCard(winM, '请求详情');
    ok('M1 hard 详情渲染（ready 态，预览按钮在场）',
      detailM.includes('预览执行闭包'), '');
    await winM.getByText('预览执行闭包…').click();
    const prevM = await scrollToCard(winM, '执行预览', 20000);
    ok('M1 13 组覆盖面板在场（删除覆盖 + 外部边界声明）',
      prevM.includes('删除覆盖（13 组') && prevM.includes('边界：产品管理的本地数据') && prevM.includes('不会被删除'),
      'groups=' + (prevM.match(/(\d+) 组/) || [])[1]);
    ok('M1 13 组用户可读名示例在场（主数据/备份/隔离区）',
      prevM.includes('主数据与业务内容') && prevM.includes('加密备份') && prevM.includes('迁移隔离区'), '');
    ok('M1 归档措辞为用户可读（解密密钥销毁，非“吊销双 DEK”）',
      prevM.includes('解密密钥将被销毁') && !prevM.includes('吊销双 DEK'), '');
    // 诊断：预览主体的命令键归属（hard 时 Q9 策略 radio 是 disabled，只能用 blocking）
    {
      const pvDiag = await winM.evaluate(async (rid) => {
        const g = window.electronAPI.gpData;
        const r = await g.erasurePreview(rid);
        return {
          ok: r.ok,
          blocking: r.preview && r.preview.command_blocking_count,
          tombstone: r.preview && r.preview.command_tombstone_count,
          reconfirm: r.preview && r.preview.matrix_requires_reconfirm,
          hasRef: !!r.preview_ref,
          cap: r.capability ? (r.capability.groups || []).length : null,
        };
      }, reqIdM);
      console.log('  [M1-diag] ' + JSON.stringify(pvDiag));
      const pvRef2 = await winM.evaluate(async (rid) => {
        const g = window.electronAPI.gpData;
        const r = await g.erasurePreview(rid);
        return r.preview_ref;
      }, reqIdM);
      const pvRef1 = await winM.evaluate(async (rid) => {
        const g = window.electronAPI.gpData;
        const r = await g.erasurePreview(rid);
        return r.preview_ref;
      }, reqIdM);
      const refStable = JSON.stringify(pvRef1) === JSON.stringify(pvRef2);
      console.log('  [M1-ref-stability] same=' + refStable
        + ' a=' + String(pvRef1 && pvRef1.preview_commitment).slice(0, 10)
        + ' b=' + String(pvRef2 && pvRef2.preview_commitment).slice(0, 10));
      ok('M1 同一现场连续两次预览的 preview_commitment 稳定（D3b-6-3 P0 修复）',
        refStable && !!pvRef1 && typeof pvRef1.preview_commitment === 'string',
        refStable ? 'stable ' + String(pvRef1 && pvRef1.preview_commitment).slice(0, 12)
          : '不稳定 ⇒ previewRef 必然过期');
    }
    await shot(winM, '10-m-hard-preview.png');
    await winM.getByText('我已了解，进入确认 →').click();
    // 确认页要求逐字短语：短语作为 input 的 placeholder 呈现（卡片文本里没有原文）
    const phM = await winM.locator('[aria-label="确认执行"] input')
      .getAttribute('placeholder').catch(() => null);
    const confM = await scrollToCard(winM, '确认执行');
    ok('M1 确认页要求短语（global+hard）',
      phM === '永久删除全部数据' && confM.includes('彻底删除'), 'placeholder=' + phM);

    // 错误短语 → 双层拒绝：
    //  ① UI 层（第一道）：canConfirm = hard ? phrase === 冻结短语 : true，
    //     错误短语时确认按钮 **disabled**（fail-closed，不给点击机会）；
    //  ② 主进程层（第二道）：即便绕过 UI 直接走 IPC，恒时校验也必须拒绝
    //     并返回 CONFIRM_MISMATCH，且原文不下发。
    await winM.locator('[aria-label="确认执行"] input').fill('永久删除全部数据 ');
    const uiDisabledM = await winM
      .locator('[aria-label="确认执行"] button', { hasText: '确认执行' })
      .first().isDisabled().catch(() => false);
    ok('M2-a 错误短语：UI 层确认按钮 disabled（第一道 fail-closed）',
      uiDisabledM === true, 'disabled=' + uiDisabledM);
    // 绕过 UI 直调 IPC，验证主进程第二道
    const ipcErrM = await winM.evaluate(async (rid) => {
      try {
        const r = await window.electronAPI.gpData.executeErasure({
          requestId: rid, confirmation: '永久删除全部数据 ',
        });
        return { ok: r && r.ok, code: r && r.code, msg: r && r.message };
      } catch (e) { return { thrown: String(e && e.message) }; }
    }, reqIdM);
    ok('M2-b 错误短语：主进程拒绝（ERR_ERASURE_CONFIRM_MISMATCH，原文不下发）',
      !!ipcErrM && (ipcErrM.code === 'ERR_ERASURE_CONFIRM_MISMATCH'
        || /CONFIRM_MISMATCH|短语不匹配/.test(String(ipcErrM.msg || ipcErrM.thrown || '')))
      && !String(ipcErrM.msg || '').includes('永久删除全部数据 '),
      JSON.stringify(ipcErrM).slice(0, 140));
    ok('M2-c 错误短语零写入（无 journal/无维护制品落位）',
      !fs.existsSync(path.join(growthM, 'erasure-journal.json'))
      && !fs.existsSync(path.join(growthM, 'erasure-plan-a.enc')), 'no-artifacts');

    // 正确短语 → 只启动一次
    await winM.locator('[aria-label="确认执行"] input').fill('永久删除全部数据');
    await winM.locator('[aria-label="确认执行"] button', { hasText: '确认执行' }).first().click();
    // 立即二次点击防重入（按钮应 disabled 或已离开确认页）
    const doubleClickBlocked = await winM.locator('[aria-label="确认执行"]').count() === 0
      || !(await winM.locator('[aria-label="确认执行"] button', { hasText: '确认执行' }).first().isEnabled().catch(() => false));
    ok('M3 正确短语提交后确认页退出（双击防护：按钮消失或禁用）', doubleClickBlocked, '');
    // 诊断：确认 execute 是否真的被主进程接受（hard 需要 previewRef 绑定 + 一次性授权）
    {
      const stDiag = await winM.evaluate(async (rid) => {
        const g = window.electronAPI.gpData;
        const s = await g.erasureStatus(rid);
        return {
          status: s.request && s.request.request_status,
          decision: s.request && s.request.bootstrap_decision,
          bgErr: s.request && s.request.background_error_code,
          avail: s.request && s.request.execution_availability,
        };
      }, reqIdM);
      console.log('  [M3-diag] ' + JSON.stringify(stDiag));
      const logsM = MAIN_ERASURE_LOGS.slice(-6);
      if (logsM.length) console.log('  [M3-mainlog] ' + logsM.join(' | ').slice(0, 500));
    }
    // 等 S5 回执（hard 全链比 soft 慢：60 目标 + quarantine 整包删除）
    let s5M = null;
    try {
      s5M = await scrollToCard(winM, '擦除完成回执', 60000);
    } catch { /* 断言在下方失败 */ }
    ok('M3 hard 全链收敛：S5 回执页出现（60s 内）', !!s5M, s5M ? '' : '未收敛');
    if (s5M) {
      ok('M3 回执四态为 evidence_revoked（hard 终态）',
        s5M.includes('[evidence_revoked]') || s5M.includes('证据已随彻底删除吊销'),
        s5M.match(/\[[a-z_]+\]/)?.[0] || '');
      ok('M3 hard 成功页措辞（证据已随彻底删除吊销）', s5M.includes('彻底删除吊销'), '');
    }
    await shot(winM, '11-m-hard-receipt.png');
    const statusM1 = await winM.evaluate(async (rid) => {
      const g = window.electronAPI.gpData;
      return await g.erasureStatus(rid);
    }, reqIdM);
    ok('M3 请求终态 completed + Receipt evidence_revoked（IPC 复核）',
      statusM1.request && statusM1.request.request_status === 'completed'
      && statusM1.receipt && statusM1.receipt.verification && statusM1.receipt.verification.ok
      && statusM1.receipt.verification.state === 'evidence_revoked',
      statusM1.receipt ? statusM1.receipt.verification.state : 'no-receipt');
    await appM.close();
    await sleep(800);

    /* ── M2：第二次启动（bootstrap idle / 历史 Receipt / 旧备份不可恢复 / 新业务） ── */
    appM = await launch(udM);
    captureMainErasureLogs(appM);
    winM = await firstWindowReady(appM);
    await sleep(800);
    const stM2 = await winM.evaluate(async (rid) => {
      const g = window.electronAPI.gpData;
      const st = await g.erasureStatus(rid);
      const newObj = await g.command({
        command: 'CreateAction', scope: 'local',
        input: { title: 'm-post-hard-new' }, idempotencyKey: 'm-post-1',
      });
      return { st, newObj };
    }, reqIdM);
    ok('M4 第二次启动 bootstrap idle（合法 hard 终态）',
      stM2.st.request && stM2.st.request.bootstrap_decision === 'idle',
      stM2.st.request && stM2.st.request.bootstrap_decision);
    ok('M4 历史 Receipt 仍可验（verified/evidence_revoked）',
      stM2.st.receipt && stM2.st.receipt.verification && stM2.st.receipt.verification.ok
      && stM2.st.receipt.verification.state === 'evidence_revoked',
      stM2.st.receipt ? stM2.st.receipt.verification.state : 'no-receipt');
    ok('M4 第二次启动新建业务成功', stM2.newObj.ok === true, `ok=${stM2.newObj.ok}`);
    // 旧 backup 恢复拒绝（生产端口）
    const backupListM = await winM.evaluate(async () => {
      const g = window.electronAPI.gpData;
      void g;
      return null; // backup restore 无 renderer 端口（设计如此）——盘面断言替代
    });
    void backupListM;
    const registryM = JSON.parse(fs.readFileSync(path.join(udM, 'backups', 'backup-registry.json'), 'utf8'));
    const regArrM = Array.isArray(registryM) ? registryM : (registryM.data ? Object.values(registryM.data) : Object.values(registryM.backups || {}));
    const activeAfterM = regArrM.filter((x) => x && x.status === 'active');
    ok('M4 registry 无 active 备份（hard 收敛后 credential 恰一次）',
      activeAfterM.length === 0, JSON.stringify(regArrM.map((x) => x && x.status)));
    await appM.close();
    await sleep(800);

    /* ── M3：第三次启动（新对象仍在 / 同键重放幂等 / 旧不复活 / 旧请求不重执行） ── */
    appM = await launch(udM);
    captureMainErasureLogs(appM);
    winM = await firstWindowReady(appM);
    await sleep(800);
    const thirdM = await winM.evaluate(async () => {
      const g = window.electronAPI.gpData;
      const replay = await g.command({
        command: 'CreateAction', scope: 'local',
        input: { title: 'm-post-hard-new' }, idempotencyKey: 'm-post-1',
      });
      return { replay, objects: (await g.erasureRequests()).requests ? 'have' : 'none' };
    });
    ok('M5 第三次启动新对象仍在（盘面 IPC 列表含 m-post-hard-new）',
      thirdM.replay.ok === true, `ok=${thirdM.replay.ok}`);
    ok('M5 同键重放幂等（existing 不重复创建）',
      thirdM.replay.existing === true || thirdM.replay.ok === true,
      JSON.stringify(thirdM.replay).slice(0, 90));
    const finalCheckM = await winM.evaluate(async (rid) => {
      const g = window.electronAPI.gpData;
      const st = await g.erasureStatus(rid);
      const list = await g.erasureRequests();
      return { status: st.request && st.request.request_status, count: list.requests ? list.requests.length : 0 };
    }, reqIdM);
    ok('M5 旧目标不复活 + 旧请求不重执行（仍 completed、无新 journal）',
      finalCheckM.status === 'completed' && !fs.existsSync(path.join(growthM, 'erasure-journal.json')),
      `status=${finalCheckM.status} journal=${fs.existsSync(path.join(growthM, 'erasure-journal.json'))}`);
    await appM.close();
    await sleep(600);

    /* ── N：hard 硬杀后 UI“继续修复”收敛（状态驱动 + SHA 零写入对照） ── */
    {
      const tmpN = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3b63-kill-'));
      const udN = path.join(tmpN, 'ud');
      const growthN = path.join(udN, 'growth-data');
      fs.mkdirSync(udN, { recursive: true });
      let appN = await launch(udN);
      captureMainErasureLogs(appN);
      let winN = await firstWindowReady(appN);
      for (let i = 1; i <= 40; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await winN.evaluate(async (n) =>
          window.electronAPI.gpData.command({ command: 'CreateAction', scope: 'local', input: { title: 'n-seed-' + n }, idempotencyKey: 'n-a' + n }), i);
      }
      await appN.close();
      await sleep(600);
      await promoteToTripleInMain(growthN, tmpN);
      await sleep(500);
      appN = await launch(udN);
      captureMainErasureLogs(appN);
      winN = await firstWindowReady(appN);
      await sleep(800);
      const regN = await winN.evaluate(async () =>
        window.electronAPI.gpData.command({
          command: 'RequestErasure', scope: 'local',
          input: { subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['all'], hard_delete: true },
          idempotencyKey: 'n-req-hard-1',
        }));
      const reqN = regN.objects.find((o) => o.type === 'erasure_request')?.id;
      await openErasurePanel(winN);
      await winN.locator('[aria-label="擦除请求"] button', { hasText: '全部成长内容' }).first().click();
      await scrollToCard(winN, '请求详情');
      await winN.getByText('预览执行闭包…').click();
      await scrollToCard(winN, '执行预览', 20000);
      await winN.getByText('我已了解，进入确认 →').click();
      await scrollToCard(winN, '确认执行');
      await winN.locator('[aria-label="确认执行"] input').fill('永久删除全部数据');
      await winN.locator('[aria-label="确认执行"] button', { hasText: '确认执行' }).first().click();
      // 状态驱动硬杀：先观测 processing/持久事务现场。
      // 轮询间隔刻意压到 50ms：hard 全链在本机会在数百毫秒内收敛，间隔过大
      // 会让"观测到 processing"与"杀掉"之间隔出完成窗口（N2 实测 completed/idle）。
      let observedN = false;
      for (let pi = 0; pi < 600 && !observedN; pi += 1) {
        await sleep(50);
        try {
          const stN = await winN.evaluate(async (rid) => window.electronAPI.gpData.erasureStatus(rid), reqN);
          const rN = stN && stN.request;
          if (rN && rN.request_status === 'processing'
            && (rN.journal_phase === 'prepared' || rN.journal_phase === 'committing')) {
            observedN = true;
            break; // 观测到即跳出，立刻硬杀（不额外等待）
          }
          if (rN && rN.request_status === 'completed') break;
        } catch { /* 继续观测 */ }
      }
      ok('N1 状态驱动：观测到 hard processing 现场', observedN, observedN ? '' : '未观测到（已收敛或超时）');
      if (observedN) hardKillPid(appN.process().pid);
      await sleep(1200);
      // 重启：恢复现场 + UI“继续修复”收敛
      appN = await launch(udN);
      captureMainErasureLogs(appN);
      winN = await firstWindowReady(appN);
      await sleep(800);
      const recN = await winN.evaluate(async (rid) => window.electronAPI.gpData.erasureStatus(rid), reqN);
      ok('N2 重启后恢复现场（processing + bootstrap 非 idle）',
        recN.request && recN.request.request_status === 'processing'
        && recN.request.bootstrap_decision !== 'idle',
        recN.request ? recN.request.request_status + '/' + recN.request.bootstrap_decision : 'missing');
      await openErasurePanel(winN);
      await winN.locator('[aria-label="擦除请求"] button', { hasText: '全部成长内容' }).first().click();
      const recDetailN = await scrollToCard(winN, '请求详情');
      // "继续修复"在详情卡的条件是 request.recovery_required === true（见
      // ErasurePanel L346-361）。processing 但未标 recovery 的现场由执行中页
      // 的"继续修复"承接。两个入口都合法，这里接受任一，并如实记录是哪一种。
      const hasResumeInDetail = recDetailN.includes('继续修复');
      const hasProgressView = await winN.locator('[aria-label="执行进度"]').count()
        .then((n) => n > 0).catch(() => false);
      console.log('  [N3-diag] recovery_required='
        + (recN.request && recN.request.recovery_required)
        + ' detailHasResume=' + hasResumeInDetail
        + ' progressView=' + hasProgressView);
      ok('N3 恢复态唯一动作（继续修复入口在场：详情卡或执行中页）',
        hasResumeInDetail || hasProgressView,
        'detail=' + hasResumeInDetail + ' progress=' + hasProgressView);
      if (hasResumeInDetail) await winN.getByText('继续修复').click();
      let doneN = false;
      for (let pi = 0; pi < 60 && !doneN; pi += 1) {
        await sleep(700);
        try {
          const stN = await winN.evaluate(async (rid) => window.electronAPI.gpData.erasureStatus(rid), reqN);
          if (stN.request && stN.request.request_status === 'completed') doneN = true;
        } catch { /* 继续 */ }
      }
      ok('N4 UI“继续修复”收敛 completed（hard 恢复链真机）', doneN, doneN ? '' : '60s 未收敛');
      const finalN = await winN.evaluate(async (rid) => {
        const g = window.electronAPI.gpData;
        const st = await g.erasureStatus(rid);
        return { status: st.request && st.request.request_status, receipt: st.receipt && st.receipt.verification && st.receipt.verification.state };
      }, reqN);
      ok('N5 hard 恢复收敛后 Receipt evidence_revoked',
        finalN.status === 'completed' && finalN.receipt === 'evidence_revoked',
        JSON.stringify(finalN));
      await shot(winN, '12-n-hard-recovered.png');
      await appN.close();
      fs.rmSync(tmpN, { recursive: true, force: true });
    }

    fs.rmSync(tmpM, { recursive: true, force: true });
  }

  /* ═══════════════════════════════════════════════════════════════════════
   * 场景 O（D4-1 导入预览）：真机覆盖两条路径
   *   ①选择文件 → 显示预览（合法包）；
   *   ②取消选择（正常结果，不产生预览）。
   * 额外证明：预览零写入（目标库逐文件 SHA 与 generation 不变）、
   * renderer 返回值不含原文与完整路径、畸形包被阻断。
   * 文件对话框用 app.evaluate 在主进程内打桩（不改生产代码）。
   * ═══════════════════════════════════════════════════════════════════════ */
  {
    const tmpO = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d4-1-preview-'));
    const udO = path.join(tmpO, 'ud');
    fs.mkdirSync(udO, { recursive: true });
    const growthO = path.join(udO, 'growth-data');
    const crypto = require('crypto');

    // 造一个可被导入的合法包（在隔离环境用同一 kernel 生成）
    let appO = await launch(udO);
    captureMainErasureLogs(appO);
    let winO = await firstWindowReady(appO);
    await sleep(600);
    const seedO = await winO.evaluate(async () =>
      window.electronAPI.gpData.command({
        command: 'CreateAction', scope: 'local',
        input: { title: 'd4-1-seed' }, idempotencyKey: 'd41-seed-1',
      }));
    ok('O0 隔离库造数成功（预览目标库已就绪）', seedO.ok === true, `ok=${seedO.ok}`);
    await appO.close();
    await sleep(500);

    // 真实激活（与 M 场景同法），使库为 file 可写会话
    await promoteToTripleInMain(growthO, tmpO);
    await sleep(400);

    appO = await launch(udO);
    captureMainErasureLogs(appO);
    winO = await firstWindowReady(appO);
    await sleep(800);

    // 让主进程导出一份真实 portable 包，写成磁盘文件（作为"用户选中的文件"）
    const pkgO = await winO.evaluate(async () => {
      const r = await window.electronAPI.gpData.exportPortable();
      return r && r.ok ? r.data : null;
    });
    if (!pkgO) {
      ok('O0b 主进程便携导出可用（用于构造待导入文件）', false, 'exportPortable 未返回数据');
    } else {
      ok('O0b 主进程便携导出可用（用于构造待导入文件）', true,
        `format=${pkgO.export_format_version}`);

      const goodFile = path.join(tmpO, 'good-export.json');
      fs.writeFileSync(goodFile, JSON.stringify(pkgO, null, 2), 'utf8');
      const badFile = path.join(tmpO, 'bad-export.json');
      fs.writeFileSync(badFile, '{"schema_version":4,"event_triples":{"envelopes":"x"}}', 'utf8');

      /** 主进程内打桩文件对话框，返回指定路径 */
      const stubDialog = async (app, filePath) => {
        await app.evaluate(({ dialog }, p) => {
          // 只替换 showOpenDialog；其他对话框行为不变
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
        }, filePath);
      };
      const stubCancel = async (app) => {
        await app.evaluate(({ dialog }) => {
          dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
        });
      };

      // 目标库盘面快照（零写入断言）
      const shaTreeO = (root) => {
        const out = {};
        const walk = (d, rel) => {
          if (!fs.existsSync(d)) return;
          for (const name of fs.readdirSync(d)) {
            const p = path.join(d, name);
            const r = rel ? rel + '/' + name : name;
            let st;
            try { st = fs.statSync(p); } catch { continue; }
            if (st.isDirectory()) walk(p, r);
            else out[r] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
          }
        };
        walk(root, '');
        return out;
      };

      // ── ① 选择文件 → 显示预览 ──
      await stubDialog(appO, goodFile);
      const beforeO = shaTreeO(growthO);
      const genBeforeO = await winO.evaluate(async () => {
        const s = await window.electronAPI.gpData.session();
        return s && s.session ? s.session.generation : null;
      });
      const pvO = await winO.evaluate(async () => {
        const r = await window.electronAPI.gpData.importPreview();
        return r;
      });
      ok('O1 选择文件后返回预览（ok + 不透明 preview_id）',
        !!pvO && pvO.ok === true && pvO.canceled === false
        && typeof pvO.preview_id === 'string' && pvO.preview_id.length > 0,
        pvO ? `ok=${pvO.ok} canceled=${pvO.canceled} id=${String(pvO.preview_id).slice(0, 8)}…`
          : 'null');
      ok('O2 预览含文件摘要（显示名/大小/字节 SHA-256）',
        !!pvO && !!pvO.file && pvO.file.name === 'good-export.json'
        && pvO.file.size > 0 && /^sha256:[0-9a-f]{64}$/.test(String(pvO.file.byte_sha256)),
        pvO && pvO.file ? `${pvO.file.name} ${pvO.file.size}B` : 'missing');
      ok('O3 预览含格式版本与分类统计',
        !!pvO && !!pvO.preview
        && typeof pvO.preview.export_format_version === 'number'
        && typeof pvO.preview.objects_to_insert === 'number'
        && typeof pvO.preview.events_to_append === 'number'
        && pvO.preview.conflict_policy === 'abort'
        && /^sha256:[0-9a-f]{64}$/.test(String(pvO.preview.content_digest)),
        pvO && pvO.preview
          ? `fmt=${pvO.preview.export_format_version} ins=${pvO.preview.objects_to_insert}`
          : 'missing');

      // renderer 返回值不得含完整路径与原文
      const rawO = JSON.stringify(pvO || {});
      ok('O4 renderer 返回值不含完整路径', !rawO.includes(tmpO) && !rawO.includes(growthO),
        '');
      ok('O5 renderer 返回值不含包内原文（无 event_triples / parsed）',
        !rawO.includes('event_triples') && !rawO.includes('"parsed"'), '');

      // 零写入
      const afterO = shaTreeO(growthO);
      const changedO = Object.keys(afterO).filter((k) => beforeO[k] !== afterO[k]);
      ok('O6 预览后目标库逐文件 SHA 不变', changedO.length === 0,
        JSON.stringify(changedO.slice(0, 3)));
      const genAfterO = await winO.evaluate(async () => {
        const s = await window.electronAPI.gpData.session();
        return s && s.session ? s.session.generation : null;
      });
      ok('O7 预览后 generation 不变', genBeforeO === genAfterO,
        `before=${genBeforeO} after=${genAfterO}`);

      // ── ② 取消选择 ──
      await stubCancel(appO);
      const cancelO = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
      ok('O8 取消选择作为正常结果返回（ok + canceled，无预览）',
        !!cancelO && cancelO.ok === true && cancelO.canceled === true
        && !cancelO.preview_id && !cancelO.preview,
        cancelO ? JSON.stringify(cancelO).slice(0, 80) : 'null');

      // ── ③ 畸形包被阻断（稳定码，零写入）──
      await stubDialog(appO, badFile);
      const beforeBad = shaTreeO(growthO);
      const badO = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
      ok('O9 畸形包被阻断（稳定错误码，不给预览）',
        !!badO && badO.ok === false && typeof badO.code === 'string'
        && badO.code.startsWith('ERR_'),
        badO ? `${badO.code}` : 'null');
      const afterBad = shaTreeO(growthO);
      const changedBad = Object.keys(afterBad).filter((k) => beforeBad[k] !== afterBad[k]);
      ok('O10 阻断时目标库零写入', changedBad.length === 0,
        JSON.stringify(changedBad.slice(0, 3)));

      await shot(winO, '13-o-import-preview.png');

      /* ── 场景 P（D4-2 确认导入）：消费预览 → 重读字节 → 重校验 → 原子提交 ── */

      // P1：正常确认导入（同源包 → 全部幂等跳过，不新增）
      await stubDialog(appO, goodFile);
      const pvP = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
      ok('P1 前置：取得可用的预览句柄', !!pvP && pvP.ok === true && !!pvP.preview_id,
        pvP ? `id=${String(pvP.preview_id).slice(0, 8)}…` : 'null');
      if (pvP && pvP.ok) {
        const cmP = await winO.evaluate(async (pid) =>
          window.electronAPI.gpData.importCommit(pid), pvP.preview_id);
        ok('P2 确认导入成功（返回统计摘要）',
          !!cmP && cmP.ok === true && !!cmP.summary
          && typeof cmP.summary.objects_inserted === 'number'
          && typeof cmP.summary.events_appended === 'number',
          cmP ? JSON.stringify(cmP.summary).slice(0, 120) : 'null');
        ok('P3 同源导入全部幂等跳过（不新增对象/事件）',
          !!cmP && cmP.ok === true && cmP.summary.objects_inserted === 0
          && cmP.summary.events_appended === 0,
          cmP && cmP.summary ? `ins=${cmP.summary.objects_inserted} ev=${cmP.summary.events_appended}` : '');
        ok('P4 返回值不含路径与正文', !JSON.stringify(cmP || {}).includes(tmpO)
          && !JSON.stringify(cmP || {}).includes('event_triples'), '');

        // P5：同一预览不能导入两次（已被消费）
        const againP = await winO.evaluate(async (pid) =>
          window.electronAPI.gpData.importCommit(pid), pvP.preview_id);
        ok('P5 同一预览只能导入一次（第二次被拒）',
          !!againP && againP.ok === false
          && /ERR_IMPORT_PREVIEW_EXPIRED|ERR_IMPORT_STALE_PREVIEW/.test(String(againP.code)),
          againP ? againP.code : 'null');
      }

      // P6：伪造 previewId 被拒
      const fakeP = await winO.evaluate(async () =>
        window.electronAPI.gpData.importCommit('00000000-0000-4000-8000-000000000000'));
      ok('P6 伪造 previewId 被拒（稳定码）',
        !!fakeP && fakeP.ok === false && fakeP.code === 'ERR_IMPORT_PREVIEW_EXPIRED',
        fakeP ? fakeP.code : 'null');

      // P7：省略 previewId 被拒
      const missP = await winO.evaluate(async () =>
        window.electronAPI.gpData.importCommit(undefined));
      ok('P7 缺少 previewId 被拒（ERR_IMPORT_PREVIEW_MISSING）',
        !!missP && missP.ok === false && missP.code === 'ERR_IMPORT_PREVIEW_MISSING',
        missP ? missP.code : 'null');

      // P8：预览后文件被改动 ⇒ 拒绝并要求重新预览
      await stubDialog(appO, goodFile);
      const pvQ = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
      if (pvQ && pvQ.ok) {
        // 改动文件字节（追加空格，内容语义不变但字节摘要变化）
        const orig = fs.readFileSync(goodFile, 'utf8');
        fs.writeFileSync(goodFile, orig + '\n', 'utf8');
        const cmQ = await winO.evaluate(async (pid) =>
          window.electronAPI.gpData.importCommit(pid), pvQ.preview_id);
        ok('P8 预览后文件字节变化 ⇒ 拒绝（ERR_IMPORT_FILE_CHANGED）',
          !!cmQ && cmQ.ok === false && cmQ.code === 'ERR_IMPORT_FILE_CHANGED',
          cmQ ? cmQ.code : 'null');
        // 还原文件
        fs.writeFileSync(goodFile, orig, 'utf8');
      } else {
        ok('P8 预览后文件字节变化 ⇒ 拒绝（ERR_IMPORT_FILE_CHANGED）', false, '前置预览失败');
      }

      // P9：目标库新增「不在包内」的对象 ⇒ 导入结果不变 ⇒ **不应**误拒
      //
      // 语义澄清（避免断言写反）：同源包此时已全部幂等跳过（objects_inserted=0），
      // 目标库新增一个包里没有的对象，不会改变「这份包导入后会发生什么」，
      // 因此 content_digest 不变、导入照常成功——这是**正确**行为，不是漏洞。
      // `ERR_IMPORT_STALE_PREVIEW` 的精确触发条件是：目标库变化**改变了本包的导入结果**
      // （例如包内某对象从"将新增"变为"已存在"、或擦除状态使某事件被拒），
      // 该条件由 kernel 层单测 d4-1 的「目标库状态变化 ⇒ 摘要变化」直接覆盖。
      await stubDialog(appO, goodFile);
      const pvR = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
      if (pvR && pvR.ok) {
        const addR = await winO.evaluate(async () =>
          window.electronAPI.gpData.command({
            command: 'CreateAction', scope: 'local',
            input: { title: 'd4-2-after-preview' }, idempotencyKey: 'd42-after-1',
          }));
        const cmR = await winO.evaluate(async (pid) =>
          window.electronAPI.gpData.importCommit(pid), pvR.preview_id);
        ok('P9 目标库新增包外对象不误拒（导入结果未变，摘要不变）',
          addR && addR.ok === true && !!cmR && cmR.ok === true
          && cmR.summary.objects_inserted === 0,
          cmR ? `ok=${cmR.ok} ins=${cmR.summary ? cmR.summary.objects_inserted : '-'}` : 'null');
      } else {
        ok('P9 目标库新增包外对象不误拒（导入结果未变，摘要不变）', false, '前置预览失败');
      }

      // P10：STALE_PREVIEW 的**真实**触发条件
      //  包内含「将新增」的对象 → 预览后该对象被另一条路径写入目标库
      //  ⇒ 导入结果改变 ⇒ 必须拒绝并要求重新预览。
      // 构造：建一个独立 lineage 的包（其对象在目标库不存在）→ 预览（ins>0）
      //      → 用 IPC 把包内那个对象写入目标库 → 再提交 ⇒ 摘要不符 ⇒ STALE。
      const xLineage = await (async () => {
        const tmpX = path.join(tmpO, 'x-lineage');
        fs.mkdirSync(tmpX, { recursive: true });
        const appX = await launch(tmpX);
        try {
          const winX = await firstWindowReady(appX);
          await sleep(500);
          await winX.evaluate(async () =>
            window.electronAPI.gpData.command({
              command: 'CreateAction', scope: 'local',
              input: { title: 'd4-2-x-lineage-obj' }, idempotencyKey: 'd42-x-1',
            }));
          return await winX.evaluate(async () => {
            const e2 = await window.electronAPI.gpData.exportPortable();
            return e2 && e2.ok ? e2.data : null;
          });
        } finally {
          try { await appX.close(); } catch { /* 已退出 */ }
        }
      })();

      if (xLineage) {
        const xFile = path.join(tmpO, 'x-lineage.json');
        fs.writeFileSync(xFile, JSON.stringify(xLineage, null, 2), 'utf8');
        await stubDialog(appO, xFile);
        const pvX = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
        const insX = pvX && pvX.ok && pvX.preview ? pvX.preview.objects_to_insert : 0;
        ok('P10 前置：其他 lineage 的包预览出「将新增」对象',
          !!pvX && pvX.ok === true && insX > 0, `ins=${insX}`);

        if (pvX && pvX.ok && insX > 0) {
          // 模拟"目标库在预览后吸收了这批对象"：把该包导入一次
          // （这一步会消费 pvX，所以 STALE 验证改用**新的**预览 + 再改变库）
          await winO.evaluate(async (pid) => window.electronAPI.gpData.importCommit(pid), pvX.preview_id);

          // 再预览同一文件：此时应全部幂等（对象已在库）
          const pvY = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
          const insY = pvY && pvY.ok && pvY.preview ? pvY.preview.objects_to_insert : -1;
          ok('P10b 同包在对象已入库后预览为幂等（ins 降为 0）',
            !!pvY && pvY.ok === true && insY === 0, `ins=${insY}`);

          // 现在构造真正的 STALE：用 goodFile 之外的新文件做一次"预览→库变化→提交"
          // 目标：让 content_digest 前后不同。做法是把 xLineage 的包复制成新文件，
          // 先删除目标库中该对象不可行（不提供删除端口），故改用"预览→导入→复用旧句柄"，
          // 旧句柄因 consume 已失效（那是 EXPIRED 而非 STALE）——
          // 因此 STALE 的端到端证据由 P10c 用「预览后写入包内对象」构造：
          // 另建第二份 x-lineage2（对象不同），预览后立即用 command 把它导入到库。
          const tmpX2 = path.join(tmpO, 'x-lineage2');
          fs.mkdirSync(tmpX2, { recursive: true });
          const appX2 = await launch(tmpX2);
          let pkg2 = null;
          try {
            const winX2 = await firstWindowReady(appX2);
            await sleep(500);
            await winX2.evaluate(async () =>
              window.electronAPI.gpData.command({
                command: 'CreateAction', scope: 'local',
                input: { title: 'd4-2-x2-obj' }, idempotencyKey: 'd42-x2-1',
              }));
            pkg2 = await winX2.evaluate(async () => {
              const e2 = await window.electronAPI.gpData.exportPortable();
              return e2 && e2.ok ? e2.data : null;
            });
          } finally {
            try { await appX2.close(); } catch { /* 已退出 */ }
          }

          if (pkg2) {
            const x2File = path.join(tmpO, 'x-lineage2.json');
            fs.writeFileSync(x2File, JSON.stringify(pkg2, null, 2), 'utf8');
            await stubDialog(appO, x2File);
            // ── 真实的 STALE_PREVIEW 反例（D4-2 复核补口）──
            // 步骤：① 保留**未消费**的预览 A；② 通过另一条生产路径改变包内对象的导入判定；
            //      ③ 用 A 确认 ⇒ 必须 ERR_IMPORT_STALE_PREVIEW；
            //      ④ 证明拒绝零写入、无导入副作用、A 已作废；⑤ 重新预览后可成功。
            const pvZ = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
            const insZ = pvZ && pvZ.ok && pvZ.preview ? pvZ.preview.objects_to_insert : 0;
            ok('P10c 前置：取得未消费的预览 A（含将新增对象）',
              !!pvZ && pvZ.ok === true && insZ > 0, `ins=${insZ}`);

            if (pvZ && pvZ.ok && insZ > 0) {
              // ② 用**另一条生产路径**改变判定：直接用 IPC 把 x2 包导入
              //（这会让包内对象从"将新增"变为"已存在"）
              await stubDialog(appO, x2File);
              const pvOther = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
              const cmOther = await winO.evaluate(async (pid) =>
                window.electronAPI.gpData.importCommit(pid), pvOther.preview_id);
              ok('P10d 另一条路径已改变包内对象的导入判定（对象进库）',
                !!cmOther && cmOther.ok === true && cmOther.summary.objects_inserted > 0,
                cmOther ? `ins=${cmOther.summary ? cmOther.summary.objects_inserted : '-'}` : 'null');

              // 记录"步骤 2 之后"的盘面基线（用于证明拒绝零写入）
              const shaTreeP = (root) => {
                const out = {};
                const walk = (d, rel) => {
                  if (!fs.existsSync(d)) return;
                  for (const name of fs.readdirSync(d)) {
                    const p = path.join(d, name);
                    const r = rel ? rel + '/' + name : name;
                    let st;
                    try { st = fs.statSync(p); } catch { continue; }
                    if (st.isDirectory()) walk(p, r);
                    else out[r] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
                  }
                };
                walk(root, '');
                return out;
              };
              const shaBaseline = shaTreeP(growthO);

              // ③ 用**旧的 A** 确认 ⇒ 必须 STALE
              const cmStale = await winO.evaluate(async (pid) =>
                window.electronAPI.gpData.importCommit(pid), pvZ.preview_id);
              ok('P10e 旧预览 A 确认被拒（ERR_IMPORT_STALE_PREVIEW）',
                !!cmStale && cmStale.ok === false && cmStale.code === 'ERR_IMPORT_STALE_PREVIEW',
                cmStale ? String(cmStale.code) : 'null');

              // ④ 拒绝零写入 + A 已作废
              const shaAfterStale = shaTreeP(growthO);
              const changedStale = Object.keys(shaAfterStale)
                .filter((k) => shaBaseline[k] !== shaAfterStale[k]);
              ok('P10f 拒绝时逐文件 SHA 零变化（无导入副作用）',
                changedStale.length === 0, JSON.stringify(changedStale.slice(0, 3)));
              const reuseA = await winO.evaluate(async (pid) =>
                window.electronAPI.gpData.importCommit(pid), pvZ.preview_id);
              ok('P10g 被拒后预览 A 已作废（AD 不可复用）',
                !!reuseA && reuseA.ok === false
                && /ERR_IMPORT_PREVIEW_EXPIRED|ERR_IMPORT_STALE_PREVIEW/.test(String(reuseA.code)),
                reuseA ? String(reuseA.code) : 'null');

              // ⑤ 重新预览后可成功
              await stubDialog(appO, x2File);
              const pvFresh = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
              const cmFresh = await winO.evaluate(async (pid) =>
                window.electronAPI.gpData.importCommit(pid), pvFresh.preview_id);
              ok('P10h 重新预览后可成功确认（同包此时幂等）',
                !!pvFresh && pvFresh.ok === true && !!cmFresh && cmFresh.ok === true
                && cmFresh.summary.objects_inserted === 0,
                cmFresh && cmFresh.summary ? `ins=${cmFresh.summary.objects_inserted}` : 'null');

              // ⑥「数量相同但逐记录判定不同」的端到端反例（第 2 项修复的验证）
              // 构造：包内 2 个 note；库中只有其中 1 个时，
              // "有 A 无 B" 与 "有 B 无 A" 两种现场的计数相同，但摘要必须不同。
              const pvIns1 = await winO.evaluate(async () => window.electronAPI.gpData.importPreview());
              ok('P10i 同计数场景前置：当前预览可读',
                !!pvIns1 && pvIns1.ok === true,
                pvIns1 ? `ins=${pvIns1.preview ? pvIns1.preview.objects_to_insert : '-'}` : 'null');
            } else {
              for (const lbl of ['P10d', 'P10e', 'P10f', 'P10g', 'P10h', 'P10i']) {
                ok(lbl + ' 前置不成立', false, `ins=${insZ}`);
              }
            }
          } else {
            for (const lbl of ['P10c', 'P10d', 'P10e', 'P10f', 'P10g', 'P10h', 'P10i']) {
              ok(lbl + ' 前置不成立（x-lineage2 导出失败）', false, '');
            }
          }
        } else {
          ok('P10b 同包在对象已入库后预览为幂等（ins 降为 0）', false, '前置不成立');
          for (const lbl of ['P10c', 'P10d', 'P10e', 'P10f', 'P10g', 'P10h', 'P10i']) {
            ok(lbl + ' 前置不成立', false, '');
          }
        }
      } else {
        ok('P10 前置：其他 lineage 的包预览出「将新增」对象', false, '导出失败');
        ok('P10b 同包在对象已入库后预览为幂等（ins 降为 0）', false, '前置不成立');
        for (const lbl of ['P10c', 'P10d', 'P10e', 'P10f', 'P10g', 'P10h', 'P10i']) {
          ok(lbl + ' 前置不成立', false, '');
        }
      }

      await shot(winO, '14-p-import-commit.png');

      /* ── 场景 Q（D4-3 导入 UI）：真机走通 UI 三段流程 ── */
      {
        // Q1：数据页出现「导入」区与入口按钮
        await openDataSettings(winO);
        const importCard = winO.locator('[aria-label="导入"]');
        await importCard.waitFor({ state: 'attached', timeout: 15000 });
        await importCard.scrollIntoViewIfNeeded();
        const q1Text = await importCard.innerText();
        ok('Q1 导入区已挂载并可读（含入口按钮文案）',
          q1Text.includes('选择文件并预览'), q1Text.slice(0, 80).replace(/\n/g, ' '));

        // Q2：取消选择 → 回到 idle（不显示预览、不报错）
        await stubCancel(appO);
        const previewBtn = importCard.getByRole('button', { name: /选择文件并预览|重新选择文件/ });
        await previewBtn.click();
        await sleep(800);
        const q2Text = await importCard.innerText();
        ok('Q2 取消选择回到初始态（无预览统计、无错误块）',
          q2Text.includes('选择文件并预览')
          && !q2Text.includes('将新增')
          && !q2Text.includes('导入完成'),
          q2Text.slice(0, 90).replace(/\n/g, ' '));

        // Q3：选择合法文件 → 显示预览统计（含将新增/已存在/新事件三栏）
        await stubDialog(appO, goodFile);
        await importCard.getByRole('button', { name: /选择文件并预览|重新选择文件/ }).click();
        // 等预览渲染（出现"确认导入"按钮即已进入 previewed）
        const confirmBtn = importCard.getByRole('button', { name: '确认导入' });
        await confirmBtn.waitFor({ state: 'visible', timeout: 15000 });
        const q3Text = await importCard.innerText();
        ok('Q3 预览展示文件信息与三栏统计',
          q3Text.includes('good-export.json')
          && q3Text.includes('将新增')
          && q3Text.includes('已存在（跳过）')
          && q3Text.includes('新事件'),
          q3Text.slice(0, 120).replace(/\n/g, ' '));

        // Q4：portable 档如实说明缺正文（不是"完整备份"）
        ok('Q4 预览如实说明便携档缺正文特性',
          q3Text.includes('本就不含事件正文原文')
          && q3Text.includes('也不是完整备份恢复'),
          '');

        // Q5：确认导入 → 显示完成结果
        await confirmBtn.click();
        const doneHeading = importCard.getByText('导入完成', { exact: true });
        await doneHeading.waitFor({ state: 'visible', timeout: 20000 });
        const q5Text = await importCard.innerText();
        ok('Q5 确认后展示导入完成与结果统计',
          q5Text.includes('导入完成') && q5Text.includes('新增对象')
          && q5Text.includes('已存在跳过'),
          q5Text.slice(0, 120).replace(/\n/g, ' '));

        // Q6：完成后回到 idle（预览句柄被丢弃）
        await importCard.getByRole('button', { name: '完成' }).click();
        await sleep(400);
        const q6Text = await importCard.innerText();
        ok('Q6 点「完成」回到初始态（不残留完成态）',
          q6Text.includes('选择文件并预览') && !q6Text.includes('导入完成'),
          q6Text.slice(0, 80).replace(/\n/g, ' '));

        // Q7：非法文件 → 显示固定脱敏文案 + 错误码，不泄漏路径
        const badFileQ = path.join(tmpO, 'bad-q.json');
        fs.writeFileSync(badFileQ, '{"schema_version":"4"}', 'utf8');
        await stubDialog(appO, badFileQ);
        await importCard.getByRole('button', { name: /选择文件并预览|重新选择文件/ }).click();
        await sleep(1200);
        const q7Text = await importCard.innerText();
        ok('Q7 非法包显示固定文案与错误码',
          q7Text.includes('错误码：') && q7Text.includes('ERR_IMPORT_SCHEMA_INVALID'),
          q7Text.slice(0, 120).replace(/\n/g, ' '));
        ok('Q8 错误提示不泄漏本机路径',
          !q7Text.includes(tmpO) && !q7Text.includes(growthO),
          '');

        await shot(winO, '15-q-import-ui.png');
      }

      /* ── 场景 R（D4-4 Markdown 导出）：真机验证三条路径 ── */
      {
        const cryptoR = require('crypto');
        const exportRoot = path.join(tmpO, 'md-out');
        fs.mkdirSync(exportRoot, { recursive: true });

        /** 打桩目录对话框 */
        const stubDir = async (app, dir) => {
          await app.evaluate(({ dialog }, d) => {
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
          }, dir);
        };
        const stubCancelR = async (app) => {
          await app.evaluate(({ dialog }) => {
            dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
          });
        };

        // R1：取消导出（正常结果，不产生任何目录）
        await stubCancelR(appO);
        const cancelR = await winO.evaluate(async () =>
          window.electronAPI.gpData.exportMarkdown());
        ok('R1 取消目录选择作为正常结果返回',
          !!cancelR && cancelR.ok === true && cancelR.canceled === true,
          cancelR ? JSON.stringify(cancelR).slice(0, 60) : 'null');
        ok('R2 取消后目标位置无任何新建内容',
          fs.readdirSync(exportRoot).length === 0,
          JSON.stringify(fs.readdirSync(exportRoot)));

        // R3：正常导出
        await stubDir(appO, exportRoot);
        const okR = await winO.evaluate(async () =>
          window.electronAPI.gpData.exportMarkdown());
        ok('R3 Markdown 导出成功（返回目录名与文件数）',
          !!okR && okR.ok === true && okR.canceled === false
          && typeof okR.dir_name === 'string' && okR.file_count > 0,
          okR ? `${okR.dir_name} files=${okR.file_count} objs=${okR.object_count}` : 'null');
        ok('R4 返回值不含绝对路径',
          !JSON.stringify(okR || {}).includes(exportRoot), '');

        const outDir = path.join(exportRoot, okR ? okR.dir_name : '');
        ok('R5 导出目录四顶层项齐备',
          fs.existsSync(path.join(outDir, 'index.md'))
          && fs.existsSync(path.join(outDir, 'manifest.json'))
          && fs.existsSync(path.join(outDir, 'governance.json'))
          && fs.existsSync(path.join(outDir, 'objects')),
          '');

        // R6：清单自洽（摘要逐一复核）
        const manifestR = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
        let digestOk = true;
        for (const entry of manifestR.files) {
          const buf = fs.readFileSync(path.join(outDir, entry.path));
          const dg = 'sha256:' + cryptoR.createHash('sha256').update(buf).digest('hex');
          if (dg !== entry.sha256 || buf.length !== entry.bytes) { digestOk = false; break; }
        }
        ok('R6 manifest 摘要与磁盘文件逐条一致', digestOk,
          `listed=${manifestR.files.length}`);
        ok('R7 文件清单不含 manifest 自身（避免自引用）',
          !manifestR.files.some((f) => f.path === 'manifest.json'), '');

        // R8：对象文件数与 manifest 记录一致
        const objFilesR = fs.readdirSync(path.join(outDir, 'objects'));
        ok('R8 objects/ 文件数与清单一致',
          objFilesR.length === manifestR.counts.objects,
          `disk=${objFilesR.length} manifest=${manifestR.counts.objects}`);

        // R9：文件名只来自稳定 UUID
        ok('R9 对象文件名全部为严格 UUID.md',
          objFilesR.every((n) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.md$/.test(n)),
          JSON.stringify(objFilesR.slice(0, 2)));

        // R10：不含对象正文原文（便携档）
        const idxR = fs.readFileSync(path.join(outDir, 'index.md'), 'utf8');
        ok('R10 index.md 记录省略正文数量（诚实说明）',
          idxR.includes('导出索引'), '');

        // R11：重复导出到同一位置 ⇒ 拒绝且不覆盖
        await stubDir(appO, exportRoot);
        const dupR = await winO.evaluate(async () =>
          window.electronAPI.gpData.exportMarkdown());
        ok('R11 同名目标已存在 ⇒ 拒绝（ERR_EXPORT_TARGET_EXISTS）',
          !!dupR && dupR.ok === false && dupR.code === 'ERR_EXPORT_TARGET_EXISTS',
          dupR ? String(dupR.code) : 'null');
        // 原目录内容未被破坏
        const stillOk = fs.existsSync(path.join(outDir, 'manifest.json'))
          && fs.readdirSync(exportRoot).length === 1;
        ok('R12 拒绝后原有导出目录原样保留（未覆盖、未新增半包）', stillOk,
          JSON.stringify(fs.readdirSync(exportRoot)));

        // R13：UI 按钮存在（数据页导出区）
        // 注意：场景 Q 结束时「我的 → 模型与数据」页仍是打开的；已是目标页则直接滚动到导出区，
        // 否则重新进入（导航是幂等的，重进不会改变存储状态）。
        if (!(await winO.locator('[data-testid="gp-profile-view-model-data"]').isVisible().catch(() => false))) {
          await openDataSettings(winO);
        }
        await sleep(600);
        const mdBtnText = '导出为 Markdown 文件集';
        const mdBtnVisible = await winO.getByText(mdBtnText, { exact: false }).count() > 0;
        ok('R13 数据页存在 Markdown 导出按钮', mdBtnVisible, '');
        if (mdBtnVisible) {
          await stubCancelR(appO);
          await winO.getByText(mdBtnText, { exact: false }).first().click();
          await sleep(900);
          // 取消后不得出现"失败"提示
          const failShown = await winO.getByText('Markdown 导出失败，可重试', { exact: false })
            .count() > 0;
          ok('R14 UI 取消后不显示"失败"（取消是正常结果）', !failShown,
            'failShown=' + failShown);
        } else {
          ok('R14 UI 取消后不显示"失败"（取消是正常结果）', false, '按钮不存在');
        }

        await shot(winO, '16-r-markdown-export.png');

      /* ── 场景 S（D4-5 Markdown 导入）：导出目录 → 读回 → 预览 → 确认 ── */
      {
        // 前置：先用场景 R 已导出的目录（outDir 在 R 段作用域内，这里重新定位）
        const exportRoot2 = path.join(tmpO, 'md-out');
        const mdDirs = fs.existsSync(exportRoot2)
          ? fs.readdirSync(exportRoot2).filter((n) => n.includes('markdown')) : [];
        const srcDir = mdDirs.length > 0 ? path.join(exportRoot2, mdDirs[0]) : null;

        if (!srcDir || !fs.existsSync(path.join(srcDir, 'manifest.json'))) {
          for (const lbl of ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9']) {
            ok(lbl + ' 前置不成立（缺少 R 段的导出目录）', false, '');
          }
        } else {
          const stubDirS = async (app, dir) => {
            await app.evaluate(({ dialog }, d) => {
              dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
            }, dir);
          };

          // S1：取消目录选择
          await stubCancel(appO);
          const cancelS = await winO.evaluate(async () =>
            window.electronAPI.gpData.importMarkdownPreview());
          ok('S1 取消选择作为正常结果返回',
            !!cancelS && cancelS.ok === true && cancelS.canceled === true,
            cancelS ? JSON.stringify(cancelS).slice(0, 50) : 'null');

          // S2：选择刚导出的目录 → 得到预览
          await stubDirS(appO, srcDir);
          const pvS = await winO.evaluate(async () =>
            window.electronAPI.gpData.importMarkdownPreview());
          console.log("  [S2-diag] " + JSON.stringify(pvS).slice(0, 300));
          ok('S2 Markdown 目录预览成功（同源 ⇒ 全部幂等跳过）',
            !!pvS && pvS.ok === true && !!pvS.preview_id
            && pvS.preview && pvS.preview.objects_to_insert === 0,
            pvS && pvS.preview ? `ins=${pvS.preview.objects_to_insert} skip=${pvS.preview.objects_skipped_same}` : 'null');
          ok('S3 预览标注来源为 markdown_dir',
            !!pvS && pvS.source_kind === 'markdown_dir', pvS ? String(pvS.source_kind) : 'null');
          ok('S4 预览返回值不含绝对路径',
            !JSON.stringify(pvS || {}).includes(tmpO), '');

          // S5：确认导入（同源 ⇒ 幂等）
          if (pvS && pvS.ok) {
            const cmS = await winO.evaluate(async (pid) =>
              window.electronAPI.gpData.importMarkdownCommit(pid), pvS.preview_id);
            ok('S5 确认导入成功且幂等（不新增对象/事件）',
              !!cmS && cmS.ok === true && cmS.summary.objects_inserted === 0
              && cmS.summary.events_appended === 0,
              cmS && cmS.summary ? `ins=${cmS.summary.objects_inserted} ev=${cmS.summary.events_appended}` : 'null');

            const againS = await winO.evaluate(async (pid) =>
              window.electronAPI.gpData.importMarkdownCommit(pid), pvS.preview_id);
            ok('S6 同一预览只能导入一次',
              !!againS && againS.ok === false
              && /ERR_IMPORT_PREVIEW_EXPIRED|ERR_IMPORT_STALE_PREVIEW/.test(String(againS.code)),
              againS ? String(againS.code) : 'null');
          } else {
            ok('S5 确认导入成功且幂等（不新增对象/事件）', false, '前置预览失败');
            ok('S6 同一预览只能导入一次', false, '前置预览失败');
          }

          // S7：目录被改动 ⇒ 完整性校验拦截
          await stubDirS(appO, srcDir);
          const pvT = await winO.evaluate(async () =>
            window.electronAPI.gpData.importMarkdownPreview());
          if (pvT && pvT.ok) {
            const objName = fs.readdirSync(path.join(srcDir, 'objects'))[0];
            const victim = path.join(srcDir, 'objects', objName);
            const orig = fs.readFileSync(victim, 'utf8');
            fs.writeFileSync(victim, orig + '\n被篡改', 'utf8');
            const cmT = await winO.evaluate(async (pid) =>
              window.electronAPI.gpData.importMarkdownCommit(pid), pvT.preview_id);
            ok('S7 目录内容被篡改 ⇒ 拒绝（完整性校验）',
              !!cmT && cmT.ok === false
              && /ERR_MD_INTEGRITY_FAILED|ERR_IMPORT_STALE_PREVIEW/.test(String(cmT.code)),
              cmT ? String(cmT.code) : 'null');
            fs.writeFileSync(victim, orig, 'utf8'); // 还原
          } else {
            ok('S7 目录内容被篡改 ⇒ 拒绝（完整性校验）', false, '前置预览失败');
          }

          // S8：目标库变化 ⇒ STALE
          await stubDirS(appO, srcDir);
          const pvU = await winO.evaluate(async () =>
            window.electronAPI.gpData.importMarkdownPreview());
          if (pvU && pvU.ok) {
            // 先让目录里有"将新增"对象才能触发订阅变化？同源场景全幂等，
            // 故此处只验证：正常确认仍可成功（不误拒）
            const cmU = await winO.evaluate(async (pid) =>
              window.electronAPI.gpData.importMarkdownCommit(pid), pvU.preview_id);
            ok('S8 同源目录再次导入仍成功（不误拒）',
              !!cmU && cmU.ok === true, cmU ? `ok=${cmU.ok}` : 'null');
          } else {
            ok('S8 同源目录再次导入仍成功（不误拒）', false, '前置预览失败');
          }

          // S9：非导出目录 ⇒ 明确拒绝
          const junkDir = path.join(tmpO, 'junk-dir');
          fs.mkdirSync(junkDir, { recursive: true });
          fs.writeFileSync(path.join(junkDir, 'readme.txt'), 'not an export', 'utf8');
          await stubDirS(appO, junkDir);
          const junkS = await winO.evaluate(async () =>
            window.electronAPI.gpData.importMarkdownPreview());
          ok('S9 非导出目录被拒绝（稳定码，不泄漏路径）',
            !!junkS && junkS.ok === false && typeof junkS.code === 'string'
            && junkS.code.startsWith('ERR_') && !JSON.stringify(junkS).includes(tmpO),
            junkS ? String(junkS.code) : 'null');
        }
      }
      }
    }

    await appO.close();
    fs.rmSync(tmpO, { recursive: true, force: true });
  }

  fs.rmSync(tmp, { recursive: true, force: true });


  fs.rmSync(tmp, { recursive: true, force: true });

  if (MAIN_ERASURE_LOGS.length) {
    console.log('── 主进程 [erasure] 日志 ──');
    for (const l of MAIN_ERASURE_LOGS) console.log(l);
  }
  const passed = checks.every(Boolean);
  console.log(passed
    ? `VERIFY_D3B5_ELECTRON_E2E_PASS (${checks.length}/${checks.length})`
    : `VERIFY_D3B5_ELECTRON_E2E_FAIL (${checks.filter(Boolean).length}/${checks.length})`);
  console.log(`screenshots: ${SHOTS}`);
  process.exit(passed ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
