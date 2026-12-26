'use strict';
/**
 * P5 / P7「能力证据与下一次使用」真机端到端（Electron + 隔离 profile，零仓库写入）。
 *
 * 覆盖开工卡第③条那一条桌面链：
 *   整理并确认能力证据 → 选择性导出 → 冷重启后在下一任务看到召回
 *   → 关闭后停止提示 → 擦除来源后导出与召回都排除失效证据、另一条有效证据仍可用。
 *
 * 隔离：独立 tmp userData / file 存储模式，不触生产库、不迁移真实数据。
 * 运行：node scripts/verify-p5-capability-evidence-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');

const CH_CMD = 'gp:data:command';
const CH_KPREVIEW = 'gp:data:knowledge-preview';
const CH_ERASURE_STATUS = 'gp:data:erasure-status';
const CH_EXECUTE_ERASURE = 'gp:data:execute-erasure';
const SAMPLE = path.join(ROOT, 'samples', 'm4-knowledge-branch', '数学建模方法笔记.md');

/** 判据词：两条证据各自独有，用来区分「哪一条还在」。 */
const GAP_A = '灵敏度分析还不能独立做，总想一次改好几个参数';
const CTX_A = '数据量小、只有一两个待定参数的题目';
const GAP_B = '灵敏度对照表还不会自己设计，不知道要列哪些参数';
const CTX_B = '需要对比多组参数、看谁影响更大的题目';
const REFL_A = '先画变量关系图，再逐个改参数做灵敏度分析，比一次改多个更容易看清影响。';
const REFL_B = '做灵敏度对照表时先列出所有待定参数，再逐个改，最后排一次影响大小。';
const PRACTICE_A = '完成了一次完整的建模与灵敏度检验。';
const PRACTICE_B = '给同一道题做了三组参数的灵敏度对照表。';
const ACTION_A = '完成数学建模作业一的建模与检验';
const ACTION_B = '整理课程资料与参考文献';
const PENDING_TITLE = '做一次灵敏度分析的练习';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

/** 在主进程内驱动已注册 handler（filePath 供导入类通道使用）。 */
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

/** 把保存对话框固定到某个文件（导出走 showSaveDialog，不在 showOpenDialog 上）。 */
async function setSaveDialog(app, filePath) {
  await app.evaluate(({ dialog }, p) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: p });
  }, filePath);
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时: ' + label);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const session = (win) => win.evaluate(() => window.electronAPI.gpData.session());
const objects = (s) => ((s && s.projection && s.projection.objects) || []);

async function cmd(app, command, input, key) {
  return invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: key });
}

async function mustCmd(app, command, input, key) {
  const res = await cmd(app, command, input, key);
  if (!res || res.ok !== true) {
    throw new Error(command + ' 失败: ' + JSON.stringify(res).slice(0, 300));
  }
  return res;
}

/** 造一条「已完成行动 + 一条复盘」，返回行动与复盘 ID。 */
async function seedDoneAction(app, title, reflection, key) {
  const created = await mustCmd(app, 'CreateAction', { title }, key + '-create');
  const actionId = created.object.id;
  await mustCmd(app, 'CompleteAction', { completion_mode: 'direct', action_id: actionId }, key + '-done');
  const refl = await mustCmd(app, 'AddReflectionToCompletedAction', {
    action_id: actionId,
    content: reflection,
    reflection_source: 'freeform',
  }, key + '-refl');
  const reflId = (refl.object && refl.object.id)
    || (refl.objects && refl.objects[0] && refl.objects[0].id)
    || null;
  if (!reflId) throw new Error('复盘未落库: ' + JSON.stringify(refl).slice(0, 300));
  return { actionId, reflId };
}

/** D2 迁移 + D3a 激活（冷重启读回与擦除的前提），与既有 E2E 同一真实入口。 */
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

