/**
 * B 包验收：个人画像增强 + 能力管理（真实 Electron）。
 * 打开「我的 → 认识与证据」，检查画像/能力/知识三块；播种一条知识后数字应即时变化。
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
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 300));
  return r;
}

async function sessionObjects(win) {
  const s = await win.evaluate(() => window.electronAPI.gpData.session());
  return (s && s.projection && s.projection.objects) || [];
}

const NOTES = [
  '# 数学建模复盘笔记', '',
  '## 灵敏度分析', '',
  '要求：数学建模的灵敏度分析要先固定其他变量，每次只调整一个因子。',
  '方法：对每个关键因子做扰动，记录结果变化并按影响排序。', '',
].join('\n');

async function launch(ud) {
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  return { app, win };
}

async function seedOneKnowledge(app, win, tmp) {
  const notesFile = path.join(tmp, 'b-profile-notes.md');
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
  const p = kp.points[0];
  const propose = await cmd(app, 'ProposeKnowledgeUnit', {
    source_document_id: doc.id, source_digest: kp.source_digest, content: p.content,
    knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
    char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
  }, 'b-profile-propose-0');
  const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
  await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, 'b-profile-confirm-0');
}

function idOf(result, type) {
  const list = (result && result.objects) || [];
  const hit = list.find((o) => o && o.type === type);
  if (hit) return hit.id;
  if (result && result.record && result.record.id) return result.record.id;
  if (result && result.object && result.object.id) return result.object.id;
  return null;
}

async function seedModel(app) {
  const act = await cmd(app, 'CreateAction', {
    title: '整理数学建模的假设与验证记录', action_kind: 'task', execution_mode: 'self',
  }, 'b-profile-model-action');
  const actionId = idOf(act, 'action');
  const comp = await cmd(app, 'CompleteActionWithReflection', {
    action_id: actionId,
    content: '这次先把假设写清楚再动笔，返工少了一半。',
    reflection_source: 'freeform',
  }, 'b-profile-model-reflect');
  const reflectionId = idOf(comp, 'reflection');
  const propose = await cmd(app, 'ProposeWeeklyModel', {
    action_id: actionId, reflection_id: reflectionId,
    dimension: '时间估算',
    content: '我在数学建模类任务上的估算普遍偏乐观，排期时要按实际耗时的 1.5 倍留余量。',
    scope: '数学建模类任务',
  }, 'b-profile-model-propose');
  // 晋升靠 ProposalRecord，而不是模型对象本身（ProposeWeeklyModel 只产出 hypothesis 候选）
  const snap = await cmd(app, 'GetWeeklySnapshot', {}, 'b-profile-model-snapshot');
  const pendingProposal = ((snap.proposals || []).find((p) => p.object_type === 'model' || p.objectType === 'model')) || (snap.proposals || [])[0];
  if (!pendingProposal) throw new Error('找不到待确认的周复盘候选');
  await cmd(app, 'ConfirmWeeklyProposal', { proposal_id: pendingProposal.id, decision: 'confirmed' }, 'b-profile-model-confirm');
}

async function openProfileKnowledge(win) {
  await win.locator('button.gp-sidebar-profile').first().click();
  await win.waitForSelector('[data-testid="gp-profile-page"]', { timeout: 15000 });
  await win.locator('[data-testid="gp-profile-tab-knowledge"]').click();
  await win.waitForSelector('[data-testid="gp-profile-insights"]', { timeout: 15000 });
}

let runningApp = null;

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-bprofile-'));
  const ud = path.join(tmp, 'profile');
  console.log('TMP=' + tmp);

  const { app, win } = await launch(ud);
  runningApp = app;

  await openProfileKnowledge(win);
  ok('P1 我的页出现个人画像总览', true, '');

  ok('P2 个人画像区块存在', (await win.locator('[data-testid="gp-profile-portrait"]').count()) === 1, '');
  ok('P3 无认识时给出空态说明', (await win.locator('[data-testid="gp-profile-portrait-empty"]').count()) === 1, '');

  const capRows = win.locator('[data-testid^="gp-cap-row-"]');
  const capCount = await capRows.count();
  ok('P4 能力清单列出目录条目', capCount >= 1, 'rows=' + capCount);
  const firstCap = (await capRows.first().innerText()).trim();
  ok('P5 能力条目带版本与绑定状态', /v\d/.test(firstCap) && /未绑定|个场景在用/.test(firstCap), firstCap.slice(0, 60));
  ok('P6 未绑定能力标记为未绑定', (await win.locator('[data-testid^="gp-cap-row-"][data-bound-scenes="0"]').count()) >= 1, '');

  const before = (await win.locator('[data-testid="gp-profile-knowledge-stats"]').innerText()).trim();
  ok('P7 知识积累初始为 0', /0 条已确认知识/.test(before), before);

  // 播种一条知识（走主进程命令，不经 UI）；重载渲染层让读模型拿到新版本
  await seedOneKnowledge(app, win, tmp);
  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await openProfileKnowledge(win);
  await win.waitForTimeout(400);
  const after = (await win.locator('[data-testid="gp-profile-knowledge-stats"]').innerText()).trim();
  ok('P8 播种后知识计数即时更新', /1 条已确认知识/.test(after), after);

  // B2：连接与能力统一状态入口
  await win.locator('[data-testid="gp-profile-tab-model-data"]').click();
  await win.waitForSelector('[data-testid="gp-connections-overview"]', { timeout: 15000 });
  ok('P9 连接与模型区出现统一状态总览', (await win.locator('[data-testid="gp-connections-overview"]').count()) === 1, '');
  const modelRow = (await win.locator('[data-testid="gp-connections-model"]').innerText()).trim();
  ok('P10 模型状态显示当前模式与密钥状态', /规则模式|本地模型|云端模型/.test(modelRow) && /密钥/.test(modelRow), modelRow.replace(/\s+/g, ' ').slice(0, 80));
  const sourceRow = (await win.locator('[data-testid="gp-connections-sources"]').innerText()).trim();
  ok('P11 生活来源显示来源或明确为空', /ICS|无|还没有授权/.test(sourceRow), sourceRow.replace(/\s+/g, ' ').slice(0, 80));
  const skillRow = (await win.locator('[data-testid="gp-connections-skills"]').innerText()).trim();
  ok('P12 GitHub 能力显示装配口径与安装状态', /可自助装配/.test(skillRow) && /已登记起点样本|已停用|可用|没有已安装能力/.test(skillRow), skillRow.replace(/\s+/g, ' ').slice(0, 90));
  const gapRow = (await win.locator('[data-testid="gp-connections-gaps"]').innerText()).trim();
  ok('P13 能力缺口如实列出未实现范围', /MCP/.test(gapRow) && /跨主机/.test(gapRow), gapRow.replace(/\s+/g, ' ').slice(0, 80));
  ok('P14 GitHub 能力按 P11 自助装配口径说明，不再说只能装固定样本',
    /可自助装配/.test(skillRow) && /词表/.test(gapRow) && !/只支持登记过的固定 GitHub 样本/.test(gapRow),
    skillRow.replace(/\s+/g, ' ').slice(0, 90));

  // B3 收口：认识的依据 / 反证 / 修订入口，以及场景授权入口
  await seedModel(app);
  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await openProfileKnowledge(win);
  await win.waitForTimeout(500);
  const evidenceLine = (await win.locator('[data-testid="gp-profile-model-evidence-0"]').innerText()).trim();
  ok('P15 每条认识显示版本、依据条数与反证条数', /第 1 版/.test(evidenceLine) && /依据 2 条/.test(evidenceLine) && /反证 0 条/.test(evidenceLine), evidenceLine);
  const reviseBtn = win.locator('[data-testid="gp-profile-model-revise"]');
  ok('P16 提供修订入口且指向周复盘', (await reviseBtn.count()) === 1 && /复盘/.test(await reviseBtn.innerText()), '');
  const authBtn = win.locator('[data-testid="gp-profile-scene-auth"]');
  ok('P17 能力区提供场景授权入口', (await authBtn.count()) === 1, '');
  await authBtn.click();
  await win.waitForSelector('[data-testid="gp-scene-instances-page"]', { timeout: 20000 });
  ok('P18 点场景授权真的到达场景页', (await win.locator('[data-testid="gp-scene-instances-page"]').count()) === 1, '');

  await win.screenshot({ path: path.join(tmp, 'profile-insights.png') });
  await app.close();
  console.log('\nVERIFY_B_PROFILE_PASS (' + passed + ' assertions)');
}

main().catch(async (err) => {
  console.error('VERIFY_B_PROFILE_FAIL');
  console.error(err && err.stack ? err.stack : err);
  try { if (runningApp) await runningApp.close(); } catch { /* 已退出 */ }
  process.exitCode = 1;
});
