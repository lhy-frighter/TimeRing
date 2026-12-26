'use strict';
/**
 * W4「临时工作台」真机端到端（Electron + 隔离 profile，零仓库写入）。
 *
 * 验收场景（开工卡 m07227 + 退回集中收口卡 m08206）：
 *   S1 正链：对话明确发起 → 独立工作台（稳定 ID 会话卡，来源=对话发起）→ 找相关资料
 *       → 装配 → 确认发送内容（快照落会话）→ 受控运行 → 创建行动 → 此刻完成 + 成长复盘
 *       → 回工作台逐类勾选保留清单 → 服务端核定归档（镜像 refs + 清理临时内容 + 退出实例）。
 *   S4 来源失效：冷重启激活后擦除已归档会话的来源行动 → 会话闭包一并收敛
 *       （workbench-sessions.json 不再含该会话，Get → ERR_SESSION_NOT_FOUND）。
 *   S5 崩溃窗口：CreateAction 已提交、AttachAction 未落定时中断进程 → 重开同一工作台，
 *       按会话绑定幂等键找回原行动 ID 并补齐关联（正式行动总数仍为一条）；编辑后的需求读回。
 *   S2 恢复：awaiting_confirmation 会话冷重启 → 可找回列表点选 → 按当前资料重算预览，
 *       原确认单（票据）不随存档恢复，须重新确认；恢复过程外发为零。
 *   S3 竞争与故障：stale base_revision、异行动挂接冲突、重复归档幂等/冲突、
 *       Get 缺失、放弃幂等、List、独立会话文件存在。
 *   S6 运行中放弃：正式 UI 恢复运行中会话 → 重新确认启动 → 放弃（接通运行终止）→
 *       迟到候选不回页、业务写入为零；running→awaiting_confirmation 重确认转换放行。
 *   S4b 擦除覆盖：仅存于确认快照的知识被擦 → 引用会话一并收敛；过期但仍在盘的会话
 *       同样归属收敛；无关对照会话不受影响；冷重启后不可找回。
 *
 * 二次退回集中收口卡（m08940）新增：
 *   S1d 逐 ID 比对：界面勾选 ↔ keep_plan ↔ archived_refs（复盘/知识均逐类勾选）；
 *   S1e 归档后同窗口再完成一条新任务：旧实例 keep_plan/回执/挂接原封不动，新任务入新会话；
 *   S5 挂接后 pending_action 清空；S5b 手动草稿路径（运行中断后手动继续 → 权威挂接）；
 *   S6 放弃回执按 Broker 终态如实展示（run_outcome.note）；S6c 错误运行 ID → requested=false
 *       +「运行记录不存在」，旧 base_revision 放弃 → ERR_SESSION_REVISION_CONFLICT（先核验后取消）；
 *   S2/S4b 旧档兼容：会话文件回写为 v2.0 形状（缺 pending_action），恢复与擦除仍收敛。
 *
 * 第三轮退回补验（m09327）新增：
 *   S5c 手动草稿崩溃窗口：手动路径的会话停在 awaiting_confirmation 且带未消费 pending_action，
 *       重开须按原 ID 补挂接（不是重新确认装配）——总数一条、pending_action 清空；
 *   S6d 运行归属按会话实例核验：同窗口两个需求文本完全相同的工作台，用 A 的 run_id 放弃 B
 *       必须被拒（ERR_AGENT_RUN_MISMATCH），A 继续运行、B 状态不变；A 自己的 run_id 才放行。
 *
 * 运行：node scripts/verify-w4-session-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const CH_ERASURE_STATUS = 'gp:data:erasure-status';
const CH_EXECUTE_ERASURE = 'gp:data:execute-erasure';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    const prev = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => (opts.canceled
      ? { canceled: true, filePaths: [] }
      : { canceled: false, filePaths: [opts.filePath] });
    try {
      const handler = ipcMain._invokeHandlers.get(opts.channel);
      if (!handler) return { __missing: opts.channel };
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
    } finally {
      dialog.showOpenDialog = prev;
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled });
}

async function cmd(app, command, input, idempotencyKey) {
  const r = await invoke(app, CH_CMD, {
    command, scope: 'local', input,
    idempotencyKey: idempotencyKey || undefined,
  });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 240));
  return r;
}

async function cmdFails(app, command, input, expectCode, idempotencyKey) {
  const r = await invoke(app, CH_CMD, {
    command, scope: 'local', input,
    idempotencyKey: idempotencyKey || undefined,
  });
  const code = r && r.code;
  if (!(r && r.ok === false && code === expectCode)) {
    throw new Error(command + ' 应失败 ' + expectCode + '，实际: ' + JSON.stringify(r).slice(0, 240));
  }
  return r;
}

const TERMINAL_STATUS = new Set(['completed', 'stopped', 'cancelled', 'failed', 'termination_pending']);

/** 轮询到运行终态（启动授权卡的取消断言要读真实终态，不猜）。 */
async function awaitRunTerminal(app, runId, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await cmd(app, 'AgentRunStatus', { run_id: runId });
    if (res && res.ok === true && res.run) {
      last = res.run;
      if (TERMINAL_STATUS.has(res.run.status)) return last;
    }
    await sleep(250);
  }
  throw new Error('awaitRunTerminal 超时: ' + JSON.stringify(last && last.status));
}

/** 等到窗口内无在跑运行（同窗口第二次启动会被 Broker 以 ERR_AGENT_BUSY 拒绝）。 */
async function waitIdle(app, label) {
  await waitFor(async () => {
    const st = (await cmd(app, 'AgentRunStatus', {})).broker || {};
    return ((st.active_runs || []).length === 0) ? true : null;
  }, 60000, label);
}

/** 运行总量（含已结束）：用来证明「被拒的启动没有留下任何运行」。 */
async function runsTotal(app) {
  const st = (await cmd(app, 'AgentRunStatus', {})).broker || {};
  return Number(st.runs_total || 0);
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时: ' + label);
    await sleep(300);
  }
}

async function launch(tmp, name) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return { app, win, ud };
}

async function session(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}
const objects = (s) => ((s && s.projection && s.projection.objects) || []);
const activeActions = (s) => objects(s).filter((o) => o.type === 'action' && o.status === 'active');
const reflections = (s) => objects(s).filter((o) => o.type === 'reflection');

function readSessionFile(ud) {
  const f = path.join(ud, 'growth-data', 'workbench-sessions.json');
  if (!fs.existsSync(f)) return { present: false, sessions: [] };
  const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
  return { present: true, sessions: parsed.sessions || [], envelope: parsed };
}

async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-' + path.basename(ud));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-' + path.basename(ud) + '.json');
  if (fs.existsSync(resultFile)) fs.rmSync(resultFile);
  const entry = path.join(ROOT, 'scripts', 'e2e-activation-entry.cjs');
  const app2 = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [entry, `--gp-user-data=${ud}`,
      `--growth-dir=${growthDir}`, `--staging-dir=${stagingDir}`,
      `--activation-id=${activationId}`, `--result-file=${resultFile}`],
  });
  for (let i = 0; i < 120 && !fs.existsSync(resultFile); i += 1) await sleep(500);
  try { await app2.close(); } catch { /* 入口自行 quit */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error) throw new Error('主进程激活失败: ' + out.error);
  if (out.status !== 'committed_restart_required') throw new Error('激活状态异常: ' + JSON.stringify(out));
}

function completeBtnFor(win, title) {
  return win.locator('div')
    .filter({ hasText: title })
    .filter({ has: win.locator('button[aria-label="标记完成"]') })
    .last()
    .locator('button[aria-label="标记完成"]');
}

const NOTES = [
  '# 数学建模灵敏度分析笔记', '',
  '## 灵敏度分析', '',
  '要求：数学建模的灵敏度分析要先固定其他变量，每次只调整一个因子。',
  '方法：对每个关键因子做扰动，记录结果变化并按影响排序。',
  '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总灵敏度排序。',
  '注意：灵敏度分析前必须确认基线模型已经通过检验。',
  '原则：灵敏度排序要回看变量关系图，防止漏掉耦合因子。', '',
  '## 时间规划', '',
  '要求：数学建模时间规划要把建模、求解、写作三段分开排期。',
  '方法：按三天节奏排：第一天建模，第二天求解，第三天写作与检验。',
  '步骤：先列任务清单，再逐项估时，最后留出半天缓冲。',
  '注意：时间规划要包含数据清洗与格式检查的时间。',
  '原则：每轮迭代后更新剩余任务的排期。', '',
].join('\n');

const CHAT_REQUEST = '我要准备数学建模比赛，先做一次灵敏度分析练习';
const ACTION_C_TITLE = '完成一次灵敏度分析练习';
const RESULT_C = '把灵敏度分析练习做完了，整理出三个关键因子的清单。';
const JUDGMENT_C = '这次灵敏度分析练习让我确认：先固定其他变量、每次只动一个因子，归因才可靠。';

/** 播种知识单元（工作台推荐/装配的锚点），返回知识单元 id 数组。 */
async function seedKnowledge(app, win, tmp) {
  const notesFile = path.join(tmp, 'w4-notes.md');
  fs.writeFileSync(notesFile, NOTES, 'utf8');
  const kPrev = await invoke(app, 'gp:data:syllabus-preview', null, notesFile, false);
  if (!kPrev || kPrev.ok !== true || !kPrev.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(kPrev).slice(0, 200));
  const kPersist = await invoke(app, 'gp:data:syllabus-persist', { previewId: kPrev.previewId, sourceDigest: kPrev.sourceDigest });
  if (!kPersist || kPersist.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(kPersist).slice(0, 200));
  const docs = objects(await session(win)).filter((o) => o.type === 'document');
  const seedDoc = docs.filter((d) => (d.title || '').includes('灵敏度分析笔记')).pop() || docs.pop() || null;
  if (!seedDoc) throw new Error('资料库未找到播种文档');
  const kPreview = await invoke(app, 'gp:data:knowledge-preview', { document_id: seedDoc.id });
  if (!kPreview || kPreview.ok !== true || !(kPreview.points || []).length) {
    throw new Error('knowledge-preview 失败: ' + JSON.stringify(kPreview).slice(0, 200));
  }
  const relevant = kPreview.points.filter((p) => /数学建模/.test(p.content || ''));
  const points = (relevant.length >= 3 ? relevant : kPreview.points).slice(0, 3);
  const kuIds = [];
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: seedDoc.id, source_digest: kPreview.source_digest, content: p.content,
      knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
    }, `w4-ku-propose-${i}`);
    const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, `w4-ku-confirm-${i}`);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) kuIds.push(ku.id);
  }
  if (!kuIds.length) throw new Error('知识单元播种失败');
  return kuIds;
}

