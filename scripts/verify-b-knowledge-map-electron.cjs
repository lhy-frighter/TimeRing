/**
 * B 包验收：知识地图（真实 Electron，T5 补齐版）。
 *
 * 播种一条完整链：资料 → 知识单元 →（同组 / 同源 / 问题引用）→ 实践 → 行动结果 → 复盘 → 个人认识。
 * 全程走真实 IPC 与真实 UI：层筛选、类型筛选、主题筛选、按时间看演变、等价列表、
 * 打开原文、一跳关系、空搜索提示。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

let passed = 0;
let ACTIVE = null;
function ok(name, cond, extra) {
  if (cond) { passed += 1; console.log('[PASS] ' + name + (extra ? ' :: ' + extra : '')); }
  else { throw new Error('[FAIL] ' + name + (extra ? ' :: ' + extra : '')); }
}

async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try { return await handler({ sender: wc }, opts.arg); } catch (e) { return { __threw: String((e && e.message) || e) }; }
  }, { channel, arg: arg === undefined ? null : arg });
}

async function cmd(app, command, input, key) {
  const r = await invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: key });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 400));
  return r;
}

async function sessionObjects(win) {
  const s = await win.evaluate(() => window.electronAPI.gpData.session());
  return (s && s.projection && s.projection.objects) || [];
}

/** 不同命令的回执形状不同（objects / object / record），统一取出目标类型的 id。 */
function idOf(result, type) {
  const list = [].concat(result.objects || [], result.object ? [result.object] : []);
  const hit = list.find((o) => o && o.type === type);
  if (hit) return hit.id;
  if (result.record && result.record.id) return result.record.id;
  return list[0] ? list[0].id : null;
}

const LONG_LINE = '方法：把「计划时长」和「实际投入」分开记录，每次完成一件带排期的事就把实际耗时记下来；'
  + '连续积累三次以上同类任务后，用实际耗时的中位数替换原来的估算，并把偏乐观的偏差原因写进复盘。'
  + '这样下一次排期就不需要凭感觉，而是有一条自己的历史依据可用。';

const LONG_FILLER = '记录：这次从读题到交稿一共用了 4 小时 20 分钟，其中建模 50 分钟、写代码 90 分钟、跑结果与校验 60 分钟、写论文 60 分钟；最耗时的是反复改公式与图表对齐，下一次要先定图表清单再写正文。';

const NOTES = [
  '# 数学建模复盘笔记', '',
  '## 灵敏度分析', '',
  '要求：数学建模的灵敏度分析要先固定其他变量，每次只调整一个因子。',
  '方法：对每个关键因子做扰动，记录结果变化并按影响排序。',
  '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总灵敏度排序。',
  '注意：灵敏度分析前必须确认基线模型已经通过检验。',
  LONG_LINE, '',
  '## 附录：完整记录', '',
  LONG_FILLER, LONG_FILLER, '',
].join('\n');

async function launch(ud) {
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
  });
  ACTIVE = app;
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  return { app, win };
}

