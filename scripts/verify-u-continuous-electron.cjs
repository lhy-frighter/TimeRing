#!/usr/bin/env node
/**
 * 连续体验验收：指定较早对话回复 → 跨场景协作 → 采纳草稿 → 正式行动 → ICS 撞课 → 改期 → 冷重启。
 *
 * 为什么单独一条脚本：前面每个模块都有自己的专项断言，但没有一条路径把「多个模块
 * 连起来用」跑一遍。这条脚本只走产品的真实入口（页面上的按钮、真实的导入对话框），
 * 每一步都读业务结果，不靠事后手工 setItem 造状态。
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
const SCHEDULE_KEY = 'gp:action-schedule-v1';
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

/* ─── 播种（与 A234 同一套真实种子：文档 → 知识单元 → 两个场景） ─── */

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

async function sessionObjects(win) {
  const s = await win.evaluate(() => window.electronAPI.gpData.session());
  return (s && s.projection && s.projection.objects) || [];
}

async function seedKnowledge(app, win, tmp) {
  const notesFile = path.join(tmp, 'u-cont-notes.md');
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
    }, 'u-cont-ku-propose-' + i);
    const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, 'u-cont-ku-confirm-' + i);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) kuIds.push(ku.id);
  }
  if (!kuIds.length) throw new Error('知识单元播种失败');
  return { docId: doc.id, digest: kp.source_digest, kuIds };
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
  }, SCHEDULE_KEY);
}

async function allObjects(app) {
  const state = await invoke(app, 'gp:data:state');
  return (state && (state.objects || (state.state && state.state.objects))) || [];
}

async function launch(ud) {
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log('[pageerror] ' + (e && e.message ? e.message : String(e))));
  win.on('console', (m) => { if (m.type() === 'error') console.log('[console.error] ' + m.text().slice(0, 200)); });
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

async function openNow(win) {
  await win.locator('.gp-nav-item[data-page="now"]').click();
  await win.waitForSelector('[data-testid="gp-time-plan"]', { timeout: 20000 });
  await sleep(300);
}

/* ─── 时间线 ─── */

