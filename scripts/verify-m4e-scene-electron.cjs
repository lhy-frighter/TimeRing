#!/usr/bin/env node
/**
 * M4E · 可点击静态场景原型 Electron 真机验收（用户裁决 m00666）。
 *
 * 覆盖：场景进入/退出、Context Package 摘要、权限清单、启动 Fake 流程、步骤事件、
 * 本步骤后停止、取消（cancel 后不再产候选）、模拟 CandidateEnvelope（绑定 Context Package）、
 * 接受候选走既有确认门（内核出现 goal）、拒绝候选零内核写入、SceneReceipt、
 * 冷重启不恢复 Fake 运行且不误认真实任务、resume/retry 不接入 UI。
 *
 * 用法：node scripts/verify-m4e-scene-electron.cjs
 * 成功输出：VERIFY_M4E_SCENE_PASS (N assertions)
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');

// 宿主（DSH）可能注入 ELECTRON_RUN_AS_NODE=1，会让 electron.launch 直接失败——必须删掉
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
let pass = 0;

function ok(name, cond, extra) {
  if (!cond) {
    throw new Error(`FAIL: ${name}${extra !== undefined ? ' | ' + JSON.stringify(extra) : ''}`);
  }
  pass += 1;
  console.log(`ok ${pass} - ${name}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launch(tmp, name) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  // E2E 节拍：默认 0（瞬时完成）；stop/cancel 时序专项里再调大
  await win.evaluate(() => { globalThis.__M4E_PACE_MS__ = 0; });
  return { app, win, ud };
}

async function kernelState(win) {
  return win.evaluate(async () => {
    const s = await window.electronAPI.gpData.session();
    const objects = (s.objects || (s.projection && s.projection.objects) || []).map((o) => ({ type: o.type, id: o.id, title: o.title ?? null }));
    let proposals = [];
    try {
      const w = await window.electronAPI.gpData.command({ command: 'GetWeeklySnapshot', scope: 'local', input: {} });
      proposals = ((w && w.proposals) || []).map((p) => ({ id: p.id, object_type: p.object_type, status: p.proposal_status, model: p.model_used ?? null }));
    } catch { proposals = []; }
    return { generation: s.generation, objects, proposals };
  });
}

function stateFingerprint(state) {
  return JSON.stringify({
    generation: state.generation,
    objects: state.objects.map((o) => `${o.type}:${o.id}`).sort(),
    proposals: state.proposals.map((p) => `${p.id}:${p.status}`).sort(),
  });
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try { last = await fn(); } catch { last = null; }
    if (last) return last;
    if (Date.now() > deadline) throw new Error(`timeout waiting: ${label}`);
    await sleep(100);
  }
}

async function openScenesPage(win) {
  // S1 IA：场景不再是独立一级导航，改走「工作空间 → 长期场景」子项。
  await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
  await win.locator('.gp-sidebar-children [data-page="scenes"]').first().click();
  await win.locator('[data-testid="gp-scene-prototype-open"]').click().catch(() => {});
  await win.waitForSelector('#gp-scene-prototype', { timeout: 20000 });
}

async function runStatusText(win) {
  return win.textContent('[data-m4e="run-status"]');
}

async function candidateCount(win) {
  return win.$$eval('[data-m4e="candidate"]', (els) => els.length);
}

async function eventCount(win) {
  return win.$$eval('[data-m4e="event"]', (els) => els.length);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m4e-'));
  let app = null;
  let win = null;
  try {
    ({ app, win } = await launch(tmp, 'm4e-main'));

    // 1) 导航与场景目录
    await openScenesPage(win);
    const sceneIds = await win.$$eval('[data-m4e="scene-card"]', (els) => els.map((e) => e.getAttribute('data-m4e-scene')));
    ok('M4E-1 两个固定场景卡片（学习/世界探索）', sceneIds.length === 2 && sceneIds.includes('learning') && sceneIds.includes('world'), sceneIds);
    const cardText = await win.textContent('[data-m4e="scene-card"][data-m4e-scene="learning"]');
    ok('M4E-2 场景卡片明确标注模拟与固定脚本', cardText.includes('模拟') && cardText.includes('固定脚本'));

    // 2) 进入学习场景：Context Package 摘要 + 权限清单 + 未启动状态
    await win.click('[data-m4e="enter-scene"][data-m4e-scene="learning"]');
    await win.waitForSelector('[data-m4e-active-scene="learning"]', { timeout: 5000 });
    const commitment = await win.getAttribute('[data-m4e="context-package"]', 'data-m4e-cp-commitment');
    ok('M4E-3 Context Package 摘要含选定承诺（sha256 绑定）', /^sha256:[0-9a-f]{64}$/.test(commitment || ''), commitment);
    const cpText = await win.textContent('[data-m4e="context-package"]');
    ok('M4E-4 Context Package 摘要含目的/生成代/锚点/预算', cpText.includes('deliberation') && cpText.includes('生成代：7') && cpText.includes('锚点') && cpText.includes('预算 4/12'));
    const cpItems = await win.$$eval('[data-m4e="cp-item"]', (els) => els.length);
    ok('M4E-5 Context Package 摘要列出 4 项显式材料', cpItems === 4, cpItems);
    const permItems = await win.$$eval('[data-m4e="permissions"] li', (els) => els.map((e) => e.textContent));
    ok('M4E-6 权限清单含 fail-closed 说明', permItems.length >= 4 && permItems.some((t) => t.includes('工具白名单：[]')) && permItems.some((t) => t.includes('unsupported')));
    ok('M4E-7 进入场景后运行未启动（不自动执行）', (await runStatusText(win)).includes('未启动'));
    ok('M4E-8 未启动时无步骤事件', (await eventCount(win)) === 0);

    // 3) 启动 Fake 流程：跑完固定脚本（pace=0 瞬时）
    await win.click('[data-m4e="start-run"]');
    await waitFor(async () => (await runStatusText(win)).includes('已完成'), 15000, 'learning run finished');
    ok('M4E-9 Fake 流程跑完状态=已完成', true);
    const eventTypes = await win.$$eval('[data-m4e="event"]', (els) => els.map((e) => e.getAttribute('data-m4e-event-type')));
    ok('M4E-10 步骤事件含 run_started/候选×2/检查点/权限拒绝/run_finished',
      eventTypes[0] === 'run_started' &&
      eventTypes.filter((t) => t === 'candidate_emitted').length === 2 &&
      eventTypes.includes('checkpoint_saved') &&
      eventTypes.includes('permission_denied') &&
      eventTypes[eventTypes.length - 1] === 'run_finished', eventTypes);
    const receiptText = await win.textContent('[data-m4e="receipt"]');
    ok('M4E-11 SceneReceipt 绑定 run/status/候选数', receiptText.includes('run：') && receiptText.includes('status：已完成') && receiptText.includes('候选：2'));
    ok('M4E-12 SceneReceipt 含检查点与零工具调用', receiptText.includes('-cp-') && receiptText.includes('工具调用：0'));

    // 4) 模拟候选：标注模拟 + 绑定 Context Package
    const candTags = await win.$$eval('[data-m4e="candidate"] [data-m4e="simulated-tag"]', (els) => els.map((e) => e.textContent));
    ok('M4E-13 每个候选都带「模拟候选」标注', candTags.length === 2 && candTags.every((t) => t === '模拟候选'), candTags);
    const cand0Text = await win.textContent('[data-m4e="candidate"][data-m4e-candidate-index="0"]');
    ok('M4E-14 候选信封绑定 Context Package（承诺/代数/引用数）', cand0Text.includes('绑定承诺') && cand0Text.includes('gen 7') && cand0Text.includes('引用 3 项'));

    // 5) 接受候选 → 走既有确认门（内核出现 proposal/goal）
    const beforeAccept = await kernelState(win);
    await win.click('[data-m4e="candidate"][data-m4e-candidate-index="0"] [data-m4e="accept"]');
    await waitFor(async () => {
      const t = await win.textContent('[data-m4e="candidate"][data-m4e-candidate-index="0"]');
      return t.includes('已确认');
    }, 20000, 'candidate 0 accepted');
    const afterAccept = await kernelState(win);
    const typeCount = (state, type) => state.objects.filter((o) => o.type === type).length;
    const confirmedProposal = afterAccept.proposals.find((p) => p.status === 'confirmed' && p.object_type === 'goal' && String(p.model || '').startsWith('weekly-'));
    ok('M4E-15 接受候选走既有确认门：内核新增 action/reflection/goal + weekly 通道 proposal 确认',
      afterAccept.objects.length > beforeAccept.objects.length &&
      typeCount(afterAccept, 'action') > typeCount(beforeAccept, 'action') &&
      typeCount(afterAccept, 'reflection') > typeCount(beforeAccept, 'reflection') &&
      typeCount(afterAccept, 'goal') > typeCount(beforeAccept, 'goal') &&
      Boolean(confirmedProposal),
      { before: beforeAccept.objects.length, after: afterAccept.objects.length, proposals: afterAccept.proposals });
    const goal = afterAccept.objects.find((o) => o.type === 'goal');
    ok('M4E-16 晋升的 goal 保留模拟标注', goal && /M4E 模拟候选/.test(goal.title || ''), goal && goal.title);

    // 6) 拒绝候选 → 内核零变化
    const beforeReject = await kernelState(win);
    await win.click('[data-m4e="candidate"][data-m4e-candidate-index="1"] [data-m4e="reject"]');
    await waitFor(async () => {
      const t = await win.textContent('[data-m4e="candidate"][data-m4e-candidate-index="1"]');
      return t.includes('没有改动你的档案');
    }, 10000, 'candidate 1 rejected');
    const afterReject = await kernelState(win);
    ok('M4E-17 拒绝候选内核零变化（generation/对象逐字不变）', stateFingerprint(beforeReject) === stateFingerprint(afterReject));

    // 7) 世界探索场景：本步骤后停止（pace=400 提供可点窗口）
    await win.click('[data-m4e="exit-scene"]');
    await win.waitForSelector('[data-m4e="scene-card"][data-m4e-scene="world"]', { timeout: 5000 });
    await win.evaluate(() => { globalThis.__M4E_PACE_MS__ = 400; });
    await win.click('[data-m4e="enter-scene"][data-m4e-scene="world"]');
    await win.waitForSelector('[data-m4e-active-scene="world"]', { timeout: 5000 });
    await win.click('[data-m4e="start-run"]');
    await win.waitForSelector('[data-m4e-event-type="run_started"]', { timeout: 10000 });
    await win.click('[data-m4e="stop-after-step"]');
    await waitFor(async () => (await runStatusText(win)).includes('本步骤后停止'), 10000, 'stopped after step');
    const stoppedCandidates = await candidateCount(win);
    const stoppedEvents1 = await eventCount(win);
    await sleep(900);
    const stoppedEvents2 = await eventCount(win);
    ok('M4E-18 本步骤后停止：状态停止、事件不再增长', stoppedEvents1 === stoppedEvents2, { stoppedEvents1, stoppedEvents2 });
    ok('M4E-19 本步骤后停止：只产出当前步的 1 个候选', stoppedCandidates === 1, stoppedCandidates);

    // 8) 取消运行：cancel 后不再产候选
    await win.click('[data-m4e="exit-scene"]');
    await win.waitForSelector('[data-m4e="scene-card"][data-m4e-scene="world"]', { timeout: 5000 });
    await win.click('[data-m4e="enter-scene"][data-m4e-scene="world"]');
    await win.waitForSelector('[data-m4e-active-scene="world"]', { timeout: 5000 });
    await win.click('[data-m4e="start-run"]');
    await win.waitForSelector('[data-m4e-event-type="run_started"]', { timeout: 10000 });
    await win.click('[data-m4e="cancel-run"]');
    await waitFor(async () => (await runStatusText(win)).includes('已取消'), 10000, 'cancelled');
    const cancelledCandidates = await candidateCount(win);
    const cancelledEvents1 = await eventCount(win);
    await sleep(900);
    const cancelledEvents2 = await eventCount(win);
    ok('M4E-20 取消后状态=已取消且事件不再增长', cancelledEvents1 === cancelledEvents2, { cancelledEvents1, cancelledEvents2 });
    ok('M4E-21 取消后不再产出后续候选（≤1 个）', cancelledCandidates <= 1, cancelledCandidates);

    // 9) resume/retry 不接入 UI（M4E 边界）
    const controlsText = await win.textContent('[data-m4e="run-controls"]');
    ok('M4E-22 运行控制明示 resume/retry 不接入 UI', controlsText.includes('resume/retry 在 M4E 不接入 UI'));

    // 10) 冷重启：Fake 运行态不复活，内核确认结果保留
    const beforeRestart = await kernelState(win);
    await app.close();
    app = null;
    ({ app, win } = await launch(tmp, 'm4e-main'));
    await openScenesPage(win);
    const cardsAfterRestart = await win.$$eval('[data-m4e="scene-card"]', (els) => els.length);
    ok('M4E-23 冷重启后回到场景目录（无活动运行残留）', cardsAfterRestart === 2);
    await win.locator('[data-testid="gp-scene-prototype-open"]').click().catch(() => {});
    const activeSceneAttr = await win.getAttribute('#gp-scene-prototype', 'data-m4e-active-scene').catch(() => null);
    ok('M4E-24 冷重启后无活动场景（Fake 任务不被误当真实任务恢复）', !activeSceneAttr, activeSceneAttr);
    const afterRestart = await kernelState(win);
    const goalPersisted = afterRestart.objects.some((o) => o.type === 'goal' && /M4E 模拟候选/.test(o.title || ''));
    ok('M4E-25 冷重启后内核确认结果（goal）仍存在', goalPersisted);
    ok('M4E-26 冷重启后内核对象数与重启前一致', afterRestart.objects.length === beforeRestart.objects.length, { before: beforeRestart.objects.length, after: afterRestart.objects.length });

    console.log(`VERIFY_M4E_SCENE_PASS (${pass} assertions)`);
  } finally {
    if (app) await app.close().catch(() => {});
  }
})().catch((e) => {
  console.error(e && e.message ? e.message : e);
  process.exit(1);
});
