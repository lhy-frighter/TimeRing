#!/usr/bin/env node
/**
 * 场景工作台 W1 · 真机签收 E2E（从一句需求到一条行动，全正式入口）。
 *
 * 真实链路：隔离 file 模式实例（prod dist）→ 合成数学建模材料落库（3 条知识单元）
 *   → ScenarioRecommend（正式推荐）→ ScenarioAssemble（勾选装配）
 *   → ScenarioConfirmRun（主进程签发运行确认单 + deterministic-filter 实际过滤）
 *   → GetKnowledgeContextPackagePreview（最终外发集投影承诺）
 *   → AgentRunStart（task_directive + scenario_confirmation_id 单次消费）
 *   → 真实 Worker（无凭据自动回退确定性双）→ action_step_draft 候选
 *   → CreateAction（编辑确认，幂等）→ 恰好一条行动 → 冷重启读回。
 * 反例：确认单重放/篡改/换锚点 → 稳定码失败零启动；取消 → 零候选（手动回退）；旧入口原路由。
 *
 * 用法：node scripts/verify-w1-signoff-electron.cjs
 * 成功输出：VERIFY_W1_SIGNOFF_PASS (N assertions)
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');

if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) {
    throw new Error(`FAIL: ${name}${extra !== undefined ? ' | ' + JSON.stringify(extra).slice(0, 500) : ''}`);
  }
  pass += 1;
  console.log(`ok ${pass} - ${name}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    if (opts.filePath) {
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
    env: { ...process.env, ELECTRON_MODE: 'prod' },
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

/** 数学建模合成验收材料（三条可提取知识点，正文含「数学建模」关键词供推荐命中）。 */
function writeSampleNotes(tmp) {
  const lines = [
    '# 数学建模验收材料', '',
    '## 建模方法', '',
    '要求：数学建模比赛开始前先明确题目类型与评分点。',
    '方法：把赛题拆成假设、变量、约束三张清单，逐项核对。',
    '步骤：先通读赛题，再标注可用数据，最后列出求解路线。',
    '注意：数据缺失时先做敏感性假设，不强行建模。',
    '原则：每轮迭代必须回看假设是否仍然成立。',
    '',
    '## 论文写作', '',
    '要求：数学建模论文必须完整回答赛题的每一个小问。',
    '方法：按摘要、假设、建模、求解、检验、反思六段组织。',
    '步骤：先写求解与结果，再补摘要，最后统一符号。',
    '注意：图表必须有编号与出处说明。',
    '原则：交稿前用评委视角逐问核对。',
    '',
    '## 团队协作', '',
    '要求：数学建模比赛的三人分工必须在开赛首日明确。',
    '方法：按建模、编程、写作三角色分工，并设置交叉检查。',
    '步骤：先定负责人，再定时间节点，最后定沟通节奏。',
    '注意：关键假设变更必须同步全队。',
    '原则：每天结束前对齐一次进度与风险。',
  ];
  const file = path.join(tmp, 'w1-notes.md');
  fs.writeFileSync(file, lines.join('\n'), 'utf-8');
  return file;
}

/** 导入知识来源文档并确认 n 条知识单元（IPC 直连，与 M6A A2 同构）。 */
async function seedKnowledgeUnits(app, win, sampleFile, count, tag) {
  const prev = await invoke(app, 'gp:data:syllabus-preview', null, sampleFile, false);
  if (!prev || prev.ok !== true || !prev.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(prev).slice(0, 200));
  const persist = await invoke(app, 'gp:data:syllabus-persist', { previewId: prev.previewId, sourceDigest: prev.sourceDigest });
  if (!persist || persist.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(persist).slice(0, 200));
  const s0 = await sessionOf(win);
  const objs = allObjects(s0);
  const doc = objs.filter((o) => o.type === 'document').find((d) => (d.title || '').includes('数学建模验收材料'))
    || objs.filter((o) => o.type === 'document').pop();
  if (!doc) throw new Error('来源文档未落库: ' + JSON.stringify(objs.map((o) => o.type)));
  const preview = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  if (!preview || preview.ok !== true || !(preview.points || []).length) throw new Error('knowledge-preview 失败: ' + JSON.stringify(preview).slice(0, 200));
  // 优先取与需求同域的知识点（每个分节各取一条），保证三条种子都对「数学建模」需求真实相关。
  const relevant = preview.points.filter((p) => /数学建模/.test(p.content || ''));
  const points = relevant.length >= count ? relevant.slice(0, count) : preview.points;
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

async function awaitRunTerminal(app, runId, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await cmd(app, 'AgentRunStatus', { run_id: runId }, 'w1-poll');
    if (res && res.ok === true && res.run) {
      last = res.run;
      if (TERMINAL.has(res.run.status)) return last;
    }
    await sleep(250);
  }
  throw new Error('awaitRunTerminal 超时: ' + JSON.stringify(last && last.status));
}

