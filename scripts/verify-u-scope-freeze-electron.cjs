#!/usr/bin/env node
/**
 * 体验精修 · 范围保真验收（真实 Electron）
 *
 * 覆盖审批方指出的两个缺口：
 *  1) 场景直接运行必须保留用户选中的主要资料，不得在派发时换成 candidates[0]；
 *  2) 场景直跑与知识思辨都要冻结「确认时看到的实际范围」，派发前重算比对，
 *     变了就停在执行前（needs_confirm），不自动扩大、不拿旧承诺外发。
 *
 * 全部断言读真实内核状态（AgentRunStatus / 队列落盘），不看控件是否存在。
 */
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const results = [];
function ok(label, pass, detail) {
  results.push({ label, pass: !!pass, detail: detail == null ? '' : String(detail) });
  console.log((pass ? '[PASS] ' : '[FAIL] ') + label + (detail ? ' — ' + detail : ''));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, payload) => {
    const handler = ipcMain._invokeHandlers.get(payload.channel);
    if (!handler) return { ok: false, code: 'ERR_NO_HANDLER' };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    return handler({ sender: wc }, payload.arg);
  }, { channel, arg });
}

let seq = 0;
async function cmd(app, command, input, key) {
  const res = await invoke(app, 'gp:data:command', {
    command, scope: 'local', input, idempotencyKey: key || `u-${command}-${++seq}`,
  });
  if (!res || res.ok !== true) throw new Error(`${command} 失败: ${JSON.stringify(res).slice(0, 300)}`);
  return res;
}
async function sessionObjects(win) {
  const s = await win.evaluate(() => window.electronAPI.gpData.session());
  return (s && s.projection && s.projection.objects) || [];
}

const DOC1 = ['# 运筹学复习笔记', '',
  '## 线性规划', '',
  '要求：线性规划的标准型要先化目标函数，再补松弛变量。',
  '方法：对偶问题的最优解可以从单纯形表的检验数读出。',
  '步骤：先列约束，再找基变量，最后回到原问题检验。', ''].join('\n');
const DOC2 = ['# 概率论错题整理', '',
  '## 条件概率', '',
  '要求：条件概率的乘法公式要先分清谁是条件事件。',
  '方法：全概率公式按互斥完备事件组展开后逐项相加。', ''].join('\n');
async function seedDocument(app, win, tmp, name, text, tag) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, text, 'utf8');
  const prev = await app.evaluate(async ({ dialog, ipcMain, BrowserWindow }, f) => {
    const saved = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
    try {
      const handler = ipcMain._invokeHandlers.get('gp:data:syllabus-preview');
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      return await handler({ sender: wc }, null);
    } finally {
      dialog.showOpenDialog = saved;
    }
  }, file);
  if (!prev || prev.ok !== true || !prev.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(prev).slice(0, 200));
  await invoke(app, 'gp:data:syllabus-persist', { previewId: prev.previewId, sourceDigest: prev.sourceDigest });
  const docs = (await sessionObjects(win)).filter((o) => o.type === 'document');
  const doc = docs.filter((d) => (d.title || '').includes(name.replace(/\.md$/, ''))).pop()
    || docs.slice().sort((x, y) => String(y.created_at || '').localeCompare(String(x.created_at || '')))[0];
  let kp = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    kp = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
    if (kp && kp.ok === true && (kp.points || []).length) break;
    await sleep(400);
  }
  if (!kp || kp.ok !== true || !(kp.points || []).length) {
    throw new Error('knowledge-preview 失败: ' + JSON.stringify(kp).slice(0, 200) + ' doc=' + doc.title);
  }
  const kuIds = [];
  for (let i = 0; i < Math.min(2, kp.points.length); i += 1) {
    const p = kp.points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id, source_digest: kp.source_digest, content: p.content,
      knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
    }, `u-ku-propose-${tag}-${i}`);
    const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, `u-ku-confirm-${tag}-${i}`);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) kuIds.push(ku.id);
  }
  return { docId: doc.id, digest: kp.source_digest, kuIds };
}

