#!/usr/bin/env node
/**
 * M6A A2 · Trusted AgentRun Broker Electron 真机纵切验收（closeout 版，收口卡 m01680）。
 *
 * 真实纵切：知识单元落库 → GetKnowledgeContextPackagePreview（主进程重算 + 活体投影承诺）
 *   → AgentRunStart（四重 CAS + 能力预检 + 一次性票据 + harness + 真实 Worker）
 *   → 确定性模型双（GP_AGENT_MODEL_BRIDGE_DELAY_MS 减速）→ ≤2 候选（越权被 gate 拦截）→ 汇总回执。
 *
 * closeout 补证：
 *   P0-1 投影承诺进预览/Start；P0-2 Start 立即 running + UI 真点取消 + PID 退出 + 无迟到覆盖；
 *   P0-3 Receipt 实测（worker_pid/temp_dir_cleaned/model_stats）；P0-5 迟到模型响应丢弃。
 *
 * 用法：node scripts/verify-m6a-a2-electron.cjs
 * 成功输出：VERIFY_M6A_A2_E2E_PASS (N assertions)
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');

// 宿主（DSH）可能注入 ELECTRON_RUN_AS_NODE=1，会让 electron.launch 直接失败——必须删掉
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const BRIDGE_DELAY_MS = 1000; // 慢模型桥：给「观察 running → 等在途轮次 → UI 点击取消」留出真实窗口

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) {
    throw new Error(`FAIL: ${name}${extra !== undefined ? ' | ' + JSON.stringify(extra).slice(0, 400) : ''}`);
  }
  pass += 1;
  console.log(`ok ${pass} - ${name}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    if (opts.filePath) {
      // 与 M5B E2E 同构：导入类处理器经 dialog.showOpenDialog 取文件路径，这里打桩直连。
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [opts.filePath] });
    }
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __threw: 'NO_HANDLER:' + opts.channel };
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (error) {
      return { __threw: String((error && error.message) || error) };
    }
  }, { channel, arg, filePath, canceled });
}

async function cmd(app, command, input, key) {
  const res = await invoke(app, 'gp:data:command', { command, scope: 'local', input, idempotencyKey: key });
  if (res && res.__threw) throw new Error(`${command} threw: ${res.__threw}`);
  return res;
}

/** 解析可用的 Electron 可执行文件：优先正常安装的 electron 包；pnpm 忽略构建时会挪到 .ignored_electron。 */
function resolveElectronExecutable() {
  try {
    const p = require('electron');
    if (typeof p === 'string' && fs.existsSync(p)) return p;
  } catch { /* fallthrough */ }
  const ignored = path.join(ROOT, 'node_modules', '.ignored_electron', 'dist', 'electron.exe');
  if (fs.existsSync(ignored)) return ignored;
  throw new Error('未找到可用 Electron 可执行文件（node_modules/electron 未安装且无 .ignored_electron 回退）');
}

async function launch(tmp, name) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    executablePath: resolveElectronExecutable(),
    env: { ...process.env, ELECTRON_MODE: 'prod', GP_AGENT_MODEL_BRIDGE_DELAY_MS: String(BRIDGE_DELAY_MS) },
    args: [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  return { app, win, ud };
}

async function sessionOf(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}

function allObjects(s) {
  return s.objects || (s.projection && s.projection.objects) || [];
}