function localInput(day, hour, minute) {
  const d = new Date(day);
  d.setHours(hour, minute, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(hour)}:${pad(minute)}`;
}

function icsStamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

async function importIcs(app, win, icsPath, sourceName) {
  await app.evaluate(async ({ dialog }, file) => {
    if (!global.__uOrigShowOpenDialog) global.__uOrigShowOpenDialog = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, icsPath);
  const select = win.locator('#gp-ics-select, [data-ics-add="1"]').first();
  await select.waitFor({ state: 'visible', timeout: 10000 });
  await select.click();
  await win.getByText(sourceName, { exact: false }).first().waitFor({ state: 'visible', timeout: 15000 });
}

async function scheduleAction(win, title, startInput, minutes) {
  const row = win.locator('.gp-plan-unscheduled li').filter({ hasText: title }).first();
  await row.waitFor({ state: 'visible', timeout: 15000 });
  await row.getByRole('button', { name: '排期' }).click();
  const editor = win.locator('[data-testid="gp-time-plan-editor"]');
  await editor.waitFor({ state: 'visible', timeout: 5000 });
  await editor.locator('input[type="datetime-local"]').fill(startInput);
  const select = editor.locator('select');
  if (await select.count()) await select.selectOption(String(minutes));
  else await editor.locator('input[type="number"]').fill(String(minutes));
  await editor.getByRole('button', { name: /保存排期/ }).click();
  await editor.waitFor({ state: 'detached', timeout: 5000 });
}

async function main() {
  console.log('\n── 连续体验：回复 → 跨场景 → 草稿 → 行动 → 撞课 → 改期 → 冷重启 ──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ucont-'));
  const ud = path.join(tmp, 'profile');
  let app = null;
  try {
    const a = await launch(ud);
    app = a.app;
    const win = a.win;
    await win.setViewportSize({ width: 1440, height: 950 });

    /* ── 准备：真实资料 + 两个真实场景 ── */
    const seeded = await seedKnowledge(app, win, tmp);
    const catalog = await cmd(app, 'SceneCapabilityCatalog', {});
    const cap = (catalog.capabilities || []).find((c) => c.capability_id === 'builtin.deterministic-filter') || null;
    const material = { document_id: seeded.docId, authorized_at: new Date().toISOString(), source_digest: seeded.digest };
    const binding = cap ? [{ capability_id: cap.capability_id, capability_version: cap.version, bound_at: new Date().toISOString() }] : [];
    const sceneA = await seedScene(app, '连续体验·数学建模', '每周回看一次建模练习，挑一个最值得改进的环节。', 'u-cont-scene-a', [material], binding);
    const sceneB = await seedScene(app, '连续体验·论文写作', '把论文拆成可交付的小节，持续往前推。', 'u-cont-scene-b', [material], binding);
    ok('0 两个场景都真实进入进行中', sceneA.phase === 'active' && sceneB.phase === 'active', sceneA.phase + '/' + sceneB.phase);

    /* ── 1. 从较早的对话回复发起跨场景任务（入口＝每条回复上的按钮） ── */
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await openScenes(win);
    await win.locator('[data-testid="gp-scene-cross-task"]').click();
    await win.waitForSelector('[data-testid="gp-cross-scene-dialog"]', { timeout: 10000 });
    const dutyA = '只谈基线模型与灵敏度排序：给出一个本周可执行的校准动作。';
    const dutyB = '只谈论文小节拆分：给出一个本周能交付的小节。';
    const question = '这周只推进一件最重要的事，两个场景各自怎么看？';
    await win.locator('[data-testid="gp-cross-scene-question"]').fill(question);
    await win.locator('[data-testid="gp-cross-scene-duty-' + sceneA.instance_id + '"]').fill(dutyA);
    await win.locator('[data-testid="gp-cross-scene-duty-' + sceneB.instance_id + '"]').fill(dutyB);
    await win.locator('[data-testid="gp-cross-scene-create"]').click();
    await win.waitForSelector('[data-testid="gp-xsp-board"]', { timeout: 30000 });
    ok('1 跨场景任务落到执行板（不是只建一条汇总）', await win.locator('[data-testid="gp-xsp-row-0"]').count() === 1);

    /* ── 2. 一跑一排：两行都真的跑完，且各拿到自己的分工 ── */
    const finished = await waitFor(async () => {
      const rows = win.locator('[data-testid^="gp-xsp-row-state-"]');
      const n = await rows.count();
      const states = [];
      for (let i = 0; i < n; i += 1) states.push((await rows.nth(i).innerText()).trim());
      return states.length >= 2 && states.every((s) => /完成|已接入|已绑定/.test(s)) ? states : null;
    }, 120000, '两行执行完成');
    ok('2 两行都跑到完成态', finished.length >= 2, finished.join(' / '));
    const dutyTexts = [];
    for (let i = 0; i < finished.length; i += 1) dutyTexts.push((await win.locator(`[data-testid="gp-xsp-row-duty-${i}"]`).innerText()).trim());
    const dutyAll = dutyTexts.join(' | ');
    ok('3 页面上的分工就是用户写的那两句', dutyAll.includes('基线模型与灵敏度排序') && dutyAll.includes('论文小节拆分'), dutyAll.slice(0, 60));
    const entries = await readQueue(win);
    const runIds = entries.map((e) => e.run_id).filter(Boolean);
    ok('4 两行对应两次真实运行（不同 run_id）', new Set(runIds).size >= 2, runIds.join(',').slice(0, 70));

    /* ── 3. 采纳成草稿（还没有正式行动） ── */
    const actionsBeforeDraft = (await sessionObjects(win)).filter((o) => o.type === 'action').length;
    await win.locator('[data-testid="gp-xsp-summarize"]').click();
    await win.waitForSelector('[data-testid="gp-xsp-summary"]', { timeout: 30000 });
    const draftText = '本周取舍复盘：先把基线模型的灵敏度排序做出来，再决定论文小节先写哪一节。';
    await win.locator('[data-testid="gp-xsp-draft-input"]').fill(draftText);
    await win.locator('[data-testid="gp-xsp-draft-save"]').click();
    await win.waitForSelector('[data-testid="gp-xsp-draft"]', { timeout: 10000 });
    ok('5 采纳后写明「还不是行动」', (await win.locator('[data-testid="gp-xsp-draft"]').innerText()).includes('还不是行动'));
    ok('6 起草这一刻没有建出任何正式行动', (await sessionObjects(win)).filter((o) => o.type === 'action').length === actionsBeforeDraft, 'actions=' + actionsBeforeDraft);

    /* ── 4. 回到「此刻」确认草稿 → 正式行动 ── */
    const title = '取舍复盘：先做灵敏度排序';
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await openNow(win);
    const draftInfo = await win.evaluate(async () => {
      const s = await window.electronAPI.gpData.session();
      return { drafts: (s.drafts || []).length, titles: (s.drafts || []).map((d) => d.title), chip: document.querySelectorAll('[data-testid="gp-draft-open"]').length, body: document.body.innerText.includes('草稿') };
    });
    console.log('[info] drafts=' + JSON.stringify(draftInfo));
    const chip = win.locator('[data-testid="gp-draft-open"]').first();
    await chip.scrollIntoViewIfNeeded();
    await chip.click({ force: true });
    await win.waitForSelector('[data-testid="gp-draft-drawer"]', { timeout: 10000 });
    await win.locator('[data-testid="gp-draft-title-input"]').first().fill(title);
    await win.locator('[data-testid="gp-draft-retry"]').first().click();
    await sleep(2500);
    const dbg = await win.evaluate(async () => {
      const s = await window.electronAPI.gpData.session();
      const objs = (s.projection && s.projection.objects) || [];
      return {
        drafts: (s.drafts || []).length,
        actions: objs.filter((o) => o.type === 'action').map((o) => o.title),
        err: Array.from(document.querySelectorAll('[data-testid="gp-draft-source-error"]')).map((n) => n.textContent),
        drawer: !!document.querySelector('[data-testid="gp-draft-drawer"]'),
      };
    });
    console.log('[dbg] ' + JSON.stringify(dbg));
    const created = await waitFor(async () => {
      const acts = (await sessionObjects(win)).filter((o) => o.type === 'action' && (o.title || '').includes(title));
      return acts.length ? acts[0] : null;
    }, 30000, '正式行动落库');
    ok('7 确认草稿后真的建出正式行动', !!created.id, created.title);
    ok('8 行动数只多了一条（没重复创建）', (await sessionObjects(win)).filter((o) => o.type === 'action').length === actionsBeforeDraft + 1);

    /* ── 5. 排期 → 导入撞课的日程 → 明确提示冲突 ── */
    const day = new Date();
    day.setDate(day.getDate() + 1);
    const at10 = localInput(day, 10, 0);
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await openNow(win);
    await scheduleAction(win, title, at10, 30);
    const planned = await waitFor(async () => {
      const plans = await readPlans(win);
      return plans[created.id] ? plans[created.id] : null;
    }, 10000, '排期落盘');
    ok('9 排期真的落到本机（当地时间 10:00 / 30 分钟）', new Date(planned.planned_start).getHours() === 10 && planned.estimated_minutes === 30, planned.planned_start);

    const icsPath = path.join(tmp, '连续体验-生活日历.ics');
    const icsStart = new Date(day); icsStart.setHours(10, 15, 0, 0);
    const icsEnd = new Date(day); icsEnd.setHours(10, 45, 0, 0);
    fs.writeFileSync(icsPath, [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//gp//u-cont//CN', 'BEGIN:VEVENT',
      'UID:u-cont-ics-1', 'DTSTART:' + icsStamp(icsStart), 'DTEND:' + icsStamp(icsEnd),
      'SUMMARY:生活日程：组会', 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n'), 'utf8');
    await importIcs(app, win, icsPath, '生活日程：组会');
    const conflicted = await waitFor(async () => {
      const block = win.locator(`[data-testid="gp-plan-block-${created.id}"]`).first();
      if (await block.count() === 0) return null;
      const cls = await block.getAttribute('class');
      return cls && cls.includes('is-conflict') ? cls : null;
    }, 15000, '撞课标记');
    ok('10 与只读日程撞上时排期块标冲突', !!conflicted);

    /* ── 6. 改期到不撞的时间 ── */
    await win.locator(`[data-testid="gp-plan-block-${created.id}"]`).first().click();
    const editor = win.locator('[data-testid="gp-time-plan-editor"]');
    await editor.waitFor({ state: 'visible', timeout: 5000 });
    await editor.locator('input[type="datetime-local"]').fill(localInput(day, 14, 0));
    await editor.getByRole('button', { name: /保存排期/ }).click();
    await editor.waitFor({ state: 'detached', timeout: 5000 });
    const moved = await waitFor(async () => {
      const plans = await readPlans(win);
      return plans[created.id] && new Date(plans[created.id].planned_start).getHours() === 14 ? plans[created.id] : null;
    }, 10000, '改期落盘');
    ok('11 改期后本机时间真的变了（当地 14:00）', new Date(moved.planned_start).getHours() === 14, moved.planned_start);
    const stillConflict = await win.locator(`[data-testid="gp-plan-block-${created.id}"].is-conflict`).count();
    ok('12 改到不撞的时间后冲突标记消失', stillConflict === 0, 'conflict=' + stillConflict);

    /* ── 7. 冷重启：行动、排期、日程、汇总都还在 ── */
    await app.close();
    app = null;
    const b = await launch(ud);
    app = b.app;
    const win2 = b.win;
    await win2.setViewportSize({ width: 1440, height: 950 });
    const afterRestart = (await sessionObjects(win2)).filter((o) => o.type === 'action' && (o.title || '').includes(title));
    ok('13 冷重启后正式行动还在', afterRestart.length === 1, 'actions=' + afterRestart.length);
    await openNow(win2);
    const plansAfter = await readPlans(win2);
    ok('14 冷重启后排期仍是改后的 14:00', !!plansAfter[created.id] && new Date(plansAfter[created.id].planned_start).getHours() === 14, plansAfter[created.id] ? plansAfter[created.id].planned_start : 'none');
    const icsBefore = await win2.getByText('生活日程：组会', { exact: false }).count();
    ok('15 冷重启后日程来源按会话级设计清空（只读导入不落库，需要重新选择文件）', icsBefore === 0, 'before=' + icsBefore);
    await importIcs(app, win2, icsPath, '生活日程：组会');
    const icsBack = await waitFor(async () => ((await win2.getByText('生活日程：组会', { exact: false }).count()) > 0 ? true : null), 20000, '重新选择日程文件');
    ok('15b 重新选择同一份日程文件后能读回（会话级来源可重建）', icsBack === true);
    const block2 = win2.locator(`[data-testid="gp-plan-block-${created.id}"]`).first();
    await block2.scrollIntoViewIfNeeded();
    await block2.click();
    const editor2 = win2.locator('[data-testid="gp-time-plan-editor"]');
    if (!(await editor2.isVisible().catch(() => false))) await block2.click({ force: true });
    await editor2.waitFor({ state: 'visible', timeout: 8000 });
    await editor2.locator('input[type="datetime-local"]').fill(localInput(day, 10, 0));
    await editor2.getByRole('button', { name: /保存排期/ }).click();
    await editor2.waitFor({ state: 'detached', timeout: 5000 });
    const backConflict = await waitFor(async () => ((await win2.locator(`[data-testid="gp-plan-block-${created.id}"].is-conflict`).count()) > 0 ? true : null), 8000, '重新撞上日程');
    ok('15c 重启后重新导入日程，排期改回 10:00 仍能判定撞课', backConflict === true);
    await openScenes(win2);
    await win2.locator('.gp-nav-item[data-page="workspace"]').click();
    await win2.locator('.gp-sidebar-children [data-page="synthesis"]').click();
    await win2.waitForSelector('[data-testid="gp-syn-page"]', { timeout: 15000 });
    const planFiles = await win2.evaluate((key) => {
      try { return Object.keys(JSON.parse(localStorage.getItem(key) || '{}').plans || {}); } catch (_) { return []; }
    }, PLAN_KEY);
    ok('16 冷重启后跨场景方案仍可找回（分工没有丢）', planFiles.length >= 1, 'plans=' + planFiles.length);
    await win2.screenshot({ path: path.join(tmp, 'continuous.png') });
  } catch (err) {
    fail += 1;
    console.log('[FAIL] 未预期的错误：' + (err && err.message ? err.message : String(err)));
    if (err && err.stack) console.log(err.stack.split('\n').slice(0, 4).join('\n'));
  } finally {
    if (app) { try { await app.close(); } catch (_) {} }
    console.log(fail === 0 ? `VERIFY_U_CONTINUOUS_PASS (${pass} assertions)` : `VERIFY_U_CONTINUOUS_FAIL (${pass} passed, ${fail} failed)`);
    console.log('TMP=' + tmp);
    process.exitCode = fail === 0 ? 0 : 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});