async function previewTuples(app, anchorKuId, selectedIds, key, instanceId) {
  const pv = await cmd(app, 'GetKnowledgeContextPackagePreview', {
    purpose: 'knowledge_review',
    anchor: { type: 'knowledge_unit', id: anchorKuId },
    selected_ids: selectedIds,
    scene_instance_id: instanceId,
    capability_ids: [],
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

async function launch(ud) {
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
  const started = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - started > timeoutMs) throw new Error('等待超时: ' + label);
    await sleep(250);
  }
}

async function openScenes(win) {
  await win.locator('.gp-nav-item[data-page="workspace"]').click();
  await win.locator('.gp-sidebar-children [data-page="scenes"]').click();
  await win.waitForSelector('[data-testid="gp-scene-instances-page"]', { timeout: 15000 });
}

function queueEntries(win) {
  return win.evaluate(() => {
    const raw = window.localStorage.getItem('gp:agent-run-queue-v1');
    if (!raw) return [];
    try { return JSON.parse(raw).entries || []; } catch { return []; }
  });
}

async function runStatus(app, runId, instanceId) {
  const res = await cmd(app, 'AgentRunStatus', { run_id: runId, scene_instance_id: instanceId });
  return res.run;
}

async function main() {
  console.log('\n── 体验精修：主要资料保真 + 确认范围冻结（真实 Electron） ──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-uscope-'));
  const ud = path.join(tmp, 'profile');
  let running = null;
  try {
    const a = await launch(ud);
    running = a.app;
    const win = a.win;
    await win.setViewportSize({ width: 1440, height: 950 });

    /* ── 准备：两份资料 → 3 条知识单元；场景授权两份资料 ── */
    const d1 = await seedDocument(a.app, win, tmp, '运筹学复习笔记.md', DOC1, 'd1');
    const d2 = await seedDocument(a.app, win, tmp, '概率论错题整理.md', DOC2, 'd2');
    ok('U0-1 两份资料共播种 3 条知识单元', d1.kuIds.length + d2.kuIds.length >= 3,
      `d1=${d1.kuIds.length} d2=${d2.kuIds.length}`);
    const catalog = await cmd(a.app, 'SceneCapabilityCatalog', {});
    const filterCap = (catalog.capabilities || []).find((c) => c.capability_id === 'builtin.deterministic-filter');
    const caps = filterCap ? [{ capability_id: filterCap.capability_id, capability_version: filterCap.version, bound_at: new Date().toISOString() }] : [];
    const created = (await cmd(a.app, 'SceneInstanceCreate', {
      title: '资料范围保真场景',
      purpose: 'knowledge_review',
      goal_text: '按我选定的主要资料做一次复习复盘。',
      material_authorizations: [
        { document_id: d1.docId, authorized_at: new Date().toISOString(), source_digest: d1.digest },
        { document_id: d2.docId, authorized_at: new Date().toISOString(), source_digest: d2.digest },
      ],
      capability_bindings: caps,
      cadence: { enabled: false, kind: 'weekly', weekday: 1, note: '' },
    }, 'u-scene-create')).instance;
    const scene = (await cmd(a.app, 'SceneInstanceEnter', { instance_id: created.instance_id, base_revision: created.revision }, 'u-scene-enter')).instance;

    await openScenes(win);
    await win.locator(`[data-testid="gp-scene-instance-card"][data-instance-id="${scene.instance_id}"]`).click();
    await win.waitForSelector('[data-testid="gp-scene-instance-detail"]', { timeout: 10000 });

    /* ── U1：选第二份资料当锚点 → 预览 → 启动，派发必须用它 ── */
    const anchorSelect = win.locator('[data-testid="gp-scene-instance-anchor"]');
    await anchorSelect.waitFor({ timeout: 8000 });
    const optionValues = await anchorSelect.locator('option').evaluateAll((nodes) => nodes.map((n) => n.value));
    ok('U1-1 候选中确实有多份主要资料可选', optionValues.length >= 3, 'options=' + optionValues.length);
    const secondChoice = optionValues[1];
    const chosenTitle = await anchorSelect.locator(`option[value="${secondChoice}"]`).innerText();
    await anchorSelect.selectOption(secondChoice);
    await win.locator('[data-testid="gp-scene-instance-preview"]').click();
    await win.waitForSelector('[data-testid="gp-scene-instance-scope-preview"]', { timeout: 15000 });
    ok('U1-2 预览按选中的主要资料生成', await win.locator('[data-testid="gp-scene-instance-scope-preview"]').isVisible(), chosenTitle);

    await win.locator('[data-testid="gp-scene-instance-start"]').click();
    const entry = await waitFor(async () => {
      const list = await queueEntries(win);
      return list.find((e) => e.kind === 'scene' && e.instance_id === scene.instance_id) || null;
    }, 20000, '场景排队项');
    ok('U1-3 队列项冻结了用户选中的主要资料（不是第一份）',
      entry.confirmed_scope && entry.confirmed_scope.anchor_id === secondChoice,
      `anchor=${entry.confirmed_scope && entry.confirmed_scope.anchor_id}, want=${secondChoice}`);

    const startedRun = await waitFor(async () => {
      const list = await queueEntries(win);
      const e = list.find((x) => x.id === entry.id);
      return e && e.run_id ? e : null;
    }, 30000, '场景运行启动');
    const status = await runStatus(a.app, startedRun.run_id, scene.instance_id);
    ok('U1-4 真实运行使用的锚点就是用户选的那份资料',
      status.anchor.id === secondChoice,
      `run.anchor=${status.anchor.id}, want=${secondChoice}`);
    ok('U1-5 送达集合与确认时的冻结值一致',
      JSON.stringify(status.delivered_ids) === JSON.stringify(startedRun.confirmed_scope.delivered_ids),
      `delivered=${status.delivered_ids.length}, frozen=${startedRun.confirmed_scope.delivered_ids.length}`);
    ok('U1-6 承诺与代次同样按确认时的值提交',
      status.selection_commitment === startedRun.confirmed_scope.selection_commitment
      && status.generation === startedRun.confirmed_scope.generation,
      `gen=${status.generation}`);
    await waitFor(async () => {
      const s = await runStatus(a.app, startedRun.run_id, scene.instance_id);
      return s.status !== 'running' && s.status !== 'termination_pending';
    }, 90000, 'U1 运行终态');
    await win.reload();
    await win.waitForSelector('.gp-shell, .gp-app, body', { timeout: 20000 });
    await sleep(800);
    await openScenes(win);
    await win.locator(`[data-testid="gp-scene-instance-card"][data-instance-id="${scene.instance_id}"]`).click();
    await win.waitForSelector('[data-testid="gp-scene-instance-detail"]', { timeout: 10000 });

    /* ── U2：用户确认后资料被撤 → 派发前必须停下，零新运行 ── */
    // 说明：这里不改产品逻辑，只把「撤销发生在排队期间」这个时序固定下来——
    // 队列行按用户确认时冻结的范围写入（anchor 指向 doc2 的知识单元），随后真的撤掉
    // doc2 的授权，再让队列自己的心跳去派发。判定与拦截全部走产品代码。
    const beforeRevoke = (await cmd(a.app, 'SceneInstanceGet', { instance_id: scene.instance_id })).instance;
    await cmd(a.app, 'SceneInstanceUpdate', {
      instance_id: scene.instance_id,
      base_revision: beforeRevoke.revision,
      remove_material_document_ids: [d2.docId],
    }, 'u-scene-revoke');
    ok('U2-1 已真实撤销 doc2 的资料授权', (await cmd(a.app, 'SceneInstanceGet', { instance_id: scene.instance_id })).instance.material_authorizations.length === 1);

    const stale = {
      id: 'u-stale-' + Date.now(),
      created_at: new Date(Date.now() + 1000).toISOString(),
      kind: 'scene',
      label: '资料范围保真场景：按 doc2 的知识单元复盘',
      instance_id: scene.instance_id,
      instance_title: scene.title,
      synthesis_id: null,
      row_key: null,
      request_text: '按我选定的主要资料做一次复习复盘。',
      expected_output: 'deliberation_note',
      plain: null,
      confirmed_scope: {
        anchor_id: d2.kuIds[0],
        selection_commitment: 'sha256:confirmed-by-user-before-revoke',
        projection_commitment: 'sha256:projection-before-revoke',
        generation: 1,
        delivered_ids: [d2.kuIds[0]],
      },
      status: 'pending',
      run_id: null,
      error_code: null,
      error_text: null,
      note: '',
      attempts: 0,
      started_at: null,
      ended_at: null,
    };
    await win.evaluate((row) => {
      window.localStorage.setItem('gp:agent-run-queue-v1', JSON.stringify({ schema: 'gp-agent-run-queue-v1', entries: [row] }));
    }, stale);

    const blocked = await waitFor(async () => {
      const list = await queueEntries(win);
      const e = list.find((x) => x.id === stale.id);
      return e && e.status === 'needs_confirm' ? e : null;
    }, 30000, '被拦下的排队项');
    ok('U2-2 派发前判定范围已变，停在执行前', blocked.status === 'needs_confirm', blocked.error_code);
    ok('U2-3 错误码指出范围/场景已变（不是静默继续）',
      ['ERR_SCOPE_ANCHOR_CHANGED', 'ERR_SCOPE_COMMITMENT_CHANGED', 'ERR_SCOPE_GENERATION_CHANGED', 'ERR_SCOPE_WIDENED', 'ERR_SCOPE_NARROWED', 'ERR_SCENE_ANCHOR_UNAVAILABLE', 'ERR_SCENE_PHASE_LOCKED'].includes(blocked.error_code),
      blocked.error_code);
    ok('U2-4 没有产生任何运行', !blocked.run_id, 'run_id=' + blocked.run_id);
    const blockText = String(blocked.error_text || '');
    ok('U2-5 说明写清了为什么没跑（不是静默失败）', blockText.length > 0 && /没有启动|不能发起运行|停在发送前/.test(blockText), blockText.slice(0, 80));

    /* ── U2-6：恢复后重新确认能正常跑，且仍用当前实例里真实存在的主要资料 ── */
    const reEntered = (await cmd(a.app, 'SceneInstanceEnter', {
      instance_id: scene.instance_id,
      base_revision: (await cmd(a.app, 'SceneInstanceGet', { instance_id: scene.instance_id })).instance.revision,
    }, 'u-scene-reenter')).instance;
    ok('U2-6 撤权后重新进入场景仍可继续（恢复路径存在）', reEntered.phase === 'active', reEntered.phase);
    await win.reload();
    await win.waitForSelector('.gp-shell, .gp-app, body', { timeout: 20000 });
    await sleep(800);
    await openScenes(win);
    await win.locator(`[data-testid="gp-scene-instance-card"][data-instance-id="${scene.instance_id}"]`).click();
    await win.waitForSelector('[data-testid="gp-scene-instance-detail"]', { timeout: 10000 });
    const survivors = await win.locator('[data-testid="gp-scene-instance-anchor"] option').evaluateAll((nodes) => nodes.map((n) => n.value));
    ok('U2-7 候选里只剩仍被授权的资料（doc2 的单元已不在）', !survivors.includes(d2.kuIds[0]) && survivors.length > 0, 'survivors=' + survivors.length);
    /* ── U2-8/9：确认时那份主要资料后来消失了 → 必须判为「锚点已变」并停下 ── */
    const realTuples = await previewTuples(a.app, d1.kuIds[0], d1.kuIds, 'u-drift-preview', scene.instance_id);
    const gone = { ...stale, id: 'u-gone-' + Date.now(), created_at: new Date(Date.now() + 2000).toISOString() };
    gone.confirmed_scope = {
      anchor_id: '00000000-0000-4000-8000-000000000000',
      selection_commitment: realTuples.expected_commitment,
      projection_commitment: realTuples.expected_projection_commitment,
      generation: realTuples.expected_generation,
      delivered_ids: realTuples.expected_delivered_ids,
    };
    await win.evaluate((row) => {
      window.localStorage.setItem('gp:agent-run-queue-v1', JSON.stringify({ schema: 'gp-agent-run-queue-v1', entries: [row] }));
    }, gone);
    const goneBlocked = await waitFor(async () => {
      const list = await queueEntries(win);
      const e = list.find((x) => x.id === gone.id);
      return e && e.status === 'needs_confirm' ? e : null;
    }, 30000, '锚点消失的排队项');
    ok('U2-8 确认过的主要资料不在了 → 判为锚点已变', goneBlocked.error_code === 'ERR_SCOPE_ANCHOR_CHANGED', goneBlocked.error_code);
    ok('U2-9 同样零运行、零外发', !goneBlocked.run_id, 'run_id=' + goneBlocked.run_id);

    /* ── U3：普通知识思辨（不是场景）也必须冻结范围、派发前重算比对 ── */
    const delibPreview = await cmd(a.app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'deliberation',
      anchor: { type: 'knowledge_unit', id: d1.kuIds[0] },
      selected_ids: d1.kuIds,
    }, 'u-delib-preview');
    const delibPackage = delibPreview.context_package;
    const delibRequested = Array.from(new Set([
      delibPackage.anchor.id,
      ...delibPackage.selected_items.map((it) => it.object_id),
    ]));
    const delibBase = {
      kind: 'deliberation',
      label: '知识工作台：范围保真思辨',
      instance_id: null,
      instance_title: null,
      synthesis_id: null,
      row_key: null,
      request_text: '',
      expected_output: 'deliberation_note',
      plain: {
        purpose: 'deliberation',
        anchor_id: d1.kuIds[0],
        anchor_type: 'knowledge_unit',
        selected_ids: d1.kuIds,
      },
      status: 'pending',
      run_id: null,
      error_code: null,
      error_text: null,
      note: '',
      attempts: 0,
      started_at: null,
      ended_at: null,
    };
    const delibFrozen = {
      ...delibBase,
      id: 'u-delib-ok-' + Date.now(),
      created_at: new Date().toISOString(),
      confirmed_scope: {
        anchor_id: d1.kuIds[0],
        selection_commitment: delibPackage.selection_commitment,
        projection_commitment: delibPreview.agent_projection.projection_commitment,
        generation: delibPreview.generation,
        delivered_ids: delibRequested,
      },
    };
    await win.evaluate((row) => {
      window.localStorage.setItem('gp:agent-run-queue-v1', JSON.stringify({ schema: 'gp-agent-run-queue-v1', entries: [row] }));
    }, delibFrozen);
    const delibStarted = await waitFor(async () => {
      const list = await queueEntries(win);
      const e = list.find((x) => x.id === delibFrozen.id);
      return e && e.run_id ? e : null;
    }, 60000, '思辨排队项启动');
    const delibRun = await runStatus(a.app, delibStarted.run_id, null);
    ok('U3-1 思辨录入队后按冻结范围真的跑起来（锚点就是选中的知识）',
      delibRun.anchor && delibRun.anchor.id === d1.kuIds[0], `anchor=${delibRun.anchor && delibRun.anchor.id}`);
    ok('U3-2 实际提交的承诺与冻结值一致（没有重新挑范围）',
      delibRun.selection_commitment === delibFrozen.confirmed_scope.selection_commitment
      && delibRun.generation === delibFrozen.confirmed_scope.generation,
      `gen=${delibRun.generation}`);
    await waitFor(async () => {
      const s = await runStatus(a.app, delibStarted.run_id, null);
      return s.status !== 'running' && s.status !== 'termination_pending';
    }, 90000, 'U3 思辨运行终态');

    const delibStale = {
      ...delibFrozen,
      id: 'u-delib-stale-' + Date.now(),
      created_at: new Date(Date.now() + 1000).toISOString(),
      status: 'pending',
      run_id: null,
      confirmed_scope: { ...delibFrozen.confirmed_scope, selection_commitment: 'sha256:frozen-scope-changed-later' },
    };
    await win.evaluate((row) => {
      window.localStorage.setItem('gp:agent-run-queue-v1', JSON.stringify({ schema: 'gp-agent-run-queue-v1', entries: [row] }));
    }, delibStale);
    const delibBlocked = await waitFor(async () => {
      const list = await queueEntries(win);
      const e = list.find((x) => x.id === delibStale.id);
      return e && e.status === 'needs_confirm' ? e : null;
    }, 40000, '思辨范围漂移的排队项');
    ok('U3-3 思辨范围变了 → 派发前停下，不拿旧承诺外发',
      ['ERR_SCOPE_COMMITMENT_CHANGED', 'ERR_SCOPE_WIDENED', 'ERR_SCOPE_NARROWED', 'ERR_SCOPE_ANCHOR_CHANGED', 'ERR_SCOPE_GENERATION_CHANGED'].includes(delibBlocked.error_code),
      delibBlocked.error_code);
    ok('U3-4 被拦下的思辨没有产生运行', !delibBlocked.run_id, 'run_id=' + delibBlocked.run_id);
  } catch (err) {
    ok('执行未抛异常', false, err && err.message);
    console.error(err);
  } finally {
    try { if (running) await running.close(); } catch {}
  }
  const passed = results.filter((r) => r.pass).length;
  console.log(`\nVERIFY_U_SCOPE_${results.every((r) => r.pass) ? 'PASS' : 'FAIL'} (${results.length} assertions, ${passed} passed)`);
  console.log('TMP=' + tmp);
  if (!results.every((r) => r.pass)) process.exitCode = 1;
}

main();
