'use strict';
/**
 * 时之环 M4 步 3：本周闭环纵切（真实产品链 + 同一隔离 file profile + 冷重启）。
 *
 * 覆盖开工卡 W1–W7：
 *   W1 明确锚点（用户显式选一条 pending 行动推进 in-progress；未选时 AI/候选区安静）
 *   W2 AI 整理是草案（生成零写入；保存恰一份 plan；重放不翻倍；模型不代替用户完成行动）
 *   W3 现实行动与复盘（B→done；结果与复盘按既有权威语义；重放不重复 Reflection）
 *   W4 方向假设候选（证据不足安静；至多一条；确认→exploring goal；拒绝/暂缓不建 goal；重放不重复）
 *   W5 个人模型由用户决定（这次不更新零写入；修改后确认→hypothesis；既有 Model 版本取代；重放不产生第二版本）
 *   W6 权限与边界（不泄路径/原始异常；来源正文不进会话投影）
 *   W7 冷重启完整读回；被拒候选不复活；流程不自动重放
 *
 * 运行：node scripts/verify-m3-m4-weekly-loop-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const CH_SNAPSHOT = 'gp:data:get-weekly-snapshot';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.message) || e).slice(0, 300) };
    }
  }, { channel, arg: arg === undefined ? null : arg });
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

async function launch(tmp, name) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${ud}`, `--gp-storage-mode=file`],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return { app, win, ud };
}

async function sessionOf(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}

function actionById(s, id) {
  return (s.objects || s.projection?.objects || []).find((o) => o.id === id && o.type === 'action');
}
function allObjects(s) {
  return s.objects || s.projection?.objects || [];
}
function typeOf(s, t) {
  return allObjects(s).filter((o) => o.type === t);
}

/** 激活为 triple_authoritative（与 D3b/M4/Preview1 同一真实入口）。 */
async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-wk-' + activationId.slice(0, 8));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-result-' + activationId.slice(0, 8) + '.json');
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
  if (out.status !== 'committed_restart_required') {
    throw new Error('主进程激活状态异常: ' + JSON.stringify(out));
  }
}