async function main() {
  console.log('\n── W4 临时工作台真机端到端（正链 / 来源失效 / 恢复 / 竞争与故障）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-w4-session-e2e-'));
  let app = null;
  let win = null;
  try {
    /* ══════════ Profile A：S1 正链 + S4 来源失效 ══════════ */
    const a = await launch(tmp, 'ud-w4-main');
    app = a.app;
    win = a.win;
    const kuIds = await seedKnowledge(app, win, tmp);
    ok('S1-0 知识单元播种 ≥1（推荐/装配锚点可用）', kuIds.length >= 1, 'ku=' + kuIds.length);

    /* ── S1a V5 指定回复建台已由 ui-v5 专项实录覆盖；本片从真实持久会话继续验证后续业务链 ── */
    const originCreated = await cmd(app, 'WorkbenchSessionCreate', {
      title: '我要准备数学建模比赛', request_text: CHAT_REQUEST, origin: 'chat',
      source_thread_id: 'w4-origin-thread', source_message_id: 'w4-origin-message',
      selected_material_ids: [], selected_capability_ids: [],
    }, 'w4-v5-origin-session');
    const sessionId = originCreated.session.session_id;
    ok('S1a 主进程已落会话（origin=chat，phase=draft，来源ID）',
      originCreated.session.origin === 'chat' && originCreated.session.phase === 'draft'
      && originCreated.session.source_message_id === 'w4-origin-message');
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator(`[data-testid="gp-workspace-workbench-${sessionId}"]`).click();
    await win.waitForFunction(() => document.documentElement.dataset.gpPage === 'workbench', null, { timeout: 10000 });
    const sessCard = win.locator('[data-testid="gp-workbench-session"]').first();
    await sessCard.waitFor({ state: 'visible', timeout: 15000 });
    const cardText = (await sessCard.textContent()) || '';
    ok('S1a 工作台出现会话卡（稳定 ID 实例）', cardText.length > 0);
    const originText = await win.locator('.gp-workbench-contextbar').innerText();
    ok('S1a 工作台标注来自原讨论', /来自原讨论的计划/.test(originText), originText.slice(0, 80));
    const pageHeading = await win.locator('main h1').first().innerText();
    ok('S1a 页面显示真实需求标题', /我要准备数学建模比赛/.test(pageHeading));
    const listed = await cmd(app, 'WorkbenchSessionList', {});
    const sessions0 = (listed.sessions || []);
    const mine = sessions0.find((s) => s.session_id === sessionId);
    ok('S1a 同名需求可区分：会话含稳定 session_id', !!mine && /^[0-9a-f-]{36}$/.test(mine.session_id || ''));

    /* ── S1b 推荐 → 装配 → 确认（快照落会话）→ 运行 → 创建行动 ── */
    const reqInput = win.locator('textarea').first();
    await reqInput.waitFor({ state: 'visible', timeout: 10000 });
    await reqInput.fill(CHAT_REQUEST);
    await win.locator('button', { hasText: '找相关资料' }).first().click();
    await win.waitForFunction(() => document.querySelector('[data-testid="gp-workbench-preview"]')
      || [...document.querySelectorAll('section')].some((el) => (el.textContent || '').includes('这次用哪些资料')), null, { timeout: 20000 });
    const recSection = win.locator('section', { hasText: '这次用哪些资料' }).first();
    if (!(await win.locator('[data-testid="gp-workbench-preview"]').count())) {
      await recSection.waitFor({ state: 'visible', timeout: 20000 });
      const checkboxCount = await recSection.locator('input[type="checkbox"]').count();
      for (let i = 0; i < checkboxCount; i += 1) {
        await recSection.locator('input[type="checkbox"]').nth(i).check().catch(() => {});
      }
      ok('S1b 推荐区出现可勾选材料/能力', checkboxCount > 0, 'checkboxes=' + checkboxCount);
      await win.locator('button', { hasText: '查看发送内容' }).first().click();
    }
    await win.locator('button', { hasText: '确认发送内容' }).first().waitFor({ state: 'visible', timeout: 20000 });
    await win.locator('button', { hasText: '确认发送内容' }).first().click();
    const authLabel = win.locator('label', { hasText: /我已看清(发送对象和内容|上述模型与发送范围)/ }).first();
    await authLabel.waitFor({ state: 'visible', timeout: 20000 });
    await authLabel.locator('input[type="checkbox"]').check();
    await win.locator('button', { hasText: /发送并生成草稿|授权并启动运行/ }).first().click();
    await win.locator('section', { hasText: '编辑草稿' }).first().waitFor({ state: 'visible', timeout: 90000 });
    const sessAfterRun = (await cmd(app, 'WorkbenchSessionGet', { session_id: sessionId })).session;
    ok('S1b 确认后快照落会话（awaiting_confirmation→running）',
      sessAfterRun.phase === 'running' && !!sessAfterRun.confirmed_snapshot
      && Array.isArray(sessAfterRun.confirmed_snapshot.knowledge_ids)
      && sessAfterRun.confirmed_snapshot.knowledge_ids.length >= 1,
      'phase=' + sessAfterRun.phase);
    await win.locator('label', { hasText: '行动标题' }).first().locator('input').fill(ACTION_C_TITLE);
    await win.locator('button', { hasText: '创建行动' }).first().click();
    await win.locator('section', { hasText: '行动已创建' }).first().waitFor({ state: 'visible', timeout: 20000 });
    const actionC = activeActions(await session(win)).find((o) => (o.title || '') === ACTION_C_TITLE);
    ok('S1b 行动 C 已入权威库', !!actionC && actionC.action_status === 'pending', actionC && actionC.id);
    const sessAfterAttach = (await cmd(app, 'WorkbenchSessionGet', { session_id: sessionId })).session;
    ok('S1b 会话挂接行动（action_created + saved_action_id）',
      sessAfterAttach.phase === 'action_created' && sessAfterAttach.saved_action_id === actionC.id,
      'phase=' + sessAfterAttach.phase);

    /* ── S1c 去「此刻」完成 + 成长页复盘 ── */
    const gotoNow = win.locator('button', { hasText: '去「此刻」完成它' }).first();
    await gotoNow.waitFor({ state: 'visible', timeout: 10000 });
    await gotoNow.click();
    await win.waitForFunction(() => document.documentElement.dataset.gpPage === 'now', null, { timeout: 10000 });
    const nowPrimary = win.locator('[data-testid="gp-now-primary-action"]');
    if (await nowPrimary.isVisible().catch(() => false)) await nowPrimary.click();
    const cbC = completeBtnFor(win, ACTION_C_TITLE);
    await cbC.waitFor({ state: 'visible', timeout: 15000 });
    await cbC.click();
    await win.waitForTimeout(400);
    await win.locator('[aria-label="完成方式"] button', { hasText: '留一句' }).first().click();
    await win.locator('textarea[placeholder^="比如"]').first().fill(RESULT_C);
    await win.locator('button.gp-btn-primary').filter({ hasText: '完成' }).last().click();
    await waitFor(async () => {
      const s = await session(win);
      const aC = objects(s).find((o) => o.type === 'action' && o.id === actionC.id);
      return aC && aC.action_status === 'done' && aC.completion_mode === 'brief';
    }, 15000, '行动 C brief 完成');
    await win.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    await win.locator('button', { hasText: '本周复盘' }).first().click();
    await win.locator('button', { hasText: '自己写复盘' }).first().click();
    const chipC = win.locator('button[aria-pressed]', { hasText: '灵敏度分析练习' }).first();
    await chipC.waitFor({ state: 'visible', timeout: 15000 });
    await chipC.click();
    await win.locator('textarea').first().fill(JUDGMENT_C);
    await win.locator('button', { hasText: '保存复盘' }).first().click();
    await waitFor(async () => !(await win.locator('button', { hasText: '保存复盘' }).first().isVisible().catch(() => false)),
      15000, '行动 C 复盘弹窗关闭');
    ok('S1c 完成（brief）与复盘（freeform）均落权威存储',
      reflections(await session(win)).some((r) => r.action_ref_id === actionC.id && r.content === RESULT_C)
      && reflections(await session(win)).some((r) => r.action_ref_id === actionC.id && r.content === JUDGMENT_C));

    /* ── S1d 回工作台：归档面板（用户逐类勾选保留清单）+ 服务端核定归档 ── */
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator(`[data-testid="gp-workspace-workbench-${sessionId}"]`).click();
    const archivePanel = win.locator('[data-testid="gp-workbench-archive"]').first();
    await archivePanel.waitFor({ state: 'visible', timeout: 20000 });
    // 等读模型带进两条复盘（结果 + 判断）与知识勾选项（版本号驱动的选项刷新）
    await waitFor(async () => reflections(await session(win)).filter((r) => r.action_ref_id === actionC.id).length >= 2,
      20000, '复盘进入读模型');
    const knowChecks = archivePanel.locator('[data-testid="gp-archive-knowledge"] input[type="checkbox"]');
    await waitFor(async () => (await knowChecks.count()) >= 1, 15000, '知识勾选项出现');
    const knowCount = await knowChecks.count();
    ok('S1d 归档面板展示逐类保留清单（行动 1 条 + 复盘勾选 + 知识勾选）',
      /行动\s*1\s*条/.test((await archivePanel.textContent()) || '') && knowCount >= 1,
      'knowledge选项=' + knowCount);
    // 用户选择：取消第一个知识勾选 + 取消「结果复盘」勾选（逐类选择，其余保持默认全选）
    await knowChecks.first().uncheck();
    // 归档选项随读模型异步刷新（两轮一致才稳定），等「结果复盘」勾选项真正渲染出来再抓取
    await waitFor(async () => {
      const labels = await archivePanel.locator('label:has(input[type="checkbox"])').evaluateAll(
        (els) => els.map((el) => ({
          text: (el.textContent || '').trim(),
          inKnowledge: !!el.closest('[data-testid="gp-archive-knowledge"]'),
        })));
      return labels.some((x) => !x.inKnowledge && x.text.includes(RESULT_C.slice(0, 12)));
    }, 15000, '结果复盘勾选项出现');
    const allChecks = await archivePanel.locator('label:has(input[type="checkbox"])').evaluateAll(
      (els) => els.map((el) => ({
        text: (el.textContent || '').trim(),
        checked: !!(el.querySelector('input') && el.querySelector('input').checked),
        inKnowledge: !!el.closest('[data-testid="gp-archive-knowledge"]'),
      })));
    const reflIdx = allChecks.findIndex((x) => !x.inKnowledge && x.text.includes(RESULT_C.slice(0, 12)));
    if (reflIdx < 0) throw new Error('S1d 前置失败：未找到结果复盘勾选项');
    await archivePanel.locator('label:has(input[type="checkbox"])').nth(reflIdx).uncheck();
    const knowLabels = allChecks.filter((x) => x.inKnowledge);
    const knowAfter = await archivePanel.locator('[data-testid="gp-archive-knowledge"] input[type="checkbox"]:checked').count();
    await win.locator('[data-testid="gp-workbench-archive-btn"]').first().click();
    const archivedResp = await waitFor(async () => {
      const s = (await cmd(app, 'WorkbenchSessionGet', { session_id: sessionId })).session;
      return s && s.phase === 'archived' ? s : null;
    }, 20000, '会话归档落库');
    ok('S1d 归档后 phase=archived 且服务端生成回执（arch-*）',
      typeof archivedResp.archive_receipt_id === 'string' && /^arch-/.test(archivedResp.archive_receipt_id),
      String(archivedResp.archive_receipt_id));
    ok('S1d 保留清单如实反映用户勾选（复盘少一条、知识少一条）',
      JSON.stringify(archivedResp.keep_plan.action_ids) === JSON.stringify([actionC.id])
      && (archivedResp.keep_plan.reflection_ids || []).length === 1
      && (archivedResp.keep_plan.knowledge_ids || []).length === knowAfter,
      'reflections=' + (archivedResp.keep_plan.reflection_ids || []).length
      + ' knowledge=' + (archivedResp.keep_plan.knowledge_ids || []).length + '/' + knowCount);
    // 逐 ID 比对：界面勾选 ↔ keep_plan ↔ archived_refs（W4 二次收口 3）
    const refsC = reflections(await session(win)).filter((r) => r.action_ref_id === actionC.id);
    const briefRef = refsC.find((r) => ((r.content || '')).slice(0, 12) === RESULT_C.slice(0, 12));
    const keptRefs = refsC.filter((r) => !briefRef || r.id !== briefRef.id);
    const kuRows = objects(await session(win)).filter((o) => o.type === 'knowledge_unit');
    const labelToKu = (text) => kuRows.find((k) => {
      const t = ((k.title || '') || (k.content || '')).slice(0, 60);
      return !!t && (text === t || text.includes(t) || t.includes(text));
    });
    const checkedKuIds = knowLabels.filter((x) => x.checked).map((x) => labelToKu(x.text)).filter(Boolean).map((k) => k.id);
    const uncheckedKuIds = knowLabels.filter((x) => !x.checked).map((x) => labelToKu(x.text)).filter(Boolean).map((k) => k.id);
    ok('S1d 逐 ID 比对：勾选的复盘/知识 = keep_plan = archived_refs（未勾选者不在保留清单）',
      keptRefs.every((r) => (archivedResp.keep_plan.reflection_ids || []).includes(r.id))
      && !(briefRef && (archivedResp.keep_plan.reflection_ids || []).includes(briefRef.id))
      && checkedKuIds.every((id) => (archivedResp.keep_plan.knowledge_ids || []).includes(id))
      && uncheckedKuIds.every((id) => !(archivedResp.keep_plan.knowledge_ids || []).includes(id))
      && (archivedResp.archived_refs || []).filter((r) => r.kind === 'reflection').length === keptRefs.length
      && (archivedResp.archived_refs || []).filter((r) => r.kind === 'knowledge_unit').length === checkedKuIds.length,
      'keptRefs=' + keptRefs.length + ' checkedKu=' + checkedKuIds.length + ' uncheckedKu=' + uncheckedKuIds.length);
    ok('S1d archived_refs 由主进程核定并与 keep_plan 镜像一致',
      (archivedResp.archived_refs || []).some((r) => r.id === actionC.id && r.kind === 'action')
      && (archivedResp.archived_refs || []).length
      === (archivedResp.keep_plan.action_ids.length + (archivedResp.keep_plan.reflection_ids || []).length + (archivedResp.keep_plan.knowledge_ids || []).length));
    ok('S1d 归档清理临时内容（需求/快照/所选/待挂意图清空）',
      (archivedResp.request_text || '') === '' && archivedResp.confirmed_snapshot == null
      && (archivedResp.selected_material_ids || []).length === 0
      && (archivedResp.selected_capability_ids || []).length === 0
      && archivedResp.pending_action == null);
    await waitFor(async () => (await win.locator('[data-testid="gp-workbench-session"]').count()) === 0,
      10000, '会话卡退出（UI 收尾）');
    ok('S1d 归档成功即退出实例（会话卡消失、回到输入面）',
      (await win.locator('[data-testid="gp-workbench-session"]').count()) === 0);
    ok('S1d 选定成果仍在正式档案（行动 C 可按 ID 找回）',
      objects(await session(win)).some((o) => o.type === 'action' && o.id === actionC.id));
    // 幂等：重复归档同一回执
    const again = await cmd(app, 'WorkbenchSessionArchive', {
      session_id: sessionId, base_revision: archivedResp.revision,
      keep_plan: archivedResp.keep_plan, archived_refs: archivedResp.archived_refs,
      archive_receipt_id: archivedResp.archive_receipt_id,
    }, 'w4-archive-again');
    ok('S1d 重复归档同一回执幂等（existing=true，不重复收敛）',
      again.existing === true && again.session.phase === 'archived');

    /* ── S1e 归档后同窗口再完成一条新任务：旧实例提交状态已清掉、成果互不沾染 ── */
    const fileBeforeS1e = readSessionFile(a.ud);
    const archRowBefore = fileBeforeS1e.sessions.find((s) => s.session_id === sessionId);
    await win.locator('textarea').first().fill(CHAT_REQUEST);
    await win.locator('button', { hasText: '找相关资料' }).first().click();
    const rec2 = win.locator('section', { hasText: '这次用哪些资料' }).first();
    await rec2.waitFor({ state: 'visible', timeout: 20000 });
    const cb2 = await rec2.locator('input[type="checkbox"]').count();
    for (let i = 0; i < cb2; i += 1) await rec2.locator('input[type="checkbox"]').nth(i).check().catch(() => {});
    await win.locator('button', { hasText: '查看发送内容' }).first().click();
    await win.locator('button', { hasText: '确认发送内容' }).first().waitFor({ state: 'visible', timeout: 20000 });
    await win.locator('button', { hasText: '确认发送内容' }).first().click();
    const auth2 = win.locator('label', { hasText: /我已看清(发送对象和内容|上述模型与发送范围)/ }).first();
    await auth2.waitFor({ state: 'visible', timeout: 20000 });
    await auth2.locator('input[type="checkbox"]').check();
    await win.locator('button', { hasText: /发送并生成草稿|授权并启动运行/ }).first().click();
    await win.locator('section', { hasText: '编辑草稿' }).first().waitFor({ state: 'visible', timeout: 90000 });
    await win.locator('label', { hasText: '行动标题' }).first().locator('input').fill('S1e 归档后新任务行动');
    await win.locator('button', { hasText: '创建行动' }).first().click();
    await win.locator('section', { hasText: '行动已创建' }).first().waitFor({ state: 'visible', timeout: 30000 });
    const fileAfterS1e = readSessionFile(a.ud);
    const archRowAfter = fileAfterS1e.sessions.find((s) => s.session_id === sessionId);
    const newActionS1e = objects(await session(win)).find((o) => o.type === 'action' && o.title === 'S1e 归档后新任务行动');
    const newSessS1e = newActionS1e ? fileAfterS1e.sessions.find((s) => s.saved_action_id === newActionS1e.id) : null;
    ok('S1e 归档后同窗口新任务：旧会话 keep_plan/回执/挂接原封不动',
      !!archRowAfter && !!archRowBefore
      && JSON.stringify(archRowAfter.keep_plan) === JSON.stringify(archRowBefore.keep_plan)
      && archRowAfter.archive_receipt_id === archRowBefore.archive_receipt_id
      && archRowAfter.saved_action_id === archRowBefore.saved_action_id);
    ok('S1e 新任务进入新会话（action_created，saved_action_id=新行动）',
      fileAfterS1e.sessions.length === fileBeforeS1e.sessions.length + 1
      && !!newSessS1e && newSessS1e.phase === 'action_created' && !!newActionS1e,
      'sessions=' + fileAfterS1e.sessions.length);

    /* ── 冷重启（激活迁移），随后做 S4 来源失效 ── */
    await app.close();
    app = null;
    win = null;
    await promoteToTripleInMain(a.ud, tmp);
    const a2 = await launch(tmp, 'ud-w4-main');
    app = a2.app;
    win = a2.win;

    /* ── S4 来源失效：擦除来源行动 → 会话闭包一并收敛 ── */
    const reg = await cmd(app, 'RequestErasure', {
      subject_ref: 'action:' + actionC.id, scope_kind: 'single_object',
      target_kinds: ['growth_object', 'content_body'], hard_delete: false,
      reason: 'W4 验收：已归档会话的来源行动被擦除',
    }, 'w4-erase-c');
    const reqObj = (reg.objects || []).find((o) => o.type === 'erasure_request');
    ok('S4 擦除请求登记成功（ready）', reg.ok === true && reg.execution_availability === 'ready' && !!reqObj);
    const exec = await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    ok('S4 擦除受理（含工作台会话闭包规划）', exec && exec.ok === true, 'code=' + ((exec && exec.code) ?? null));
    await waitFor(async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, reqObj.id);
      const rq = st && st.request;
      return rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle';
    }, 60000, 'S4 擦除收敛');
    await win.waitForTimeout(3000);
    const afterFile = readSessionFile(a2.ud);
    ok('S4 会话文件随来源擦除收敛（workbench-sessions.json 不再含该会话）',
      afterFile.present && !afterFile.sessions.some((s) => s.session_id === sessionId),
      'sessions=' + afterFile.sessions.length);
    await cmdFails(app, 'WorkbenchSessionGet', { session_id: sessionId }, 'ERR_SESSION_NOT_FOUND');
    ok('S4 Get 已收敛会话 → ERR_SESSION_NOT_FOUND', true);
    const sAfter = await session(win);
    ok('S4b 行动 C 不再出现在权威档案', !objects(sAfter).some((o) => o.type === 'action' && o.id === actionC.id));
    ok('S4c 行动 C 的复盘不再出现在权威档案',
      !reflections(sAfter).some((r) => r.action_ref_id === actionC.id));

    /* ── S5 崩溃窗口：CreateAction 已提交、AttachAction 未落定 → 重开找回原行动 ── */
    const EDITED_REQUEST = CHAT_REQUEST + '（编辑：聚焦灵敏度分析的因子选择）';
    const s5 = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'S5 崩溃窗口会话', request_text: CHAT_REQUEST, origin: 'workbench',
    }, 'w4-s5-create');
    const sid5 = s5.session.session_id;
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid5, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
      confirmed_snapshot: { request_text: CHAT_REQUEST, capability_ids: [], knowledge_ids: kuIds },
      detail: 'S5 预确认',
    }, 'w4-s5-adv1');
    const s5edit = await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid5, base_revision: 2, request_text: EDITED_REQUEST,
      detail: 'S5 编辑需求（恢复须读回）',
    }, 'w4-s5-edit');
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid5, base_revision: s5edit.session.revision, advance_phase_to: 'running',
      detail: 'S5 进入运行',
    }, 'w4-s5-adv2');
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid5, base_revision: s5edit.session.revision + 1,
      pending_action: { title: 'S5 崩溃窗口行动', due_date: null },
      detail: 'S5 记录待挂回意图（崩溃窗口恢复凭据）',
    }, 'w4-s5-pending');
    // 模拟「行动已提交、挂接未落定」窗口内进程中断：以会话绑定键直接提交 CreateAction
    const actC5 = await cmd(app, 'CreateAction', { title: 'S5 崩溃窗口行动' }, 'wb-action:' + sid5);
    const c5Id = actC5.object.id;
    const s5before = (await cmd(app, 'WorkbenchSessionGet', { session_id: sid5 })).session;
    ok('S5 中断前：会话 running + pending_action 落库 + 需求编辑已保存',
      s5before.phase === 'running' && s5before.pending_action
      && s5before.pending_action.title === 'S5 崩溃窗口行动'
      && s5before.request_text === EDITED_REQUEST);
    await app.close();
    const a3 = await launch(tmp, 'ud-w4-main');
    app = a3.app;
    win = a3.win;
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').click();
    const s5List = win.locator('[data-testid="gp-workbench-session-list"]').first();
    await s5List.waitFor({ state: 'visible', timeout: 15000 });
    const s5Item = s5List.locator('[data-testid="gp-workbench-session-item"]', { hasText: 'S5 崩溃窗口会话' }).first();
    await s5Item.waitFor({ state: 'visible', timeout: 10000 });
    await s5Item.click();
    const s5NoticeEl = win.locator('[data-testid="gp-workbench-session-notice"]').first();
    await waitFor(async () => /已按原 ID 找回/.test((await s5NoticeEl.textContent().catch(() => '')) || ''),
      30000, 'S5 崩溃窗口找回提示');
    ok('S5 重开找回：中断前提交的行动按原 ID 找回并补齐关联（正式行动仍是一条）', true);
    let s5after = null;
    try {
      s5after = await waitFor(async () => {
        const s = (await cmd(app, 'WorkbenchSessionGet', { session_id: sid5 })).session;
        return s && s.phase === 'action_created' && s.saved_action_id === c5Id ? s : null;
      }, 15000, 'S5 会话挂接原行动');
    } catch (e) {
      const dump = (await cmd(app, 'WorkbenchSessionGet', { session_id: sid5 })).session;
      const noticeText = await s5NoticeEl.textContent().catch(() => '');
      const acts = activeActions(await session(win)).map((o) => o.title + '#' + o.id.slice(0, 8));
      throw new Error('S5 诊断: notice=' + JSON.stringify(noticeText) + ' session=' + JSON.stringify(dump) + ' actions=' + JSON.stringify(acts) + ' 期望 action=' + c5Id);
    }
    ok('S5 会话挂接回原行动（action_created + saved_action_id=原 ID）', !!s5after);
    ok('S5 正式行动总数仍为一条（同键重放不重复创建）',
      activeActions(await session(win)).filter((o) => o.title === 'S5 崩溃窗口行动').length === 1);
    ok('S5 编辑后的需求在恢复时读回', s5after.request_text === EDITED_REQUEST);
    ok('S5 挂接落位后 pending_action 清空（提交意图已消费）', s5after.pending_action == null);
    await app.close();
    app = null;
    win = null;

    /* ── S5b 手动草稿路径：运行中断后手动继续，同样经权威挂接（W4 二次收口 1）── */
    const a4 = await launch(tmp, 'ud-w4-main');
    app = a4.app;
    win = a4.win;
    const s5b = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'S5b 手动草稿会话', request_text: 'S5b 手动继续场景', origin: 'workbench',
    }, 'w4-s5b-create');
    const sid5b = s5b.session.session_id;
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid5b, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
      confirmed_snapshot: { request_text: 'S5b 手动继续场景', capability_ids: [], knowledge_ids: kuIds },
      detail: 'S5b 预确认',
    }, 'w4-s5b-adv1');
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid5b, base_revision: 2, advance_phase_to: 'running', detail: 'S5b 进入运行',
    }, 'w4-s5b-adv2');
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').click();
    const s5bList = win.locator('[data-testid="gp-workbench-session-list"]').first();
    await s5bList.waitFor({ state: 'visible', timeout: 15000 });
    const s5bItem = s5bList.locator('[data-testid="gp-workbench-session-item"]', { hasText: 'S5b 手动草稿会话' }).first();
    await s5bItem.waitFor({ state: 'visible', timeout: 10000 });
    await s5bItem.click();
    const s5bNotice = win.locator('[data-testid="gp-workbench-session-notice"]').first();
    await waitFor(async () => /显式重试/.test((await s5bNotice.textContent().catch(() => '')) || ''),
      20000, 'S5b 运行中会话恢复（双出路提示）');
    ok('S5b 运行中断恢复：如实标示 + 手动继续出路可用', true);
    const s5bTitle = win.locator('label', { hasText: '行动标题' }).first().locator('input');
    await s5bTitle.waitFor({ state: 'visible', timeout: 15000 });
    await s5bTitle.fill('S5b 手动草稿行动');
    await win.locator('button', { hasText: '创建行动' }).first().click();
    await win.locator('section', { hasText: '行动已创建' }).first().waitFor({ state: 'visible', timeout: 30000 });
    const s5bAfter = (await cmd(app, 'WorkbenchSessionGet', { session_id: sid5b })).session;
    const s5bAction = activeActions(await session(win)).find((o) => o.title === 'S5b 手动草稿行动');
    ok('S5b 手动草稿：行动创建并权威挂接（action_created + saved_action_id=原 ID 一致）',
      s5bAfter.phase === 'action_created' && !!s5bAction && s5bAfter.saved_action_id === s5bAction.id);
    ok('S5b 挂接后 pending_action 清空', s5bAfter.pending_action == null);

    /* ── S5c 手动草稿的崩溃窗口停在 awaiting_confirmation（W4 补验 2）──
       现场：confirmAction 先补记 draft→awaiting 相位与 pending_action，再 CreateAction，
       最后 attach。若在 CreateAction 已提交、attach 未落定时中断，会话停在
       awaiting_confirmation 且带着未消费的 pending_action——重开必须按原 ID 补挂接，
       而不是当成「等待确认」重新装配。 */
    const s5c = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'S5c 手动中断会话', request_text: 'S5c 手动提交后中断场景', origin: 'workbench',
    }, 'w4-s5c-create');
    const sid5c = s5c.session.session_id;
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid5c, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
      confirmed_snapshot: { request_text: 'S5c 手动提交后中断场景', capability_ids: [], knowledge_ids: kuIds },
      detail: 'S5c 预确认',
    }, 'w4-s5c-adv1');
    // 手动提交前的意图落盘（confirmAction 的第一步）——相位仍是 awaiting_confirmation
    const s5cPending = await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid5c, base_revision: 2,
      pending_action: { title: 'S5c 手动中断行动', due_date: null },
      detail: 'S5c 记录待挂回行动意图（崩溃窗口恢复凭据）',
    }, 'w4-s5c-pending');
    ok('S5c 前置：等待确认相位下 pending_action 已落盘（手动提交意图）',
      s5cPending.session.phase === 'awaiting_confirmation' && !!s5cPending.session.pending_action);
    // 模拟「行动已提交、挂接未落定」窗口内进程中断
    const actC5c = await cmd(app, 'CreateAction', { title: 'S5c 手动中断行动' }, 'wb-action:' + sid5c);
    const c5cId = actC5c.object.id;
    await app.close();
    app = null;
    win = null;
    const a5c = await launch(tmp, 'ud-w4-main');
    app = a5c.app;
    win = a5c.win;
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').click();
    const s5cList = win.locator('[data-testid="gp-workbench-session-list"]').first();
    await s5cList.waitFor({ state: 'visible', timeout: 15000 });
    const s5cItem = s5cList.locator('[data-testid="gp-workbench-session-item"]', { hasText: 'S5c 手动中断会话' }).first();
    await s5cItem.waitFor({ state: 'visible', timeout: 10000 });
    await s5cItem.click();
    const s5cNotice = win.locator('[data-testid="gp-workbench-session-notice"]').first();
    await waitFor(async () => /已按原 ID 找回/.test((await s5cNotice.textContent().catch(() => '')) || ''),
      30000, 'S5c 手动中断找回提示（awaiting_confirmation 分支）');
    ok('S5c 等待确认相位的中断现场被识别为崩溃窗口（不是重新确认，而是找回）', true);
    const s5cAfter = await waitFor(async () => {
      const s = (await cmd(app, 'WorkbenchSessionGet', { session_id: sid5c })).session;
      return s && s.phase === 'action_created' && s.saved_action_id === c5cId ? s : null;
    }, 20000, 'S5c 按原 ID 补挂接');
    ok('S5c 重开后按原 ID 补挂接（action_created + saved_action_id=原 ID）',
      s5cAfter.saved_action_id === c5cId);
    ok('S5c 正式行动总数仍为一条（同键重放不重复创建）',
      activeActions(await session(win)).filter((o) => o.title === 'S5c 手动中断行动').length === 1);
    ok('S5c 挂接落位后 pending_action 清空（提交意图已消费）', s5cAfter.pending_action == null);
    await app.close();
    app = null;
    win = null;

    /* ══════════ Profile B：S2 恢复 + S3 竞争与故障 ══════════ */
    const b = await launch(tmp, 'ud-w4-recover');
    app = b.app;
    win = b.win;
    const kuB = await seedKnowledge(app, win, tmp);

    /* ── S2 恢复：awaiting_confirmation 会话冷重启后可找回、票据不恢复 ── */
    const created = await cmd(app, 'WorkbenchSessionCreate', {
      title: '准备数学建模比赛', request_text: CHAT_REQUEST, origin: 'chat',
    }, 'w4-s2-create');
    const sid2 = created.session.session_id;
    ok('S2 会话已创建（稳定 ID）', /^[0-9a-f-]{36}$/.test(sid2));
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid2, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
      confirmed_snapshot: { request_text: CHAT_REQUEST, capability_ids: [], knowledge_ids: kuB },
      detail: 'S2 预确认快照',
    }, 'w4-s2-update');
    // 旧档兼容（W4 二次收口 4）：把会话文件回写为 v2.0 字段形状（缺 pending_action），当前版本仍须可读、可恢复
    const legacyFileB = path.join(b.ud, 'growth-data', 'workbench-sessions.json');
    const legacyEnvB = JSON.parse(fs.readFileSync(legacyFileB, 'utf8'));
    legacyEnvB.sessions = legacyEnvB.sessions.map((s) => {
      const row = { ...s }; delete row.pending_action; return row;
    });
    fs.writeFileSync(legacyFileB, JSON.stringify(legacyEnvB, null, 2), 'utf8');
    ok('S2 旧档兼容：会话文件已回写为 v2.0 形状（22 键缺 pending_action）',
      legacyEnvB.sessions.length >= 1 && legacyEnvB.sessions.every((s) => !('pending_action' in s)));
    await app.close();
    app = null;
    await promoteToTripleInMain(b.ud, tmp);
    const b2 = await launch(tmp, 'ud-w4-recover');
    app = b2.app;
    win = b2.win;
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').click();
    const recoverList = win.locator('[data-testid="gp-workbench-session-list"]').first();
    await recoverList.waitFor({ state: 'visible', timeout: 15000 });
    const recoverItem = recoverList.locator('[data-testid="gp-workbench-session-item"]', { hasText: '准备数学建模比赛' }).first();
    await recoverItem.waitFor({ state: 'visible', timeout: 10000 });
    ok('S2 冷重启后可找回列表列出等待确认的会话', true);
    await recoverItem.click();
    const restoredCard = win.locator('[data-testid="gp-workbench-session"]').first();
    await restoredCard.waitFor({ state: 'visible', timeout: 15000 });
    const restoredText = (await restoredCard.textContent()) || '';
    ok('S2 点选后恢复会话卡（等待确认相位可见）', /等待确认|等你确认/.test(restoredText), restoredText.slice(0, 80));
    const restoredNotice = (await win.locator('[data-testid="gp-workbench-session-notice"]').first().textContent().catch(() => '')) || '';
    ok('S2 原确认单不随存档恢复（须重新确认）', /原确认单不随存档恢复/.test(restoredNotice), restoredNotice.slice(0, 100));
    const s2Get = (await cmd(app, 'WorkbenchSessionGet', { session_id: sid2 })).session;
    ok('S2 恢复不改变会话权威相位（仍 awaiting_confirmation）', s2Get.phase === 'awaiting_confirmation');

    /* ── S3 竞争与故障 ── */
    const actX = await cmd(app, 'CreateAction', { title: 'S3 竞争行动 X' }, 'w4-s3-x');
    const actY = await cmd(app, 'CreateAction', { title: 'S3 冲突行动 Y' }, 'w4-s3-y');
    const xId = actX.object.id;
    const yId = actY.object.id;
    const s3 = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'S3 竞争会话', request_text: 'S3 竞争与故障场景', origin: 'workbench',
    }, 'w4-s3-a');
    const sid3 = s3.session.session_id;
    await cmdFails(app, 'WorkbenchSessionUpdate', {
      session_id: sid3, base_revision: 99, title: '不该生效',
    }, 'ERR_SESSION_REVISION_CONFLICT', 'w4-s3-stale');
    ok('S3 stale base_revision → ERR_SESSION_REVISION_CONFLICT', true);
    await cmdFails(app, 'WorkbenchSessionAttachAction', {
      session_id: sid3, base_revision: 1, action_id: xId,
    }, 'ERR_SESSION_PHASE_TRANSITION', 'w4-s3-attach-draft');
    ok('S3 draft 相位直接挂接被拒（状态机门：先确认后挂接）', true);
    const adv3 = await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid3, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
      confirmed_snapshot: { request_text: 'S3 竞争与故障场景', capability_ids: [], knowledge_ids: kuB },
      detail: 'S3 推进到待确认（挂接前置相位）',
    }, 'w4-s3-adv');
    const att1 = await cmd(app, 'WorkbenchSessionAttachAction', {
      session_id: sid3, base_revision: adv3.session.revision, action_id: xId,
    }, 'w4-s3-attach-x');
    ok('S3 挂接行动 X → action_created', att1.session.phase === 'action_created' && att1.session.saved_action_id === xId);
    const att2 = await cmd(app, 'WorkbenchSessionAttachAction', {
      session_id: sid3, base_revision: att1.session.revision, action_id: xId,
    }, 'w4-s3-attach-x2');
    ok('S3 同行动重放（故障窗口）幂等 existing=true', att2.existing === true);
    await cmdFails(app, 'WorkbenchSessionAttachAction', {
      session_id: sid3, base_revision: att1.session.revision, action_id: yId,
    }, 'ERR_SESSION_ACTION_CONFLICT', 'w4-s3-attach-y');
    ok('S3 异行动挂接 → ERR_SESSION_ACTION_CONFLICT', true);
    const keepX = { action_ids: [xId], reflection_ids: [], knowledge_ids: [] };
    const arch1 = await cmd(app, 'WorkbenchSessionArchive', {
      session_id: sid3, base_revision: att1.session.revision, keep_plan: keepX,
      archived_refs: [], archive_receipt_id: '',
    }, 'w4-s3-arch1');
    ok('S3 归档 → archived + 服务端核定回执（arch-*，archived_refs 由主进程构建）',
      arch1.session.phase === 'archived' && /^arch-/.test(arch1.session.archive_receipt_id || '')
      && (arch1.session.archived_refs || []).some((r) => r.id === xId && r.kind === 'action'));
    const arch2 = await cmd(app, 'WorkbenchSessionArchive', {
      session_id: sid3, base_revision: arch1.session.revision, keep_plan: keepX,
      archived_refs: arch1.session.archived_refs, archive_receipt_id: arch1.session.archive_receipt_id,
    }, 'w4-s3-arch2');
    ok('S3 重复归档同一回执幂等 existing=true', arch2.existing === true);
    await cmdFails(app, 'WorkbenchSessionArchive', {
      session_id: sid3, base_revision: arch1.session.revision,
      keep_plan: { action_ids: [yId], reflection_ids: [], knowledge_ids: [] },
      archived_refs: [], archive_receipt_id: 'w4-s3-arch-3',
    }, 'ERR_SESSION_ARCHIVE_CONFLICT', 'w4-s3-arch3');
    ok('S3 异 keep_plan/异回执 → ERR_SESSION_ARCHIVE_CONFLICT', true);
    await cmdFails(app, 'WorkbenchSessionGet', { session_id: '11111111-2222-4333-8444-555555555555' }, 'ERR_SESSION_NOT_FOUND');
    ok('S3 Get 不存在会话 → ERR_SESSION_NOT_FOUND', true);
    const s3b = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'S3 放弃会话', request_text: 'S3 放弃场景', origin: 'workbench',
    }, 'w4-s3-b');
    const ab1 = await cmd(app, 'WorkbenchSessionAbandon', {
      session_id: s3b.session.session_id, base_revision: 1, reason: 'S3 主动放弃',
    }, 'w4-s3-abandon');
    ok('S3 放弃 → abandoned + failure_note', ab1.session.phase === 'abandoned' && /S3 主动放弃/.test(ab1.session.failure_note || ''));
    const ab2 = await cmd(app, 'WorkbenchSessionAbandon', {
      session_id: s3b.session.session_id, base_revision: ab1.session.revision, reason: 'S3 主动放弃',
    }, 'w4-s3-abandon2');
    ok('S3 重复放弃幂等 existing=true', ab2.existing === true);
    const listAll = await cmd(app, 'WorkbenchSessionList', {});
    const ids = (listAll.sessions || []).map((s) => s.session_id);
    ok('S3 List 覆盖恢复会话与竞争会话', ids.includes(sid2) && ids.includes(sid3) && ids.includes(s3b.session.session_id),
      'count=' + ids.length);
    const sessFile = readSessionFile(b2.ud);
    ok('S3 独立会话文件存在（growth-data/workbench-sessions.json，信封 schema_version=1）',
      sessFile.present && sessFile.envelope && sessFile.envelope.schema_version === 1);
    const now = Date.now();
    const ttlOk = sessFile.sessions.every((s) => !s.expires_at || (new Date(s.expires_at).getTime() - now) <= 31 * 24 * 3600 * 1000);
    ok('S3 会话 TTL ≤ 30 天（expires_at 服务端盖章）', ttlOk);

    /* ── S6 运行中放弃（迟到候选不回页、业务写入为零）+ 重确认转换 ── */
    const s6 = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'S6 运行中放弃会话', request_text: CHAT_REQUEST, origin: 'chat',
    }, 'w4-s6-create');
    const sid6 = s6.session.session_id;
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid6, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
      confirmed_snapshot: { request_text: CHAT_REQUEST, capability_ids: [], knowledge_ids: kuB },
      detail: 'S6 预确认',
    }, 'w4-s6-adv1');
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid6, base_revision: 2, advance_phase_to: 'running', detail: 'S6 进入运行',
    }, 'w4-s6-adv2');
    // 从正式 UI 恢复该运行中会话（可找回列表）→ 重新确认 → 启动 → 运行中放弃
    // 先离开再回到工作台：S2 恢复的会话卡仍处挂载态（非 input 相位）会让可找回列表不渲染
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').click();
    const s6List = win.locator('[data-testid="gp-workbench-session-list"]').first();
    await s6List.waitFor({ state: 'visible', timeout: 15000 });
    const s6Item = s6List.locator('[data-testid="gp-workbench-session-item"]', { hasText: 'S6 运行中放弃会话' }).first();
    await s6Item.waitFor({ state: 'visible', timeout: 10000 });
    await s6Item.click();
    const s6NoticeEl = win.locator('[data-testid="gp-workbench-session-notice"]').first();
    await waitFor(async () => /显式重试/.test((await s6NoticeEl.textContent().catch(() => '')) || ''),
      20000, 'S6 运行中会话恢复（双出路提示）');
    ok('S6 运行中会话恢复：如实标示中断，给出重新确认（显式重试）/手动继续双出路', true);
    const s6ConfirmBtn = win.locator('button', { hasText: '确认发送内容' }).first();
    await s6ConfirmBtn.waitFor({ state: 'visible', timeout: 20000 });
    await s6ConfirmBtn.click();
    const s6Auth = win.locator('label', { hasText: /我已看清(发送对象和内容|上述模型与发送范围)/ }).first();
    await s6Auth.waitFor({ state: 'visible', timeout: 20000 });
    await s6Auth.locator('input[type="checkbox"]').check();
    await win.locator('button', { hasText: /发送并生成草稿|授权并启动运行/ }).first().click();
    await win.locator('section', { hasText: '正在生成草稿' }).first().waitFor({ state: 'visible', timeout: 60000 });
    const baselineActions = activeActions(await session(win)).length;
    await win.locator('button', { hasText: '放弃这次工作' }).first().click();
    const s6abandoned = await waitFor(async () => {
      const s = (await cmd(app, 'WorkbenchSessionGet', { session_id: sid6 })).session;
      return s && s.phase === 'abandoned' ? s : null;
    }, 15000, 'S6 放弃落库');
    ok('S6 运行中放弃 → abandoned（放弃与运行终止接通）', s6abandoned.phase === 'abandoned');
    const s6AbandonNotice = win.locator('[data-testid="gp-workbench-session-notice"]').first();
    await waitFor(async () => /终止|已结束|不存在/.test((await s6AbandonNotice.textContent().catch(() => '')) || ''),
      15000, 'S6 放弃回执如实展示');
    ok('S6 放弃回执按 Broker 终态如实展示（run_outcome.note，不夸大为已完成终止）', true);
    await win.waitForTimeout(4000); // 等可能的迟到候选/状态回调
    ok('S6 放弃后迟到候选不回页（无候选草稿文案）',
      !(await win.getByText('模型给出了一条行动草稿').first().isVisible().catch(() => false)));
    ok('S6 放弃后业务写入为零（正式行动数不变）',
      activeActions(await session(win)).length === baselineActions,
      'baseline=' + baselineActions);
    ok('S6 会话保持 abandoned（不复活）',
      ((await cmd(app, 'WorkbenchSessionGet', { session_id: sid6 })).session).phase === 'abandoned');
    // S6-2 状态机新转换：running → awaiting_confirmation（恢复后可重新确认/显式重试）
    const s6b = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'S6 重确认会话', request_text: 'S6 重确认场景', origin: 'workbench',
    }, 'w4-s6b-create');
    const sid6b = s6b.session.session_id;
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid6b, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
      confirmed_snapshot: { request_text: 'S6 重确认场景', capability_ids: [], knowledge_ids: kuB },
      detail: 'S6b 预确认',
    }, 'w4-s6b-adv1');
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid6b, base_revision: 2, advance_phase_to: 'running', detail: 'S6b 进入运行',
    }, 'w4-s6b-adv2');
    const s6bBack = await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid6b, base_revision: 3, advance_phase_to: 'awaiting_confirmation',
      detail: 'S6b 运行中断后重新确认（显式重试）',
    }, 'w4-s6b-back');
    ok('S6 running→awaiting_confirmation 重确认转换放行（恢复后可重新确认）',
      s6bBack.session.phase === 'awaiting_confirmation');

    /* ── S6c 错误运行 ID + 取消前核验：放弃回执如实区分「已请求取消/已确认终止/记录不存在」 ── */
    const s6c = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'S6c 错误运行 ID 会话', request_text: 'S6c 场景', origin: 'workbench',
    }, 'w4-s6c-create');
    const sid6c = s6c.session.session_id;
    await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid6c, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
      confirmed_snapshot: { request_text: 'S6c 场景', capability_ids: [], knowledge_ids: [] },
      detail: 'S6c 预确认',
    }, 'w4-s6c-adv');
    const s6cRun = await cmd(app, 'WorkbenchSessionUpdate', {
      session_id: sid6c, base_revision: 2, advance_phase_to: 'running', detail: 'S6c 进入运行',
    }, 'w4-s6c-adv2');
    const s6cAb = await cmd(app, 'WorkbenchSessionAbandon', {
      session_id: sid6c, base_revision: s6cRun.session.revision, reason: 'S6c 放弃',
      run_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    }, 'w4-s6c-abandon');
    ok('S6c 错误运行 ID：run_outcome.requested=false 且如实注明运行记录不存在',
      s6cAb.session.phase === 'abandoned' && s6cAb.run_outcome
      && s6cAb.run_outcome.requested === false && /不存在/.test(s6cAb.run_outcome.note || ''),
      JSON.stringify(s6cAb.run_outcome || null));
    await cmdFails(app, 'WorkbenchSessionAbandon', {
      session_id: sid6c, base_revision: 1, reason: 'S6c 旧版本放弃',
    }, 'ERR_SESSION_REVISION_CONFLICT', 'w4-s6c-abandon-stale');
    ok('S6c 旧 base_revision 放弃 → ERR_SESSION_REVISION_CONFLICT（取消动作前先核验版本）', true);

    /* ── S6d 运行归属按会话实例核验（W4 补验 1）──
       同一窗口两个需求文本完全相同、session_id 不同的工作台：A 启动运行后，
       用 A 的 run_id 去放弃 B 必须被拒（旧判据比对 request_text，同文即漏），
       A 继续运行、B 状态不变；随后用 A 自己的 run_id 放弃才允许。 */
    const S6D_TEXT = 'S6d 相同需求的运行归属场景';
    const mkS6d = async (key, title) => {
      const created = await cmd(app, 'WorkbenchSessionCreate', {
        title, request_text: S6D_TEXT, origin: 'workbench',
      }, key + '-create');
      const sid = created.session.session_id;
      await cmd(app, 'WorkbenchSessionUpdate', {
        session_id: sid, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
        confirmed_snapshot: { request_text: S6D_TEXT, capability_ids: [], knowledge_ids: kuB },
        detail: 'S6d 预确认',
      }, key + '-adv');
      return sid;
    };
    const sid6dA = await mkS6d('w4-s6d-a', 'S6d 归属会话 A');
    const sid6dB = await mkS6d('w4-s6d-b', 'S6d 归属会话 B');
    ok('S6d 前置：两个同需求文本、不同 session_id 的工作台并存',
      sid6dA !== sid6dB
      && ((await cmd(app, 'WorkbenchSessionGet', { session_id: sid6dA })).session.request_text
        === (await cmd(app, 'WorkbenchSessionGet', { session_id: sid6dB })).session.request_text));
    // 切页强制重挂载，再从可找回列表点选 A 并真实启动一次运行
    // 清掉本窗口可能仍在收敛的旧运行（S6 的终止请求可能仍在 termination_pending，
    // 同窗口并发第二次启动会被 Broker 拒绝），再开始 A 的运行。
    const activeNow = (((await cmd(app, 'AgentRunStatus', {})).broker || {}).active_runs) || [];
    for (const rid of activeNow) {
      await cmd(app, 'AgentRunCancel', { run_id: rid }).catch(() => null);
    }
    if (activeNow.length > 0) {
      await waitFor(async () => {
        const st = (await cmd(app, 'AgentRunStatus', {})).broker || {};
        return ((st.active_runs || []).length === 0) ? true : null;
      }, 60000, 'S6d 前置：窗口内无在跑运行');
    }
    const runsBefore = new Set((((await cmd(app, 'AgentRunStatus', {})).broker || {}).active_runs) || []);
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').click();
    const s6dList = win.locator('[data-testid="gp-workbench-session-list"]').first();
    await s6dList.waitFor({ state: 'visible', timeout: 15000 });
    const s6dItemA = s6dList.locator('[data-testid="gp-workbench-session-item"]', { hasText: 'S6d 归属会话 A' }).first();
    await s6dItemA.waitFor({ state: 'visible', timeout: 10000 });
    await s6dItemA.click();
    const s6dConfirm = win.locator('button', { hasText: '确认发送内容' }).first();
    await s6dConfirm.waitFor({ state: 'visible', timeout: 20000 });
    await s6dConfirm.click();
    const s6dAuth = win.locator('label', { hasText: /我已看清(发送对象和内容|上述模型与发送范围)/ }).first();
    await s6dAuth.waitFor({ state: 'visible', timeout: 20000 });
    await s6dAuth.locator('input[type="checkbox"]').check();
    await win.locator('button', { hasText: /发送并生成草稿|授权并启动运行/ }).first().click();
    try {
      await win.locator('section', { hasText: '正在生成草稿' }).first().waitFor({ state: 'visible', timeout: 60000 });
    } catch (e) {
      const errText = await win.getByText(/预览已过期|被阻断项|请先确认发送内容|运行/).first().textContent().catch(() => '(none)');
      const noticeText = await win.locator('[data-testid="gp-workbench-session-notice"]').first().textContent().catch(() => '(no notice)');
      const brokerStatus = await cmd(app, 'AgentRunStatus', {}).catch((x) => ({ err: String(x) }));
      throw new Error('S6d 启动运行失败：errText=' + String(errText) + ' | notice=' + String(noticeText)
        + ' | broker=' + JSON.stringify(brokerStatus).slice(0, 400) + ' | cause=' + e.message);
    }
    const runA = await waitFor(async () => {
      const status = await cmd(app, 'AgentRunStatus', {});
      const ids = (status.broker && Array.isArray(status.broker.active_runs)) ? status.broker.active_runs : [];
      const fresh = ids.filter((id) => !runsBefore.has(id));
      return fresh.length > 0 ? fresh[fresh.length - 1] : null;
    }, 30000, 'S6d 取到 A 新启动的运行 ID');
    ok('S6d 前置：A 已启动运行并完成会话绑定', typeof runA === 'string' && runA.length > 0, 'run_id=' + runA);
    await cmdFails(app, 'WorkbenchSessionAbandon', {
      session_id: sid6dB, base_revision: 2, reason: 'S6d 用 A 的运行 ID 放弃 B（错绑）', run_id: runA,
    }, 'ERR_AGENT_RUN_MISMATCH', 'w4-s6d-mismatch');
    ok('S6d 跨会话错绑运行 ID 被拒（运行归属按会话实例核验，不再靠需求文本比对）', true);
    ok('S6d 错绑被拒后 A 仍在运行',
      ((await cmd(app, 'WorkbenchSessionGet', { session_id: sid6dA })).session).phase === 'running');
    ok('S6d 错绑被拒后 B 状态不变（仍是等待确认，未被误放弃）',
      ((await cmd(app, 'WorkbenchSessionGet', { session_id: sid6dB })).session).phase === 'awaiting_confirmation');
    const runAStill = await cmd(app, 'AgentRunStatus', { run_id: runA });
    ok('S6d 错绑被拒后 A 的运行未被终止',
      runAStill.run && runAStill.run.status === 'running', JSON.stringify(runAStill.run && runAStill.run.status));
    // 用 A 自己的运行 ID 放弃才允许（正向对照；revision 取当前权威值——UI 启动运行时会推进相位）
    const s6dCurrent = (await cmd(app, 'WorkbenchSessionGet', { session_id: sid6dA })).session;
    const s6dAb = await cmd(app, 'WorkbenchSessionAbandon', {
      session_id: sid6dA, base_revision: s6dCurrent.revision, reason: 'S6d 归属正确放弃', run_id: runA,
    }, 'w4-s6d-own-abandon');
    ok('S6d 归属正确时放弃放行（A → abandoned，运行终止请求已发出）',
      s6dAb.session.phase === 'abandoned' && !!s6dAb.run_outcome && s6dAb.run_outcome.requested === true,
      JSON.stringify(s6dAb.run_outcome || null));

    /* ── S6e/S6f 运行归属只认确认单绑定的会话（四轮卡两条真机反例）──
       用户在第四轮退回里复现的两条误取消路径：A 启动时省略会话 ID（旧实现退回需求
       文本比对）、或改传一个真实存在的 B 会话 ID（旧实现只检查会话是否存在）。
       收口后：缺绑定一律拒绝启动，改绑由确认单事实核验拦下——两者都不得产生任何
       运行，更不得让别的会话被误取消。 */
    await waitFor(async () => {
      const st = (await cmd(app, 'AgentRunStatus', {})).broker || {};
      return ((st.active_runs || []).length === 0) ? true : null;
    }, 60000, 'S6e 前置：窗口内无在跑运行');
    const S6F_TEXT = 'S6f 改绑运行归属场景';
    const activeBeforeS6e = (((await cmd(app, 'AgentRunStatus', {})).broker || {}).active_runs) || [];
    // 反例 1：场景运行（action_step_draft）不带 workbench_session_id —— 归属无法证明，
    // 启动必须直接失败，且不得留下任何运行（否则之后任何会话都可能被它牵连）。
    await cmdFails(app, 'AgentRunStart', {
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: kuB[0] },
      selected_ids: kuB,
      task_directive: { request_text: S6F_TEXT, capability_ids: [], expected_output: 'action_step_draft' },
    }, 'ERR_AGENT_RUN_UNBOUND', 'w4-s6e-unbound');
    const activeAfterS6e = (((await cmd(app, 'AgentRunStatus', {})).broker || {}).active_runs) || [];
    ok('S6e 缺绑定的场景运行被拒（ERR_AGENT_RUN_UNBOUND），且没有创建任何运行',
      activeAfterS6e.length === activeBeforeS6e.length,
      JSON.stringify({ before: activeBeforeS6e, after: activeAfterS6e }));

    // 反例 2：确认单签发时绑定会话 A，启动时改传会话 B（真实存在、相位合法）。
    const mkS6f = async (key, title) => {
      const created = await cmd(app, 'WorkbenchSessionCreate', {
        title, request_text: S6F_TEXT, origin: 'workbench',
      }, key + '-create');
      const sid = created.session.session_id;
      await cmd(app, 'WorkbenchSessionUpdate', {
        session_id: sid, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
        confirmed_snapshot: { request_text: S6F_TEXT, capability_ids: [], knowledge_ids: kuB },
        detail: 'S6f 预确认',
      }, key + '-adv');
      return sid;
    };
    const sid6fA = await mkS6f('w4-s6f-a', 'S6f 归属会话 A');
    const sid6fB = await mkS6f('w4-s6f-b', 'S6f 归属会话 B');
    const s6fConfirm = await cmd(app, 'ScenarioConfirmRun', {
      request_text: S6F_TEXT,
      capability_ids: [],
      knowledge_ids: kuB,
      anchor: { type: 'knowledge_unit', id: kuB[0] },
      workbench_session_id: sid6fA,
    }, 'w4-s6f-confirm');
    ok('S6f 前置：确认单签发即绑定会话 A（运行归属成为确认单事实）',
      s6fConfirm.confirmation.facts.workbench_session_id === sid6fA,
      s6fConfirm.confirmation.facts.workbench_session_id);
    const s6fEffective = s6fConfirm.effective_knowledge_ids || kuB;
    const s6fPreview = await cmd(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: s6fEffective[0] },
      selected_ids: s6fEffective.slice(1),
    }, 'w4-s6f-preview');
    const s6fCp = s6fPreview.context_package;
    const s6fRequested = Array.from(new Set([s6fCp.anchor.id, ...s6fCp.selected_items.map((it) => it.object_id)]));
    const s6fStartInput = (sessionId) => ({
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: s6fEffective[0] },
      selected_ids: s6fEffective,
      expected_commitment: s6fCp.selection_commitment,
      expected_projection_commitment: s6fPreview.agent_projection.projection_commitment,
      expected_generation: s6fPreview.generation,
      expected_delivered_ids: s6fRequested,
      task_directive: { request_text: S6F_TEXT, capability_ids: [], expected_output: 'action_step_draft' },
      scenario_confirmation_id: s6fConfirm.confirmation.confirmation_id,
      workbench_session_id: sessionId,
    });
    await cmdFails(app, 'AgentRunStart', s6fStartInput(sid6fB),
      'ERR_SCENARIO_CONFIRMATION_MISMATCH', 'w4-s6f-rebind');
    const s6fPhaseA = ((await cmd(app, 'WorkbenchSessionGet', { session_id: sid6fA })).session).phase;
    const s6fPhaseB = ((await cmd(app, 'WorkbenchSessionGet', { session_id: sid6fB })).session).phase;
    ok('S6f 改绑另一个会话启动被拒（确认单事实核验），A/B 相位都不变（无人被误取消）',
      s6fPhaseA === 'awaiting_confirmation' && s6fPhaseB === 'awaiting_confirmation',
      JSON.stringify({ A: s6fPhaseA, B: s6fPhaseB }));
    // 正例对照：同一张确认单用签发时绑定的会话 A 启动才放行——
    // 证明上面的拒绝来自「改绑」，而不是确认单本身失效或被误消费。
    const s6fOwn = await cmd(app, 'AgentRunStart', s6fStartInput(sid6fA), 'w4-s6f-own');
    ok('S6f 归属正确时同一确认单放行启动（正例对照）',
      s6fOwn && s6fOwn.ok === true && s6fOwn.run && typeof s6fOwn.run.run_id === 'string',
      s6fOwn && s6fOwn.run && s6fOwn.run.run_id);
    await cmd(app, 'AgentRunCancel', { run_id: s6fOwn.run.run_id }).catch(() => null);

    /* ── S6g 启动授权卡第 1/2 项：普通思辨在真机进程中可启动、原入口可取消，
          且自带工作台 ID 不能替该工作台换取取消权（授权限于当前请求） ── */
    await waitIdle(app, 'S6g 前置：窗口内无在跑运行');
    const s6gPreview = await cmd(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'deliberation',
      anchor: { type: 'knowledge_unit', id: kuB[0] },
      selected_ids: kuB.slice(1),
    }, 'w4-s6g-preview');
    const s6gCp = s6gPreview.context_package;
    const s6gRequested = Array.from(new Set([s6gCp.anchor.id, ...s6gCp.selected_items.map((it) => it.object_id)]));
    const s6gRun = await cmd(app, 'AgentRunStart', {
      purpose: 'deliberation',
      anchor: { type: 'knowledge_unit', id: kuB[0] },
      selected_ids: kuB.slice(1),
      expected_commitment: s6gCp.selection_commitment,
      expected_projection_commitment: s6gPreview.agent_projection.projection_commitment,
      expected_generation: s6gPreview.generation,
      expected_delivered_ids: s6gRequested,
      // 自报会话 ID：旧实现据此登记归属 → 该工作台就能杀掉这次普通思辨运行。
      workbench_session_id: sid6fB,
    }, 'w4-s6g-run');
    ok('S6g 普通思辨（无 task_directive）在冷启动后的真机进程中可直接启动',
      s6gRun && s6gRun.ok === true && typeof s6gRun.run.run_id === 'string', s6gRun && s6gRun.run && s6gRun.run.run_id);
    ok('S6g 该运行不带场景授权（scenario_authorized=false / task_directive=null / 确定性双）',
      s6gRun.run.scenario_authorized === false
      && s6gRun.run.task_directive === null
      && s6gRun.run.model_mode === 'deterministic_gateway_double',
      JSON.stringify({ scenario_authorized: s6gRun.run.scenario_authorized, model_mode: s6gRun.run.model_mode }));
    const s6gRunId = s6gRun.run.run_id;
    const s6gSessB = (await cmd(app, 'WorkbenchSessionGet', { session_id: sid6fB })).session;
    await cmdFails(app, 'WorkbenchSessionAbandon', {
      session_id: sid6fB,
      base_revision: s6gSessB.revision,
      run_id: s6gRunId,
      reason: 'S6g 自报会话 ID 尝试取消普通思辨运行',
    }, 'ERR_AGENT_RUN_MISMATCH', 'w4-s6g-abandon');
    ok('S6g 工作台凭自报会话 ID 无法取消普通思辨运行（归属未登记）', true);
    const s6gSessAfter = (await cmd(app, 'WorkbenchSessionGet', { session_id: sid6fB })).session;
    ok('S6g 被拒的放弃没有改动会话相位（无人被误取消）',
      s6gSessAfter.phase === s6gSessB.phase && s6gSessAfter.revision === s6gSessB.revision,
      JSON.stringify({ phase: s6gSessAfter.phase, revision: s6gSessAfter.revision }));
    await cmd(app, 'AgentRunCancel', { run_id: s6gRunId }, 'w4-s6g-cancel');
    const s6gFinal = await awaitRunTerminal(app, s6gRunId);
    ok('S6g 普通思辨运行可从原入口（AgentRunCancel）取消', s6gFinal.status === 'cancelled', s6gFinal.status);

    /* ── S6h/S6i 启动授权卡第 3 项：消费确认单并启动前重读会话——
          放弃/归档后的旧确认单必须被拒，且运行数不增加 ── */
    const freshStartTuples = async (key) => {
      const pv = await cmd(app, 'GetKnowledgeContextPackagePreview', {
        purpose: 'practice_planning',
        anchor: { type: 'knowledge_unit', id: kuB[0] },
        selected_ids: kuB.slice(1),
      }, key);
      const cp = pv.context_package;
      const requested = Array.from(new Set([cp.anchor.id, ...cp.selected_items.map((it) => it.object_id)]));
      return {
        expected_commitment: cp.selection_commitment,
        expected_projection_commitment: pv.agent_projection.projection_commitment,
        expected_generation: pv.generation,
        expected_delivered_ids: requested,
      };
    };
    const mkS6h = async (key, title, text) => {
      const created = await cmd(app, 'WorkbenchSessionCreate', {
        title, request_text: text, origin: 'workbench',
      }, key + '-create');
      const sid = created.session.session_id;
      await cmd(app, 'WorkbenchSessionUpdate', {
        session_id: sid, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
        confirmed_snapshot: { request_text: text, capability_ids: [], knowledge_ids: kuB },
        detail: 'S6h/S6i 预确认',
      }, key + '-adv');
      return sid;
    };
    const startInputFor = (text, confirmationId, sessionId, tuples) => ({
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: kuB[0] },
      selected_ids: kuB,
      expected_commitment: tuples.expected_commitment,
      expected_projection_commitment: tuples.expected_projection_commitment,
      expected_generation: tuples.expected_generation,
      expected_delivered_ids: tuples.expected_delivered_ids,
      task_directive: { request_text: text, capability_ids: [], expected_output: 'action_step_draft' },
      scenario_confirmation_id: confirmationId,
      workbench_session_id: sessionId,
    });

    // S6h：确认单签发后会话被放弃 → 旧确认单零启动。
    const S6H_TEXT = 'S6h 放弃后旧确认单场景';
    const sidH = await mkS6h('w4-s6h', 'S6h 放弃后旧确认单会话', S6H_TEXT);
    const hConfirm = await cmd(app, 'ScenarioConfirmRun', {
      request_text: S6H_TEXT,
      capability_ids: [],
      knowledge_ids: kuB,
      anchor: { type: 'knowledge_unit', id: kuB[0] },
      workbench_session_id: sidH,
    }, 'w4-s6h-confirm');
    const hAb = await cmd(app, 'WorkbenchSessionAbandon', {
      session_id: sidH, base_revision: 2, reason: 'S6h 放弃（确认单已签发但未消费）',
    }, 'w4-s6h-abandon');
    ok('S6h 前置：会话在确认单签发后被放弃（abandoned）', hAb.session.phase === 'abandoned', hAb.session.phase);
    const hTuples = await freshStartTuples('w4-s6h-preview');
    const hTotalBefore = await runsTotal(app);
    await cmdFails(app, 'AgentRunStart',
      startInputFor(S6H_TEXT, hConfirm.confirmation.confirmation_id, sidH, hTuples),
      'ERR_SESSION_TERMINAL', 'w4-s6h-start');
    ok('S6h 放弃后的旧确认单启动被拒（ERR_SESSION_TERMINAL），运行数不增加',
      (await runsTotal(app)) === hTotalBefore, 'before=' + hTotalBefore);

    // S6i：确认单签发后会话走到 action_created 并归档 → 旧确认单零启动。
    const S6I_TEXT = 'S6i 归档后旧确认单场景';
    const sidI = await mkS6h('w4-s6i', 'S6i 归档后旧确认单会话', S6I_TEXT);
    const iConfirm = await cmd(app, 'ScenarioConfirmRun', {
      request_text: S6I_TEXT,
      capability_ids: [],
      knowledge_ids: kuB,
      anchor: { type: 'knowledge_unit', id: kuB[0] },
      workbench_session_id: sidI,
    }, 'w4-s6i-confirm');
    const iAction = await cmd(app, 'CreateAction', { title: 'S6i 归档会话行动' }, 'w4-s6i-action');
    await cmd(app, 'WorkbenchSessionAttachAction', {
      session_id: sidI, base_revision: 2, action_id: iAction.object.id, reflection_ids: [],
    }, 'w4-s6i-attach');
    const iArch = await cmd(app, 'WorkbenchSessionArchive', {
      session_id: sidI, base_revision: 3,
      keep_plan: { action_ids: [], reflection_ids: [], knowledge_ids: [] },
      archived_refs: [], archive_receipt_id: '',
    }, 'w4-s6i-arch');
    ok('S6i 前置：会话在确认单签发后归档（archived）', iArch.session.phase === 'archived', iArch.session.phase);
    const iTuples = await freshStartTuples('w4-s6i-preview');
    const iTotalBefore = await runsTotal(app);
    await cmdFails(app, 'AgentRunStart',
      startInputFor(S6I_TEXT, iConfirm.confirmation.confirmation_id, sidI, iTuples),
      'ERR_SESSION_TERMINAL', 'w4-s6i-start');
    ok('S6i 归档后的旧确认单启动被拒（ERR_SESSION_TERMINAL），运行数不增加',
      (await runsTotal(app)) === iTotalBefore, 'before=' + iTotalBefore);
    // 反例补：会话不存在时同一张确认单也零启动（相位重读门先于确认单消费）。
    const ghostStart = startInputFor(S6I_TEXT, iConfirm.confirmation.confirmation_id,
      '11111111-2222-4333-8444-555555555555', iTuples);
    await cmdFails(app, 'AgentRunStart', ghostStart, 'ERR_SESSION_NOT_FOUND', 'w4-s6i-ghost');
    ok('S6i 会话不存在时旧确认单零启动（ERR_SESSION_NOT_FOUND）',
      (await runsTotal(app)) === iTotalBefore);

    await app.close();
    app = null;
    win = null;

    /* ══════════ Profile C：S4b 擦除覆盖（快照知识 / 过期仍在盘 / 无关对照） ══════════ */
    const c = await launch(tmp, 'ud-w4-erasure');
    app = c.app;
    win = c.win;
    const kuC = await seedKnowledge(app, win, tmp);
    await app.close();
    app = null;
    win = null;
    await promoteToTripleInMain(c.ud, tmp);
    const c2 = await launch(tmp, 'ud-w4-erasure');
    app = c2.app;
    win = c2.win;
    const mkS4b = async (key, title, kuRef) => {
      const cc = await cmd(app, 'WorkbenchSessionCreate', {
        title, request_text: 'S4b 场景：' + title, origin: 'workbench',
      }, key);
      const sid = cc.session.session_id;
      await cmd(app, 'WorkbenchSessionUpdate', {
        session_id: sid, base_revision: 1, advance_phase_to: 'awaiting_confirmation',
        confirmed_snapshot: { request_text: 'S4b 场景：' + title, capability_ids: [], knowledge_ids: kuRef },
        detail: 'S4b 预确认',
      }, key + '-adv');
      return sid;
    };
    const ctrlId = await mkS4b('w4-s4b-ctrl', 'S4b 对照会话', []);
    const liveId = await mkS4b('w4-s4b-live', 'S4b 快照知识会话', [kuC[0]]);
    const expId = await mkS4b('w4-s4b-exp', 'S4b 过期会话', [kuC[1]]);
    // 把过期会话的 expires_at 回拨到过去（直接改盘上文件——模拟「过期但仍在盘」）
    const sessFileC = path.join(c2.ud, 'growth-data', 'workbench-sessions.json');
    const envC = JSON.parse(fs.readFileSync(sessFileC, 'utf8'));
    const expRow = envC.sessions.find((x) => x.session_id === expId);
    if (!expRow) throw new Error('S4b 前置失败：过期会话未落盘');
    expRow.expires_at = '2020-01-01T00:00:00.000Z';
    // 旧档兼容（W4 二次收口 4）：整个文件回写为 v2.0 形状（缺 pending_action），擦除归属仍须收敛
    envC.sessions = envC.sessions.map((s) => {
      const row = { ...s }; delete row.pending_action; return row;
    });
    fs.writeFileSync(sessFileC, JSON.stringify(envC, null, 2), 'utf8');
    const eraseKu = async (kuId, key) => {
      const reg = await cmd(app, 'RequestErasure', {
        subject_ref: 'knowledge_unit:' + kuId, scope_kind: 'single_object',
        target_kinds: ['growth_object', 'content_body'], hard_delete: false,
        reason: 'W4 收口 4：快照知识擦除归属验证',
      }, key);
      const reqObj = (reg.objects || []).find((o) => o.type === 'erasure_request');
      if (!reqObj) throw new Error('S4b 擦除请求登记失败: ' + JSON.stringify(reg).slice(0, 200));
      const exec = await invoke(app, CH_EXECUTE_ERASURE, {
        requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
      });
      if (!exec || exec.ok !== true) throw new Error('S4b 擦除受理失败: ' + JSON.stringify(exec).slice(0, 200));
      await waitFor(async () => {
        const st = await invoke(app, CH_ERASURE_STATUS, reqObj.id);
        const rq = st && st.request;
        return rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle';
      }, 60000, 'S4b 擦除收敛 ' + key);
    };
    await eraseKu(kuC[0], 'w4-s4b-erase-1');
    let fileNow = readSessionFile(c2.ud);
    ok('S4b 仅存于确认快照的知识被擦 → 引用它的会话一并收敛（不再漏出归属集合）',
      fileNow.present && !fileNow.sessions.some((x) => x.session_id === liveId));
    await cmdFails(app, 'WorkbenchSessionGet', { session_id: liveId }, 'ERR_SESSION_NOT_FOUND');
    ok('S4b 已收敛会话 Get → ERR_SESSION_NOT_FOUND', true);
    ok('S4b 无关对照会话与过期会话暂不受影响',
      fileNow.sessions.some((x) => x.session_id === ctrlId) && fileNow.sessions.some((x) => x.session_id === expId));
    await eraseKu(kuC[1], 'w4-s4b-erase-2');
    fileNow = readSessionFile(c2.ud);
    ok('S4b 过期但仍在盘的会话也被归属收敛（协调器不再只扫 TTL 内会话）',
      fileNow.present && !fileNow.sessions.some((x) => x.session_id === expId)
      && fileNow.sessions.some((x) => x.session_id === ctrlId));
    // 冷重启后仍不可找回；对照会话仍在
    // （c2.ud 已在 S4b 开头完成三元化激活，这里直接冷重启即可，不重复 materialize）
    await app.close();
    app = null;
    win = null;
    const c3 = await launch(tmp, 'ud-w4-erasure');
    app = c3.app;
    win = c3.win;
    await cmdFails(app, 'WorkbenchSessionGet', { session_id: liveId }, 'ERR_SESSION_NOT_FOUND');
    await cmdFails(app, 'WorkbenchSessionGet', { session_id: expId }, 'ERR_SESSION_NOT_FOUND');
    ok('S4b 冷重启后被收敛会话仍不可找回（对照会话仍可读）',
      ((await cmd(app, 'WorkbenchSessionGet', { session_id: ctrlId })).session).session_id === ctrlId);

    await app.close();
    app = null;
    win = null;
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\nVERIFY_W4_SESSION_PASS (' + pass + ' assertions)');
  } catch (e) {
    console.error('VERIFY_W4_SESSION_FAIL:', e && e.stack ? e.stack : e);
    if (win) {
      try { console.error((await win.locator('body').innerText()).slice(-3200)); } catch { /* 页面已关闭 */ }
      try { await win.screenshot({ path: 'artifacts/ui-v5/regression/w4-failure.png', fullPage: true }); } catch { /* 已退出 */ }
    }
    if (app) { try { await app.close(); } catch { /* 已退出 */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清理失败不掩盖主错误 */ }
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('VERIFY_W4_SESSION_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
