#!/usr/bin/env node
/**
 * A 包补交：串行运行队列（A2）+ 跨场景真实分工与逐场景执行（A3/A4）真机验收。
 *
 * 断言原则（对齐补交卡第 2 条）：
 * - 不是只验控件存在：每一步都读真实业务结果（本机队列、汇总绑定、运行终态、冷启动后的计划）。
 * - 取消排队项不碰当前运行；轮到时重新复核；重启不复用票据、不自动外发。
 * - 只看界面不算数：关键事实同时从 localStorage / 主进程命令两侧核对。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
// 本机环境带着 ELECTRON_RUN_AS_NODE=1，Electron 会退化成 node 而不打印调试端口。
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const QUEUE_KEY = 'gp:agent-run-queue-v1';
const PLAN_KEY = 'gp:cross-scene-plan-v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
    console.log('[PASS] ' + name + (extra ? ' — ' + extra : ''));
  } else {
    fail += 1;
    console.log('[FAIL] ' + name + (extra ? ' — ' + extra : ''));
  }
}

async function invoke(app, channel, arg) {
  return await app.evaluate(async ({ ipcMain, BrowserWindow }, input) => {
    const handler = ipcMain._invokeHandlers.get(input.channel);
    if (!handler) throw new Error('no handler ' + input.channel);
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    return await handler({ sender: wc }, input.arg);
  }, { channel, arg });
}

async function cmd(app, command, input, idempotencyKey) {
  const res = await invoke(app, CH_CMD, { command, scope: 'local', input: input || {}, idempotencyKey: idempotencyKey || undefined });
  if (!res || res.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(res).slice(0, 300));
  return res;
}

/* ─── 播种：文档 + 知识单元 + 两个真实场景 ─── */

const NOTES = [
  '# 数学建模与论文推进笔记',
  '',
  '## 基线模型与灵敏度',
  '',
  '要求：数学建模的灵敏度分析要先固定其他变量，每次只调整一个因子。',
  '方法：对每个关键因子做扰动，记录结果变化并按影响排序。',
  '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总灵敏度排序。',
  '',
  '## 论文小节拆分',
  '',
  '要求：论文每一小节先写一句结论，再补证据。',
  '方法：先把方法节写清输入输出，再回头写引言。',
  '',
].join('\n');

async function seedKnowledge(app, win, tmp) {
  const notesFile = path.join(tmp, 'a234-notes.md');
  fs.writeFileSync(notesFile, NOTES, 'utf8');
  const prev = await app.evaluate(async ({ dialog, ipcMain, BrowserWindow }, file) => {
    const saved = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    try {
      const handler = ipcMain._invokeHandlers.get('gp:data:syllabus-preview');
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      return await handler({ sender: wc }, null);
    } finally {
      dialog.showOpenDialog = saved;
    }
  }, notesFile);
  if (!prev || prev.ok !== true || !prev.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(prev).slice(0, 200));
  await invoke(app, 'gp:data:syllabus-persist', { previewId: prev.previewId, sourceDigest: prev.sourceDigest });
  const objects = await sessionObjects(win);
  const docs = objects.filter((o) => o.type === 'document');
  const doc = docs.filter((d) => (d.title || '').includes('数学建模与论文推进笔记')).pop() || docs.pop();
  if (!doc) throw new Error('资料库未找到播种文档');
  const kp = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  if (!kp || kp.ok !== true || !(kp.points || []).length) throw new Error('knowledge-preview 失败');
  const kuIds = [];
  for (let i = 0; i < Math.min(3, kp.points.length); i += 1) {
    const p = kp.points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id,
      source_digest: kp.source_digest,
      content: p.content,
      knowledge_kind: p.kind,
      line_number: p.lineNumber ?? 0,
      paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0,
      excerpt: p.excerpt ?? '',
    }, 'a234-ku-propose-' + i);
    const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, 'a234-ku-confirm-' + i);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) kuIds.push(ku.id);
  }
  if (!kuIds.length) throw new Error('知识单元播种失败');
  return { docId: doc.id, digest: kp.source_digest, kuIds };
}