/** 播种一条 pending 行动（不完成）。 */
async function seedPendingAction(app, title, key) {
  const created = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local',
    input: { title }, idempotencyKey: key + '-create',
  });
  if (!created || created.ok !== true) throw new Error('CreateAction 失败: ' + JSON.stringify(created).slice(0, 200));
  return created.object.id;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-weekly-'));
  console.log('[tmp] ' + tmp);

  /* ---------- 准备：两条 pending 行动 → 激活 triple → 重启 ---------- */
  const boot = await launch(tmp, 'wk-boot');
  const idA = await seedPendingAction(boot.app, '整理相册并备份原始文件', 'wk-seed-a');
  const idB = await seedPendingAction(boot.app, '完成数学建模作业二的模型检验与灵敏度分析', 'wk-seed-b');
  ok('SETUP 两条 pending 行动已播种', !!idA && !!idB && idA !== idB);
  await boot.app.close();
  await promoteToTripleInMain(boot.ud, tmp);

  const l = await launch(tmp, 'wk-boot');
  const app = l.app;
  const { win, ud } = l;
  const sess = () => sessionOf(win);
  // 直接 invoke 写库绕过了 renderer 的 applyRemoteCommit（version 不 bump、面板不刷新）。
  // 走一次真实导航让 WeeklyLoopPanel 重新挂载并 refresh()，等价于用户切页回来。
  async function pokePanel() {
    await win.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    await win.waitForTimeout(250);
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await win.waitForSelector('#gp-weekly-loop', { timeout: 15000 });
    await win.waitForTimeout(250);
  }

  await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
  await win.waitForSelector('#gp-weekly-loop', { timeout: 20000 });

  /* ================= W1 明确锚点 ================= */
  ok('W1-1 本周闭环区块渲染', (await win.locator('#gp-weekly-loop').count()) === 1);
  ok('W1-2 未选锚点时保持安静：无 AI 整理入口', (await win.locator('#gp-weekly-plan-generate').count()) === 0);
  ok('W1-3 未选锚点时保持安静：无候选提炼入口', (await win.locator('#gp-weekly-candidates-generate').count()) === 0);
  ok('W1-4 未选锚点时保持安静：无候选卡', (await win.locator('.gp-weekly-proposal').count()) === 0);

  const pickRows = win.locator('#gp-weekly-pick [data-weekly-pick]');
  ok('W1-5 提供两条可选行动', (await pickRows.count()) === 2, 'count=' + (await pickRows.count()));

  const genBefore = (await sess()).generation;
  await win.locator(`[data-weekly-pick="${idB}"]`).click();
  await win.waitForSelector('#gp-weekly-anchor', { timeout: 15000 });
  ok('W1-6 选中 B 后出现锚点', true);

  await waitFor(async () => {
    const a = actionById(await sess(), idB);
    return a && a.action_status === 'in-progress';
  }, 15000, 'B 推进到 in-progress');
  ok('W1-7 B 进 in-progress 是权威落盘事实', true);
  const sW1 = await sess();
  ok('W1-8 A 仍为 pending（不误绑同名/不误推 A）', actionById(sW1, idA).action_status === 'pending');
  ok('W1-9 锚点推进恰好写一次（generation +1）', (await sess()).generation === genBefore + 1,
    'before=' + genBefore + ' after=' + (await sess()).generation);
  ok('W1-10 选中后出现 AI 整理入口', (await win.locator('#gp-weekly-plan-generate').count()) === 1);
  ok('W1-11 锚点标题正确（不误绑 A）',
    (await win.locator('[data-weekly-anchor-title]').first().getAttribute('data-weekly-anchor-title')).includes('模型检验'));

  /* ================= W2 AI 整理是草案 ================= */
  // 模型可用性未知：无论产出草案还是降级提示，生成动作都必须零写入。
  const genBeforeAi = (await sess()).generation;
  await win.locator('#gp-weekly-plan-generate').click();
  const aiOutcome = await waitFor(async () => {
    if ((await win.locator('#gp-weekly-plan-draft').count()) > 0) return 'draft';
    const alerts = await win.locator('#gp-weekly-loop [role="alert"]').allTextContents();
    if (alerts.length > 0) return 'degraded';
    return null;
  }, 30000, 'AI 草案或降级提示');
  const genAfterAi = (await sess()).generation;
  ok('W2-1 AI 生成是零写入（generation 不变）', genAfterAi === genBeforeAi,
    'before=' + genBeforeAi + ' after=' + genAfterAi + ' outcome=' + aiOutcome);

  if (aiOutcome === 'draft') {
    ok('W2-2 草案可编辑（textarea 有值）', (await win.locator('#gp-weekly-plan-draft').inputValue()).length > 0);
    await win.locator('#gp-weekly-plan-save').click();
    await win.waitForSelector('#gp-weekly-plan-saved', { timeout: 15000 });
  } else {
    // 模型不可用：直接经权威命令保存草案（同一生产 builder），确保后续链路可验。
    await invoke(app, CH_CMD, {
      command: 'SaveWeeklyPlan', scope: 'local',
      input: { action_id: idB, content: '建议下一步：先固定其余参数，只扫这一个参数，记录结果指标变化。' },
      idempotencyKey: 'wk-plan-e2e',
    });
  }

  await waitFor(async () => typeOf(await sess(), 'derived_artifact').length === 1, 15000, '恰一份行动计划');
  const plans = typeOf(await sess(), 'derived_artifact');
  ok('W2-3 保存后恰一份 derived_artifact(plan)', plans.length === 1 && plans[0].artifact_type === 'plan');
  ok('W2-4 计划来源只指向 B', JSON.stringify(plans[0].source_object_ids) === JSON.stringify([idB]));
  ok('W2-5 保存是真实写入（generation +1）', (await sess()).generation === genAfterAi + 1);

  // 重放：同一幂等键再保存 → 仍恰一份
  await invoke(app, CH_CMD, {
    command: 'SaveWeeklyPlan', scope: 'local',
    input: { action_id: idB, content: '建议下一步：先固定其余参数，只扫这一个参数，记录结果指标变化。' },
    idempotencyKey: 'wk-plan-e2e',
  });
  ok('W2-6 同幂等键重放仍恰一份计划', typeOf(await sess(), 'derived_artifact').length === 1);
  ok('W2-7 模型不代替用户完成行动（B 仍 in-progress）', actionById(await sess(), idB).action_status === 'in-progress');

  /* ================= W3 现实行动与复盘 ================= */
  await win.locator('#gp-weekly-complete').click();
  await win.waitForSelector('#gp-complete-action-dialog, .gp-modal, [role="dialog"]', { timeout: 15000 }).catch(() => {});
  await win.locator('button.gp-btn-primary').filter({ hasText: '直接完成' }).last().click();
  await waitFor(async () => actionById(await sess(), idB).action_status === 'done', 15000, 'B 完成');
  ok('W3-1 现实行动 B 已完成（done）', true);

  // 复盘走既有周复盘入口（自己写复盘 → 锚点 chip → 文本 → 保存）
  await win.locator('.gp-nav-item', { hasText: '成长' }).first().click();
  await win.locator('button', { hasText: '本周复盘' }).first().click();
  await win.locator('button', { hasText: '自己写复盘' }).first().click();
  const chip = win.locator('button[aria-pressed]', { hasText: '模型检验' }).first();
  await chip.waitFor({ state: 'visible', timeout: 15000 });
  await chip.click();
  const REFLECTION = '模型检验做完了：先固定其余参数只扫一个参数，发现结果指标变化很小，说明这个参数在当前区间不敏感。';
  await win.locator('textarea').first().fill(REFLECTION);
  await win.locator('button', { hasText: '保存复盘' }).first().click();
  await waitFor(async () => typeOf(await sess(), 'reflection').some((r) => r.action_ref_id === idB), 15000, '复盘落库');
  const refl = typeOf(await sess(), 'reflection').find((r) => r.action_ref_id === idB);
  ok('W3-2 复盘已落权威存储且出处指向 B', !!refl && refl.content === REFLECTION);
  ok('W3-3 结果与复盘未整段复制进 Action',
    !(actionById(await sess(), idB).result_note || '').includes('不敏感'));

  // 幂等重放：同 key 连打两次，第二次必须命中回执（existing）而不是再建一条。
  // （在独立对照行动 C 上做，避免给 B 留下第二条复盘而触发 P0-4 的显式选择歧义。）
  const idemCreated = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local',
    input: { title: 'W3 幂等对照行动（不进入本周闭环）' }, idempotencyKey: 'wk-idem-action',
  });
  const idemId = idemCreated && idemCreated.object ? idemCreated.object.id : null;
  await invoke(app, CH_CMD, {
    command: 'CompleteAction', scope: 'local',
    input: { action_id: idemId, completion_mode: 'direct' }, idempotencyKey: 'wk-idem-done',
  });
  await invoke(app, CH_CMD, {
    command: 'AddReflectionToCompletedAction', scope: 'local',
    input: { action_id: idemId, content: '幂等重放探针：只用于验证同 key 不重复落库。', reflection_source: 'freeform' },
    idempotencyKey: 'wk-reflect-idem',
  });
  const replay2 = await invoke(app, CH_CMD, {
    command: 'AddReflectionToCompletedAction', scope: 'local',
    input: { action_id: idemId, content: '幂等重放探针：只用于验证同 key 不重复落库。', reflection_source: 'freeform' },
    idempotencyKey: 'wk-reflect-idem',
  });
  ok('W3-4 同幂等键重放命中回执（不新增 Reflection）', replay2 && replay2.existing === true,
    'existing=' + JSON.stringify(replay2 && replay2.existing));

  /* ================= W4 方向假设候选 ================= */
  await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
  ok('W4-1 闭环完成后出现候选提炼入口', (await win.locator('#gp-weekly-candidates-generate').count()) === 1,
    'pick=' + (await win.locator('#gp-weekly-pick').count())
    + ' anchor=' + (await win.locator('#gp-weekly-anchor').count())
    + ' anchorPick=' + (await win.locator('[data-weekly-anchor-pick]').count())
    + ' reflPick=' + (await win.locator('#gp-weekly-reflection-pick').count())
    + ' cand=' + (await win.locator('#gp-weekly-candidates').count())
    + ' doneActs=' + allObjects(await sess()).filter((o) => o.type === 'action' && o.action_status === 'done' && o.status === 'active').length
    + ' refls=' + allObjects(await sess()).filter((o) => o.type === 'reflection' && o.status === 'active').length);

  // 顺带项（卡）：真正点击「让 AI 提炼候选」生产入口，而不是只用 IPC 构造候选。
  // 测试环境模型不可用 ⇒ degraded：必须零写入、按钮恢复可用、不泄原始异常。
  const genBeforeCandClick = (await sess()).generation;
  await win.locator('#gp-weekly-candidates-generate').click();
  await waitFor(() => win.locator('#gp-weekly-candidates-generate').isEnabled(), 20000, '候选提炼按钮恢复可用');
  ok('W4-1b 点击候选提炼入口零写入（模型不可用不落库）',
    (await sess()).generation === genBeforeCandClick,
    'before=' + genBeforeCandClick + ' after=' + (await sess()).generation);

  // 用真实生产 builder 经权威命令产生候选（不依赖模型可用性），再走 UI 裁决。
  await invoke(app, CH_CMD, {
    command: 'ProposeWeeklyDirection', scope: 'local',
    input: {
      action_id: idB, reflection_id: refl.id,
      title: '敏感性分析先扫单参数', rationale: '来自本周模型检验闭环',
    },
    idempotencyKey: 'wk-dir-e2e',
  });
  await pokePanel();
  await waitFor(async () => (await win.locator('.gp-weekly-proposal').count()) > 0, 15000, '候选卡出现');
  ok('W4-2 候选卡出现在界面（经授权通道读取）', true);
  ok('W4-3 至多一条方向假设候选', (await win.locator('[data-proposal-type="goal"]').count()) === 1);

  // 确认 → exploring goal（不生成 Commitment）
  const dirProposalId = await win.locator('[data-proposal-type="goal"]').first().getAttribute('data-proposal-id');
  await win.locator('[data-proposal-type="goal"]').first().locator('button', { hasText: '确认' }).first().click();
  await waitFor(async () => typeOf(await sess(), 'goal').some((g) => g.goal_status === 'exploring'), 15000, 'exploring goal 落库');
  const goal = typeOf(await sess(), 'goal').find((g) => g.goal_status === 'exploring');
  ok('W4-4 确认后生成 exploring goal', !!goal && goal.title === '敏感性分析先扫单参数');
  ok('W4-5 exploring goal 不升级为承诺', (typeOf(await sess(), 'commitment')).length === 0);
  // 候选记录在 proposal_record 桶（不进会话投影）——经授权只读快照通道核验状态
  const snapW4 = await invoke(app, CH_CMD, { command: 'GetWeeklySnapshot', scope: 'local', input: {} });
  const confirmedRec = (snapW4.proposals || []).find((p) => p.proposal_status === 'confirmed');
  ok('W4-6 候选转 confirmed（快照通道读回）', !!confirmedRec && confirmedRec.object_type === 'goal');

  // 重放同一确认（不同幂等键）→ 状态机 fail-closed，不产生第二个 goal
  //（同键同输入的幂等成功语义由 P0X-7 专测；这里不吞错，如实断言拒绝。）
  const replayDir = await invoke(app, CH_CMD, {
    command: 'ConfirmWeeklyProposal', scope: 'local',
    input: { proposal_id: confirmedRec.id, decision: 'confirmed' }, idempotencyKey: 'wk-dir-e2e-confirm',
  });
  ok('W4-7 重复确认被状态机拒绝（不产生第二个 exploring goal）',
    !!(replayDir.__threw || replayDir.code)
      && typeOf(await sess(), 'goal').filter((g) => g.goal_status === 'exploring').length === 1,
    JSON.stringify(replayDir.code || replayDir.__threw || 'ok'));

  /* ================= W5 个人模型由用户决定 ================= */
  const modelsBefore = typeOf(await sess(), 'model').length;
  const MODEL_INPUT_1 = {
    action_id: idB, reflection_id: refl.id, dimension: '敏感性分析',
    content: '先固定其余参数、单参数扫描，可作为本类模型的默认检验步骤。',
  };
  await invoke(app, CH_CMD, { command: 'ProposeWeeklyModel', scope: 'local', input: MODEL_INPUT_1, idempotencyKey: 'wk-model-r1' });
  await pokePanel();
  await waitFor(async () => (await win.locator('[data-proposal-type="model"]').count()) > 0, 15000, '模型候选出现');

  // 出口一：这次不更新（拒绝）→ Model 零写入
  await win.locator('[data-proposal-type="model"]').first().locator('button', { hasText: '这次不用' }).first().click();
  await waitFor(async () => (await win.locator('[data-proposal-type="model"]').count()) === 0, 15000, '拒绝后候选消失');
  ok('W5-1 「这次不用」后 Model 数量不变', typeOf(await sess(), 'model').length === modelsBefore);

  // 出口二：修改后确认 → hypothesis 首版。
  // 拒绝后用户重新提案是**新的用户动作**，用新幂等键（同 key 会被判定为已处理的那条）。
  await invoke(app, CH_CMD, { command: 'ProposeWeeklyModel', scope: 'local', input: MODEL_INPUT_1, idempotencyKey: 'wk-model-r2' });
  await pokePanel();
  await waitFor(async () => (await win.locator('[data-proposal-type="model"]').count()) > 0, 15000, '重新提案候选出现');
  // 同 key 重放：命中回执，不新增第二份待决候选
  await invoke(app, CH_CMD, { command: 'ProposeWeeklyModel', scope: 'local', input: MODEL_INPUT_1, idempotencyKey: 'wk-model-r2' });
  await pokePanel();
  ok('W5-2 同幂等键重放不新增第二份候选', (await win.locator('[data-proposal-type="model"]').count()) === 1);

  // 确认更新 → hypothesis 首版
  await win.locator('[data-proposal-type="model"]').first().locator('button', { hasText: '确认' }).first().click();
  await waitFor(async () => typeOf(await sess(), 'model').length === modelsBefore + 1, 15000, 'hypothesis 落库');
  const v1 = typeOf(await sess(), 'model').find((m) => m.dimension === '敏感性分析');
  ok('W5-3 确认后落一条 model_status=hypothesis', !!v1 && v1.model_status === 'hypothesis' && v1.version === 1);

  // 出口三：已有同 dimension Model 的更新对照 → 版本取代（同事务、version+1、旧版本 superseded）
  await invoke(app, CH_CMD, {
    command: 'ProposeWeeklyModel', scope: 'local',
    input: {
      action_id: idB, reflection_id: refl.id, dimension: '敏感性分析',
      content: '单参数扫描前先做一次全参数基线跑，便于对比灵敏度。',
    },
    idempotencyKey: 'wk-model-r3',
  });
  await pokePanel();
  await waitFor(async () => (await win.locator('[data-proposal-type="model"]').count()) > 0, 15000, '第二版候选出现');
  const modelProposalId = await win.locator('[data-proposal-type="model"]').first().getAttribute('data-proposal-id');
  await win.locator('[data-proposal-type="model"]').first().locator('button', { hasText: '确认' }).first().click();
  await waitFor(async () => typeOf(await sess(), 'model').filter((m) => m.dimension === '敏感性分析').length === 2, 15000, 'v2 落库');
  const dims = typeOf(await sess(), 'model').filter((m) => m.dimension === '敏感性分析');
  const v2 = dims.find((m) => m.version === 2);
  const oldV1 = dims.find((m) => m.version === 1);
  ok('W5-4 新版本 version=2 且 previous_version_id 指向 v1', !!v2 && v2.previous_version_id === oldV1.id);
  ok('W5-5 旧版本置 superseded（同一事务闭合，不留双当前）', oldV1.model_status === 'superseded' && v2.model_status === 'hypothesis');
  ok('W5-6 当前有效版本唯一', dims.filter((m) => m.model_status !== 'superseded').length === 1);
  // P0-2：确认后的候选记录必须与最终晋升的新版本 Model 一致（新 ID / version / previous_version_id / 状态）
  // 注意：本片有两条 confirmed 的 model 候选（r2→v1、r3→v2），取晋升为 v2 的那条来核对。
  const snapModel = await invoke(app, CH_CMD, { command: 'GetWeeklySnapshot', scope: 'local', input: {} });
  const confirmedModelRec = (snapModel.proposals || []).find((p) => (
    p.object_type === 'model' && p.proposal_status === 'confirmed'
    && p.proposed_object && Number(p.proposed_object.version) === 2
  ));
  ok('W5-6b 候选记录与晋升的新版本 Model 一致（P0-2）',
    !!confirmedModelRec && !!v2
      && confirmedModelRec.proposed_object.id === v2.id
      && confirmedModelRec.proposed_object.version === 2
      && confirmedModelRec.proposed_object.previous_version_id === oldV1.id
      && confirmedModelRec.proposed_object.model_status === 'hypothesis',
    JSON.stringify({ recId: confirmedModelRec && confirmedModelRec.proposed_object && confirmedModelRec.proposed_object.id, v2Id: v2 && v2.id }));

  // 双击确认/重放：不同幂等键的重复确认会被状态机 fail-closed，不生成第三个版本
  //（同键同输入的幂等成功语义由 P0X-7 专测；这里断言重复确认不吞错、不翻倍。）
  const replayDiffKey = await invoke(app, CH_CMD, {
    command: 'ConfirmWeeklyProposal', scope: 'local',
    input: { proposal_id: modelProposalId }, idempotencyKey: 'wk-model-e2e-v2-confirm',
  });
  ok('W5-7 重复确认被状态机拒绝（不生成第三个新版本）',
    !!(replayDiffKey.__threw || replayDiffKey.code),
    JSON.stringify(replayDiffKey.code || replayDiffKey.__threw || 'ok'));
  ok('W5-7b 重放后当前有效版本仍唯一',
    typeOf(await sess(), 'model').filter((m) => m.dimension === '敏感性分析' && m.model_status !== 'superseded').length === 1);

  /* ================= W6 权限与边界 ================= */
  const bodyText = await win.locator('#gp-weekly-loop').innerText();
  ok('W6-1 界面不泄绝对路径', !bodyText.includes(tmp) && !bodyText.includes('growth-data'));
  // P0-5 哨兵：模型失败若把底层异常原样上屏，会带出 endpoint/协议头/堆栈帧。
  // 测试环境模型不可用，degraded 文案必须只是稳定码 + 固定短语。
  ok('W6-2 界面不泄原始异常（无堆栈帧/Error 名/endpoint/鉴权头）',
    !bodyText.includes('at ') && !bodyText.includes('Error:') && !bodyText.includes('TypeError')
      && !bodyText.includes('http://') && !bodyText.includes('https://') && !bodyText.includes('localhost')
      && !bodyText.includes('Authorization') && !bodyText.includes('Bearer')
      && !bodyText.includes('fetch failed') && !bodyText.includes('ECONNREFUSED'),
    bodyText.slice(0, 160));
  const sessObj = await sess();
  const sessStr = JSON.stringify(sessObj);
  ok('W6-3 会话投影不含来源证据正文', !sessStr.includes('BEGIN:VCALENDAR') && !sessStr.includes('私密备注'));

  /* ================= W7 冷重启完整读回 ================= */
  // 对照基线：重启前已完成的行动数（含 W3-4 幂等对照行动 C）。重启本身不得新增完成。
  const doneBeforeRestart = typeOf(await sess(), 'action').filter((a) => a.action_status === 'done').length;
  await app.close();
  const l2 = await launch(tmp, 'wk-boot');
  const win2 = l2.win;
  await win2.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
  await win2.waitForSelector('#gp-weekly-loop', { timeout: 20000 });
  const s2 = await sessionOf(win2);
  ok('W7-1 冷重启后行动 B 仍为 done', actionById(s2, idB).action_status === 'done');
  ok('W7-2 冷重启后复盘仍可读', typeOf(s2, 'reflection').some((r) => r.action_ref_id === idB));
  ok('W7-3 冷重启后行动计划仍可读', typeOf(s2, 'derived_artifact').length === 1);
  ok('W7-4 冷重启后 exploring goal 仍可读', typeOf(s2, 'goal').some((g) => g.goal_status === 'exploring'));
  ok('W7-5 冷重启后 Model 版本链仍可读（v1 superseded + v2 hypothesis）',
    typeOf(s2, 'model').filter((m) => m.dimension === '敏感性分析').length === 2);
  // 被拒候选不复活
  ok('W7-6 被拒/已确认候选不再以待决形式复活', (await win2.locator('.gp-weekly-proposal').count()) === 0);
  // 流程不自动重放：重启后已完成行动数与重启前一致（不自动再次完成任何行动）
  const doneAfterRestart = typeOf(s2, 'action').filter((a) => a.action_status === 'done').length;
  ok('W7-7 冷重启后不自动再次完成行动', doneAfterRestart === doneBeforeRestart,
    'before=' + doneBeforeRestart + ' after=' + doneAfterRestart);

  await l2.app.close();

  /* ============ P0X 权威核验反例（P0-1 / P0-2 / P0-3） ============ */
  // 独立 profile，只经权威命令通道验证：出处活体核验、候选记录一致性、确认/重放语义。
  const l3 = await launch(tmp, 'wk-p0x');
  const app3 = l3.app;
  const win3 = l3.win;
  const cmd3 = (command, input, idempotencyKey) =>
    invoke(app3, CH_CMD, { command, scope: 'local', input, idempotencyKey });
  const sess3 = async () => sessionOf(win3);
  const gen3 = async () => (await sess3()).generation;
  const objs3 = async (t) => typeOf(await sess3(), t);

  // 造一条真实闭环：action → done → reflection → plan（pending→done 为状态机允许的直接转移）
  const mkA = await cmd3('CreateAction', { title: 'P0X 对照行动' }, 'p0x-create');
  const pxIdA = mkA.object.id;
  await cmd3('CompleteAction', { action_id: pxIdA, completion_mode: 'direct' }, 'p0x-done');
  await cmd3('AddReflectionToCompletedAction', { action_id: pxIdA, content: 'P0X 复盘：先固定其余参数再扫描。' }, 'p0x-refl');
  const reflA = (await objs3('reflection')).find((r) => r.action_ref_id === pxIdA);
  await cmd3('SaveWeeklyPlan', { action_id: pxIdA, content: 'P0X 行动计划正文' }, 'p0x-plan');
  const planA = (await objs3('derived_artifact')).find((p) => p.artifact_type === 'plan');

  // P0X-1 伪造 / 不存在的出处 UUID：必须拒绝且零写入（P0-1）
  const g0 = await gen3();
  const rFake = await cmd3('SaveWeeklyPlan', { action_id: '11111111-1111-4111-8111-111111111111', content: 'x' }, 'p0x-fake');
  ok('P0X-1a 不存在的行动 UUID 被拒且零写入',
    !!(rFake.__threw || rFake.code) && (await gen3()) === g0,
    JSON.stringify(rFake.code || rFake.__threw || 'ok'));
  const rFake2 = await cmd3('ProposeWeeklyDirection', {
    action_id: pxIdA, reflection_id: '22222222-2222-4222-8222-222222222222',
    title: '伪造复盘候选', model_used: 'weekly-direction-hypothesis-v1',
  }, 'p0x-fake2');
  ok('P0X-1b 不存在的复盘 UUID 被拒', !!(rFake2.__threw || rFake2.code),
    JSON.stringify(rFake2.code || rFake2.__threw || 'ok'));

  // P0X-2 复盘与行动错配：用另一条行动的复盘配 idA（P0-1）
  const mkB = await cmd3('CreateAction', { title: 'P0X 另一条行动' }, 'p0x-create2');
  const idB2 = mkB.object.id;
  await cmd3('CompleteAction', { action_id: idB2, completion_mode: 'direct' }, 'p0x-done2');
  await cmd3('AddReflectionToCompletedAction', { action_id: idB2, content: 'P0X 另一条复盘。' }, 'p0x-refl2');
  const reflB = (await objs3('reflection')).find((r) => r.action_ref_id === idB2);
  const rMis = await cmd3('ProposeWeeklyDirection', {
    action_id: pxIdA, reflection_id: reflB.id, title: '错配候选', model_used: 'weekly-direction-hypothesis-v1',
  }, 'p0x-mis');
  ok('P0X-2 复盘与本周行动错配被拒', !!(rMis.__threw || rMis.code),
    JSON.stringify(rMis.code || rMis.__threw || 'ok'));

  // P0X-3 计划来源指向别的行动：被拒（P0-1）
  const rPlan = await cmd3('ProposeWeeklyDirection', {
    action_id: idB2, reflection_id: reflB.id, plan_id: planA.id,
    title: '计划错配候选', model_used: 'weekly-direction-hypothesis-v1',
  }, 'p0x-planmis');
  ok('P0X-3 计划来源不指向该行动被拒', !!(rPlan.__threw || rPlan.code),
    JSON.stringify(rPlan.code || rPlan.__threw || 'ok'));

  // P0X-4 正常提案一条 weekly 候选（供确认 / 重放 / 修改后确认用）
  const rProp = await cmd3('ProposeWeeklyDirection', {
    action_id: pxIdA, reflection_id: reflA.id, plan_id: planA.id,
    title: 'P0X 原始方向假设', model_used: 'weekly-direction-hypothesis-v1',
  }, 'p0x-prop');
  const propRec = rProp.record || null;
  ok('P0X-4 正常提案成立（pending 候选）', !!propRec && propRec.proposal_status === 'pending');

  // P0X-5 Confirm 通道只接受 confirmed：带 rejected 必须被拒且不晋升（P0-3）
  const rRej = await cmd3('ConfirmWeeklyProposal', { proposal_id: propRec.id, decision: 'rejected' }, 'p0x-rej');
  ok('P0X-5 Confirm 拒绝 rejected 语义（不晋升）', !!(rRej.__threw || rRej.code),
    JSON.stringify(rRej.code || rRej.__threw || 'ok'));
  ok('P0X-5b 被 Confirm(rejected) 后仍未生成 goal', (await objs3('goal')).length === 0);

  // P0X-6 修改后确认：候选 proposed_object 必须与晋升对象逐字一致（P0-2）
  const rConf = await cmd3('ConfirmWeeklyProposal', {
    proposal_id: propRec.id, decision: 'confirmed',
    edited_content: 'P0X 修改后的方向假设（用户改过）',
  }, 'p0x-conf');
  ok('P0X-6a 修改后确认成功', !rConf.__threw && !rConf.code,
    JSON.stringify(rConf.code || rConf.__threw || ''));
  const confGoal = (await objs3('goal')).find((g) => g.goal_status === 'exploring');
  ok('P0X-6b 晋升 goal 使用修改后正文', !!confGoal && confGoal.title === 'P0X 修改后的方向假设（用户改过）');
  const confRec = rConf.record || null;
  // P0-2：候选 proposed_object 必须与晋升对象在关键语义字段上逐字一致
  //（用户修改后正文、目标状态、出处引用）；不比较存储层附加的簿记字段。
  const sameSemantics = !!confRec && !!confGoal && (
    confRec.proposed_object.title === confGoal.title
    && confRec.proposed_object.goal_status === confGoal.goal_status
    && confRec.proposed_object.commitment_level === confGoal.commitment_level
    && JSON.stringify(confRec.proposed_object.supporting_evidence_ids) === JSON.stringify(confGoal.supporting_evidence_ids)
  );
  ok('P0X-6c 候选 proposed_object 与晋升对象一致（P0-2）', sameSemantics,
    JSON.stringify({ recTitle: confRec && confRec.proposed_object && confRec.proposed_object.title, goalTitle: confGoal && confGoal.title }));
  ok('P0X-6d 候选转 confirmed', !!confRec && confRec.proposal_status === 'confirmed');

  // P0X-7 同键同输入重放确认：幂等成功（existing=true、commit_id 同、零新增）（P0-3）
  const gBeforeReplay = await gen3();
  const rReplay = await cmd3('ConfirmWeeklyProposal', {
    proposal_id: propRec.id, decision: 'confirmed',
    edited_content: 'P0X 修改后的方向假设（用户改过）',
  }, 'p0x-conf');
  ok('P0X-7a 重放是幂等成功而非状态机报错',
    !rReplay.__threw && !!(rReplay.receipt) && rReplay.receipt.existing === true,
    JSON.stringify(rReplay.code || rReplay.__threw || (rReplay.receipt ? rReplay.receipt.existing : 'no-receipt')));
  ok('P0X-7b 重放回执与首次同 commit_id',
    !!(rConf.receipt && rReplay.receipt) && rReplay.receipt.commit_id === rConf.receipt.commit_id);
  ok('P0X-7c 重放零新增（generation 不变、exploring goal 仍 1 条）',
    (await gen3()) === gBeforeReplay && (await objs3('goal')).filter((g) => g.goal_status === 'exploring').length === 1);

  // P0X-8 非 weekly 候选不得被本片命令裁决（P0-1）：借真实大纲链造一条 syllabus 候选
  const syllabusFile = path.join(ROOT, 'samples', 'm4-learning-loop', '数学建模课程大纲.md');
  await app3.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  }, syllabusFile);
  const rPrev = await invoke(app3, 'gp:data:syllabus-preview', null);
  ok('P0X-8a 大纲预览成功（≥2 候选）', !!(rPrev && rPrev.ok) && (rPrev.candidates || []).length >= 2,
    JSON.stringify(rPrev && (rPrev.code || (rPrev.candidates || []).length)));
  await invoke(app3, 'gp:data:syllabus-persist', { sourceDigest: rPrev.sourceDigest, previewId: rPrev.previewId });
  const sylCands = ((await win3.evaluate(() => window.electronAPI.gpData.syllabusCandidates())).candidates) || [];
  // 刚落盘的大纲候选全部 pending，且 model_used='syllabus-rule-v1'（非 weekly 通道）
  const nonWeeklyTarget = sylCands.find((c) => c.confirmed !== true);
  ok('P0X-8b 取得 pending 的非 weekly 候选', !!nonWeeklyTarget && !!nonWeeklyTarget.candidateId,
    JSON.stringify(sylCands.length));
  if (nonWeeklyTarget) {
    const gBeforeNonWeekly = await gen3();
    const rNonWeekly = await cmd3('DecideWeeklyProposal', {
      proposal_id: nonWeeklyTarget.candidateId, decision: 'rejected', reason: '试图裁决非本周候选',
    }, 'p0x-nonweekly');
    ok('P0X-8c 非 weekly 候选被 DecideWeeklyProposal 拒绝',
      !!(rNonWeekly.__threw || rNonWeekly.code),
      JSON.stringify(rNonWeekly.code || rNonWeekly.__threw || 'ok'));
    ok('P0X-8d 非 weekly 裁决零写入（generation 不变）', (await gen3()) === gBeforeNonWeekly);
  }

  await app3.close();

  /* ================= P0-4：多条已完成行动 → 锚点歧义必须显式选择 ================= */
  {
    const l4 = await launch(tmp, 'wk-p04a');
    const app4 = l4.app;
    const win4 = l4.win;
    const cmd4 = (command, input, idempotencyKey) =>
      invoke(app4, CH_CMD, { command, scope: 'local', input, idempotencyKey });
    const d1 = await seedPendingAction(app4, 'P0-4 对照行动一：整理实验记录', 'p04a-a1');
    const d2 = await seedPendingAction(app4, 'P0-4 对照行动二：复核灵敏度结果', 'p04a-a2');
    await cmd4('CompleteAction', { action_id: d1, completion_mode: 'direct' }, 'p04a-done1');
    await cmd4('CompleteAction', { action_id: d2, completion_mode: 'direct' }, 'p04a-done2');
    await cmd4('AddReflectionToCompletedAction', { action_id: d1, content: 'P0-4 复盘一。' }, 'p04a-r1');
    await cmd4('AddReflectionToCompletedAction', { action_id: d2, content: 'P0-4 复盘二。' }, 'p04a-r2');
    // invoke 写库不 bump renderer version，面板不会自动刷新 ⇒ 先去「成长」再回「此刻」强制重挂载 refresh()
    await win4.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    await win4.waitForTimeout(250);
    await win4.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await win4.waitForSelector('#gp-weekly-loop', { timeout: 20000 });
    const p04aDiag = await win4.evaluate(async () => {
      const s = await window.electronAPI.gpData.session();
      const objs = (s && s.projection && s.projection.objects) || (s && s.objects) || [];
      const acts = objs.filter((o) => o && o.type === 'action')
        .map((o) => ({ t: String(o.title ?? '').slice(0, 10), st: String(o.action_status ?? '') }));
      let wk = null;
      try {
        const r = await window.electronAPI.gpData.command({ command: 'GetWeeklySnapshot', scope: 'local', input: {} });
        wk = r && r.ok ? (r.actions || []).map((o) => String(o.action_status ?? '')) : ('code=' + (r && r.code));
      } catch (e) { wk = 'threw:' + String(e && e.message).slice(0, 40); }
      return {
        acts,
        weeklyActions: wk,
        pickRoot: document.querySelectorAll('#gp-weekly-pick').length,
        anchorEl: document.querySelectorAll('#gp-weekly-anchor').length,
        anchorPick: document.querySelectorAll('[data-weekly-anchor-pick]').length,
        weeklyPickBtn: document.querySelectorAll('[data-weekly-pick]').length,
      };
    });
    console.log('[P04A-diag] ' + JSON.stringify(p04aDiag));
    // 诊断已证实渲染器读模型追平（weeklyActions=done,done）且歧义选择器已渲染；
    // 用 Playwright 内建 auto-wait（比手写 count===2 轮询更稳）。
    await win4.waitForSelector('[data-weekly-anchor-pick]', { timeout: 20000 });
    // 两条已完成行动并存 ⇒ 锚点歧义：面板不得自动取 done[0]，必须给出显式选择器
    const p04aAnchor = await win4.locator('#gp-weekly-anchor').count();
    const p04aPick = await win4.locator('[data-weekly-anchor-pick]').count();
    ok('P04A-1 多条已完成行动时不出示单一锚点（不猜 done[0]）',
      p04aAnchor === 0,
      'anchor=' + p04aAnchor + ' pick=' + p04aPick + ' actions=' + JSON.stringify(p04aDiag));
    ok('P04A-2 出现锚点显式选择器（两条可选）',
      p04aPick === 2, 'pick=' + p04aPick);
    await win4.locator('[data-weekly-anchor-pick="' + d2 + '"]').click();
    const anchorTitle = await win4.locator('[data-weekly-anchor-title]').first().getAttribute('data-weekly-anchor-title');
    ok('P04A-3 显式选中后锚点出现且标题正确',
      (await win4.locator('#gp-weekly-anchor').count()) === 1 && String(anchorTitle).includes('复核灵敏度结果'),
      'title=' + JSON.stringify(anchorTitle));
    // 给 d2 再补一条复盘 ⇒ 同一锚点两条复盘，必须显式选择（不自动取第一条）。
    // 用 reload 触发完整重水合（boot() 重新拉全量投影），等效「重启后歧义重新让用户选」。
    await cmd4('AddReflectionToCompletedAction', { action_id: d2, content: 'P0-4 复盘二（补充）。' }, 'p04a-r2b');
    await win4.reload();
    await win4.waitForSelector('#gp-weekly-loop', { timeout: 20000 });
    // P0-4：重启（重水合）后显式选择清零，锚点歧义必须重新让用户选，绝不取 done[0]
    await win4.waitForSelector('[data-weekly-anchor-pick]', { timeout: 20000 });
    ok('P04A-4 重启后锚点歧义重新要求选择（不猜 done[0]）',
      (await win4.locator('#gp-weekly-anchor').count()) === 0
      && (await win4.locator('[data-weekly-anchor-pick]').count()) === 2);
    await win4.locator('[data-weekly-anchor-pick="' + d2 + '"]').click();
    ok('P04A-5 同一锚点多条复盘时出现复盘显式选择器',
      (await win4.locator('#gp-weekly-reflection-pick').count()) === 1);
    await win4.locator('[data-weekly-reflection-pick]').first().click();
    ok('P04A-6 显式选择复盘后候选区开放',
      (await win4.locator('#gp-weekly-candidates').count()) === 1);
    await app4.close();
  }

  /* ================= P0B：步 3 二次复核反例（plan 状态门 / 来源失效零写入） ================= */
  {
    const l5 = await launch(tmp, 'wk-p0b');
    const app5 = l5.app;
    const win5 = l5.win;
    const cmd5 = (command, input, idempotencyKey) =>
      invoke(app5, CH_CMD, { command, scope: 'local', input, idempotencyKey });
    const gen5 = async () => {
      const s = await win5.evaluate(() => window.electronAPI.gpData.session());
      return (s && (s.generation ?? (s.projection && s.projection.generation))) ?? null;
    };

    // —— P0B-1：plan 阶段状态门（pending 拒绝；in-progress / done 放行）
    const pA = await seedPendingAction(app5, 'P0B 状态门行动：整理实验记录', 'p0b-a1');
    const rejPending = await cmd5('SaveWeeklyPlan', { action_id: pA, content: 'pending 阶段不应能保存计划' }, 'p0b-plan-pending');
    ok('P0B-1a pending 行动不能保存本周计划',
      !!(rejPending.__threw || rejPending.code),
      JSON.stringify(rejPending.code || rejPending.__threw || 'ok'));
    await cmd5('StartWeeklyAction', { action_id: pA }, 'p0b-start1');
    const okInProg = await cmd5('SaveWeeklyPlan', { action_id: pA, content: 'in-progress 阶段可以保存计划' }, 'p0b-plan-inprog');
    ok('P0B-1b in-progress 行动可以保存本周计划', okInProg.ok === true,
      JSON.stringify(okInProg.code || okInProg.__threw || 'ok'));
    await cmd5('CompleteAction', { action_id: pA, completion_mode: 'direct' }, 'p0b-done1');
    const okDone = await cmd5('SaveWeeklyPlan', { action_id: pA, content: 'done 阶段也可以保存计划' }, 'p0b-plan-done');
    ok('P0B-1c done 行动可以保存本周计划', okDone.ok === true,
      JSON.stringify(okDone.code || okDone.__threw || 'ok'));
    await app5.close();

    // 单对象擦除需要 triple 权威库：先激活，再验证来源失效
    await promoteToTripleInMain(l5.ud, tmp);
    const l5b = await launch(tmp, 'wk-p0b');
    const app5b = l5b.app;
    const win5b = l5b.win;
    const cmd5b = (command, input, idempotencyKey) =>
      invoke(app5b, CH_CMD, { command, scope: 'local', input, idempotencyKey });
    const gen5b = async () => {
      const s = await win5b.evaluate(() => window.electronAPI.gpData.session());
      return (s && (s.generation ?? (s.projection && s.projection.generation))) ?? null;
    };

    // —— P0B-2：来源（Reflection）被擦除后，确认与拒绝均零写入失败
    const pB = await seedPendingAction(app5b, 'P0B 来源失效行动：复核灵敏度结果', 'p0b-a2');
    await cmd5b('CompleteAction', { action_id: pB, completion_mode: 'direct' }, 'p0b-done2');
    const reflB = await cmd5b('AddReflectionToCompletedAction', { action_id: pB, content: 'P0B 复盘。' }, 'p0b-r1');
    const reflBId = reflB && reflB.object ? reflB.object.id : (reflB && reflB.objects && reflB.objects[0] ? reflB.objects[0].id : null);
    const propB = await cmd5b('ProposeWeeklyDirection', {
      action_id: pB, reflection_id: reflBId, title: 'P0B 方向假设候选', rationale: 'P0B',
    }, 'p0b-prop1');
    ok('P0B-2a 正常提案成功（候选进入待决）', propB.ok === true && !!(propB.record && propB.record.id),
      JSON.stringify(propB.code || propB.__threw || 'ok'));
    const genBeforeErase = await gen5b();
    const regE = await invoke(app5b, CH_CMD, {
      command: 'RequestErasure', scope: 'local',
      input: { subject_ref: 'reflection:' + reflBId, scope_kind: 'single_object', target_kinds: ['growth_object', 'content_body'], hard_delete: false },
      idempotencyKey: 'p0b-erase-r1',
    });
    const reqObj = regE && regE.objects ? regE.objects.find((o) => o.type === 'erasure_request') : null;
    ok('P0B-2b 擦除登记受理', !!(reqObj && reqObj.id), JSON.stringify(regE.code || regE.__threw || (reqObj && reqObj.id)));
    const execE = await invoke(app5b, 'gp:data:execute-erasure', {
      requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    ok('P0B-2b2 擦除执行受理', !!(execE && execE.ok === true),
      'code=' + ((execE && execE.code) ?? null) + ' msg=' + JSON.stringify((execE && (execE.message || execE.error)) ?? null));
    // 等擦除收敛：请求 completed 且维护门回 idle（与 learning-loop 同一判据）
    await waitFor(async () => {
      const st = await invoke(app5b, 'gp:data:erasure-status', reqObj.id);
      const rq = st && st.request;
      return !!(rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle');
    }, 60000, '擦除收敛（completed + 门 idle）');
    const genAfterErase = await gen5b();
    const confirmErased = await cmd5b('ConfirmWeeklyProposal', { proposal_id: propB.record.id, decision: 'confirmed' }, 'p0b-confirm-erased');
    ok('P0B-2c 来源擦除后确认失败',
      !!(confirmErased.__threw || confirmErased.code), JSON.stringify(confirmErased.code || confirmErased.__threw || 'ok'));
    const rejectErased = await cmd5b('DecideWeeklyProposal', { proposal_id: propB.record.id, decision: 'rejected', reason: '尝试拒绝' }, 'p0b-reject-erased');
    ok('P0B-2d 来源擦除后拒绝同样失败',
      !!(rejectErased.__threw || rejectErased.code), JSON.stringify(rejectErased.code || rejectErased.__threw || 'ok'));
    const genAfterDecide = await gen5b();
    ok('P0B-2e 失败确认/拒绝零写入（generation 不变）',
      genAfterDecide === genAfterErase && genAfterErase >= genBeforeErase,
      'before=' + genBeforeErase + ' afterErase=' + genAfterErase + ' afterDecide=' + genAfterDecide);
    await app5b.close();
  }

  /* ================= P0C：显式锚点不被顶掉 + 修改后确认真实 UI ================= */
  {
    const l6 = await launch(tmp, 'wk-p0c');
    const app6 = l6.app;
    const win6 = l6.win;
    const cmd6 = (command, input, idempotencyKey) =>
      invoke(app6, CH_CMD, { command, scope: 'local', input, idempotencyKey });
    // A、B 都推进到 in-progress ⇒ 锚点歧义，显式选 B
    const aA = await seedPendingAction(app6, 'P0C 对照 A：仍要进行的事', 'p0c-a1');
    const aB = await seedPendingAction(app6, 'P0C 锚点 B：会被完成的', 'p0c-a2');
    await cmd6('StartWeeklyAction', { action_id: aA }, 'p0c-start-a');
    await cmd6('StartWeeklyAction', { action_id: aB }, 'p0c-start-b');
    await win6.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    await win6.waitForTimeout(200);
    await win6.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await win6.waitForSelector('[data-weekly-anchor-pick]', { timeout: 20000 });
    await win6.locator('[data-weekly-anchor-pick="' + aB + '"]').click();
    // B 完成（A 仍 in-progress），并给 B 补复盘 + 方向假设候选
    await cmd6('CompleteAction', { action_id: aB, completion_mode: 'direct' }, 'p0c-done-b');
    const reflB2 = await cmd6('AddReflectionToCompletedAction', { action_id: aB, content: 'P0C 锚点 B 的复盘。' }, 'p0c-r-b');
    const reflB2Id = reflB2 && reflB2.object ? reflB2.object.id : (reflB2 && reflB2.objects && reflB2.objects[0] ? reflB2.objects[0].id : null);
    await cmd6('ProposeWeeklyDirection', {
      action_id: aB, reflection_id: reflB2Id, title: 'P0C 原始候选标题', rationale: 'P0C',
    }, 'p0c-prop-b');
    // 重挂载（软导航，不 reload）：显式锚点必须在 in-progress ∪ done 联合集合中解析 ⇒ 仍为 B
    await win6.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    await win6.waitForTimeout(200);
    await win6.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await win6.waitForSelector('#gp-weekly-loop', { timeout: 20000 });
    await waitFor(async () => {
      const t = await win6.locator('[data-weekly-anchor-title]').first().getAttribute('data-weekly-anchor-title').catch(() => null);
      return !!t && String(t).includes('会被完成的');
    }, 25000, 'P0C-1 锚点仍为已完成的 B');
    ok('P0C-1 选中的锚点完成后不被另一条 in-progress 顶掉',
      (await win6.locator('#gp-weekly-anchor').count()) === 1);
    // —— P0C-2：修改后确认（真实 UI 输入，核对候选记录与晋升对象一致）
    await win6.waitForSelector('.gp-weekly-proposal', { timeout: 25000 });
    await win6.locator('button', { hasText: '修改后确认' }).first().click();
    await win6.waitForSelector('#gp-weekly-confirm-edit', { timeout: 10000 });
    await win6.locator('#gp-weekly-confirm-edit').fill('P0C 修改后的候选标题');
    await win6.locator('button', { hasText: '确认修改后的候选' }).first().click();
    await waitFor(async () => {
      const objs = await win6.evaluate(async () => {
        const s = await window.electronAPI.gpData.session();
        return (s && s.projection && s.projection.objects) || (s && s.objects) || [];
      });
      return objs.some((o) => o.type === 'goal' && String(o.title) === 'P0C 修改后的候选标题');
    }, 25000, 'P0C-2a 晋升 goal 使用修改后正文');
    ok('P0C-2a 修改后确认晋升的 goal 使用修改后正文', true);
    const snapRec = await invoke(app6, CH_CMD, { command: 'GetWeeklySnapshot', scope: 'local', input: {} });
    const allProps = (snapRec && snapRec.proposals) || [];
    const confirmedRec = allProps.find((p) => p.proposal_status === 'confirmed');
    ok('P0C-2b 候选记录与晋升对象正文逐字一致',
      !!confirmedRec && !!confirmedRec.proposed_object && String(confirmedRec.proposed_object.title) === 'P0C 修改后的候选标题',
      'n=' + allProps.length + ' statuses=' + JSON.stringify(allProps.map((p) => p.proposal_status))
      + ' titles=' + JSON.stringify(allProps.map((p) => p.proposed_object && p.proposed_object.title)));
    await app6.close();
  }

  console.log('\nVERIFY_M3_M4_WEEKLY_LOOP_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('FATAL: ' + (e && e.message));
  if (e && e.stack) console.error(e.stack.split('\n').slice(0, 6).join('\n'));
  process.exitCode = 1;
});