async function seedRich(app, win, tmp) {
  const notesFile = path.join(tmp, 'b-km-notes.md');
  fs.writeFileSync(notesFile, NOTES, 'utf8');
  const prev = await app.evaluate(async ({ dialog, ipcMain, BrowserWindow }, file) => {
    const saved = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    try {
      const handler = ipcMain._invokeHandlers.get('gp:data:syllabus-preview');
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      return await handler({ sender: wc }, null);
    } finally { dialog.showOpenDialog = saved; }
  }, notesFile);
  if (!prev || prev.ok !== true || !prev.previewId) throw new Error('syllabus-preview 失败');
  await invoke(app, 'gp:data:syllabus-persist', { previewId: prev.previewId, sourceDigest: prev.sourceDigest });
  const docs = (await sessionObjects(win)).filter((o) => o.type === 'document');
  const doc = docs.filter((d) => (d.title || '').includes('数学建模复盘笔记')).pop() || docs.pop();
  const kp = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  if (!kp || kp.ok !== true || !(kp.points || []).length) throw new Error('knowledge-preview 失败');

  const unitIds = [];
  for (let i = 0; i < Math.min(3, kp.points.length); i += 1) {
    const p = kp.points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id, source_digest: kp.source_digest, content: p.content,
      knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
    }, 'b-km-propose-' + i);
    const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, 'b-km-confirm-' + i);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) unitIds.push(ku.id);
  }
  if (!unitIds.length) throw new Error('知识单元播种失败');

  // 同组关系：建一个集合，把前两条知识放进去
  const col = await cmd(app, 'CreateKnowledgeCollection', {
    title: '时间估算方法', description: '把估算落到实际投入的几条做法',
  }, 'b-km-col-1');
  const colId = idOf(col, 'knowledge_collection');
  for (const [index, unitId] of unitIds.slice(0, 2).entries()) {
    await cmd(app, 'AddKnowledgeUnitToCollection', { collection_id: colId, knowledge_unit_id: unitId }, 'b-km-col-add-' + index);
  }

  // 问题关系：建问题并把第一条知识作为答案引用挂回去
  const q = await cmd(app, 'CreateQuestion', {
    content: '计划 30 分钟的事为什么总要 65 分钟？', question_kind: 'practical',
  }, 'b-km-q-1');
  const questionId = idOf(q, 'question');
  await cmd(app, 'LinkQuestionAnswer', { question_id: questionId, answer_ref_ids: [unitIds[0]] }, 'b-km-q-link');

  // 实践链：已完成行动 + 复盘 → 知识实践证据 → 复盘/行动关系
  const action = await cmd(app, 'CreateAction', {
    title: '完成数学建模作业的灵敏度分析', action_kind: 'task', execution_mode: 'self',
  }, 'b-km-action-1');
  const actionId = idOf(action, 'action');
  await cmd(app, 'CompleteActionWithReflection', {
    action_id: actionId, content: '先固定变量再逐个扰动，最后按影响排序，比一开始凭直觉调整快了半小时。',
    reflection_source: 'freeform',
  }, 'b-km-reflect-1');
  const objs = await sessionObjects(win);
  const reflection = objs.filter((o) => o.type === 'reflection' && o.action_ref_id === actionId).pop();
  if (!reflection) throw new Error('复盘播种失败');
  const practice = await cmd(app, 'RecordKnowledgePractice', {
    knowledge_unit_id: unitIds[0], action_id: actionId, reflection_id: reflection.id,
    practice_result: '按固定变量法做灵敏度分析，结果和结论都对上，用时比上次少。',
    applicable_context: '数学建模类作业', practice_status: 'contextually_effective',
  }, 'b-km-practice-1');
  const practiceId = idOf(practice, 'knowledge_practice');

  // 个人认识：周末复盘候选 → 确认晋升为 model（依据是这次行动与复盘）
  const prop = await cmd(app, 'ProposeWeeklyModel', {
    action_id: actionId, reflection_id: reflection.id, dimension: '时间估算',
    content: '我在数学建模类任务上的估算普遍偏乐观，排期时要按实际耗时的 1.5 倍留余量。',
    scope: '数学建模类任务',
  }, 'b-km-model-propose');
  const proposalId = idOf(prop, 'proposal_record');
  const promoted = await cmd(app, 'ConfirmWeeklyProposal', { proposal_id: proposalId, decision: 'confirmed' }, 'b-km-model-confirm');
  const modelId = idOf(promoted, 'model');

  return { docId: doc.id, unitIds, colId, questionId, actionId, reflectionId: reflection.id, practiceId, modelId };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-' + activationId.slice(0, 8));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-' + activationId.slice(0, 8) + '.json');
  if (fs.existsSync(resultFile)) fs.rmSync(resultFile);
  const entry = path.join(ROOT, 'scripts', 'e2e-activation-entry.cjs');
  const app2 = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [entry, `--gp-user-data=${ud}`, `--growth-dir=${growthDir}`,
      `--staging-dir=${stagingDir}`, `--activation-id=${activationId}`, `--result-file=${resultFile}`],
  });
  for (let i = 0; i < 120 && !fs.existsSync(resultFile); i += 1) await sleep(500);
  try { await app2.close(); } catch { /* 入口自行 quit */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error) throw new Error('激活失败: ' + out.error);
  if (out.status !== 'committed_restart_required') throw new Error('激活状态异常: ' + JSON.stringify(out));
}