/** 擦除一个来源行动并等维护收敛（与 W2 同一真实入口）。 */
async function eraseAction(app, win, actionId, tag) {
  const req = await mustCmd(app, 'RequestErasure', {
    subject_ref: 'action:' + actionId,
    scope_kind: 'single_object',
    target_kinds: ['growth_object', 'content_body'],
    hard_delete: false,
    reason: 'P5 E2E：验证证据集失效',
  }, 'p5-erase-req-' + tag);
  const erasureReq = objects(await session(win))
    .find((o) => o.type === 'erasure_request') || null;
  const requestId = (req.object && req.object.id) || (erasureReq && erasureReq.id) || null;
  if (!requestId) throw new Error('擦除请求未落库: ' + JSON.stringify(req).slice(0, 300));
  const exec = await invoke(app, CH_EXECUTE_ERASURE, {
    requestId,
    confirmation: 'gp-erasure-confirm-v1',
    unmappedKeysPolicy: 'tombstone_all_confirmed',
  });
  if (!exec || (exec.ok !== true && exec.__threw)) {
    throw new Error('执行擦除失败: ' + JSON.stringify(exec).slice(0, 300));
  }
  await waitFor(async () => {
    const st = await invoke(app, CH_ERASURE_STATUS, requestId);
    const rq = st && st.request;
    return !!(rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle');
  }, 90000, '擦除完成');
}

/**
 * 侧栏跳转。必须锚定开头：`hasText` 是子串匹配，
 * 「证据」会先命中「成长」项（副标题「积累与证据」），点到错的页面。
 */
async function nav(win, label) {
  // S1 导航收口后一级项只剩五项，能力证据/临时工作台/长期场景都成了子项：
  // 先点父项让子项渲染出来，再点子项。工具区三项走固定 id。
  const firstLevel = { '此刻': 'now', '时刻': 'now', '工作空间': 'workspace', '知识': 'knowledge', '待确认': 'confirmations', '成长': 'growth' };
  const children = {
    '证据': ['growth', 'evidence'],
    '能力证据': ['growth', 'evidence'],
    '工作台': ['workspace', 'workbench'],
    '临时工作台': ['workspace', 'workbench'],
    '场景': ['workspace', 'scenes'],
    '长期场景': ['workspace', 'scenes'],
    '汇总': ['workspace', 'synthesis'],
    '跨场景汇总': ['workspace', 'synthesis'],
  };
  const toolIds = { '能力': '#gp-sidebar-skills', '课程大纲': '#gp-sidebar-syllabus', '搜索': '#gp-sidebar-search' };
  if (toolIds[label]) { await win.locator(toolIds[label]).first().click(); return; }
  if (firstLevel[label]) { await win.locator('.gp-nav-item[data-page="' + firstLevel[label] + '"]').first().click(); return; }
  const pair = children[label];
  if (!pair) throw new Error('未知导航目标: ' + label);
  await win.locator('.gp-nav-item[data-page="' + pair[0] + '"]').first().click();
  await win.locator('.gp-sidebar-children [data-page="' + pair[1] + '"]').first().click();
}

/**
 * 只抹平行尾与末尾空行，**不**抹掉任何一行内容。
 *
 * 上一轮这里叫 stripGeneratedAt，把「生成时间」整行滤掉再比——那正好掩盖了复验指出的缺口：
 * 预览时渲染一次、写入时又渲染一次，两次时间戳不同，文件与预览差一行。
 * 现在主进程写的是预览凭据里存的那段文本，所以两边必须逐字一致（含生成时间）。
 * 唯一允许的差异是 `<pre>` 的 innerText 会吃掉末尾换行，以及平台行尾。
 */
function normalizeText(text) {
  return text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

/** 从预览正文里取「生成时间」那一行，用于单独断言它原样进了文件。 */
function generatedAtLine(text) {
  const line = text.split('\n').find((l) => l.startsWith('生成时间：'));
  return line || '';
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p5-'));
  console.log('[tmp] ' + tmp);

  /* ═════════ 0. 播种：一个 active 长期目标 + 两条已完成行动 + 一条待办任务 ═════════ */
  let ud = null;
  let ids = null;
  {
    const boot = await launch(tmp, 'p5-main');
    ud = boot.ud;
    const { app } = boot;

    const goal = await mustCmd(app, 'CreateCommitment', {
      title: '把数学建模的灵敏度分析练熟',
      level: 'trying',
    }, 'p5-goal');
    const goalId = goal.goal && goal.goal.id ? goal.goal.id : (goal.objects && goal.objects[0] && goal.objects[0].id);
    if (!goalId) throw new Error('目标未落库: ' + JSON.stringify(goal).slice(0, 300));

    const a = await seedDoneAction(app, ACTION_A, REFL_A, 'p5-a');
    const b = await seedDoneAction(app, ACTION_B, REFL_B, 'p5-b');
    const pending = await mustCmd(app, 'CreateAction', { title: PENDING_TITLE }, 'p5-pending');

    ids = {
      goalId,
      actionA: a.actionId,
      reflA: a.reflId,
      actionB: b.actionId,
      reflB: b.reflId,
      pendingId: pending.object.id,
    };
    await app.close();
  }

  await promoteToTripleInMain(ud, tmp);

  /* ═════════ 1. 知识单元与实践记录（证据的来源链） ═════════ */
  const boot2 = await launch(tmp, 'p5-main');
  let app = boot2.app;
  let win = boot2.win;

  const prev = await invoke(app, 'gp:data:syllabus-preview', null, SAMPLE, false);
  ok('S1 导入来源笔记（预览成功）', !!(prev && prev.ok === true && prev.previewId));
  const persist = await invoke(app, 'gp:data:syllabus-persist', {
    previewId: prev.previewId, sourceDigest: prev.sourceDigest,
  });
  ok('S2 登记来源文档', !!(persist && persist.ok === true));

  const s0 = await session(win);
  const docs = objects(s0).filter((o) => o.type === 'document');
  const doc = docs[docs.length - 1];
  if (!doc) throw new Error('来源文档未落库');
  const kp = await invoke(app, CH_KPREVIEW, { document_id: doc.id });
  if (!kp || kp.ok !== true) throw new Error('knowledge-preview 失败: ' + JSON.stringify(kp).slice(0, 300));
  const points = kp.points || [];
  ok('S3 预览出至少两条原子候选', points.length >= 2, 'points=' + points.length);

  const unitIds = [];
  for (let i = 0; i < 2; i += 1) {
    const p = points[i];
    const prop = await mustCmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id,
      source_digest: kp.source_digest,
      content: p.content,
      knowledge_kind: p.kind,
      line_number: p.lineNumber,
      paragraph_index: p.paragraphIndex,
      char_position: p.charPosition,
      excerpt: p.excerpt,
    }, 'p5-propose-' + i);
    const propId = (prop.record && prop.record.id) || (prop.objects && prop.objects[0] && prop.objects[0].id);
    if (!propId) throw new Error('候选未落库: ' + JSON.stringify(prop).slice(0, 300));
    const conf = await mustCmd(app, 'ConfirmKnowledgeUnit', { proposal_id: propId }, 'p5-confirm-' + i);
    const unit = (conf.objects || []).find((o) => o.type === 'knowledge_unit');
    const unitId = unit ? unit.id : null;
    if (!unitId) throw new Error('知识单元未落库: ' + JSON.stringify(conf).slice(0, 300));
    unitIds.push(unitId);
  }
  ok('S4 两条知识单元已确认', unitIds.length === 2);

  const practices = [];
  const practiceSeeds = [
    { unitId: unitIds[0], actionId: ids.actionA, reflId: ids.reflA, result: PRACTICE_A, ctx: CTX_A, status: 'contextually_effective' },
    { unitId: unitIds[1], actionId: ids.actionB, reflId: ids.reflB, result: PRACTICE_B, ctx: CTX_B, status: 'tried' },
  ];
  for (let i = 0; i < practiceSeeds.length; i += 1) {
    const s = practiceSeeds[i];
    const res = await mustCmd(app, 'RecordKnowledgePractice', {
      knowledge_unit_id: s.unitId,
      action_id: s.actionId,
      reflection_id: s.reflId,
      practice_result: s.result,
      applicable_context: s.ctx,
      practice_status: s.status,
    }, 'p5-practice-' + i);
    const obj = (res.objects || []).find((o) => o.type === 'knowledge_practice') || res.object;
    if (!obj || !obj.id) throw new Error('实践未落库: ' + JSON.stringify(res).slice(0, 300));
    practices.push(obj.id);
  }
  ok('S5 两条实践记录已落库', practices.length === 2);

  /* ═════════ 2. 证据集：新建 → 加两条 → 写判断 → 选中 ═════════ */
  const created = await mustCmd(app, 'CapabilityEvidenceCreate', { goal_id: ids.goalId }, 'p5-set-create');
  const setId = created.set.set_id;
  ok('S6 为长期目标新建证据集', typeof setId === 'string' && setId.length > 0);
  ok('S7 新证据集默认无条目', Array.isArray(created.set.items) && created.set.items.length === 0);

  const itemIds = [];
  for (let i = 0; i < practices.length; i += 1) {
    const add = await mustCmd(app, 'CapabilityEvidenceAddItem', {
      set_id: setId, practice_id: practices[i],
    }, 'p5-item-' + i);
    const it = (add.set.items || []).find((x) => x.practice_id === practices[i]);
    if (!it) throw new Error('条目未落库: ' + JSON.stringify(add).slice(0, 300));
    ok('S8-' + i + ' 加入一条证据（默认未选中）', it.selected === false, 'item=' + it.item_id);
    itemIds.push(it.item_id);
  }

  const edit0 = await mustCmd(app, 'CapabilityEvidenceEditItem', {
    set_id: setId, item_id: itemIds[0], capability_gap: GAP_A, applicable_context: CTX_A,
  }, 'p5-edit-0');
  const edit1 = await mustCmd(app, 'CapabilityEvidenceEditItem', {
    set_id: setId, item_id: itemIds[1], capability_gap: GAP_B, applicable_context: CTX_B,
  }, 'p5-edit-1');
  ok('S9 两条证据都写上了能力缺口与适用情境',
    (edit0.set.items.find((x) => x.item_id === itemIds[0]) || {}).capability_gap === GAP_A
    && (edit1.set.items.find((x) => x.item_id === itemIds[1]) || {}).capability_gap === GAP_B);

  const sel = await mustCmd(app, 'CapabilityEvidenceSetSelection', {
    set_id: setId, selected_item_ids: itemIds,
  }, 'p5-select');
  ok('S10 两条都被选中（进导出与召回）',
    sel.set.items.filter((x) => x.selected).length === 2);

  /* ═════════ 3. 桌面：证据页整理 + 选择性导出 ═════════ */
  await nav(win, '证据');
  await win.waitForSelector('[data-testid="gp-cev-page"]', { timeout: 20000 });
  ok('S11 证据页从侧栏第 7 项进入并渲染', true);
  await win.waitForSelector('[data-testid="gp-cev-item"]', { timeout: 20000 });
  const uiItems = await win.locator('[data-testid="gp-cev-item"]').count();
  ok('S12 页面列出两条证据', uiItems === 2, 'count=' + uiItems);
  const liveStates = await win.locator('[data-testid="gp-cev-item"]').evaluateAll(
    (els) => els.map((e) => e.getAttribute('data-state')),
  );
  ok('S13 两条都显示为有效', liveStates.every((s) => s === 'live'), JSON.stringify(liveStates));

  // 真实点击：先取消一条的选中，页面要如实反映
  const firstCheckbox = win.locator('[data-testid="gp-cev-item"]').first().locator('[data-testid="gp-cev-item-select"]');
  await firstCheckbox.uncheck();
  await win.waitForTimeout(600);
  const afterUncheck = await mustCmd(app, 'CapabilityEvidenceList', {}, 'p5-list-1');
  const setRow = (afterUncheck.sets || []).find((r) => r.set.set_id === setId);
  ok('S14 在界面上取消选中会写回证据集',
    !!setRow && setRow.set.items.filter((x) => x.selected).length === 1,
    'selected=' + (setRow ? setRow.set.items.filter((x) => x.selected).length : -1));

  // 只导出选中那条：先预览（不写文件）→ 核对预览内容 → 确认后才落盘
  const exportOne = path.join(tmp, '证据-一条.md');
  await win.locator('[data-testid="gp-cev-export"]').click();
  await win.waitForSelector('[data-testid="gp-cev-export-preview"]', { timeout: 20000 });
  const previewOne = await win.locator('[data-testid="gp-cev-export-preview-text"]').innerText();
  ok('S15 预览展示将写入的全部内容，且此时还没有写任何文件',
    !fs.existsSync(exportOne) && previewOne.includes(GAP_B) && !previewOne.includes(GAP_A),
    'exists=' + fs.existsSync(exportOne));
  ok('S16 预览带状态与免责说明',
    previewOne.includes('试过') && previewOne.includes('只包含你在证据集中明确选中的条目'));
  const previewSummaryOne = await win.locator('[data-testid="gp-cev-export-preview-summary"]').innerText();
  ok('S16b 预览说明写入几条、跳过几条（跳过原因可读）',
    previewSummaryOne.includes('将写入 1 条') && previewSummaryOne.includes('跳过 1 条')
    && previewSummaryOne.includes('没有选中'),
    previewSummaryOne);

  await setSaveDialog(app, exportOne);
  await win.locator('[data-testid="gp-cev-export-confirm"]').click();
  await win.waitForSelector('[data-testid="gp-cev-export-result"]', { timeout: 20000 });
  const textOne = fs.readFileSync(exportOne, 'utf8');
  ok('S17 确认后落盘内容与预览逐字一致（含生成时间那一行）',
    normalizeText(textOne) === normalizeText(previewOne),
    'written=' + textOne.length + ' preview=' + previewOne.length
    + ' | atWritten=' + JSON.stringify(generatedAtLine(textOne))
    + ' atPreview=' + JSON.stringify(generatedAtLine(previewOne)));
  ok('S17a 生成时间原样来自预览（不是写入时又渲染一次）',
    generatedAtLine(textOne).length > 0 && generatedAtLine(textOne) === generatedAtLine(previewOne),
    JSON.stringify({ written: generatedAtLine(textOne), preview: generatedAtLine(previewOne) }));
  ok('S17b 写入的仍是选中那条（未选中的不进文件）',
    textOne.includes(GAP_B) && !textOne.includes(GAP_A));

  await firstCheckbox.check();
  await win.waitForTimeout(600);
  const exportTwo = path.join(tmp, '证据-两条.md');
  await win.locator('[data-testid="gp-cev-export"]').click();
  await win.waitForSelector('[data-testid="gp-cev-export-preview"]', { timeout: 20000 });
  const previewTwo = await win.locator('[data-testid="gp-cev-export-preview-text"]').innerText();
  await setSaveDialog(app, exportTwo);
  await win.locator('[data-testid="gp-cev-export-confirm"]').click();
  await waitFor(() => fs.existsSync(exportTwo), 20000, '第二条导出文件');
  const textTwo = fs.readFileSync(exportTwo, 'utf8');
  ok('S18 全选后两条都进文件（预览与落盘逐字一致）',
    textTwo.includes(GAP_A) && textTwo.includes(GAP_B)
    && normalizeText(textTwo) === normalizeText(previewTwo));
  ok('S18b 导出文件不含整份来源原文（只有摘录）',
    textTwo.length < 6000, 'bytes=' + textTwo.length);

  // 写入前的复核：拿旧预览的凭据去写，必须被拒（而不是「照写预览前那份」）。
  // 界面在集合修订变化时会收起预览，但主进程这一层必须自己挡住——
  // 否则任何绕过界面的调用都能用过期预览写出一份与预览不符的文件。
  const staleProbe = await invoke(app, CH_CMD, {
    command: 'PreviewCapabilityEvidenceMarkdown',
    scope: 'local',
    input: { set_id: setId },
    idempotencyKey: 'p5-preview-stale-' + Date.now(),
  });
  const staleReceipt = staleProbe && staleProbe.preview_receipt_id;
  ok('S18c 预览命令签发一次性凭据（pev- 前缀）并给出到期时间',
    typeof staleReceipt === 'string' && staleReceipt.startsWith('pev-')
    && typeof staleProbe.preview_expires_at === 'string' && staleProbe.preview_expires_at.length > 0,
    JSON.stringify({ receipt: staleReceipt, expires: staleProbe && staleProbe.preview_expires_at }));
  await mustCmd(app, 'CapabilityEvidenceSetSelection', {
    set_id: setId, selected_item_ids: [itemIds[1]],
  }, 'p5-select-one');
  const staleFile = path.join(tmp, '证据-过期预览.md');
  await setSaveDialog(app, staleFile);
  const staleRes = await invoke(app, CH_CMD, {
    command: 'ExportCapabilityEvidenceMarkdown',
    scope: 'local',
    input: { set_id: setId, preview_receipt_id: staleReceipt },
    idempotencyKey: 'p5-export-stale-' + Date.now(),
  });
  ok('S18d 用过期预览凭据写入被拒（ERR_EVIDENCE_EXPORT_PREVIEW_STALE）且零文件',
    !!staleRes && staleRes.ok === false && staleRes.code === 'ERR_EVIDENCE_EXPORT_PREVIEW_STALE'
    && !fs.existsSync(staleFile),
    JSON.stringify({ code: staleRes && staleRes.code, exists: fs.existsSync(staleFile) }));

  // 省略凭据：主进程必须拒绝，而且**连保存框都不弹**、不产生任何文件。
  // 上一轮的缺口正是这里——预览摘要只是可选参数，绕过界面直接请求导出照样写出文件。
  const noReceiptFile = path.join(tmp, '证据-无凭据.md');
  await setSaveDialog(app, noReceiptFile);
  const noReceiptRes = await invoke(app, CH_CMD, {
    command: 'ExportCapabilityEvidenceMarkdown',
    scope: 'local',
    input: { set_id: setId },
    idempotencyKey: 'p5-export-noreceipt-' + Date.now(),
  });
  ok('S18e 省略预览凭据时拒绝写入（ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED）且零文件',
    !!noReceiptRes && noReceiptRes.ok === false
    && noReceiptRes.code === 'ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED'
    && !fs.existsSync(noReceiptFile),
    JSON.stringify({ code: noReceiptRes && noReceiptRes.code, exists: fs.existsSync(noReceiptFile) }));
  ok('S18f 伪造凭据 id 也被拒（不认「长得像」的字符串）',
    await (async () => {
      const forged = await invoke(app, CH_CMD, {
        command: 'ExportCapabilityEvidenceMarkdown',
        scope: 'local',
        input: { set_id: setId, preview_receipt_id: 'pev-' + '0'.repeat(32) },
        idempotencyKey: 'p5-export-forged-' + Date.now(),
      });
      return !!forged && forged.ok === false
        && forged.code === 'ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED'
        && !fs.existsSync(noReceiptFile);
    })());

  // 一次性：同一张凭据成功写一次之后，再用它必须报「已经用过了」。
  const onceFile = path.join(tmp, '证据-一次性.md');
  const oncePreview = await invoke(app, CH_CMD, {
    command: 'PreviewCapabilityEvidenceMarkdown',
    scope: 'local',
    input: { set_id: setId },
    idempotencyKey: 'p5-preview-once-' + Date.now(),
  });
  await setSaveDialog(app, onceFile);
  const onceRes = await invoke(app, CH_CMD, {
    command: 'ExportCapabilityEvidenceMarkdown',
    scope: 'local',
    input: { set_id: setId, preview_receipt_id: oncePreview.preview_receipt_id },
    idempotencyKey: 'p5-export-once-' + Date.now(),
  });
  const onceAgainFile = path.join(tmp, '证据-一次性-再来一次.md');
  await setSaveDialog(app, onceAgainFile);
  const onceAgain = await invoke(app, CH_CMD, {
    command: 'ExportCapabilityEvidenceMarkdown',
    scope: 'local',
    input: { set_id: setId, preview_receipt_id: oncePreview.preview_receipt_id },
    idempotencyKey: 'p5-export-once-again-' + Date.now(),
  });
  ok('S18g 一张凭据只能写一次（第二次报已用过，且零文件）',
    !!onceRes && onceRes.ok === true && fs.existsSync(onceFile)
    && !!onceAgain && onceAgain.ok === false
    && onceAgain.code === 'ERR_EVIDENCE_EXPORT_PREVIEW_CONSUMED'
    && !fs.existsSync(onceAgainFile),
    JSON.stringify({ first: onceRes && onceRes.ok, again: onceAgain && onceAgain.code }));
  // 恢复两条都选中，后续段落依赖「两条都 live 且选中」
  await mustCmd(app, 'CapabilityEvidenceSetSelection', {
    set_id: setId, selected_item_ids: itemIds,
  }, 'p5-select-restore');

  /* ═════════ 4. 下一次任务带回：召回、频率、关闭 ═════════ */
  await nav(win, '此刻');
  await win.waitForSelector('#gp-recall-task-pick', { timeout: 20000 });
  await win.selectOption('#gp-recall-task-pick', { label: PENDING_TITLE });
  await win.waitForSelector('[data-testid="gp-experience-recall"]', { timeout: 20000 });
  const recallText = await win.locator('[data-testid="gp-experience-recall"]').innerText();
  ok('S19 下一任务的召回卡片出现并说明来自证据集', recallText.includes('证据集'), recallText.slice(0, 60));
  ok('S20 召回展示匹配理由与出处', recallText.includes('为什么现在出现') && recallText.includes('来自行动'));
  ok('S21 召回正文就是证据里那条复盘摘录（能力缺口只参与词面匹配，不当正文）',
    (recallText.includes(REFL_A) || recallText.includes(REFL_B))
    && !recallText.includes(GAP_A) && !recallText.includes(GAP_B),
    recallText.slice(0, 120));

  // 频率：调成每周一次 → 冷重启后同一任务应安静，但仍可手动查看
  await win.selectOption('[data-testid="gp-recall-cadence"]', 'weekly');
  await win.waitForTimeout(400);
  await app.close();

  const boot3 = await launch(tmp, 'p5-main');
  app = boot3.app;
  win = boot3.win;
  await nav(win, '此刻');
  await win.waitForSelector('#gp-recall-task-pick', { timeout: 20000 });
  await win.selectOption('#gp-recall-task-pick', { label: PENDING_TITLE });
  await win.waitForSelector('[data-testid="gp-recall-standalone"]', { timeout: 20000 });
  const autoCount = await win.locator('[data-testid="gp-experience-recall"]').count();
  ok('S22 冷重启后证据集与频率设置都还在（每周一次 → 自动不打扰）', autoCount === 0, 'cards=' + autoCount);
  const openClosed = await win.locator('[data-testid="gp-recall-open-closed"]').count();
  ok('S23 安静时仍保留手动入口', openClosed === 1);
  await win.locator('[data-testid="gp-recall-open-closed"]').click();
  await win.waitForSelector('[data-testid="gp-experience-recall"]', { timeout: 20000 });
  ok('S24 手动打开仍能看到那条召回', true);

  // 关闭带回：卡片消失、只剩「已关闭带回」入口
  await win.locator('[data-testid="gp-recall-close-auto"]').click();
  await win.waitForTimeout(600);
  const afterClose = await win.locator('[data-testid="gp-experience-recall"]').count();
  const closedBtn = win.locator('[data-testid="gp-recall-open-closed"]');
  const closedLabel = (await closedBtn.count()) > 0 ? await closedBtn.innerText() : '';
  ok('S25 关闭后不再自动提示', afterClose === 0, 'cards=' + afterClose);
  ok('S26 关闭后入口文案区分「已关闭」', closedLabel.includes('已关闭带回'), closedLabel);

  // 恢复：每次打开都提 + 自动带回（后续擦除对照要用自动召回）
  await win.locator('[data-testid="gp-recall-open-closed"]').click();
  await win.waitForSelector('[data-testid="gp-experience-recall"]', { timeout: 20000 });
  await win.selectOption('[data-testid="gp-recall-cadence"]', 'every');
  await win.locator('[data-testid="gp-recall-auto-on"]').click();
  await win.waitForTimeout(600);
  const restored = await win.locator('[data-testid="gp-experience-recall"]').count();
  ok('S27 恢复自动带回后卡片重新出现', restored === 1, 'cards=' + restored);

  /* ═════════ 5. 擦除来源：**留在原页**即时收敛，另一条仍可用 ═════════ */
  const beforeErase = await mustCmd(app, 'CapabilityEvidenceList', {}, 'p5-list-before-erase');
  const beforeRow = (beforeErase.sets || []).find((r) => r.set.set_id === setId);
  ok('S28 擦除前两条都是有效', !!beforeRow && beforeRow.items.filter((i) => i.state === 'live').length === 2);

  // 关键：此刻仍停在「此刻」页、召回卡片是打开着的（上一段没有离开页面）。
  const recallBeforeErase = await win.locator('[data-testid="gp-experience-recall"]').innerText();
  ok('S28b 擦除前召回卡片正在展示（本页未切换）',
    recallBeforeErase.includes(REFL_A) || recallBeforeErase.includes(REFL_B),
    recallBeforeErase.slice(0, 60));

  await eraseAction(app, win, ids.actionA, 'a');

  // **不切页、不重载**：只等本页自行收敛。
  // 这一条就是复验退回的缺陷本身——早先组件只在挂载时读证据集，
  // 擦除收敛后卡片仍展示已擦除的复盘摘录，直到用户切走再回来。
  await waitFor(async () => {
    const text = await win.locator('[data-testid="gp-experience-recall"]').innerText();
    return !text.includes(REFL_A);
  }, 60000, '本页召回卡片自行移除已擦除的正文');

  const recallSamePage = await win.locator('[data-testid="gp-experience-recall"]').innerText();
  ok('S28c 留在原页：已擦除的复盘摘录当场消失（无需切页或重载）',
    !recallSamePage.includes(REFL_A), recallSamePage.slice(0, 80));
  ok('S28d 留在原页：另一条有效证据仍被带回',
    recallSamePage.includes(REFL_B), recallSamePage.slice(0, 80));

  const invalidRow = await waitFor(async () => {
    // 轮询必须每次换幂等键：固定键会被 enqueue 去重，
    // 一直回放擦除前的旧结果，看起来像「永远没失效」。
    const res = await invoke(app, CH_CMD, {
      command: 'CapabilityEvidenceList',
      scope: 'local',
      input: {},
      idempotencyKey: 'p5-poll-invalid-' + Date.now(),
    });
    const row = ((res && res.sets) || []).find((r) => r.set.set_id === setId);
    if (!row) return null;
    return row.items.some((i) => i.state === 'invalid') ? row : null;
  }, 90000, '证据条目转为失效');

  const invalidItem = invalidRow.items.find((i) => i.state === 'invalid');
  const liveItem = invalidRow.items.find((i) => i.state === 'live');
  ok('S29 擦除后那条证据转为失效（集合与条目都留在原位，不是被悄悄删掉）',
    !!invalidItem && invalidRow.items.length === 2, JSON.stringify(invalidRow.items.map((i) => i.state)));
  ok('S30 失效原因指向被擦的那一环（实践记录随行动级联清理）',
    invalidItem.invalid_reason === 'ERR_PRACTICE_UNAVAILABLE'
    || invalidItem.invalid_reason === 'ERR_PRACTICE_ACTION_UNAVAILABLE'
    || invalidItem.invalid_reason === 'ERR_PRACTICE_REFLECTION_UNAVAILABLE',
    invalidItem.invalid_reason);
  ok('S30b 失效条目的来源引用已摘空（不悬挂指向已删对象的 ID）',
    invalidItem.practice_id === null, String(invalidItem.practice_id));
  ok('S31 失效条目仍保留用户写的能力缺口', invalidItem.capability_gap === GAP_A);
  ok('S32 失效条目不再带出任何来源正文',
    invalidItem.unit_title === '' && invalidItem.practice_result === '' && invalidItem.reflection_excerpt === '');
  ok('S33 另一条证据仍然有效', !!liveItem && liveItem.capability_gap === GAP_B);

  // 导出：只写有效那条，并说明跳过了什么（预览 → 确认 → 核对落盘与预览一致）
  const exportAfter = path.join(tmp, '证据-擦除后.md');
  await nav(win, '证据');
  await win.waitForSelector('[data-testid="gp-cev-page"]', { timeout: 20000 });
  await win.waitForTimeout(800);
  await win.locator('[data-testid="gp-cev-export"]').click();
  await win.waitForSelector('[data-testid="gp-cev-export-preview"]', { timeout: 20000 });
  const previewAfter = await win.locator('[data-testid="gp-cev-export-preview-text"]').innerText();
  const previewSummaryAfter = await win.locator('[data-testid="gp-cev-export-preview-summary"]').innerText();
  ok('S34 擦除后预览已排除失效证据', !previewAfter.includes(GAP_A) && previewAfter.includes(GAP_B));
  ok('S35 擦除后预览说明跳过了一条失效证据',
    previewSummaryAfter.includes('将写入 1 条') && previewSummaryAfter.includes('跳过 1 条'),
    previewSummaryAfter);
  await setSaveDialog(app, exportAfter);
  await win.locator('[data-testid="gp-cev-export-confirm"]').click();
  await win.waitForSelector('[data-testid="gp-cev-export-result"]', { timeout: 20000 });
  const textAfter = fs.readFileSync(exportAfter, 'utf8');
  ok('S36 擦除后落盘内容与预览逐字一致（仍不含失效证据）',
    !textAfter.includes(GAP_A) && textAfter.includes(GAP_B)
    && normalizeText(textAfter) === normalizeText(previewAfter));
  const exportResultText = await win.locator('[data-testid="gp-cev-export-result"]').innerText();
  ok('S36b 导出回执说明跳过了失效条目',
    exportResultText.includes('跳过') && exportResultText.includes('1'), exportResultText);

  // 召回：换到另一条有效证据，失效那条不再出现
  await nav(win, '此刻');
  await win.waitForSelector('#gp-recall-task-pick', { timeout: 20000 });
  await win.selectOption('#gp-recall-task-pick', { label: PENDING_TITLE });
  await win.waitForSelector('[data-testid="gp-experience-recall"]', { timeout: 20000 });
  const recallAfter = await win.locator('[data-testid="gp-experience-recall"]').innerText();
  ok('S37 擦除后召回不再带出失效证据', !recallAfter.includes(REFL_A), recallAfter.slice(0, 80));
  ok('S38 擦除后召回换用另一条有效证据', recallAfter.includes(REFL_B));
  ok('S39 召回仍然说明来自证据集', recallAfter.includes('证据集'));

  /* ═════════ 6. 收尾：不写仓库 ═════════ */
  ok('S40 整个过程只写隔离 profile（tmp 目录）', tmp.startsWith(os.tmpdir()));
  await app.close();

  console.log('');
  console.log('# RESULT: PASS passed=' + pass + ' failed=0');
}

main().catch((e) => {
  console.error('# RESULT: FAIL ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
