'use strict';
/**
 * P4/P10「一个问题，两次验证」真机端到端（Electron + 隔离 profile，零仓库写入）。
 *
 * 一条连续链：
 *   ① 从工作台打开同一个问题（不是永远取最新一条）；
 *   ② 组织两份有出处的材料（原稿 + 已确认知识）；
 *   ③ 记录初始判断；
 *   ④ 完成两次验证行动，把「实际结果」与「反证」记回原问题；
 *   ⑤ 修订判断，旧版本保留在枝条上；
 *   ⑥ 冷重启后仍打开同一问题，按记录顺序看到「原先怎么想 → 两次验证发生了什么 → 现在怎么看」，
 *      每轮都能打开出处；
 *   ⑦ 撤销其中一条证据后，界面明确标示失效，并保留另一条有效证据；
 *   ⑧ 个人认识更新仍走 P13 独立确认门（本片不产生 model）。
 *
 * 运行：node scripts/verify-p4-question-branch-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const CH_ERASURE_STATUS = 'gp:data:erasure-status';
const CH_EXECUTE_ERASURE = 'gp:data:execute-erasure';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) {
    throw new Error('断言失败: ' + name
      + (extra !== undefined ? '  ' + String(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 700) : ''));
  }
  pass += 1;
  console.log('[PASS] ' + name
    + (extra !== undefined ? '  ' + String(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 260) : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(label, fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await sleep(200);
  }
  throw new Error('等待超时: ' + label + '  last=' + String((last && last.message) || last).slice(0, 240));
}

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
      return { __threw: String((e && e.stack) || e).slice(0, 500) };
    } finally {
      dialog.showOpenDialog = prev;
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled });
}

async function cmd(app, command, input, idempotencyKey) {
  const r = await invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: idempotencyKey || undefined });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 400));
  return r;
}

async function cmdFail(app, command, input, idempotencyKey) {
  const r = await invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: idempotencyKey || undefined });
  if (!r) return { code: 'NO_RESPONSE' };
  if (r.__threw) return { code: 'THREW', detail: r.__threw };
  return { code: r.ok === true ? 'UNEXPECTED_OK' : String(r.code || ''), message: String(r.message || '') };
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
async function session(win) { return win.evaluate(() => window.electronAPI.gpData.session()); }
const objects = (s) => ((s && s.projection && s.projection.objects) || []);
const typeOf = (s, t) => objects(s).filter((o) => o && o.type === t);

async function promoteToTripleInMain(ud, tmp) {
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const growthDir = path.join(ud, 'growth-data');
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-p4-' + activationId.slice(0, 8));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-p4-' + activationId.slice(0, 8) + '.json');
  if (fs.existsSync(resultFile)) fs.rmSync(resultFile);
  const entry = path.join(ROOT, 'scripts', 'e2e-activation-entry.cjs');
  const app2 = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [entry, `--gp-user-data=${ud}`, `--growth-dir=${growthDir}`, `--staging-dir=${stagingDir}`,
      `--activation-id=${activationId}`, `--result-file=${resultFile}`],
  });
  for (let i = 0; i < 120 && !fs.existsSync(resultFile); i += 1) await sleep(500);
  try { await app2.close(); } catch { /* 入口自退 */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error || out.status !== 'committed_restart_required') throw new Error('激活失败: ' + JSON.stringify(out));
}

const NOTES = [
  '# 数学建模复盘笔记', '',
  '## 灵敏度分析', '',
  '要求：先固定其他变量，每次只调整一个因子；先按区域分组，再看光照点的影响，最后称量误差。',
  '方法：对每个关键因子做扰动，记录结果变化并按影响排序。', '',
  '## 时间规划', '',
  '先把变量关系图画出来，再写清模型假设，最后才开始检验。', '',
].join('\n');

async function seedKnowledge(app, win, tmp, tag) {
  const md = path.join(tmp, `p4-notes-${tag}.md`);
  fs.writeFileSync(md, NOTES, 'utf8');
  const pv = await invoke(app, 'gp:data:syllabus-preview', null, md, false);
  if (!pv || pv.ok !== true || !pv.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(pv).slice(0, 200));
  const ps = await invoke(app, 'gp:data:syllabus-persist', { previewId: pv.previewId, sourceDigest: pv.sourceDigest });
  if (!ps || ps.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(ps).slice(0, 200));
  const docs = typeOf(await session(win), 'document');
  const doc = docs.pop();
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
    }, `p4-${tag}-ku-p-${i}`);
    const pid = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: pid }, `p4-${tag}-ku-c-${i}`);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) kuIds.push(ku.id);
  }
  if (!kuIds.length) throw new Error('知识单元播种失败');
  return { docId: doc.id, digest: kp.source_digest, kuIds };
}

async function seedDoneAction(app, title, reflection, key) {
  const created = await cmd(app, 'CreateAction', { title }, key + '-create');
  const actionId = created.object.id;
  await cmd(app, 'CompleteActionWithReflection', {
    action_id: actionId, content: reflection, reflection_source: 'freeform',
  }, key + '-complete');
  return { actionId };
}

const ROLE_LABEL = { material: '材料', verification: '验证行动', result: '实际结果', counter: '反证', judgment: '判断', note: '其他' };