async function main() {
  console.log('=== 场景工作台 W1 · 真机签收 E2E（一句需求 → 一条行动） ===');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-w1-e2e-'));
  let app = null;
  try {
    const sampleFile = writeSampleNotes(tmp);
    console.log('[stage] launching electron (isolated file mode, prod dist)...');
    const launched = await launch(tmp, 'ud');
    app = launched.app;
    const win = launched.win;
    console.log('[stage] app launched; seeding math-modeling knowledge units...');

    // 1. 种子：3 条已确认知识单元（真实落库，正文含「数学建模」）。
    const units = await seedKnowledgeUnits(app, win, sampleFile, 3, 'w1');
    ok('种子：3 条知识单元已确认', units.length === 3, units);

    // 2. 正式入口推荐：需求 → 材料 + 能力（含 deterministic-filter）。
    const REQUEST = '我要准备数学建模比赛';
    // W4 四轮卡：确认单必须绑定具体工作台会话（运行归属凭据）——先建一个会话。
    const wb = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'W1 签收验收会话',
      request_text: REQUEST,
      origin: 'workbench',
      selected_material_ids: [],
      selected_capability_ids: [],
    }, 'w1-session');
    ok('会话：工作台会话已创建（运行归属凭据）', wb && wb.ok === true && wb.session && typeof wb.session.session_id === 'string', wb && wb.code);
    const wbSessionId = wb.session.session_id;
    const rec = await cmd(app, 'ScenarioRecommend', { request_text: REQUEST }, 'w1-rec');
    ok('推荐：正式入口返回材料', rec && rec.ok === true && (rec.recommendation.materials || []).length >= 1, rec && rec.code);
    ok('推荐：deterministic-filter 在推荐能力中', (rec.recommendation.capabilities || []).some((c) => c.capability_id === 'builtin.deterministic-filter'), rec.recommendation.capabilities);
    const materialIds = units.slice(0, 3);
    const docId = (rec.recommendation.materials || []).filter((m) => m.object_type === 'document').map((m) => m.object_id)[0] || null;
    ok('推荐：3 条种子知识单元全部可被推荐', materialIds.every((id) => (rec.recommendation.materials || []).some((m) => m.object_id === id)), rec.recommendation.materials);
    ok('推荐：来源文档也是候选材料（是否外发由用户决定）', !!docId, rec.recommendation.materials);

    // 3. 装配（勾选全部推荐材料（含文档）+ 过滤能力；文档仅作参考，不进模型投影）。
    const selectedMaterials = docId ? [...materialIds, docId] : materialIds;
    const asm = await cmd(app, 'ScenarioAssemble', {
      request_text: REQUEST,
      selected_material_ids: selectedMaterials,
      selected_capability_ids: ['builtin.deterministic-filter'],
    }, 'w1-asm');
    ok('装配：工作台视图生成', asm && asm.ok === true && asm.workbench, asm && asm.code);
    ok('装配：预期产物=action_step_draft', asm.workbench.expected_output === 'action_step_draft', asm.workbench.expected_output);
    ok('装配：锚点回退到首个知识单元', asm.workbench.anchor && asm.workbench.anchor.id === materialIds[0], asm.workbench.anchor);
    ok('装配：文档材料进工作台但确认单只收知识正文', asm.workbench.materials.length === selectedMaterials.length, asm.workbench.materials);

    // 4. 确认发送范围（主进程签发运行确认单 + 能力实际过滤）。
    const confirm = await cmd(app, 'ScenarioConfirmRun', {
      request_text: REQUEST,
      capability_ids: ['builtin.deterministic-filter'],
      knowledge_ids: materialIds,
      anchor: { type: 'knowledge_unit', id: materialIds[0] },
      workbench_session_id: wbSessionId,
    }, 'w1-confirm');
    ok('确认：主进程签发运行确认单', confirm && confirm.ok === true && confirm.confirmation, confirm && confirm.code);
    const confirmationId = confirm.confirmation.confirmation_id;
    ok('确认：confirmation_id 确定性派生（scf- 前缀）', typeof confirmationId === 'string' && confirmationId.startsWith('scf-'), confirmationId);
    ok('确认：deterministic-filter 实际参与（保留 3 条）', confirm.capability_effects && confirm.capability_effects.kept_ids.length === 3, confirm.capability_effects);
    ok('确认：最终外发知识集=3 条', (confirm.effective_knowledge_ids || []).length === 3, confirm.effective_knowledge_ids);
    ok('确认：事实绑定需求/能力/锚点', confirm.confirmation.facts
      && confirm.confirmation.facts.request_text === REQUEST
      && confirm.confirmation.facts.anchor.id === materialIds[0], confirm.confirmation.facts);
    // W1 最后一轮收口：确认单签发时解析主进程实际模型路由并签入承诺——
    // 预览/授权面板与消费端核验用同一事实（路由被改 → MISMATCH，外发为零）。
    ok('确认：回执携带主进程实际模型路由', confirm.model_route && typeof confirm.model_route === 'object', confirm.model_route);
    ok('确认：模型路由承诺已签入确认单（64hex）', typeof confirm.confirmation.facts.model_route_commitment === 'string'
      && /^[0-9a-f]{64}$/.test(confirm.confirmation.facts.model_route_commitment), confirm.confirmation.facts.model_route_commitment);

    // 5. 最终外发集预览（与 Broker 同口径）。
    const preview = await cmd(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: confirm.effective_knowledge_ids[0] },
      selected_ids: confirm.effective_knowledge_ids.slice(1),
    }, 'w1-preview');
    ok('预览：最终外发集投影承诺可见', preview && preview.ok === true && preview.agent_projection
      && typeof preview.agent_projection.projection_commitment === 'string', preview && preview.code);
    const cp = preview.context_package;
    const requestedIds = Array.from(new Set([cp.anchor.id, ...cp.selected_items.map((it) => it.object_id)]));
    ok('预览：确认单绑定同一投影承诺', preview.agent_projection.projection_commitment === confirm.confirmation.facts.projection_commitment, {
      preview: preview.agent_projection.projection_commitment,
      confirmation: confirm.confirmation.facts.projection_commitment,
    });

    // 6. 启动运行（正式入口：确认单单次消费 + 真实 Worker，无凭据回退确定性双）。
    const startInput = {
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: confirm.effective_knowledge_ids[0] },
      selected_ids: confirm.effective_knowledge_ids,
      expected_commitment: cp.selection_commitment,
      expected_projection_commitment: preview.agent_projection.projection_commitment,
      expected_generation: preview.generation,
      expected_delivered_ids: requestedIds,
      task_directive: {
        request_text: REQUEST,
        capability_ids: ['builtin.deterministic-filter'],
        expected_output: 'action_step_draft',
      },
      scenario_confirmation_id: confirmationId,
      // W4 四轮卡：运行归属——启动必须带确认单签入的同一会话 ID。
      workbench_session_id: wbSessionId,
    };
    const start = await cmd(app, 'AgentRunStart', startInput, 'w1-run-1');
    ok('启动：确认单消费后运行启动', start && start.ok === true && start.run, start && start.code);
    const runId = start.run.run_id;
    const finalRun = await awaitRunTerminal(app, runId);
    ok('运行：终态=completed', finalRun.status === 'completed', { status: finalRun.status, error_code: finalRun.error_code, rejected: finalRun.rejected_reasons });
    ok('运行：恰好 1 个候选', finalRun.candidates.length === 1, finalRun.candidates);
    ok('运行：候选=action_step_draft（待确认）', finalRun.candidates[0].type === 'action_step_draft' && finalRun.candidates[0].status === 'pending', finalRun.candidates[0]);
    ok('运行：候选标题来自本次需求', /数学建模/.test(finalRun.candidates[0].title || ''), finalRun.candidates[0].title);
    ok('运行：候选来源在送达范围内', (finalRun.candidates[0].source_object_ids || []).every((id) => finalRun.delivered_ids.includes(id)), finalRun.candidates[0].source_object_ids);
    ok('运行：确认单已消费（票据一次性）', finalRun.ticket_consumed === true, finalRun.ticket_consumed);
    ok('运行：task_directive 回执可见', finalRun.task_directive && finalRun.task_directive.request_text === REQUEST, finalRun.task_directive);
    // 隔离实例未配置真实凭据 → 主进程路由解析回退，票据/回执必须如实标注
    // deterministic_gateway_double（界面据此显示「确定性回退」三态）。
    ok('运行：model_mode=确定性回退（隔离环境无凭据）', finalRun.model_mode === 'deterministic_gateway_double', finalRun.model_mode);
    const draft = finalRun.candidates[0];

    // 7. 编辑确认 → 恰好一条行动（幂等）。
    const actionTitle = (draft.title || '行动草稿') + '（已编辑）';
    const created = await cmd(app, 'CreateAction', { title: actionTitle }, 'w1-action-1');
    ok('行动：草稿确认落库为一条行动', created && created.ok === true && created.object && created.object.type === 'action', created && created.code);
    const actionId = created.object.id;
    const replay = await cmd(app, 'CreateAction', { title: actionTitle }, 'w1-action-1');
    ok('行动：重复提交幂等（existing）', replay && replay.ok === true && replay.existing === true, replay && replay.existing);

    // 8. 冷重启读回。
    await app.close();
    app = null;
    const relaunched = await launch(tmp, 'ud');
    app = relaunched.app;
    const s2 = await sessionOf(relaunched.win);
    const actions = allObjects(s2).filter((o) => o.type === 'action');
    ok('冷重启：行动仍在（恰好一条）', actions.length === 1 && actions[0].id === actionId, actions.map((a) => a.id));

    // 重启后 generation 已前进：后续所有 AgentRunStart 一律取新鲜 CAS 四元组。
    const freshPreview = await cmd(relaunched.app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: materialIds[0] },
      selected_ids: materialIds.slice(1),
    }, 'w1-preview-2');
    if (!freshPreview || freshPreview.ok !== true || !freshPreview.context_package) throw new Error('重启后预览失败: ' + JSON.stringify(freshPreview).slice(0, 200));
    const freshCp = freshPreview.context_package;
    const freshRequested = Array.from(new Set([freshCp.anchor.id, ...freshCp.selected_items.map((it) => it.object_id)]));
    const startInputFresh = {
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: materialIds[0] },
      selected_ids: materialIds,
      expected_commitment: freshCp.selection_commitment,
      expected_projection_commitment: freshPreview.agent_projection.projection_commitment,
      expected_generation: freshPreview.generation,
      expected_delivered_ids: freshRequested,
      task_directive: {
        request_text: REQUEST,
        capability_ids: ['builtin.deterministic-filter'],
        expected_output: 'action_step_draft',
      },
      // W4 四轮卡：归属凭据随每次启动下发（会话文件冷重启后仍在）。
      workbench_session_id: wbSessionId,
    };

    // 9. 反例：确认单单次消费——旧确认单重放 → 稳定码失败，零启动。
    const replayStart = await cmd(relaunched.app, 'AgentRunStart', { ...startInputFresh, scenario_confirmation_id: confirmationId }, 'w1-run-replay');
    ok('反例：确认单重放→拒绝（ERR_SCENARIO_CONFIRMATION_REQUIRED）', replayStart && replayStart.ok === false && replayStart.code === 'ERR_SCENARIO_CONFIRMATION_REQUIRED', replayStart && replayStart.code);

    // 10. 反例：篡改需求文本 → 事实核验失败，零启动。
    const confirm2 = await cmd(app, 'ScenarioConfirmRun', {
      request_text: REQUEST,
      capability_ids: ['builtin.deterministic-filter'],
      knowledge_ids: materialIds,
      anchor: { type: 'knowledge_unit', id: materialIds[0] },
      workbench_session_id: wbSessionId,
    }, 'w1-confirm-2');
    ok('反例前置：第二张确认单可签发（幂等重放各自单次）', confirm2 && confirm2.ok === true, confirm2 && confirm2.code);
    const tampered = await cmd(relaunched.app, 'AgentRunStart', {
      ...startInputFresh,
      scenario_confirmation_id: confirm2.confirmation.confirmation_id,
      task_directive: { ...startInputFresh.task_directive, request_text: '我要准备程序设计比赛' },
    }, 'w1-run-tamper');
    ok('反例：需求被篡改→ERR_SCENARIO_CONFIRMATION_MISMATCH', tampered && tampered.ok === false && tampered.code === 'ERR_SCENARIO_CONFIRMATION_MISMATCH', tampered && tampered.code);

    // 11. 反例：换锚点 → 事实核验失败，零启动。
    const anchorSwap = await cmd(relaunched.app, 'AgentRunStart', {
      ...startInputFresh,
      scenario_confirmation_id: confirm2.confirmation.confirmation_id,
      anchor: { type: 'knowledge_unit', id: materialIds[1] },
      selected_ids: [materialIds[1], materialIds[0], materialIds[2]],
    }, 'w1-run-anchor');
    ok('反例：换锚点→ERR_SCENARIO_CONFIRMATION_MISMATCH', anchorSwap && anchorSwap.ok === false && anchorSwap.code === 'ERR_SCENARIO_CONFIRMATION_MISMATCH', anchorSwap && anchorSwap.code);

    // 12. 手动回退：取消后零候选（UI 打开手动填写区，工作台保留）。
    const confirm3 = await cmd(relaunched.app, 'ScenarioConfirmRun', {
      request_text: REQUEST,
      capability_ids: ['builtin.deterministic-filter'],
      knowledge_ids: materialIds,
      anchor: { type: 'knowledge_unit', id: materialIds[0] },
      workbench_session_id: wbSessionId,
    }, 'w1-confirm-3');
    const cancelStart = await cmd(relaunched.app, 'AgentRunStart', {
      ...startInputFresh,
      scenario_confirmation_id: confirm3.confirmation.confirmation_id,
    }, 'w1-run-cancel');
    ok('手动回退前置：运行已启动', cancelStart && cancelStart.ok === true && cancelStart.run.status === 'running', cancelStart && cancelStart.run && cancelStart.run.status);
    await cmd(relaunched.app, 'AgentRunCancel', { run_id: cancelStart.run.run_id }, 'w1-cancel');
    const cancelled = await awaitRunTerminal(relaunched.app, cancelStart.run.run_id);
    ok('手动回退：取消后零候选（工作台可手动继续）', cancelled.status === 'cancelled' && cancelled.candidates.length === 0, cancelled.status);

    // 13. 旧入口保持原路由：受控思辨（无 task_directive）→ deliberation_note 候选。
    //（重启后 generation 已因行动落库前进，旧入口同样必须用新鲜 CAS 四元组。）
    const oldPreview = await cmd(relaunched.app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'deliberation',
      anchor: { type: 'knowledge_unit', id: materialIds[0] },
      selected_ids: [materialIds[1]],
    }, 'w1-preview-old');
    const oldCp = oldPreview.context_package;
    const oldRequested = Array.from(new Set([oldCp.anchor.id, ...oldCp.selected_items.map((it) => it.object_id)]));
    const oldRun = await cmd(relaunched.app, 'AgentRunStart', {
      purpose: 'deliberation',
      anchor: { type: 'knowledge_unit', id: materialIds[0] },
      selected_ids: [materialIds[1]],
      expected_commitment: oldCp.selection_commitment,
      expected_projection_commitment: oldPreview.agent_projection.projection_commitment,
      expected_generation: oldPreview.generation,
      expected_delivered_ids: oldRequested,
    }, 'w1-run-old');
    ok('旧入口：deliberation 运行启动', oldRun && oldRun.ok === true && oldRun.run, oldRun && oldRun.code);
    const oldFinal = await awaitRunTerminal(relaunched.app, oldRun.run.run_id);
    ok('旧入口：候选仍为 deliberation_note（原路由不变）', oldFinal.status === 'completed' && oldFinal.candidates.length === 1 && oldFinal.candidates[0].type === 'deliberation_note', oldFinal.candidates);

    console.log(`\nVERIFY_W1_SIGNOFF_PASS (${pass} assertions)`);
  } finally {
    if (app) {
      try { await app.close(); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('VERIFY_W1_SIGNOFF_FAIL:', err && err.message ? err.message : err);
  process.exitCode = 1;
});