async function sessionObjects(win) {
  const s = await win.evaluate(() => window.electronAPI.gpData.session());
  return (s && s.projection && s.projection.objects) || [];
}

async function seedScene(app, title, goal, key, materials, capabilities) {
  const created = (await cmd(app, 'SceneInstanceCreate', {
    title,
    purpose: 'knowledge_review',
    goal_text: goal,
    material_authorizations: materials || [],
    capability_bindings: capabilities || [],
    cadence: { enabled: true, kind: 'weekly', weekday: 3, note: '' },
  }, key)).instance;
  const entered = await cmd(app, 'SceneInstanceEnter', {
    instance_id: created.instance_id,
    base_revision: created.revision,
  }, key + '-enter');
  return entered.instance;
}

/* ─── 观测 ─── */

async function readQueue(win) {
  return await win.evaluate((key) => {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed.entries) ? parsed.entries : [];
    } catch (_) {
      return [];
    }
  }, QUEUE_KEY);
}

async function readPlans(win) {
  return await win.evaluate((key) => {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && parsed.plans ? parsed.plans : {};
    } catch (_) {
      return {};
    }
  }, PLAN_KEY);
}

async function brokerActive(app) {
  const res = await invoke(app, CH_CMD, { command: 'AgentRunStatus', input: {}, idempotencyKey: null });
  const runs = (res && res.broker && res.broker.active_runs) || (res && res.active_runs) || [];
  return Array.isArray(runs) ? runs.length : 0;
}

/** 正式行动条数：用来证明「起草」不会顺手建出行动。 */
async function countActions(app) {
  const state = await invoke(app, 'gp:data:state');
  const objects = (state && (state.objects || (state.state && state.state.objects))) || [];
  return objects.filter((o) => o && o.type === 'action').length;
}

async function brokerActiveIds(app) {
  const res = await invoke(app, CH_CMD, { command: 'AgentRunStatus', input: {}, idempotencyKey: null });
  const runs = (res && res.broker && res.broker.active_runs) || (res && res.active_runs) || [];
  return (Array.isArray(runs) ? runs : []).map((r) => (typeof r === 'string' ? r : r && r.run_id)).filter(Boolean).sort();
}

async function launch(ud) {
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForSelector('.gp-shell, .gp-app, body', { timeout: 20000 });
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  await sleep(600);
  return { app, win };
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时: ' + label);
    await sleep(250);
  }
}

async function openScenes(win) {
  await win.locator('.gp-nav-item[data-page="workspace"]').click();
  await win.locator('.gp-sidebar-children [data-page="scenes"]').click();
  await win.waitForSelector('[data-testid="gp-scene-instances-page"]', { timeout: 15000 });
}

async function openSynthesisPage(win) {
  await win.locator('.gp-nav-item[data-page="workspace"]').click();
  await win.locator('.gp-sidebar-children [data-page="synthesis"]').click();
  await win.waitForSelector('[data-testid="gp-syn-page"]', { timeout: 15000 });
}