/** 生成知识来源文档（与 M5B 验收笔记同构，16 条可提取知识点）。 */
function writeSampleNotes(tmp) {
  const lines = [
    '# 受控思辨验收笔记', '',
    '## 方法一', '',
    '要求：学习前先明确本次要解决的具体问题。',
    '方法：把新材料和已有经验做对比，记录差异。',
    '步骤：先通读一遍，再逐段提问，最后合上书复述。',
    '注意：疲劳时只做复习，不开新材料。',
    '原则：每次学习结束必须写下三条收获。',
    '',
    '## 方法二', '',
    '要求：练习题做完必须核对答案并标注错因。',
    '方法：错题按知识点点分类，而不是按章节。',
    '步骤：先独立重做错题，再对照解析，最后改写题目条件。',
    '注意：连续三次做对的错题移出待复习清单。',
    '原则：每周固定一个时间块专门处理错题本。',
    '',
    '## 方法三', '',
    '要求：向他人讲解之前先自己完整推演一遍。',
    '方法：讲解时先给整体框架，再补细节例子。',
    '步骤：先讲问题背景，再讲解法，最后讲容易错的地方。',
    '注意：听众卡住时先回到上一个共同理解点。',
    '原则：讲解结束后立即收集反馈并修订讲稿。',
  ];
  const file = path.join(tmp, 'a2-notes.md');
  fs.writeFileSync(file, lines.join('\n'), 'utf-8');
  return file;
}

/** 导入知识来源文档并确认 n 条知识单元（IPC 直连）。返回确认的 unit id 列表。 */
async function seedKnowledgeUnits(app, win, sampleFile, count, tag) {
  const prev = await invoke(app, 'gp:data:syllabus-preview', null, sampleFile, false);
  if (!prev || prev.ok !== true || !prev.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(prev).slice(0, 200));
  const persist = await invoke(app, 'gp:data:syllabus-persist', { previewId: prev.previewId, sourceDigest: prev.sourceDigest });
  if (!persist || persist.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(persist).slice(0, 200));
  const s0 = await sessionOf(win);
  const objs = allObjects(s0);
  const doc = objs.filter((o) => o.type === 'document').find((d) => (d.title || '').includes('受控思辨验收笔记'))
    || objs.filter((o) => o.type === 'document').pop();
  if (!doc) throw new Error('来源文档未落库: ' + JSON.stringify(objs.map((o) => o.type)));
  const preview = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  if (!preview || preview.ok !== true || !(preview.points || []).length) throw new Error('knowledge-preview 失败: ' + JSON.stringify(preview).slice(0, 200));
  const points = preview.points;
  const confirmed = [];
  for (let i = 0; i < Math.min(count, points.length); i++) {
    const p = points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id,
      source_digest: preview.source_digest,
      content: p.content,
      knowledge_kind: p.kind,
      line_number: p.lineNumber ?? 0,
      paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0,
      excerpt: p.excerpt ?? '',
    }, `${tag}-propose-${i}`);
    if (!propose || propose.ok !== true || !(propose.record || (propose.objects || [])[0])) {
      throw new Error(`ProposeKnowledgeUnit#${i} 失败: ` + JSON.stringify(propose).slice(0, 200));
    }
    const proposalId = (propose.record && propose.record.id) || propose.objects[0].id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, `${tag}-confirm-${i}`);
    if (!confirm || confirm.ok !== true) throw new Error(`ConfirmKnowledgeUnit#${i} 失败: ` + JSON.stringify(confirm).slice(0, 200));
    const unit = (confirm.objects || []).find((o) => o.type === 'knowledge_unit') || confirm.object;
    if (!unit || !unit.id) throw new Error(`ConfirmKnowledgeUnit#${i} 未产出 knowledge_unit`);
    confirmed.push(unit.id);
  }
  return confirmed;
}

const TERMINAL = new Set(['completed', 'stopped', 'cancelled', 'failed', 'termination_pending']);

/** 轮询单运行状态至终态（P0-2：Start 只返回 running，终态靠 AgentRunStatus(run_id) 轮询）。 */
async function awaitRunTerminal(app, runId, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await cmd(app, 'AgentRunStatus', { run_id: runId }, 'a2-poll');
    if (res && res.ok === true && res.run) {
      last = res.run;
      if (TERMINAL.has(res.run.status)) return last;
    }
    await sleep(250);
  }
  throw new Error('awaitRunTerminal 超时: ' + JSON.stringify(last && last.status));
}