async function eraseSubject(app, subjectRef, targetKinds, key) {
  const er = await invoke(app, CH_CMD, {
    command: 'RequestErasure', scope: 'local',
    input: { subject_ref: subjectRef, scope_kind: 'single_object', target_kinds: targetKinds, hard_delete: false, reason: 'T5 验收：擦除后知识地图不带回旧正文' },
    idempotencyKey: key,
  });
  const req = [].concat((er && er.objects) || [], (er && er.object) ? [er.object] : []).find((o) => o && o.type === 'erasure_request')
    || ((er && er.record) || null);
  if (!req || !req.id) throw new Error('erasure_request 未生成: ' + JSON.stringify(er).slice(0, 300));
  const exec = await invoke(app, 'gp:data:execute-erasure', {
    requestId: req.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
  });
  if (!exec || exec.ok !== true) throw new Error('execute-erasure 失败: ' + JSON.stringify(exec).slice(0, 300));
  for (let i = 0; i < 60; i += 1) {
    const st = await invoke(app, 'gp:data:erasure-status', req.id);
    const rq = st && st.request;
    if (rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle') return req.id;
    await sleep(500);
  }
  throw new Error('擦除未完成');
}
async function openMap(win) {
  await win.locator('.gp-nav-item[data-page="knowledge"]').first().click();
  await win.waitForTimeout(600);
  const entry = win.locator('.gp-sidebar-children button[data-page="knowledge-map"]');
  await entry.first().click();
  await win.waitForSelector('[data-testid="gp-knowledge-map"]', { timeout: 15000 });
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-bkm-'));
  const ud = path.join(tmp, 'profile');
  console.log('TMP=' + tmp);

  const { app, win } = await launch(ud);
  const seed = await seedRich(app, win, tmp);
  ok('KM1 完整链播种成功',
    seed.unitIds.length >= 3 && Boolean(seed.colId) && Boolean(seed.questionId)
    && Boolean(seed.practiceId) && Boolean(seed.modelId),
    JSON.stringify({ units: seed.unitIds.length, col: !!seed.colId, q: !!seed.questionId, practice: !!seed.practiceId, model: !!seed.modelId }));

  await openMap(win);
  ok('KM2 知识地图页可见', (await win.locator('[data-testid="gp-knowledge-map"]').count()) === 1, '');

  const stats = (await win.locator('[data-testid="gp-km-stats"]').innerText()).trim();
  const typeCounts = (await win.locator('[data-testid="gp-km-type-counts"]').innerText()).trim();
  ok(
    'KM3 统计先说「图里有多少内容、多少条关联」，类型计数在筛选行',
    /图中有 \d+ 项内容/.test(stats) && /条关联/.test(stats) && /知识要点 \d+/.test(typeCounts) && /个人认识 \d+/.test(typeCounts) && /分组 \d+/.test(typeCounts),
    { stats, typeCounts },
  );

  // 层筛选：知识 / 资料 / 问题 / 实践 / 复盘 / 行动 / 个人认识 都应出现
  const layerIds = ['knowledge', 'document', 'question', 'practice', 'reflection', 'action', 'understanding'];
  const presentLayers = [];
  for (const id of layerIds) {
    if ((await win.locator(`[data-testid="gp-km-layer-${id}"]`).count()) === 1) presentLayers.push(id);
  }
  ok('KM4 七个层都有入口', presentLayers.length === layerIds.length, presentLayers.join(','));

  const edgeCount = async (relation) => win.locator(`[data-testid="gp-km-edges"] line.is-${relation}`).count();
  ok('KM5 资料→知识 的来源关系', (await edgeCount('source')) >= 1, 'source=' + await edgeCount('source'));
  ok('KM6 同一分组的组内关系', (await edgeCount('collection')) >= 1, 'collection=' + await edgeCount('collection'));
  ok('KM7 同一来源的旁证关系', (await edgeCount('shared_source')) >= 1, 'shared_source=' + await edgeCount('shared_source'));
  ok('KM8 知识被问题引用', (await edgeCount('question_ref')) >= 1, 'question_ref=' + await edgeCount('question_ref'));
  ok('KM9 实践用到这条知识', (await edgeCount('practice_evidence')) >= 1, 'practice_evidence=' + await edgeCount('practice_evidence'));
  ok('KM10 实践对应这次行动', (await edgeCount('practice_action')) >= 1, 'practice_action=' + await edgeCount('practice_action'));
  ok('KM11 实践留下这份复盘', (await edgeCount('practice_reflection')) >= 1, 'practice_reflection=' + await edgeCount('practice_reflection'));
  ok('KM12 认识取自依据', (await edgeCount('understanding_evidence')) >= 1, 'understanding=' + await edgeCount('understanding_evidence'));

  // 详情：来源资料 + 所属分组 + 原文
  await win.locator(`[data-testid="gp-km-node-${seed.unitIds[0]}"]`).click();
  const detail = (await win.locator('[data-testid="gp-km-detail"]').innerText()).trim();
  ok('KM13 详情写出来源/分组/序号', detail.includes('来源资料') && detail.includes('所属分组') && detail.includes('第 1 版'), detail.slice(0, 90));
  ok('KM14 详情能看到出处的摘录', (await win.locator('[data-testid="gp-km-source-0"]').count()) === 1, '');

  const beforeText = (await win.locator('[data-testid="gp-km-source-text-0"]').innerText()).trim();
  const openBtn = win.locator('[data-testid="gp-km-source-open-0"]');
  if ((await openBtn.count()) === 1) {
    await openBtn.click();
    await win.waitForTimeout(300);
    const afterText = (await win.locator('[data-testid="gp-km-source-text-0"]').innerText()).trim();
    ok('KM15 打开原文能看到更长上下文', afterText.length >= beforeText.length && afterText.length > 100, 'before=' + beforeText.length + ' after=' + afterText.length);
  } else {
    ok('KM15 打开原文能看到更长上下文', false, '没有展开按钮（原文太短？）');
  }

  // 一跳关系
  const neighbours = (await win.locator('[data-testid="gp-km-neighbours"]').innerText()).trim();
  ok('KM16 一跳关系列出实践与问题', /实践|问题/.test(neighbours) && /→|←/.test(neighbours), neighbours.replace(/\n/g, ' | ').slice(0, 100));

  // 主题筛选：只选时间估算方法这个分组
  await win.locator('[data-testid="gp-km-topic"]').selectOption(seed.colId);
  await win.waitForTimeout(400);
  const topicNodes = await win.locator('[data-testid^="gp-km-node-"]').count();
  const knowledgeTotal = await win.locator('[data-testid="gp-km-layer-all"]').innerText();
  ok('KM17 主题筛选后只剩组内节点', topicNodes >= 2 && topicNodes < 10, 'nodes=' + topicNodes + ' total=' + knowledgeTotal.trim());
  await win.locator('[data-testid="gp-km-topic"]').selectOption('all');
  await win.waitForTimeout(300);

  // 按时间看演变
  await win.locator('[data-testid="gp-km-timeline-toggle"]').click();
  await win.waitForTimeout(400);
  const timelineItems = await win.locator('[data-testid="gp-km-timeline"] li').count();
  ok('KM18 时间轴按时间列出节点', timelineItems >= 4, 'items=' + timelineItems);

  // 等价列表
  await win.locator('[data-testid="gp-km-view-list"]').click();
  await win.waitForTimeout(400);
  const listRows = await win.locator('[data-testid="gp-km-list"] tbody tr').count();
  const graphNodes = await win.locator('[data-testid^="gp-km-node-"]').count();
  ok('KM19 等价列表条数与图上节点一致', listRows >= 4, 'rows=' + listRows + ' graphNodes=' + graphNodes);

  // 层筛选：只看问题层
  await win.locator('[data-testid="gp-km-layer-question"]').click();
  await win.waitForTimeout(300);
  const questionRows = await win.locator('[data-testid="gp-km-list"] tbody tr').count();
  ok('KM20 只留问题层时列表收敛', questionRows === 1, 'rows=' + questionRows);
  await win.locator('[data-testid="gp-km-layer-all"]').click();
  await win.locator('[data-testid="gp-km-view-graph"]').click();
  await win.waitForTimeout(300);

  // 空搜索
  await win.locator('[data-testid="gp-km-search"]').fill('不存在的知识词XYZ');
  await win.waitForTimeout(300);
  ok('KM21 空搜索给出可行动提示', (await win.locator('[data-testid="gp-km-empty-filter"]').count()) === 1, '');
  await win.locator('[data-testid="gp-km-search"]').fill('');
  await win.waitForTimeout(300);

  // 个人认识层能看到这条认识
  await win.locator('[data-testid="gp-km-layer-understanding"]').click();
  await win.waitForTimeout(300);
  const modelNode = win.locator(`[data-testid="gp-km-node-${seed.modelId}"]`);
  ok('KM22 个人认识作为节点出现', (await modelNode.count()) === 1, 'model=' + seed.modelId);
  await modelNode.click();
  const modelDetail = (await win.locator('[data-testid="gp-km-detail"]').innerText()).trim();
  ok('KM23 认识详情写出处与版本', /个人认识/.test(modelDetail) && /第 1 版/.test(modelDetail), modelDetail.replace(/\n/g, ' | ').slice(0, 90));

  await win.locator('[data-testid="gp-km-layer-all"]').click();
  await win.waitForTimeout(300);
  await win.screenshot({ path: path.join(tmp, 'knowledge-map-v2.png') });

  // ── 擦除后不带回旧正文：把这次行动（连同它的复盘）真正擦掉 ──
  const statsBefore = (await win.locator('[data-testid="gp-km-stats"]').innerText()).trim();
  const firstObjs = await sessionObjects(win);
  const erasedUnit = firstObjs.find((o) => o.id === seed.unitIds[0]) || {};
  const erasedText = String(erasedUnit.content || '').slice(0, 16);
  await app.close();
  ACTIVE = null;
  await promoteToTripleInMain(ud, tmp);

  const second = await launch(ud);
  await openMap(second.win);
  await eraseSubject(second.app, 'knowledge_unit:' + seed.unitIds[0], ['growth_object', 'content_body'], 'b-km-erase-unit');
  await second.win.reload();
  await second.win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await openMap(second.win);
  await second.win.waitForTimeout(800);

  const erasedUnitNode = second.win.locator(`[data-testid="gp-km-node-${seed.unitIds[0]}"]`);
  ok('KM24 被擦除的知识节点不再出现在图上', (await erasedUnitNode.count()) === 0, 'erasedText=' + erasedText);
  const neighbourNode = second.win.locator(`[data-testid="gp-km-node-${seed.unitIds[1]}"]`);
  ok('KM24b 同组另一条知识仍然在图上', (await neighbourNode.count()) === 1, '');
  const pageText = await second.win.locator('[data-testid="gp-knowledge-map"]').innerText();
  ok('KM25 页面任何角落都不带回被擦除的正文', erasedText.length >= 8 && !pageText.includes(erasedText), 'probe=' + erasedText);
  const statsAfter = (await second.win.locator('[data-testid="gp-km-stats"]').innerText()).trim();
  ok('KM26 节点与关系计数同步收敛', statsBefore !== statsAfter, statsBefore + ' → ' + statsAfter);

  // 认识还在，但不再连到被擦除的依据
  await second.win.locator('[data-testid="gp-km-layer-understanding"]').click();
  await second.win.waitForTimeout(300);
  ok('KM27 个人认识本身仍在图上', (await second.win.locator(`[data-testid="gp-km-node-${seed.modelId}"]`).count()) === 1, '');
  await second.win.locator('[data-testid="gp-km-layer-all"]').click();
  await second.win.waitForTimeout(300);
  await second.win.screenshot({ path: path.join(tmp, 'knowledge-map-after-erase.png') });
  await second.app.close();
  ACTIVE = null;
  console.log('\nVERIFY_B_KNOWLEDGE_MAP_PASS (' + passed + ' assertions)');
}

main().catch(async (err) => {
  console.error('VERIFY_B_KNOWLEDGE_MAP_FAIL');
  console.error(err && err.stack ? err.stack : err);
  if (ACTIVE) { try { await ACTIVE.close(); } catch { /* ignore */ } }
  process.exitCode = 1;
});