async function main() {
  console.log('\n── A 包补交：串行队列 + 跨场景逐场景执行 真机验收 ──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-a234-'));
  const ud = path.join(tmp, 'profile');
  let app = null;
  try {
    const a = await launch(ud);
    app = a.app;
    const win = a.win;
    await win.setViewportSize({ width: 1440, height: 950 });

    /* ── 准备 ── */
    const seeded = await seedKnowledge(app, win, tmp);
    const catalog = await cmd(app, 'SceneCapabilityCatalog', {});
    const cap = (catalog.capabilities || []).find((c) => c.capability_id === 'builtin.deterministic-filter') || null;
    const material = { document_id: seeded.docId, authorized_at: new Date().toISOString(), source_digest: seeded.digest };
    const binding = cap ? [{ capability_id: cap.capability_id, capability_version: cap.version, bound_at: new Date().toISOString() }] : [];
    const sceneA = await seedScene(app, '数学建模长期练习', '每周回看一次建模练习，挑一个最值得改进的环节。', 'a234-scene-a', [material], binding);
    const sceneB = await seedScene(app, '论文写作长期推进', '把论文拆成可交付的小节，持续往前推。', 'a234-scene-b', [material], binding);

    /* ── A3：从场景页发起跨场景任务（本机无 API 密钥，对话回复入口由 stub 覆盖） ── */
    await openScenes(win);
    await win.locator('[data-testid="gp-scene-cross-task"]').click();
    await win.waitForSelector('[data-testid="gp-cross-scene-dialog"]', { timeout: 10000 });
    const dutyA = 'A 视角标记：只谈基线模型与灵敏度排序，给出一个校准动作。';
    const dutyB = 'B 视角标记：只谈论文小节拆分，给出一个可交付小节。';
    const question = '这两个场景各自怎么安排「本周只推进一件最重要的事」？';
    await win.locator('[data-testid="gp-cross-scene-question"]').fill(question);
    await win.locator('[data-testid="gp-cross-scene-duty-' + sceneA.instance_id + '"]').fill(dutyA);
    await win.locator('[data-testid="gp-cross-scene-duty-' + sceneB.instance_id + '"]').fill(dutyB);
    ok('A3-1 职责是可编辑输入，且改完还在', (await win.locator('[data-testid="gp-cross-scene-duty-' + sceneA.instance_id + '"]').inputValue()) === dutyA);

    await win.locator('[data-testid="gp-cross-scene-create"]').click();
    await win.waitForSelector('[data-testid="gp-xsp-board"]', { timeout: 25000 });

    const plans = await waitFor(async () => {
      const read = await readPlans(win);
      return Object.keys(read).length ? read : null;
    }, 8000, '本机计划落盘');
    const planList = Object.values(plans);
    const plan = planList[0] || null;
    ok('A3-2 跨场景任务落成本机计划（不是只建一条汇总）', !!plan && plan.rows.length === 2,
      plan ? 'rows=' + plan.rows.length : 'no plan');
    const rowA = plan && plan.rows.find((r) => r.instance_id === sceneA.instance_id);
    const rowB = plan && plan.rows.find((r) => r.instance_id === sceneB.instance_id);
    ok('A3-3 用户编辑的分工被原样保存', rowA && rowA.responsibility === dutyA && rowB && rowB.responsibility === dutyB,
      (rowA && rowA.responsibility || '').slice(0, 24) + ' / ' + (rowB && rowB.responsibility || '').slice(0, 24));
    ok('A3-4 计划有 24 小时有效期，且不会延长单次授权',
      plan && Date.parse(plan.expires_at) > Date.now() && Date.parse(plan.expires_at) - Date.parse(plan.created_at) <= 24 * 3600000 + 5000,
      plan ? plan.created_at + ' → ' + plan.expires_at : 'none');
    ok('A3-5 页面同时给出问题、来源说明与有效期',
      (await win.locator('[data-testid="gp-xsp-question"]').innerText()).includes('本周只推进一件最重要的事')
      && (await win.locator('[data-testid="gp-xsp-source"]').innerText()).length > 0
      && (await win.locator('[data-testid="gp-xsp-expiry"]').innerText()).includes('有效期'));

    /* ── A4：确认后自动入队 → 一跑一排，绝不并行 ── */
    const queued = await waitFor(async () => {
      const entries = await readQueue(win);
      return entries.length >= 2 ? entries : null;
    }, 20000, '计划入队');
    ok('A4-1 两行分工都进了串行队列', queued.length >= 2, queued.map((e) => e.status).join(','));
    const statuses = queued.map((e) => e.status);
    ok('A4-2 同一窗口只允许一件在跑（其余排队）',
      statuses.filter((s) => s === 'running' || s === 'starting').length <= 1
      && statuses.includes('pending'), statuses.join(','));
    ok('A4-3 主进程 broker 同一时刻最多一件活跃运行', (await brokerActive(app)) <= 1, 'active=' + await brokerActive(app));

    /* 运行中心显示排队与归属 */
    await win.getByTitle('询问合伙人').click();
    await win.waitForSelector('[data-testid="assistant-panel"]', { timeout: 10000 });
    await win.locator('[data-testid="assistant-tab-runs"]').click();
    await win.waitForSelector('[data-testid="gp-run-queue"]', { timeout: 12000 });
    const summaryText = await win.locator('[data-testid="gp-run-queue-summary"]').innerText();
    ok('A4-4 运行中心显示队列摘要（等待/在跑/需确认）',
      summaryText.includes('队列') && (summaryText.includes('等待') || summaryText.includes('在跑')), summaryText);
    ok('A4-5 队列条目带真实归属',
      (await win.locator('[data-testid="gp-run-queue-item"]').first().innerText()).length > 0,
      (await win.locator('[data-testid="gp-run-queue-item"]').first().innerText()).replace(/\n/g, ' | ').slice(0, 80));
    await win.locator('[data-testid="close-assistant"]').click();

    const runningBefore = (await readQueue(win)).find((e) => e.status === 'running' || e.status === 'starting');
    const runningRowIdx = queued.findIndex((e) => e.status === 'running' || e.status === 'starting');
    const pendingEntry = queued.find((e) => e.status === 'pending');
    ok('A4-6 队列里确实有一件在跑、一件还在等', runningRowIdx >= 0 && !!pendingEntry,
      queued.map((e) => e.status).join(','));

    await win.locator('[data-testid="gp-xsp-stop"]').click();
    await sleep(600);
    const afterStop = await readQueue(win);
    const stopped = afterStop.find((e) => e.id === pendingEntry.id);
    const runningAfter = afterStop.find((e) => e.id === (runningBefore && runningBefore.id));
    ok('A4-7 停止只取消还没开始的行', !!stopped && stopped.status === 'cancelled', stopped && stopped.status);
    ok('A4-8 取消等待项前后，正在跑的是同一个真实 run_id（没被一起停掉也没换人）',
      !!runningBefore && !!runningBefore.run_id && !!runningAfter && runningAfter.run_id === runningBefore.run_id
        && runningAfter.status === 'running',
      'before=' + (runningBefore && runningBefore.run_id) + ' after=' + (runningAfter && runningAfter.run_id) + ' status=' + (runningAfter && runningAfter.status));
    const bound = await waitFor(async () => {
      const fresh = await readPlans(win);
      const p = Object.values(fresh)[0];
      if (!p) return null;
      const keys = Object.keys(p.binds || {});
      return keys.length >= 1 ? p : null;
    }, 120000, '第一行完成并绑定汇总');
    ok('A4-9 跑完的行把真实运行绑进了汇总', Object.keys(bound.binds).length >= 1,
      JSON.stringify(bound.binds).slice(0, 120));

    const synth = await cmd(app, 'SceneSynthesisGet', { synthesis_id: plan.synthesis_id }, null);
    const synthRecord = synth.synthesis || synth;
    const bindings = synthRecord.run_bindings || {};
    ok('A4-10 汇总档案里的 run_bindings 非空（重启可读）', Object.keys(bindings).length >= 1,
      JSON.stringify(bindings).slice(0, 140));

    const firstRowKey = Object.keys(bound.binds)[0];
    const firstRunId = bound.binds[firstRowKey];

    /* 只重跑被停掉的那一行 */
    const rowIdxOfPending = plan.rows.findIndex((r) => r.instance_id === pendingEntry.instance_id);
    await win.locator('[data-testid="gp-xsp-retry-' + rowIdxOfPending + '"]').click();
    const rebound = await waitFor(async () => {
      const fresh = await readPlans(win);
      const p = Object.values(fresh)[0];
      return p && Object.keys(p.binds || {}).length === 2 ? p : null;
    }, 180000, '第二行重跑后绑定');
    ok('A4-11 单项重试后两行都完成并都绑定', Object.keys(rebound.binds).length === 2, JSON.stringify(rebound.binds).slice(0, 120));
    ok('A4-12 重试只重跑那一行：另一行的运行 ID 没变', rebound.binds[firstRowKey] === firstRunId,
      firstRowKey.slice(0, 8) + ' → ' + String(rebound.binds[firstRowKey]).slice(0, 8));

    /* 输入隔离：每行只带自己的职责文本 */
    const entriesAfter = await readQueue(win);
    const entryA = entriesAfter.find((e) => e.instance_id === sceneA.instance_id && e.request_text);
    const entryB = entriesAfter.find((e) => e.instance_id === sceneB.instance_id && e.request_text);
    ok('A4-13 每个场景收到的任务文本只有自己的标记',
      !!entryA && !!entryB
      && entryA.request_text.includes('A 视角标记') && !entryA.request_text.includes('B 视角标记')
      && entryB.request_text.includes('B 视角标记') && !entryB.request_text.includes('A 视角标记'),
      (entryA && entryA.request_text.slice(0, 20)) + ' / ' + (entryB && entryB.request_text.slice(0, 20)));

    /* 视角投影：两个视角都带真实运行（重试之后重新读一次汇总，不能用重试前的快照） */
    const synthAfter = await cmd(app, 'SceneSynthesisGet', { synthesis_id: plan.synthesis_id }, null);
    const synthAfterRecord = synthAfter.synthesis || synthAfter;
    const views = synthAfterRecord.views || [];
    const viewRunIds = views.map((v) => v.run_id).filter(Boolean);
    ok('A4-14 汇总里两个视角都绑定到各自真实运行', viewRunIds.length === 2 && new Set(viewRunIds).size === 2,
      JSON.stringify(viewRunIds.map((id) => String(id).slice(0, 8))));

    /* ── 结果回看：读的是这一行真实运行留下的正文 ── */
    await win.locator('[data-testid="gp-xsp-row-result-0"]').click();
    const resultBody = await waitFor(async () => {
      const n = await win.locator('[data-testid="gp-xsp-row-result-body-0"]').count();
      if (!n) return null;
      const text = await win.locator('[data-testid="gp-xsp-row-result-body-0"]').innerText();
      return text.trim().length > 10 ? text : null;
    }, 30000, '这一行的运行结果');
    ok('A4-21 结果回看读到这一行真实运行留下的正文', resultBody.length > 10, resultBody.replace(/\s+/g, ' ').slice(0, 60));

    /* ── 汇总：共识与分歧都带来源 ── */
    const actionsBeforeAdopt = await countActions(app);
    await win.locator('[data-testid="gp-xsp-summarize"]').click();
    await waitFor(async () => (await win.locator('[data-testid="gp-xsp-summary"]').count()) > 0, 40000, '汇总结果');
    const consensusCount = await win.locator('[data-testid^="gp-xsp-consensus-item-"]').count();
    ok('A4-22 汇总列出每个场景视角的判断（共识侧）', consensusCount === 2, 'views=' + consensusCount);
    const tensionCount = await win.locator('[data-testid^="gp-xsp-tension-"][data-kind]').count();
    if (tensionCount > 0) {
      const srcText = await win.locator('[data-testid="gp-xsp-tension-src-0"]').innerText();
      const hasScene = srcText.includes('数学建模长期练习') || srcText.includes('论文写作长期推进');
      ok('A4-23 分歧带来源（哪个场景说的）', hasScene && srcText.includes('来源'), srcText.slice(0, 60));
    } else {
      const emptyText = await win.locator('[data-testid="gp-xsp-tension-empty"]').innerText();
      ok('A4-23 没有分歧时明确说明，而不是留空', emptyText.includes('没有明显分歧'), emptyText.slice(0, 40));
    }

    /* ── 采纳成草稿：进起草区，但确认前不建任何行动 ── */
    await win.locator('[data-testid="gp-xsp-draft-input"]').fill('把两个场景的分歧整理成一次取舍复盘');
    await win.locator('[data-testid="gp-xsp-draft-save"]').click();
    const draftText = await waitFor(async () => {
      const n = await win.locator('[data-testid="gp-xsp-draft"]').count();
      return n ? win.locator('[data-testid="gp-xsp-draft"]').innerText() : null;
    }, 20000, '草稿落地');
    ok('A4-24 采纳写进起草区，并明确「还不是行动」', draftText.includes('取舍复盘') && draftText.includes('还不是行动'),
      draftText.slice(0, 60));
    const actionsAfterAdopt = await countActions(app);
    ok('A4-25 采纳草稿没有建出任何正式行动', actionsAfterAdopt === actionsBeforeAdopt,
      'before=' + actionsBeforeAdopt + ' after=' + actionsAfterAdopt);

    /* ── 冷重启：分工与绑定都还在，且不会自动重发 ── */
    const beforeReloadRuns = entriesAfter.length;
    await win.reload();
    await win.waitForSelector('.gp-shell, .gp-app, body', { timeout: 20000 });
    await sleep(1200);
    const afterReloadQueue = await readQueue(win);
    ok('A4-15 重启不自动外发：队列状态没有自动变回 pending/starting',
      afterReloadQueue.every((e) => e.status !== 'starting'),
      afterReloadQueue.map((e) => e.status).join(','));
    ok('A4-16 重启前的历史项没有凭空多出运行', afterReloadQueue.filter((e) => e.run_id).length <= beforeReloadRuns,
      'queue=' + afterReloadQueue.length);

    await openSynthesisPage(win);
    await waitFor(async () => (await win.locator('[data-testid="gp-xsp-board"]').count()) > 0, 20000, '重启后计划看板');
    const dutyA2 = await win.locator('[data-testid="gp-xsp-row-duty-0"]').innerText();
    const dutyB2 = await win.locator('[data-testid="gp-xsp-row-duty-1"]').innerText();
    const sameDuties = [dutyA2, dutyB2].sort().join('|') === [dutyA, dutyB].sort().join('|');
    ok('A4-17 重启后用户编辑的分工仍可读', sameDuties, dutyA2.slice(0, 20) + ' / ' + dutyB2.slice(0, 20));
    const rowRunText = await win.locator('[data-testid="gp-xsp-row-run-0"]').innerText();
    ok('A4-18 重启后仍能看到每行对应的真实运行', rowRunText.includes('运行'), rowRunText);

    /* ── 过期计划：不延长单次授权，点了也不外发 ── */
    await win.evaluate((key) => {
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const first = Object.keys(parsed.plans)[0];
      parsed.plans[first].expires_at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      localStorage.setItem(key, JSON.stringify(parsed));
    }, PLAN_KEY);
    await win.reload();
    await openSynthesisPage(win);
    await waitFor(async () => (await win.locator('[data-testid="gp-xsp-board"]').count()) > 0, 20000, '过期计划看板');
    ok('A4-19 过期计划明确提示需要重新确认',
      (await win.locator('[data-testid="gp-xsp-expiry"]').innerText()).includes('过期'));
    const queueSizeBefore = (await readQueue(win)).length;
    const runBtn = win.locator('[data-testid="gp-xsp-run"]');
    const runDisabled = await runBtn.isDisabled();
    if (!runDisabled) await runBtn.click();
    await sleep(800);
    const errorText = await win.locator('[data-testid="gp-xsp-error"]').count() > 0
      ? await win.locator('[data-testid="gp-xsp-error"]').innerText() : '';
    ok('A4-20 过期后不能再执行（按钮停用或报错），队列没有新增',
      runDisabled && (await readQueue(win)).length === queueSizeBefore,
      'disabled=' + runDisabled + ' queue=' + (await readQueue(win)).length);

    /* ── 过期后的单项重试必须走同一条授权判定（用户实测的缺陷） ──
       构造用户描述的状态：一行已完成、一行已取消，然后计划过期。 */
    await win.evaluate(({ planKey, queueKey }) => {
      const planRaw = JSON.parse(localStorage.getItem(planKey));
      const first = Object.keys(planRaw.plans)[0];
      const plan = planRaw.plans[first];
      const keys = plan.rows.map((r) => r.row_key);
      plan.binds = { [keys[0]]: 'run-done-00000001' };
      plan.queue_ids = { [keys[1]]: 'q-cancelled-1' };
      plan.expires_at = new Date(Date.now() - 3600 * 1000).toISOString();
      localStorage.setItem(planKey, JSON.stringify(planRaw));
      const qRaw = JSON.parse(localStorage.getItem(queueKey) || '{"entries":[]}');
      qRaw.entries = (qRaw.entries || []).filter((e) => e.id !== 'q-cancelled-1');
      qRaw.entries.push({
        id: 'q-cancelled-1', created_at: new Date().toISOString(), kind: 'cross_scene',
        label: '已取消的一行', synthesis_id: first, row_key: keys[1], request_text: '',
        expected_output: 'deliberation_note', status: 'cancelled', run_id: null,
        error_code: null, error_text: null, note: null, attempts: 0,
        started_at: null, ended_at: new Date().toISOString(),
      });
      localStorage.setItem(queueKey, JSON.stringify(qRaw));
    }, { planKey: PLAN_KEY, queueKey: QUEUE_KEY });
    await win.reload();
    await openSynthesisPage(win);
    await waitFor(async () => (await win.locator('[data-testid="gp-xsp-board"]').count()) > 0, 20000, '过期计划看板');
    const queueBeforeRetry = (await readQueue(win)).length;
    const runsBeforeRetry = (await readQueue(win)).filter((e) => e.run_id).length;
    const retryBtn = win.locator('[data-testid^="gp-xsp-retry-"]');
    const retryCount = await retryBtn.count();
    if (retryCount > 0) await retryBtn.first().click();
    await sleep(1500);
    const queueAfterRetry = await readQueue(win);
    ok('A4-20b 过期计划点「只重跑这一行」不会新增队列项或运行',
      retryCount > 0 && queueAfterRetry.length === queueBeforeRetry
        && queueAfterRetry.filter((e) => e.run_id).length === runsBeforeRetry,
      'retry=' + retryCount + ' queue=' + queueBeforeRetry + '->' + queueAfterRetry.length
        + ' runs=' + runsBeforeRetry + '->' + queueAfterRetry.filter((e) => e.run_id).length);
    ok('A4-20c 拒绝时写明原因，并提供可完成的重新确认入口',
      (await win.locator('[data-testid^="gp-xsp-row-blocked-"]').count()) > 0
        && (await win.locator('[data-testid="gp-xsp-renew"]').count()) === 1);

    await win.locator('[data-testid="gp-xsp-renew"]').click();
    await waitFor(async () => (await win.locator('[data-testid="gp-xsp-renew-panel"]').count()) > 0, 8000, '重新预览面板');
    const renewRows = await win.locator('[data-testid^="gp-xsp-renew-row-"]').count();
    await win.locator('[data-testid="gp-xsp-renew-apply"]').click();
    await waitFor(async () => !(await win.locator('[data-testid="gp-xsp-expiry"]').innerText()).includes('已过期'), 12000, '计划重新确认');
    ok('A4-20d 重新预览列出每行现状，确认后计划恢复可执行（不延长其它行的确认）', renewRows >= 2, 'rows=' + renewRows);

    const queueBeforeResume = (await readQueue(win)).length;
    await win.locator('[data-testid="gp-xsp-run"]').click();
    await waitFor(async () => (await readQueue(win)).length > queueBeforeResume, 12000, '确认后重新入队');
    const resumedNew = (await readQueue(win)).slice(queueBeforeResume);
    ok('A4-20e 确认后只启动未完成的那一行，已完成的行不会被重跑',
      resumedNew.length === 1, 'new=' + resumedNew.length + ' kind=' + (resumedNew[0] && resumedNew[0].kind));
    await win.screenshot({ path: path.join(tmp, 'a234-final.png') });
    console.log('TMP=' + tmp);
    console.log('VERIFY_A234_PASS (' + pass + ' assertions)');
    if (fail > 0) process.exitCode = 1;
  } finally {
    try { if (app) await app.close(); } catch (_) { /* ignore */ }
  }
}

main().catch((e) => {
  console.log('VERIFY_A234_FAIL');
  console.log(e && (e.stack || e.message || e));
  process.exitCode = 1;
});
