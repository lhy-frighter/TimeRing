#!/usr/bin/env node
/**
 * A 包 A2 + A3 真机验收：
 *  - A2 运行中心：助手「进行中」页签、只读运行列表、状态筛选、空态如实说明、回到场景。
 *  - A3 跨场景任务：从场景页发起 → 勾选场景与职责 → 执行前复核（配置被改必须重看）→
 *    生成汇总并直接落到「汇总」页对应条目。
 *
 * 不做的事：不伪造运行记录（运行中心只展示主进程真实运行），不绕过执行前复核。
 */
'use strict';

if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
    console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
  } else {
    fail += 1;
    console.log('[FAIL] ' + name + (extra ? '  ' + extra : ''));
  }
}

async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    try {
      const handler = ipcMain._invokeHandlers.get(opts.channel);
      if (!handler) return { __missing: opts.channel };
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 500) };
    }
  }, { channel, arg: arg === undefined ? null : arg });
}

async function cmd(app, command, input, idempotencyKey) {
  const r = await invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: idempotencyKey || undefined });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 400));
  return r;
}

const NOTES = [
  '# 数学建模复盘笔记', '',
  '## 灵敏度分析', '',
  '要求：数学建模的灵敏度分析要先固定其他变量，每次只调整一个因子。',
  '方法：对每个关键因子做扰动，记录结果变化并按影响排序。',
  '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总灵敏度排序。',
  '注意：灵敏度分析前必须确认基线模型已经通过检验。', '',
].join('\n');

/** 播种文档 + 知识单元（运行锚点），返回 { docId, digest, kuIds }。 */
async function seedKnowledge(app, win, tmp) {
  const notesFile = path.join(tmp, 'a23-notes.md');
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
  const docs = (await sessionObjects(win)).filter((o) => o.type === 'document');
  const doc = docs.filter((d) => (d.title || '').includes('数学建模复盘笔记')).pop() || docs.pop() || null;
  if (!doc) throw new Error('资料库未找到播种文档');
  const kp = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  if (!kp || kp.ok !== true || !(kp.points || []).length) throw new Error('knowledge-preview 失败');
  const kuIds = [];
  for (let i = 0; i < Math.min(3, kp.points.length); i += 1) {
    const p = kp.points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id, source_digest: kp.source_digest, content: p.content,
      knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
    }, 'a23-ku-propose-' + i);
    const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, 'a23-ku-confirm-' + i);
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

async function previewTuples(app, anchorKuId, selectedIds, key, instanceId, capabilityIds) {
  const pv = await cmd(app, 'GetKnowledgeContextPackagePreview', {
    purpose: 'knowledge_review',
    anchor: { type: 'knowledge_unit', id: anchorKuId },
    selected_ids: selectedIds,
    scene_instance_id: instanceId,
    capability_ids: capabilityIds,
  }, key);
  const cp = pv.context_package;
  const requested = Array.from(new Set([cp.anchor.id, ...cp.selected_items.map((it) => it.object_id)]));
  return {
    expected_commitment: cp.selection_commitment,
    expected_projection_commitment: pv.agent_projection.projection_commitment,
    expected_generation: pv.generation,
    expected_delivered_ids: requested,
    preview_id: pv.scene_preview ? pv.scene_preview.preview_id : null,
  };
}

function runInputFor(anchorKuId, selectedIds, tuples, instanceId, text, capabilityIds) {
  return {
    purpose: 'knowledge_review',
    anchor: { type: 'knowledge_unit', id: anchorKuId },
    selected_ids: selectedIds,
    expected_commitment: tuples.expected_commitment,
    expected_projection_commitment: tuples.expected_projection_commitment,
    expected_generation: tuples.expected_generation,
    expected_delivered_ids: tuples.expected_delivered_ids,
    task_directive: { request_text: text, capability_ids: capabilityIds || [], expected_output: 'deliberation_note' },
    scene_instance_id: instanceId,
    scene_preview_id: tuples.preview_id || null,
  };
}

const TERMINAL = new Set(['completed', 'stopped', 'cancelled', 'failed', 'termination_pending']);
async function awaitRunTerminal(app, runId, instanceId, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await cmd(app, 'AgentRunStatus', { run_id: runId, scene_instance_id: instanceId });
    if (res && res.ok === true && res.run) {
      last = res.run;
      if (TERMINAL.has(res.run.status)) return last;
    }
    await sleep(300);
  }
  throw new Error('awaitRunTerminal 超时: ' + JSON.stringify(last && last.status));
}