/** 轮询直到该运行出现实测 worker_pid（Worker 已 spawn）。 */
async function awaitWorkerPid(app, runId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await cmd(app, 'AgentRunStatus', { run_id: runId }, 'a2-poll-pid');
    const pid = res && res.ok === true && res.run ? res.run.worker_pid : null;
    if (Number.isInteger(pid) && pid > 0) return pid;
    await sleep(150);
  }
  throw new Error('awaitWorkerPid 超时（Worker 未 spawn）');
}

async function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  console.log('=== M6A A2 · Trusted AgentRun Broker Electron E2E（closeout） ===');

  // 静态预检：窗口/webContents 销毁必须接到 Broker closeWindow（P0-2 窗口关闭自动取消的接线证据）。
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf-8');
  ok('接线：webContents destroyed → Broker closeWindow', /destroyed/.test(mainSrc) && /closeWindow/.test(mainSrc));
  ok('接线：窗口关闭 → Broker closeAll', /closeAll\(\)/.test(mainSrc));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-a2-e2e-'));
  let app = null;
  try {
    const sampleFile = writeSampleNotes(tmp);
    console.log('[stage] launching electron (slow bridge ' + BRIDGE_DELAY_MS + 'ms/round)...');
    const launched = await launch(tmp, 'ud');
    app = launched.app;
    const win = launched.win;
    console.log('[stage] app launched; seeding knowledge units...');

    // 1. 种子：2 条已确认知识单元（真实落库）。
    const units = await seedKnowledgeUnits(app, win, sampleFile, 2, 'a2');
    ok('种子：2 条知识单元已确认', units.length === 2, units);
    console.log('[stage] seeded:', units.join(','));

    // 2. 预览：主进程重算 Context Package + 活体投影承诺（renderer 不见正文）。
    console.log('[stage] preview...');
    const preview = await cmd(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'deliberation',
      anchor: { type: 'knowledge_unit', id: units[0] },
      selected_ids: [units[1]],
    }, 'a2-preview');
    ok('预览：Context Package 重算成功', preview && preview.ok === true && preview.context_package, preview && preview.code);
    const cp = preview.context_package;
    const requestedIds = Array.from(new Set([cp.anchor.id, ...cp.selected_items.map((it) => it.object_id)]));
    ok('预览：活体投影承诺可见（P0-1）', preview.agent_projection && typeof preview.agent_projection.projection_commitment === 'string'
      && preview.agent_projection.projection_commitment.startsWith('sha256:')
      && Array.isArray(preview.agent_projection.requested_ids)
      && Array.isArray(preview.agent_projection.delivered_ids)
      && preview.agent_projection.requested_ids.length === requestedIds.length
      && preview.agent_projection.delivered_ids.length === preview.agent_projection.entry_count, preview.agent_projection);

    // 3. 正例（IPC）：四重 CAS 全对 → Start 立即 running → 轮询至终态 → 完整候选与实测回执。
    console.log('[stage] agent run start (real worker, slow bridge)...');
    const startInput = {
      purpose: 'deliberation',
      anchor: { type: 'knowledge_unit', id: units[0] },
      selected_ids: [units[1]],
      expected_commitment: cp.selection_commitment,
      expected_projection_commitment: preview.agent_projection.projection_commitment,
      expected_generation: preview.generation,
      expected_delivered_ids: requestedIds,
    };
    const start = await cmd(app, 'AgentRunStart', startInput, 'a2-run-1');
    ok('运行：Start 立即返回（P0-2）', start && start.ok === true && start.run, start && start.code);
    ok('运行：立即 status=running', start.run.status === 'running', start.run.status);
    ok('运行：run_id 已签发', typeof start.run.run_id === 'string' && start.run.run_id.length > 0);
    const finalRun = await awaitRunTerminal(app, start.run.run_id);
    ok('运行：终态=completed（A0 词汇）', finalRun.status === 'completed', finalRun.status);
    ok('运行：恰好 1 个合法候选', finalRun.candidates.length === 1, finalRun.candidates.length);
    ok('运行：候选为待确认（pending，不晋升）', finalRun.candidates[0].status === 'pending');
    ok('运行：候选绑定预览 commitment', finalRun.selection_commitment === cp.selection_commitment);
    ok('运行：候选来源在送达范围内', finalRun.candidates[0].source_object_ids.every((id) => finalRun.delivered_ids.includes(id)));
    ok('运行：越权工具调用被 gate 拦截并审计', finalRun.permission_denials.length >= 1, finalRun.permission_denials.length);
    ok('运行：票据已一次性消费', finalRun.ticket_consumed === true);
    ok('运行：确定性模型双（3 轮 1 次真实工具）', finalRun.steps.provider_requests === 3 && finalRun.steps.tool_calls === 1, finalRun.steps);
    ok('运行：回执含实测 worker_pid（P0-3）', Number.isInteger(finalRun.worker_pid) && finalRun.worker_pid > 0, finalRun.worker_pid);
    ok('运行：临时目录实查已清理（P0-3）', finalRun.temp_dir_cleaned === true, finalRun.temp_dir_cleaned);
    ok('运行：模型桥统计实证 3 起始（P0-5）', finalRun.model_stats && finalRun.model_stats.started === 3 && finalRun.model_stats.completed === 3, finalRun.model_stats);

    // 4. 反例：commitment / delivered_ids / 投影承诺 漂移 → 零启动。
    const stale = await cmd(app, 'AgentRunStart', { ...startInput, expected_commitment: `sha256:${'0'.repeat(64)}` }, 'a2-run-2');
    ok('反例：commitment 漂移→零启动', stale && stale.ok === false && stale.code === 'ERR_AGENT_PREVIEW_STALE', stale && stale.code);
    const drift = await cmd(app, 'AgentRunStart', { ...startInput, expected_delivered_ids: requestedIds.slice(0, -1) }, 'a2-run-3');
    ok('反例：delivered_ids 漂移→零启动', drift && drift.ok === false && drift.code === 'ERR_AGENT_DELIVERED_IDS_STALE', drift && drift.code);
    const projStale = await cmd(app, 'AgentRunStart', { ...startInput, expected_projection_commitment: `sha256:${'1'.repeat(64)}` }, 'a2-run-4');
    ok('反例：投影承诺漂移→零启动（P0-1）', projStale && projStale.ok === false && projStale.code === 'ERR_AGENT_PROJECTION_STALE', projStale && projStale.code);

    // 5. Broker 状态可见（受信窗口内）。
    const status = await cmd(app, 'AgentRunStatus', {}, 'a2-status');
    ok('状态：Broker 可观测', status && status.ok === true && status.broker && status.broker.adapter_version === 'm6a-adapter-v2', status && status.broker && status.broker.adapter_version);

    // 6. 空窗取消：无在跑运行时如实返回 false。
    const cancel = await cmd(app, 'AgentRunCancel', {}, 'a2-cancel');
    ok('取消：空窗如实返回 false', cancel && cancel.ok === true && cancel.cancelled === false, cancel && cancel.cancelled);

    // 7. UI 真点取消（P0-2 决定性证据）：选择锚点与参考范围 → 点击开始 → 观察 running →
    //    等实测 PID → 点击「立即取消」→ 终态 cancelled、PID 退出、无迟到候选/状态覆盖。
    console.log('[stage] UI cancel flow...');
    await win.locator('.gp-nav-item[data-page="knowledge"]').first().click();
    // 原生 <option> 在 Playwright 里恒为 hidden，须用 attached 判定「选项已加载」。
    await win.waitForSelector('#gp-kb-anchor-select option:nth-child(3)', { timeout: 15000, state: 'attached' });
    await win.locator('#gp-kb-anchor-select').selectOption(units[0]);
    await win.waitForSelector('[data-agent-run-panel]', { timeout: 15000 });
    // 把 units[1] 选入参考范围（锚点之外的第一个「选入候选范围」按钮）。
    const addButtons = win.locator('button:has-text("选入候选范围")');
    await addButtons.first().click();
    // 等预览（含投影承诺）随新参考范围重算落地，避免 start 用到旧预览的 CAS 四元组。
    await win.waitForTimeout(1500);
    await win.waitForSelector('[data-agent-run-start]', { timeout: 15000 });
    await win.locator('[data-agent-run-start]').click();
    await win.waitForSelector('[data-agent-run-status="running"]', { timeout: 15000 });
    const uiRunId = await win.locator('[data-agent-run-result]').getAttribute('data-agent-run-result');
    ok('UI：实验入口可真实启动运行（running 可见）', typeof uiRunId === 'string' && uiRunId.length > 0, uiRunId);
    const uiPid = await awaitWorkerPid(app, uiRunId);
    ok('UI：运行中 Worker 已 spawn（实测 PID）', Number.isInteger(uiPid) && uiPid > 0, uiPid);
    // 等到模型桥至少进入第 2 轮（第 1 轮已完成、第 2 轮在途）再取消，
    // 确保「父进程模型桥同步中断」有决定性证据（abort 命中在途请求）。
    let bridgeStarted = 0;
    for (let i = 0; i < 200; i += 1) {
      const snap = await cmd(app, 'AgentRunStatus', { run_id: uiRunId }, 'a2-poll-bridge');
      bridgeStarted = snap && snap.run && snap.run.model_stats ? snap.run.model_stats.started : 0;
      if (bridgeStarted >= 2) break;
      await sleep(100);
    }
    ok('UI：取消前模型桥已进入第 2 轮（在途请求可被 abort）', bridgeStarted >= 2, bridgeStarted);
    await win.locator('[data-agent-run-cancel]').click();
    const uiFinal = await awaitRunTerminal(app, uiRunId);
    ok('UI：点击取消→终态 cancelled', uiFinal.status === 'cancelled', uiFinal.status);
    ok('UI：取消后零候选（无迟到候选）', uiFinal.candidates.length === 0, uiFinal.candidates.length);
    ok('UI：取消后真实 PID 已退出（P0-2）', !(await pidAlive(uiPid)), `pid=${uiPid}`);
    ok('UI：父进程模型桥同步中断（P0-5）', uiFinal.model_stats && uiFinal.model_stats.aborted >= 1, uiFinal.model_stats);
    // 无迟到覆盖：取消后再观察 2s，状态与候选保持稳定。
    await sleep(2000);
    const late = await cmd(app, 'AgentRunStatus', { run_id: uiRunId }, 'a2-late');
    ok('UI：无迟到状态/候选覆盖（P0-5）', late.run.status === 'cancelled' && late.run.candidates.length === 0, late.run.status);
    // 产品文案已收口：面板标为「运行详情」，结果区明说「这里只展示草稿，确认后才会保存；本页不直接收录。」
    // 断言口径仍是「只读、无晋升入口」：文案只许展示草稿，且面板里不能出现晋升按钮。
    const runPanel = win.locator('section[aria-label="运行详情"]');
    const runText = await runPanel.innerText();
    ok('UI：候选仅供查看（无晋升入口文案）',
      /只展示草稿/.test(runText) && /本页不直接收录/.test(runText)
      && (await runPanel.locator('[data-agent-promote], button:has-text("收录")').count()) === 0,
      runText.split('\n').slice(-2).join(' / '));

    console.log(`\nVERIFY_M6A_A2_E2E_PASS (${pass} assertions)`);
  } finally {
    if (app) {
      try { await app.close(); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('VERIFY_M6A_A2_E2E_FAIL:', err && err.message ? err.message : err);
  process.exitCode = 1;
});