/**
 * 点开某一条枝条条目的「打开这条记录」。
 *
 * 按钮在 `<details>` 里，收起状态下 Playwright 会判定不可见并超时——所以先按 ref 定位到
 * 那一块的出处块并展开，再点按钮。这一段必须走真实点击：卡 B 的缺口正是「出处只显示
 * 类型和 ID，打不开实际记录」，用 IPC 直接调 GetQuestionBranchEntry 是证明不了界面的。
 */
async function openEntryRecord(win, refId) {
  const entry = win.locator(`[data-testid="gp-qb-entry"][data-ref-id="${refId}"]`);
  await entry.waitFor({ state: 'attached', timeout: 20000 });
  const details = entry.locator('[data-testid="gp-qb-entry-source"]');
  const isOpen = await details.evaluate((el) => el.hasAttribute('open'));
  if (!isOpen) await details.locator('summary').click();
  await entry.locator('[data-testid="gp-qb-entry-open"]').click();
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p4-'));
  let app = null;
  let win = null;
  try {
    /* ── 阶段 0：播种行动 + 激活 triple + 播种知识 ── */
    let boot = await launch(tmp, 'ud');
    app = boot.app;
    win = boot.win;
    await seedDoneAction(app, '完成一次数学建模时间规划练习', '先画变量关系图再检验，比直接上手更快。', 'p4-seed-a');
    await seedDoneAction(app, '整理相册并备份原始文件', '归档前先备份原始文件，目录命名统一带上日期。', 'p4-seed-b');
    await app.close(); app = null;
    await promoteToTripleInMain(boot.ud, tmp);
    boot = await launch(tmp, 'ud');
    app = boot.app;
    win = boot.win;
    const seeded = await seedKnowledge(app, win, tmp, 'p4');
    ok('P1 播种完成：两份原稿材料（原稿 + 已确认知识）可用', seeded.kuIds.length >= 2, { ku: seeded.kuIds.length });

    /* ══════════ ① 从工作台打开同一个问题 ══════════ */
    const q1 = await cmd(app, 'CreateQuestion', { content: '先画变量关系图再开始检验，是不是真的更快？', question_kind: 'practical' }, 'p4-q1');
    const questionId = q1.object.id;
    // 再建第二个问题，证明「打开同一个问题」不是「永远取最新一条」
    await cmd(app, 'CreateQuestion', { content: '这学期还要不要报第二个比赛？', question_kind: 'direction' }, 'p4-q2');
    const snapQ = await cmd(app, 'GetKnowledgeWorkbenchSnapshot', {}, 'p4-snap-q');
    ok('A1 工作台能看到问题清单（可显式打开，而不是只能取最新一条）',
      Array.isArray(snapQ.questions) && snapQ.questions.length === 2,
      { questions: (snapQ.questions || []).length });

    /* ══════════ ② 两份有出处的材料 ══════════ */
    const materialIds = [seeded.docId, seeded.kuIds[0]];
    await cmd(app, 'LinkQuestionAnswer', { question_id: questionId, answer_ref_ids: materialIds }, 'p4-link-materials');
    const b1 = await cmd(app, 'GetQuestionBranch', { question_id: questionId }, 'p4-branch-1');
    ok('A2 两份材料按记录顺序挂在同一问题上（原稿在前、知识在后）',
      b1.branch.entries.length === 2
      && b1.branch.entries[0].ref_id === seeded.docId
      && b1.branch.entries[1].ref_id === seeded.kuIds[0]
      && b1.branch.entries.every((e) => e.role === 'material' && e.state === 'live')
      && b1.branch.live_material_count === 2,
      b1.branch.entries.map((e) => `${e.role}:${e.ref_id.slice(0, 8)}`));
    ok('A2b 材料条目带得出出处（知识有原文定位，原稿本身没有定位但登记了来源）',
      b1.branch.entries[1].provenance.location_count >= 1
      && b1.branch.entries[1].provenance.source_document_ids.includes(seeded.docId),
      b1.branch.entries[1].provenance);

    // 反例：失去来源文档的知识不能挂（模拟撤销来源后的状态）
    const kuBare = await cmdFail(app, 'LinkQuestionAnswer', {
      question_id: questionId,
      answer_ref_ids: ['00000000-0000-4000-8000-000000000000'],
    }, 'p4-link-missing');
    ok('A2c 引用不存在时被拒（不落盘）', kuBare.code === 'ERR_NOT_FOUND', kuBare);

    /* ══════════ ③ 初始判断 ══════════ */
    const MODELS_BEFORE = typeOf(await session(win), 'model').length;
    const j1 = await cmd(app, 'RecordQuestionJudgment', {
      question_id: questionId,
      content: '原先我认为直接上手做检验最快，画关系图是浪费时间。',
      supporting_evidence_ids: materialIds,
    }, 'p4-judgment-1');
    const insight1 = (j1.objects || []).find((o) => o.type === 'insight');
    ok('B1 初始判断落成 insight 候选（不是已确认结论，也不是 model）',
      !!insight1 && insight1.insight_status === 'candidate'
      && insight1.previous_version_id == null
      && typeOf(await session(win), 'model').length === MODELS_BEFORE,
      insight1 && { status: insight1.insight_status, support: insight1.supporting_evidence_ids.length });

    // 反例：判断只能依据枝条上已记下的引用。
    // 这里用「确实存在、且是有效对象，但没挂到这条枝条上」的第二条知识单元，
    // 才能证明拦截来自枝条成员关系本身，而不是对象不存在。
    const badSupport = await cmdFail(app, 'RecordQuestionJudgment', {
      question_id: questionId, content: 'x',
      supporting_evidence_ids: [seeded.kuIds[1]],
    }, 'p4-judgment-bad');
    ok('B1b 判断依据不在枝条上时被拒（不能凭空挂证据）',
      badSupport.code === 'ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH', badSupport);

    // 反例：引用根本不存在（与上一条区分：一个是「不在枝条上」，一个是「查不到」）
    const missingSupport = await cmdFail(app, 'RecordQuestionJudgment', {
      question_id: questionId, content: 'x',
      supporting_evidence_ids: ['11111111-1111-4111-8111-111111111111'],
    }, 'p4-judgment-missing');
    ok('B1c 判断依据根本不存在时被拒（与「不在枝条上」分开报码）',
      missingSupport.code === 'ERR_NOT_FOUND', missingSupport);

    /* ══════════ ④ 两次验证行动 ══════════ */
    const act1 = await cmd(app, 'CreateAction', { title: '第一次验证：做一次灵敏度分析练习', action_kind: 'experiment' }, 'p4-act1');
    const act2 = await cmd(app, 'CreateAction', { title: '第二次验证：先画关系图再做一次检验', action_kind: 'experiment' }, 'p4-act2');
    await cmd(app, 'LinkQuestionAnswer', {
      question_id: questionId, answer_ref_ids: [act1.object.id, act2.object.id],
    }, 'p4-link-acts');

    // 第一次：完成并记下实际结果
    const done1 = await cmd(app, 'CompleteAction', {
      action_id: act1.object.id, completion_mode: 'brief',
      result_note: '把三个关键因子的清单整理出来了，但只改了单个因子，没覆盖交互影响。',
    }, 'p4-done1');
    const note1 = (done1.objects || []).find((o) => o.type === 'reflection');
    if (!note1) throw new Error('完成说明未落库');
    await cmd(app, 'LinkQuestionAnswer', { question_id: questionId, answer_ref_ids: [note1.id] }, 'p4-link-note1');

    // 第二次：完成 + 一条反证
    const done2 = await cmd(app, 'CompleteAction', {
      action_id: act2.object.id, completion_mode: 'brief',
      result_note: '先画关系图再检验，确实少漏了两个变量。',
    }, 'p4-done2');
    const note2 = (done2.objects || []).find((o) => o.type === 'reflection');
    await cmd(app, 'LinkQuestionAnswer', { question_id: questionId, answer_ref_ids: [note2.id] }, 'p4-link-note2');
    const counter = await cmd(app, 'AddReflectionToCompletedAction', {
      action_id: act2.object.id,
      content: '但第二次也只做了一个样本，还不能排除是我这次更熟练。',
      gap_reason: 'hypothesis-disconfirmed',
      next_resolution: 'adjust-method',
      reflection_source: 'freeform',
    }, 'p4-counter');
    const counterRefl = (counter.objects || []).find((o) => o.type === 'reflection');
    await cmd(app, 'LinkQuestionAnswer', { question_id: questionId, answer_ref_ids: [counterRefl.id] }, 'p4-link-counter');

    /* ══════════ ⑤ 修订判断 ══════════ */
    const j2 = await cmd(app, 'RecordQuestionJudgment', {
      question_id: questionId,
      content: '现在我认为先画关系图确实更快，但还需要多跑两个样本才能确认不是我这次更熟练。',
      supporting_evidence_ids: materialIds,
      previous_judgment_id: insight1.id,
    }, 'p4-judgment-2');
    const insight2 = (j2.objects || []).find((o) => o.type === 'insight');
    ok('C1 修订判断形成新版本，previous_version_id 指向上一版（旧版保留在枝条上）',
      !!insight2 && insight2.previous_version_id === insight1.id,
      insight2 && { prev: String(insight2.previous_version_id).slice(0, 8) });

    /* ══════════ ⑥ 按记录顺序回看 ══════════ */
    const b2 = await cmd(app, 'GetQuestionBranch', { question_id: questionId }, 'p4-branch-2');
    const roles = b2.branch.entries.map((e) => e.role);
    // 记录顺序就是用户真实经历的顺序：先挂材料，写下「原先怎么想」，再做两次验证并记结果与反证，
    // 最后写「现在怎么看」。断言必须按这个真实顺序，不能为了好看把初始判断挪到材料后面。
    ok('D1 枝条按记录顺序排列：材料 → 原先怎么想 → 两次验证与结果反证 → 现在怎么看',
      JSON.stringify(roles) === JSON.stringify([
        'material', 'material', 'judgment', 'verification', 'verification',
        'result', 'result', 'counter', 'judgment',
      ]),
      roles);
    ok('D1b 两次验证各留下一条「实际结果」，且反证单独成条（不与结果混为一谈）',
      roles.filter((r) => r === 'result').length === 2
      && roles.filter((r) => r === 'counter').length === 1
      // counter_evidence 是「反证类型」字符串（知行差距分类 id），不是布尔值
      && typeof b2.branch.entries.find((e) => e.role === 'counter').counter_evidence === 'string'
      && b2.branch.entries.find((e) => e.role === 'counter').counter_evidence.length > 0,
      { result: roles.filter((r) => r === 'result').length, counter: roles.filter((r) => r === 'counter').length,
        counterKind: b2.branch.entries.find((e) => e.role === 'counter').counter_evidence });
    ok('D1c 修订后的判断标出「修订上一版」（能看出原先怎么想 → 现在怎么看）',
      b2.branch.entries.filter((e) => e.role === 'judgment' && e.revises).length === 1,
      b2.branch.entries.filter((e) => e.role === 'judgment').map((e) => e.revises));
    ok('D1d 每一条都能打开出处（对象类型 + ID 齐全）',
      b2.branch.entries.every((e) => !!e.type && !!e.ref_id),
      b2.branch.entries.map((e) => e.type));

    /* ══════════ ⑦ 撤销一条证据：明确标示失效，另一条仍有效 ══════════ */
    // 擦「知识单元」而不是「原稿」：原稿被擦时，由它派生的知识单元会一起被闭包级联擦掉，
    // 两条材料会同时失效——那样就证明不了「保留另一条有效证据」。擦知识单元时原稿仍活着，
    // 正好对上开工卡要的「撤销其中一条证据后，界面明确标示失效，并保留另一条有效证据」。
    const beforeEraseIds = objects(await session(win)).map((o) => o.id);
    const reqErase = await cmd(app, 'RequestErasure', {
      subject_ref: 'knowledge_unit:' + seeded.kuIds[0], scope_kind: 'single_object',
      target_kinds: ['growth_object', 'content_body'], hard_delete: false,
      reason: 'P4 反例：撤销其中一条证据后界面必须标示失效，另一条仍有效',
    }, 'p4-erase-ku');
    const eraseObj = (reqErase.objects || []).find((o) => o.type === 'erasure_request');
    if (!eraseObj) throw new Error('擦除申请未落库');
    await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: eraseObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    await waitFor('擦除完成', async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, eraseObj.id);
      return st && st.ok === true && st.request && st.request.request_status === 'completed' ? st : null;
    }, 60000);
    await waitFor('生成追平', async () => {
      const before = (await session(win)).generation;
      await sleep(1500);
      return (await session(win)).generation === before;
    }, 20000);

    const b3 = await cmd(app, 'GetQuestionBranch', { question_id: questionId }, 'p4-branch-3');
    const erasedEntry = b3.branch.entries.find((e) => e.ref_id === seeded.kuIds[0]);
    const surviving = b3.branch.entries.find((e) => e.ref_id === seeded.docId);
    ok('E1 被撤销的那条材料明确标为失效（条目仍在原位，不静默消失）',
      !!erasedEntry && erasedEntry.state === 'invalid'
      // 撤销/擦除会把成员从 answer_ref_ids 里摘掉，所以正确原因是「曾被记进枝条、后来被撤销」
      // （REF_REMOVED），而不是「还在枝条里但对象没了」（REF_MISSING）。两者对用户下一步
      // 的提示不同：前者是「你撤销了这条证据」，后者是「这条对象被归档了」。
      && erasedEntry.invalid_reason === 'ERR_QUESTION_BRANCH_REF_REMOVED',
      { erased: erasedEntry && { state: erasedEntry.state, reason: erasedEntry.invalid_reason },
        entries: b3.branch.entries.map((e) => `${e.role}:${e.state}:${e.invalid_reason || '-'}`) });
    ok('E2 另一条证据仍然有效，枝条条目数不变（失效不等于删除）',
      !!surviving && surviving.state === 'live'
      && b3.branch.entries.length === b2.branch.entries.length
      && b3.branch.has_invalid === true
      && b3.branch.live_material_count === 1,
      { entries: b3.branch.entries.length, liveMaterials: b3.branch.live_material_count,
        states: b3.branch.entries.slice(0, 3).map((e) => `${e.role}:${e.state}`) });
    const afterEraseObjs = objects(await session(win));
    ok('E3 撤销证据后个人认识没有被顺手改写（本片不产生 model，P13 确认门独立）',
      typeOf(await session(win), 'model').length === MODELS_BEFORE
      // 软擦除会把对象留在档里但不再 active，所以不能按「对象总数少一条」判，
      // 要判被擦的那条已经不在可读视图里。
      && !afterEraseObjs.some((o) => o.id === seeded.kuIds[0] && String(o.status) === 'active')
      && afterEraseObjs.length <= beforeEraseIds.length,
      { models: typeOf(await session(win), 'model').length,
        before: beforeEraseIds.length, after: afterEraseObjs.length });

    /* ══════════ ⑧ 冷重启后仍打开同一问题 ══════════ */
    await app.close(); app = null;
    boot = await launch(tmp, 'ud');
    app = boot.app;
    win = boot.win;
    const b4 = await cmd(app, 'GetQuestionBranch', { question_id: questionId }, 'p4-branch-4');
    ok('F1 冷重启后按同一问题 ID 读回同一条枝条（顺序与失效标示都还在）',
      b4.branch.entries.length === b3.branch.entries.length
      && JSON.stringify(b4.branch.entries.map((e) => `${e.role}:${e.state}`))
        === JSON.stringify(b3.branch.entries.map((e) => `${e.role}:${e.state}`)),
      b4.branch.entries.map((e) => `${e.role}:${e.state}`));
    const bOther = await cmd(app, 'GetQuestionBranch', {
      question_id: (snapQ.questions || []).find((q) => q.id !== questionId).id,
    }, 'p4-branch-other');
    ok('F2 另一个问题仍然是空的（打开的是同一个问题，不是把所有问题混在一起）',
      bOther.branch.entries.length === 0, { other: bOther.branch.entries.length });

    /* ══════════ ⑨ 界面：真机点击 ══════════ */
    await win.locator('.gp-nav-item', { hasText: '知识' }).first().click();
    await waitFor('知识工作台', async () => (await win.locator('[data-testid="gp-question-branch-workbench"]').count()) > 0, 15000);
    ok('G1 知识工作台出现「一个问题，两次验证」入口', true);

    await win.locator('[data-testid="gp-qb-question"]').selectOption(questionId);
    await waitFor('枝条渲染', async () => (await win.locator('[data-testid="gp-qb-entry"]').count()) > 0, 15000);
    const uiEntries = await win.locator('[data-testid="gp-qb-entry"]').count();
    const uiInvalid = await win.locator('[data-testid="gp-qb-entry-invalid"]').count();
    ok('G2 界面上按记录顺序列出全部条目，失效项明确标出',
      uiEntries === b4.branch.entries.length && uiInvalid === 1,
      { entries: uiEntries, invalid: uiInvalid });

    const uiRoles = await win.locator('[data-testid="gp-qb-entry"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-role')));
    // 与「当前权威视图」比对（b4 是重启后读到的同一条枝条），不是擦除前的 b2：
    // 失效条目的角色已无法从对象推出，权威视图本身也把它归到 note，界面必须一致。
    ok('G3 界面顺序与权威顺序一致（原先怎么想 → 两次验证 → 现在怎么看）',
      JSON.stringify(uiRoles) === JSON.stringify(b4.branch.entries.map((e) => e.role)),
      { ui: uiRoles, authoritative: b4.branch.entries.map((e) => e.role) });

    const sourceCount = await win.locator('[data-testid="gp-qb-entry-source"]').count();
    ok('G4 每一轮都能打开出处（每条都有可展开的出处块）', sourceCount === b4.branch.entries.length, { sourceCount });

    /* ══════════ ⑩ 收口卡 A：界面上勾选结果与反证修订判断 ══════════ */
    // 这一段刻意全部走真实点击，不再用 IPC 造数据：卡 A 的缺口正是「界面走了写入路径，
    // 但新判断只引用了原材料」，只有从界面点一遍才能证明它真的补上了。
    const branchNow = async () => (await cmd(app, 'GetQuestionBranch', { question_id: questionId }, 'p4-branch-ui')).branch;
    const beforeUi = await branchNow();
    const uiVerifCount = beforeUi.entries.filter((e) => e.role === 'verification').length;

    await win.locator('[data-testid="gp-qb-action-input"]').fill('第三次验证：换一组样本再跑一次');
    await win.locator('[data-testid="gp-qb-action-create"]').click();
    await waitFor('第三次验证挂回枝条', async () => {
      const b = await branchNow();
      return b.entries.filter((e) => e.role === 'verification').length > uiVerifCount ? b : null;
    }, 20000);
    const afterCreate = await branchNow();
    const uiActionId = afterCreate.entries.filter((e) => e.role === 'verification').slice(-1)[0].ref_id;
    ok('H1 界面上创建的验证行动挂回同一问题（真实点击，不是 IPC 造数）',
      afterCreate.entries.filter((e) => e.role === 'verification').length === uiVerifCount + 1,
      { verifications: afterCreate.entries.filter((e) => e.role === 'verification').length });

    await win.locator('[data-testid="gp-qb-result-action"]').selectOption(uiActionId);
    await win.locator('[data-testid="gp-qb-result-input"]').fill('换一组样本后结论仍然成立，漏掉的变量数还是两个。');
    await win.locator('[data-testid="gp-qb-result-save"]').click();
    await waitFor('结果挂回枝条', async () => {
      const b = await branchNow();
      return b.entries.filter((e) => e.role === 'result').length >= 3 ? b : null;
    }, 20000);

    await win.locator('[data-testid="gp-qb-counter-action"]').selectOption(uiActionId);
    await win.locator('[data-testid="gp-qb-counter-input"]').fill('但样本仍然是同一门课，换个学科未必成立。');
    await win.locator('[data-testid="gp-qb-counter-save"]').click();
    await waitFor('反证挂回枝条', async () => {
      const b = await branchNow();
      return b.entries.filter((e) => e.role === 'counter').length >= 2 ? b : null;
    }, 20000);

    const beforeJudge = await branchNow();
    const uiResultIds = beforeJudge.entries.filter((e) => e.role === 'result').map((e) => e.ref_id);
    const uiCounterIds = beforeJudge.entries.filter((e) => e.role === 'counter').map((e) => e.ref_id);
    const uiNewResult = uiResultIds[uiResultIds.length - 1];
    const uiNewCounter = uiCounterIds[uiCounterIds.length - 1];

    // 卡 A 的核心：依据选择器里必须同时出现「实际结果」和「反证」
    const evidenceOptions = await win.locator('[data-testid="gp-qb-evidence-option"]').evaluateAll(
      (els) => els.map((e) => ({ id: e.getAttribute('data-evidence-id'), role: e.getAttribute('data-evidence-role') })),
    );
    ok('H2 记判断时能选本枝条仍有效的材料、验证结果和反证（依据选择器含三类）',
      evidenceOptions.some((o) => o.role === 'material')
      && evidenceOptions.some((o) => o.role === 'result')
      && evidenceOptions.some((o) => o.role === 'counter')
      && !evidenceOptions.some((o) => o.role === 'verification' || o.role === 'judgment'),
      evidenceOptions.map((o) => o.role));

    await win.locator(`[data-testid="gp-qb-evidence-option"][data-evidence-id="${uiNewResult}"]`).check();
    await win.locator(`[data-testid="gp-qb-evidence-option"][data-evidence-id="${uiNewCounter}"]`).check();
    const summaryText = (await win.locator('[data-testid="gp-qb-evidence-summary"]').innerText()).trim();
    ok('H3 勾选后界面回显已选条数', /已选\s*2\s*条/.test(summaryText), { summaryText });

    const prevJudgmentId = beforeJudge.entries.filter((e) => e.role === 'judgment' && e.state === 'live').slice(-1)[0].ref_id;
    await win.locator('[data-testid="gp-qb-judgment-revise"]').selectOption(prevJudgmentId);
    await win.locator('[data-testid="gp-qb-judgment-input"]').fill('现在我认为先画关系图更快这一点站得住，但只在数学建模这门课里成立。');
    await win.locator('[data-testid="gp-qb-judgment-save"]').click();
    await waitFor('修订判断落盘', async () => {
      const b = await branchNow();
      return b.entries.filter((e) => e.role === 'judgment').length > beforeJudge.entries.filter((e) => e.role === 'judgment').length ? b : null;
    }, 20000);

    const afterJudge = await branchNow();
    const newJudgment = afterJudge.entries.filter((e) => e.role === 'judgment').slice(-1)[0];
    ok('H4 修订判断的依据里含刚记录的结果与反证（不再是只引用原材料）',
      newJudgment.supports.includes(uiNewResult) && newJudgment.supports.includes(uiNewCounter),
      { supports: newJudgment.supports, result: uiNewResult, counter: uiNewCounter });
    ok('H5 修订判断仍指向上一版（旧版保留在枝条上）',
      newJudgment.revises === prevJudgmentId,
      { revises: newJudgment.revises, prev: prevJudgmentId });
    const uiSupportsText = await win.locator('[data-testid="gp-qb-entry-supports"]').last().innerText();
    ok('H6 界面上能从修订判断直接看到「依据了什么」', /依据：/.test(uiSupportsText) && /实际结果|反证/.test(uiSupportsText), { uiSupportsText });

    /* ══════════ ⑪ 冷重启后读回上一版与所选依据，并真的打开记录 ══════════ */
    await app.close(); app = null;
    boot = await launch(tmp, 'ud');
    app = boot.app;
    win = boot.win;
    const b5 = (await cmd(app, 'GetQuestionBranch', { question_id: questionId }, 'p4-branch-5')).branch;
    const restoredJudgment = b5.entries.filter((e) => e.role === 'judgment').slice(-1)[0];
    ok('I1 冷重启后读回同一版判断与它当初选的依据',
      restoredJudgment.ref_id === newJudgment.ref_id
      && restoredJudgment.supports.includes(uiNewResult)
      && restoredJudgment.supports.includes(uiNewCounter),
      { judgment: restoredJudgment.ref_id, supports: restoredJudgment.supports });

    await win.locator('.gp-nav-item', { hasText: '知识' }).first().click();
    await waitFor('知识工作台', async () => (await win.locator('[data-testid="gp-question-branch-workbench"]').count()) > 0, 20000);
    await win.locator('[data-testid="gp-qb-question"]').selectOption(questionId);
    await waitFor('枝条渲染', async () => (await win.locator('[data-testid="gp-qb-entry"]').count()) > 0, 20000);

    // 卡 B：出处必须能打开实际记录，不是只报对象类型和定位数量
    await openEntryRecord(win, uiNewResult);
    await waitFor('记录打开', async () => (await win.locator('[data-testid="gp-qb-entry-detail"]').count()) > 0, 20000);
    const detailBody = (await win.locator('[data-testid="gp-qb-detail-body"]').innerText()).trim();
    ok('I2 点「打开这条记录」能看见实际正文（不是只有类型和 ID）',
      detailBody.includes('换一组样本后结论仍然成立'), { detailBody: detailBody.slice(0, 60) });

    const openDetailMeta = (await win.locator('[data-testid="gp-qb-detail-meta"]').innerText()).trim();
    ok('I3 打开的记录能指回它的行动（复盘可追到出处）',
      openDetailMeta.includes(uiActionId), { meta: openDetailMeta, action: uiActionId });

    /* ══════════ ⑫ 擦除一条依据：原位标失效，另一条仍能打开 ══════════ */
    const reqErase2 = await cmd(app, 'RequestErasure', {
      subject_ref: 'reflection:' + uiNewCounter, scope_kind: 'single_object',
      target_kinds: ['growth_object', 'content_body'], hard_delete: false,
      reason: 'P4 收口卡：擦除一条依据后原位标失效，另一条仍能打开',
    }, 'p4-erase-counter');
    const eraseObj2 = (reqErase2.objects || []).find((o) => o.type === 'erasure_request');
    if (!eraseObj2) throw new Error('第二次擦除申请未落库');
    await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: eraseObj2.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    await waitFor('擦除完成', async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, eraseObj2.id);
      return st && st.ok === true && st.request && st.request.request_status === 'completed' ? st : null;
    }, 60000);
    await waitFor('生成追平', async () => {
      const before = (await session(win)).generation;
      await sleep(1500);
      return (await session(win)).generation === before;
    }, 20000);

    const b6 = (await cmd(app, 'GetQuestionBranch', { question_id: questionId }, 'p4-branch-6')).branch;
    const deadCounter = b6.entries.find((e) => e.ref_id === uiNewCounter);
    const liveResult = b6.entries.find((e) => e.ref_id === uiNewResult);
    ok('J1 被擦的依据在原位标为失效（不静默消失）',
      !!deadCounter && deadCounter.state === 'invalid'
      && deadCounter.invalid_reason === 'ERR_QUESTION_BRANCH_REF_REMOVED',
      { dead: deadCounter && { state: deadCounter.state, reason: deadCounter.invalid_reason } });
    ok('J2 另一条依据仍有效，条目总数不变',
      !!liveResult && liveResult.state === 'live'
      && b6.entries.length === b5.entries.length,
      { entries: b6.entries.length, live: liveResult && liveResult.state });

    // 失效项也要能打开：用户需要看见「这条是什么、为什么不能用了」
    await win.locator('.gp-nav-item', { hasText: '知识' }).first().click();
    await waitFor('知识工作台', async () => (await win.locator('[data-testid="gp-question-branch-workbench"]').count()) > 0, 20000);
    await win.locator('[data-testid="gp-qb-question"]').selectOption(questionId);
    await waitFor('枝条渲染', async () => (await win.locator('[data-testid="gp-qb-entry"]').count()) > 0, 20000);
    const deadOpen = await win.locator(`[data-testid="gp-qb-entry-open"][data-open-ref-id="${uiNewCounter}"]`).count();
    ok('J3 失效条目仍保留可打开的入口（不是把按钮也一起抹掉）', deadOpen === 1, { deadOpen });
    await openEntryRecord(win, uiNewCounter);
    // 等「失效原因」这块出现，而不是等「有详情块」——上一步打开的有效记录详情块还开着，
    // 只数详情块会在新记录还没渲染时就通过（这条断言就是在这一步抓到过的）。
    await waitFor('失效记录打开', async () => (
      (await win.locator('[data-testid="gp-qb-detail-unavailable"]').count()) > 0 ? true : null
    ), 20000);
    const deadUnavailable = await win.locator('[data-testid="gp-qb-detail-unavailable"]').count();
    const deadReasonText = (await win.locator('[data-testid="gp-qb-detail-unavailable"]').first().innerText()).trim();
    ok('J4 失效条目打开后给出原因（原位保留 + 说明，而不是空白）',
      deadUnavailable === 1
        && /撤销|失效|不可用/.test(deadReasonText)
        // 稳定码只能出现在括号里做排查用，不能顶替给人看的说明
        && !/^[^（]*ERR_/.test(deadReasonText),
      { deadUnavailable, deadReasonText });

    // 另一条依据仍然能正常打开
    await openEntryRecord(win, uiNewResult);
    // 等正文换成这一条的内容，而不是等「有详情块」——上一步失效项的详情块还开着，
    // 只数块数会在新记录还没渲染时就通过。
    await waitFor('有效记录打开', async () => {
      const n = await win.locator('[data-testid="gp-qb-detail-body"]').count();
      if (n === 0) return null;
      const t = (await win.locator('[data-testid="gp-qb-detail-body"]').first().innerText()).trim();
      return t.includes('换一组样本后结论仍然成立') ? t : null;
    }, 20000);
    const liveBody = (await win.locator('[data-testid="gp-qb-detail-body"]').first().innerText()).trim();
    ok('J5 另一条依据仍能打开并读出正文', liveBody.includes('换一组样本后结论仍然成立'), { liveBody: liveBody.slice(0, 40) });

    /* ══════════ ⑬ 第二轮收口：历史依据占位 + 打开出处的归属核验 ══════════ */
    //
    // 缺口 1：擦除把 insight.supporting_evidence_ids 按 uuid-array 摘成员（且不补写
    // updated 事件），所以修订判断的当前字段里只剩没被擦的那条——用户看到「我当初
    // 依据的东西凭空少了一项」。缺口 2：打开出处只按 ref_id 查对象，别的问题的上下文
    // 里能读到本不该看到的正文。

    const restoredAfterErase = b6.entries.find((e) => e.ref_id === newJudgment.ref_id);
    ok('L1 擦除后修订判断仍保留被擦的那条依据（历史占位，不只当前字段）',
      !!restoredAfterErase
      && restoredAfterErase.supports.includes(uiNewCounter)
      && restoredAfterErase.supports.includes(uiNewResult),
      { supports: restoredAfterErase && restoredAfterErase.supports });

    const deadSupport = (restoredAfterErase.supports_detail || []).find((s) => s.ref_id === uiNewCounter);
    const liveSupport = (restoredAfterErase.supports_detail || []).find((s) => s.ref_id === uiNewResult);
    ok('L2 依据逐条给状态：被擦那条 invalid、另一条仍 live',
      !!deadSupport && deadSupport.state === 'invalid'
      && !!liveSupport && liveSupport.state === 'live',
      { dead: deadSupport, live: liveSupport });

    ok('L3 失效依据只给原因，不带标题（正文已不可读）',
      !!deadSupport
      && deadSupport.invalid_reason === 'ERR_QUESTION_BRANCH_REF_REMOVED'
      && String(deadSupport.title || '') === '',
      { dead: deadSupport });

    // 界面上也要看得见：列表里同时出现一条失效与一条有效依据
    const supportsInvalidCount = await win.locator(
      `[data-testid="gp-qb-entry-supports-invalid"][data-support-ref-id="${uiNewCounter}"]`,
    ).count();
    const supportsLiveCount = await win.locator(
      `[data-testid="gp-qb-entry-supports-live"][data-support-ref-id="${uiNewResult}"]`,
    ).count();
    ok('L4 界面上依据同时显示「一条失效 + 一条有效」（不是只剩一条）',
      supportsInvalidCount === 1 && supportsLiveCount === 1,
      { invalid: supportsInvalidCount, live: supportsLiveCount });

    const invalidSupportText = (await win.locator(
      `[data-testid="gp-qb-entry-supports-invalid"][data-support-ref-id="${uiNewCounter}"]`,
    ).first().innerText()).trim();
    ok('L5 失效依据在列表里只说明原因（不把已擦正文搬回来）',
      /失效|撤销|不可用/.test(invalidSupportText) && !invalidSupportText.includes('换一组样本后结论仍然成立'),
      { text: invalidSupportText });

    // 详情与列表给同一份依据清单：点进判断不会少一条
    const judgmentDetail = await cmd(app, 'GetQuestionBranchEntry', {
      question_id: questionId, ref_id: newJudgment.ref_id,
    }, 'p4-open-judgment-2');
    ok('L6 判断详情与列表给同一份依据清单（点进详情不会少一条）',
      JSON.stringify(judgmentDetail.detail.supports) === JSON.stringify(restoredAfterErase.supports)
      && (judgmentDetail.detail.supports_detail || []).length === judgmentDetail.detail.supports.length,
      { detail: judgmentDetail.detail.supports, list: restoredAfterErase.supports });

    const detailDeadSupport = (judgmentDetail.detail.supports_detail || []).find((s) => s.ref_id === uiNewCounter);
    ok('L7 详情里的失效依据同样只说明原因（不泄漏已擦正文）',
      !!detailDeadSupport && detailDeadSupport.state === 'invalid'
      && String(detailDeadSupport.title || '') === '',
      { dead: detailDeadSupport });

    // 归属核验：拿另一条问题去打开这条问题上的有效记录，必须被拒且不返回正文
    const otherQuestionId = (snapQ.questions || []).find((q) => q.id !== questionId).id;
    const wrongOwner = await cmdFail(app, 'GetQuestionBranchEntry', {
      question_id: otherQuestionId, ref_id: uiNewResult,
    }, 'p4-open-wrong-owner');
    ok('L8 从错误的问题打开同一条记录被拒（归属核验，不是只按记录 ID 查）',
      wrongOwner.code === 'ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH',
      wrongOwner);

    const missingOwner = await cmdFail(app, 'GetQuestionBranchEntry', {
      ref_id: uiNewResult,
    }, 'p4-open-no-owner');
    ok('L9 不带问题身份直接打开被拒（缺归属就没有核验依据）',
      missingOwner.code === 'ERR_PAYLOAD',
      missingOwner);

    const rightOwner = await cmd(app, 'GetQuestionBranchEntry', {
      question_id: questionId, ref_id: uiNewResult,
    }, 'p4-open-right-owner');
    ok('L10 从正确的问题仍能打开同一条记录（核验不是一刀切拒绝）',
      rightOwner.detail.open_kind === 'reflection'
      && rightOwner.detail.body.includes('换一组样本后结论仍然成立'),
      { kind: rightOwner.detail.open_kind });

    console.log(`\nVERIFY_P4_QUESTION_BRANCH_PASS (${pass} assertions)`);
  } finally {
    if (app) { try { await app.close(); } catch { /* ignore */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((e) => {
  console.error('\nVERIFY_P4_QUESTION_BRANCH_FAIL: ' + ((e && e.message) || e));
  if (e && e.stack) console.error(e.stack.split('\n').slice(0, 6).join('\n'));
  process.exitCode = 1;
});