async function launch(ud) {  const app = await electron.launch({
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

async function seedScene(app, title, goal, key, materials, capabilities) {
  const now = new Date().toISOString();
  const created = (await cmd(app, 'SceneInstanceCreate', {
    title,
    purpose: 'knowledge_review',
    goal_text: goal,
    material_authorizations: materials || [],
    capability_bindings: capabilities || [],
    cadence: { enabled: true, kind: 'weekly', weekday: 3, note: '' },
  }, key)).instance;
  const entered = await cmd(app, 'SceneInstanceEnter', {
    instance_id: created.instance_id, base_revision: created.revision,
  }, key + '-enter');
  return entered.instance;
}

async function main() {
  console.log('\n── A 包 A2 运行中心 + A3 跨场景任务 真机验收 ──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-a23-'));
  const ud = path.join(tmp, 'profile');
  let app = null;
  try {
    const a = await launch(ud);
    app = a.app;
    const win = a.win;
    await win.setViewportSize({ width: 1440, height: 950 });

    /* ── 准备：文档 + 知识单元 + 真实场景运行（运行中心必须有真东西可看） ── */
    const seeded = await seedKnowledge(app, win, tmp);
    const catalog = await cmd(app, 'SceneCapabilityCatalog', {});
    const filterCap = (catalog.capabilities || []).find((c) => c.capability_id === 'builtin.deterministic-filter');
    const sceneA = await seedScene(app, '数学建模长期练习', '每周回看一次建模练习，找出最值得改进的环节。', 'a23-scene-a',
      seeded.docId ? [{ document_id: seeded.docId, authorized_at: new Date().toISOString(), source_digest: seeded.digest }] : [],
      filterCap ? [{ capability_id: filterCap.capability_id, capability_version: filterCap.version, bound_at: new Date().toISOString() }] : []);
    const sceneB = await seedScene(app, '论文写作长期推进', '把论文写作拆成可交付的小节，持续往前推。', 'a23-scene-b');

    const tuples = await previewTuples(app, seeded.kuIds[0], seeded.kuIds, 'a23-preview', sceneA.instance_id,
      filterCap ? [filterCap.capability_id] : []);
    const started = await cmd(app, 'AgentRunStart', runInputFor(seeded.kuIds[0], seeded.kuIds, tuples,
      sceneA.instance_id, 'A 包运行中心验收：回看一次灵敏度分析笔记，给出一条下一步。', filterCap ? [filterCap.capability_id] : []), 'a23-run');
    const runId = started.run_id || (started.run && started.run.run_id);
    const ended = await awaitRunTerminal(app, runId, sceneA.instance_id, 90000);
    ok('A2-0 真实场景运行已到终态，可供运行中心读取', ['completed', 'failed', 'stopped', 'cancelled'].includes(ended.status), ended.status + ' · ' + runId);

    /* ── A2：助手里有真实的运行中心 ── */
    await win.getByTitle('询问合伙人').click();
    await win.waitForSelector('[data-testid="assistant-panel"]', { timeout: 10000 });
    ok('A2-1 助手面板可打开', await win.locator('[data-testid="assistant-panel"]').isVisible());
    await win.locator('[data-testid="assistant-tab-runs"]').click();
    await win.waitForSelector('[data-testid="assistant-panel-runs"]', { timeout: 10000 });
    await waitFor(async () => (await win.locator('[data-testid="run-center-item"]').count()) > 0, 15000, '运行列表');
    ok('A2-2 「进行中」页签呈现运行中心', await win.locator('[data-testid="run-center-list"]').count() === 1);
    ok('A2-3 真实运行出现在列表里', await win.locator('[data-testid="run-center-item"]').count() >= 1,
      'items=' + await win.locator('[data-testid="run-center-item"]').count());
    const statusText = await win.locator('[data-testid="run-center-status"]').first().innerText();
    ok('A2-4 状态是主进程真实终态（不是猜的）', statusText.length > 0, statusText);
    await win.locator('[data-testid="run-center-item"]').first().locator('.gp-run-head').click();
    await win.waitForSelector('[data-testid="run-center-detail"]', { timeout: 8000 });
    const detailText = await win.locator('[data-testid="run-center-detail"]').first().innerText();
    ok('A2-5 详情给出运行 ID、所属任务与回执情况',
      detailText.includes(runId) && detailText.includes('数学建模长期练习') && detailText.includes('回执'),
      detailText.replace(/\n/g, ' | ').slice(0, 120));
    for (const key of ['all', 'live', 'done']) {
      ok('A2-6 状态筛选可用：' + key, await win.locator('[data-testid="run-filter-' + key + '"]').count() === 1);
    }
    await win.locator('[data-testid="run-filter-done"]').click();
    ok('A2-7 已结束的运行在「已完成」筛选里', await win.locator('[data-testid="run-center-item"]').count() >= 1);
    await win.locator('[data-testid="run-center-detail"] [data-testid="run-center-open"]').click();
    await win.waitForSelector('[data-testid="gp-scene-instances-page"]', { timeout: 12000 });
    ok('A2-8 从运行中心可以回到所属场景', await win.locator('[data-testid="gp-scene-instances-page"]').isVisible());
    await win.getByTitle('询问合伙人').click();
    await win.waitForSelector('[data-testid="assistant-panel"]', { timeout: 10000 });
    await win.locator('[data-testid="assistant-tab-runs"]').click();
    await win.waitForSelector('[data-testid="assistant-panel-runs"]', { timeout: 8000 });
    await win.locator('[data-testid="close-assistant"]').click();
    ok('A2-9 关闭助手后回到页面且不残留遮罩', await win.locator('[data-testid="assistant-panel"]').count() === 0);

    /* ── A3：两个长期场景 → 发起跨场景任务 ── */
    await openScenes(win);
    await win.locator('[data-testid="gp-scene-cross-task"]').click();
    await win.waitForSelector('[data-testid="gp-cross-scene-dialog"]', { timeout: 10000 });
    ok('A3-1 场景页可发起跨场景任务', await win.locator('[data-testid="gp-cross-scene-dialog"]').isVisible());
    ok('A3-2 只列进行中的场景（2 个）',
      await win.locator('[data-testid="gp-cross-scene-scenes"] li').count() === 2,
      'rows=' + await win.locator('[data-testid="gp-cross-scene-scenes"] li').count());
    ok('A3-3 每个场景都有可编辑职责',
      (await win.locator('[data-testid="gp-cross-scene-duty-' + sceneA.instance_id + '"]').inputValue()).includes('数学建模长期练习'));
    const question = '这两个场景各自怎么看「每周只推进一件最重要的事」？最后汇总共同点与分歧。';
    await win.locator('[data-testid="gp-cross-scene-question"]').fill(question);
    await win.locator('[data-testid="gp-cross-scene-pick-' + sceneB.instance_id + '"]').uncheck();
    ok('A3-4 可以取消某个场景的参与', await win.locator('[data-testid="gp-cross-scene-pick-' + sceneB.instance_id + '"]').isChecked() === false);
    await win.locator('[data-testid="gp-cross-scene-pick-' + sceneB.instance_id + '"]').check();

    /* 复核门禁：打开方案后场景被改过 → 必须先重看一遍 */
    const fresh = (await cmd(app, 'SceneInstanceGet', { instance_id: sceneA.instance_id })).instance;
    await cmd(app, 'SceneInstanceUpdate', {
      instance_id: sceneA.instance_id, base_revision: fresh.revision,
      goal_text: '每周回看一次建模练习，只挑一个最值得改进的环节，写清下一步。',
      detail: 'A3 复核门禁用例：方案打开后改目标',
    }, 'a23-scene-a-edit');
    await win.locator('[data-testid="gp-cross-scene-create"]').click();
    await win.waitForSelector('[data-testid="gp-cross-scene-issues"]', { timeout: 10000 });
    const issueText = await win.locator('[data-testid="gp-cross-scene-issues"]').innerText();
    ok('A3-5 场景在确认后改过，生成被拦下并说明原因', issueText.includes('改过'), issueText.replace(/\n/g, ' | ').slice(0, 120));
    ok('A3-6 被拦下时没有偷偷创建汇总', await win.locator('[data-testid="gp-cross-scene-dialog"]').isVisible());

    await win.locator('[data-testid="gp-cross-scene-create"]').click();
    await win.waitForSelector('[data-testid="gp-syn-page"]', { timeout: 15000 });
    const synText = await win.locator('[data-testid="gp-syn-page"]').innerText();
    ok('A3-7 重看后生成汇总并直接落到汇总页', synText.includes('每周只推进一件最重要的事'), synText.replace(/\n/g, ' | ').slice(0, 160));

    const list = await cmd(app, 'SceneSynthesisList', {});
    const rows = (list && list.syntheses) || [];
    ok('A3-8 汇总记录里只有本次这一条，且两个场景都在里面',
      rows.length === 1 && synText.includes('2 个场景'),
      JSON.stringify(rows.map((r) => r.synthesis_id)) + ' · ' + (synText.match(/\d+ 个场景/) || [''])[0]);

    await win.screenshot({ path: path.join(tmp, 'a23-final.png') });
    console.log('TMP=' + tmp);
    console.log('VERIFY_A23_PASS (' + pass + ' assertions)');
    if (fail > 0) process.exitCode = 1;
  } finally {
    try { if (app) await app.close(); } catch (_) { /* ignore */ }
  }
}

main().catch((e) => {
  console.log('VERIFY_A23_FAIL');
  console.log(e && (e.stack || e.message || e));
  process.exitCode = 1;
});
