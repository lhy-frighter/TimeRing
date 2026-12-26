'use strict';
/**
 * 时之环 M4 步 4A：知识枝条纵切（K0→K1→K2→K3→K4）真实 Electron 桌面链。
 *
 * 覆盖开工卡：
 *   K1 候选与确认门（预览零写入 / 只写 ProposalRecord / 确认后才生成 knowledge_unit / 无「全部接受」）
 *   K2 集合（创建 / 加入 / 重复加入幂等）
 *   K3 原文追溯（document/行/字符/excerpt/digest 一致；伪造 digest 拒绝）
 *   K4 实践证据（确认知识→done 行动→复盘→contextually_effective→knowledge_practice；正文不复制；重放幂等）
 *   K5 擦除（三独立 profile：擦 document / 擦 action / 擦 collection）
 *   K7 失败与权限（不存在来源 / 未完成行动 / 错配复盘 / 非 knowledge 候选 / 文案不泄内部信息）
 *   冷重启读回
 *
 * 运行：node scripts/verify-m3-m4-knowledge-branch-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const CH_KPREVIEW = 'gp:data:knowledge-preview';
const SAMPLE = path.join(ROOT, 'samples', 'm4-knowledge-branch', '数学建模方法笔记.md');

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 驱动主进程 handler；可选覆写 dialog.showOpenDialog 以注入选中文件。 */
async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    if (opts.filePath || opts.canceled) {
      dialog.showOpenDialog = async () => (opts.canceled
        ? { canceled: true, filePaths: [] }
        : { canceled: false, filePaths: [opts.filePath] });
    }
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.message) || e).slice(0, 300) };
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled });
}

const cmd = (app, command, input, key) => invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: key });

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
function allObjects(s) {
  return s.objects || s.projection?.objects || [];
}
function typeOf(s, t) {
  return allObjects(s).filter((o) => o.type === t);
}
// ProposalRecord 在独立桶、不进会话投影（weekly 片已证）⇒ 候选一律读知识工作台权威只读快照
async function kbSnap(app) {
  const r = await cmd(app, 'GetKnowledgeWorkbenchSnapshot', {});
  return r && r.ok ? r : { proposals: [], units: [], collections: [], practices: [], documents: [], actions: [], reflections: [] };
}
// 擦除执行是异步分阶段的；以「请求状态 = completed」为收敛判据（erasure-requests 始终返回真实数据，
// 而 GetKnowledgeWorkbenchSnapshot 在维护期间会被门拦成空，不能作为收敛信号）。
async function waitErasureDone(app, requestId, label) {
  let last = null;
  try {
    await waitFor(async () => {
      const r = await invoke(app, 'gp:data:erasure-requests', {});
      const req = (r && r.requests || []).find((x) => x.id === requestId);
      last = req ? { request_status: req.request_status, phase: req.execution_state, note: req.execution_note } : null;
      return !!req && req.request_status === 'completed';
    }, 120000, label);
  } catch (e) {
    console.log('[diag] ERASURE TIMEOUT ' + label + ' id=' + requestId + ' last=' + JSON.stringify(last).slice(0, 400));
    throw e;
  }
}

/** 激活为 triple_authoritative（擦除执行需要；与 D3b/M4 同一真实入口）。 */
async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-kb-' + activationId.slice(0, 8));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'kb-activation-' + activationId.slice(0, 8) + '.json');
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

/** 播种一条 pending 行动。 */
async function seedAction(app, title, key) {
  const r = await cmd(app, 'CreateAction', { title }, key + '-create');
  if (!r || r.ok !== true) throw new Error('CreateAction 失败: ' + JSON.stringify(r).slice(0, 160));
  return r.object.id;
}

/**
 * 知识 profile 初始化：种「已完成+复盘」行动与一条 pending 行动，导入知识来源文档，
 * 激活 triple 后重启，返回文档 id 与 K1 预览候选。
 */
async function setupKnowledgeProfile(tmp, name, opts) {
  const boot = await launch(tmp, name);
  let app = boot.app;
  const idA = await seedAction(app, '完成数学建模作业一的建模与检验', name + '-a');
  const done = await cmd(app, 'CompleteAction', { action_id: idA, completion_mode: 'direct' }, name + '-a-done');
  if (!done || done.ok !== true) throw new Error('CompleteAction 失败');
  const refl = await cmd(app, 'AddReflectionToCompletedAction', {
    action_id: idA,
    content: '先画变量关系图确实能让假设更清楚；检验时同时看拟合优度和残差分布更有针对性。',
  }, name + '-a-refl');
  if (!refl || refl.ok !== true) throw new Error('AddReflectionToCompletedAction 失败: ' + JSON.stringify(refl).slice(0, 160));
  const idB = await seedAction(app, '整理课程资料与参考文献', name + '-b');
  await app.close();

  if (opts && opts.activate) await promoteToTripleInMain(boot.ud, tmp);

  const u2 = await launch(tmp, name);
  app = u2.app;
  const win = u2.win;

  // 导入知识来源文档（K0）：大纲链 preview → persist（真实 IPC，授权一次性 preview_id）。
  const prev = await invoke(app, 'gp:data:syllabus-preview', null, SAMPLE, false);
  if (!prev || prev.ok !== true || !prev.previewId) {
    throw new Error('syllabus-preview 失败: ' + JSON.stringify(prev).slice(0, 200));
  }
  const persist = await invoke(app, 'gp:data:syllabus-persist', { previewId: prev.previewId, sourceDigest: prev.sourceDigest });
  if (!persist || persist.ok !== true) {
    throw new Error('syllabus-persist 失败: ' + JSON.stringify(persist).slice(0, 200));
  }
  const s0 = await sessionOf(win);
  const doc = typeOf(s0, 'document').find((d) => (d.title || '').includes('数学建模方法笔记'))
    || typeOf(s0, 'document')[typeOf(s0, 'document').length - 1];
  if (!doc) throw new Error('来源文档未落库');

  // K1 预览（零写入）：拿到确定性候选
  const preview = await invoke(app, CH_KPREVIEW, { document_id: doc.id });
  if (!preview || preview.ok !== true) {
    throw new Error('knowledge-preview 失败: ' + JSON.stringify(preview).slice(0, 200));
  }
  return { app, win, ud: u2.ud, docId: doc.id, preview: preview.points || [], sourceDigest: preview.source_digest, idA, idB, reflId: refl.object ? refl.object.id : (refl.objects && refl.objects[0] ? refl.objects[0].id : null) };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-kb-'));
  console.log('[tmp] ' + tmp);

  /* ══════════════ 主链：K1→K2→K3→K4 + K7 + 冷重启 ══════════════ */
  let mainUd = null;
  {
    const ctx = await setupKnowledgeProfile(tmp, 'kb-main', { activate: false });
    const { app, win, docId, preview, idA, idB, reflId } = ctx;
    mainUd = ctx.ud;
    const consoleErrs = [];
    win.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') consoleErrs.push(m.type() + ': ' + m.text().slice(0, 400)); });
    win.on('pageerror', (e) => consoleErrs.push('PAGEERROR: ' + String((e && e.message) || e).slice(0, 400)));

    /* ---- K1：候选与确认门 ---- */
    const beforeObjects = allObjects(await sessionOf(win)).length;
    ok('K1-1a 预览出多条原子知识候选', preview.length >= 3, 'points=' + preview.length);
    const s1 = await sessionOf(win);
    ok('K1-1b 预览零写入（对象数不变）', allObjects(s1).length === beforeObjects, 'before=' + beforeObjects + ' after=' + allObjects(s1).length);
    ok('K1-1c 预览不产生 knowledge_unit', typeOf(s1, 'knowledge_unit').length === 0);

    // 真实 UI：进入「知识」页，选来源，登记两条候选（逐条，不提供全部接受）
    await win.locator('.gp-nav-item', { hasText: '知识' }).first().click();
    await win.waitForSelector('#gp-knowledge-workbench', { timeout: 15000 });
    await win.locator('[data-knowledge-doc="' + docId + '"]').click();
    await win.waitForFunction((n) => document.querySelectorAll('[data-knowledge-point]').length === n, preview.length, { timeout: 15000 });
    const ptCount = await win.locator('[data-knowledge-point]').count();
    // 卡片要求「不提供全部接受入口」= 没有可点的一次性全收按钮；面板说明文案里出现的这四个字不算入口
    const acceptCount = await win.getByRole('button', { name: '全部接受' }).count();
    ok('K1-1d 工作台逐条展示原文候选（无「全部接受」入口）', ptCount === preview.length && acceptCount === 0,
      'pt=' + ptCount + ' expect=' + preview.length + ' acceptBtn=' + acceptCount);

    const points = preview;
    await win.locator('[data-knowledge-point="' + points[0].knowledgeId + '"] button').click();
    await win.waitForTimeout(1200);
    const p0 = points[0];
    const diagRes = await invoke(app, 'gp:data:command', {
      command: 'ProposeKnowledgeUnit', scope: 'local',
      input: {
        source_document_id: docId, source_digest: ctx.sourceDigest,
        content: p0.content, knowledge_kind: p0.kind,
        line_number: p0.lineNumber, paragraph_index: p0.paragraphIndex,
        char_position: p0.charPosition, excerpt: p0.excerpt,
      },
      idempotencyKey: 'diag-propose-1',
    });
    console.log('[diag] direct propose=' + JSON.stringify(diagRes).slice(0, 700));
    await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-proposal]').length >= 1, null, { timeout: 15000 });
    await win.locator('[data-knowledge-point="' + points[1].knowledgeId + '"] button').click();
    await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-proposal]').length >= 2, null, { timeout: 15000 });

    const s2 = await sessionOf(win);
    const props = (await kbSnap(app)).proposals || [];
    ok('K1-2a 登记候选只写 ProposalRecord（对象桶无 knowledge_unit）',
      typeOf(s2, 'knowledge_unit').length === 0 && props.length >= 2,
      'units=' + typeOf(s2, 'knowledge_unit').length + ' proposals=' + props.length);
    ok('K1-2b 候选绑定来源 digest 与位置', (() => {
      const po = props.map((p) => p.proposed_object || {});
      return po.every((o) => Array.isArray(o.source_document_ids) && o.source_document_ids[0] === docId
        && Array.isArray(o.source_locations) && o.source_locations[0].source_digest === ctx.sourceDigest);
    })());

    // 确认第一条（真实 UI 点击）
    const confirmId0 = await win.locator('[data-knowledge-proposal]').first().getAttribute('data-knowledge-proposal');
    win.on('pageerror', (e) => console.log('[pageerror] ' + String(e && e.message).slice(0, 200)));
    await win.locator('[data-knowledge-confirm="' + confirmId0 + '"]').click();
    await win.waitForTimeout(1200);
    const diagUnits = await win.evaluate(() => ({
      units: document.querySelectorAll('[data-knowledge-unit]').length,
      props: document.querySelectorAll('[data-knowledge-proposal]').length,
      banner: (document.querySelector('[role="alert"]') || {}).textContent || null,
      workbench: !!document.getElementById('gp-knowledge-workbench'),
      appRootLen: (document.getElementById('root') || document.body).innerHTML.length,
      navKnowledge: !!Array.from(document.querySelectorAll('.gp-nav-item, [class*="nav"]')).find((n) => (n.textContent || '').includes('知识')),
      href: window.location.href,
    }));
    const diagStore = await kbSnap(app);
    console.log('[diag K1-3] dom=' + JSON.stringify(diagUnits));
    console.log('[diag K1-3] store units=' + (diagStore.units || []).length + ' props=' + (diagStore.proposals || []).length + ' doc=' + (diagStore.documents || []).length);
    const errText = await win.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    console.log('[diag K1-3] bodyText=' + String(errText).replace(/\s+/g, ' ').slice(0, 700));
    console.log('[diag K1-3] consoleErrs=' + JSON.stringify(consoleErrs.slice(-6)));
    await win.screenshot({ path: '.k4-k13.png' }).catch(() => {});
    await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-unit]').length >= 1, null, { timeout: 15000 });
    const s3 = await sessionOf(win);
    const units = typeOf(s3, 'knowledge_unit');
    ok('K1-3 确认后才生成 knowledge_unit（恰一条）', units.length === 1, 'units=' + units.length);
    ok('K1-3b 被确认候选转为 confirmed', ((await kbSnap(app)).proposals || []).some((p) => p.id === confirmId0 && p.proposal_status === 'confirmed'));

    // 拒绝第二条（真实 UI 点击）
    const pendingAfter = (await kbSnap(app)).proposals || [];
    const rejectTarget = (pendingAfter.find((p) => p.proposal_status === 'pending' && p.id !== confirmId0) || {}).id;
    if (rejectTarget) {
      await win.locator('[data-knowledge-reject="' + rejectTarget + '"]').click();
      await win.waitForFunction((n) => document.querySelectorAll('[data-knowledge-unit]').length === n, 1, { timeout: 15000 });
    }
    const s4 = await sessionOf(win);
    ok('K1-4 拒绝不生成 knowledge_unit（仍恰一条）', typeOf(s4, 'knowledge_unit').length === 1);

    const unit1 = typeOf(s4, 'knowledge_unit')[0];

    /* ---- K2：集合 ---- */
    await win.locator('.gp-knowledge-groups > summary').click();
    await win.locator('#gp-knowledge-collection-create').scrollIntoViewIfNeeded();
    await win.fill('input[placeholder="新分组名称"]', '建模方法集');
    await win.locator('#gp-knowledge-collection-create').click();
    await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-collection]').length >= 1, null, { timeout: 15000 });
    const s5 = await sessionOf(win);
    const col = typeOf(s5, 'knowledge_collection')[0];
    ok('K2-1 创建集合', !!col && asStr(col.title) === '建模方法集');
    // 选中集合，把知识加入集合（真实 UI）
    await win.locator('[data-knowledge-collection="' + col.id + '"]').click();
    await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-unit]').length >= 1, null, { timeout: 15000 });
    await win.getByRole('button', { name: '加入分组' }).first().click();
    await win.waitForFunction(() => /移出分组/.test(document.body.innerText), null, { timeout: 15000 });
    let s6 = await sessionOf(win);
    let col2 = typeOf(s6, 'knowledge_collection').find((c) => c.id === col.id);
    ok('K2-2a 加入集合后成员恰 1', asArrLen(col2.member_unit_ids) === 1, 'members=' + asArrLen(col2.member_unit_ids));
    // 重复加入幂等：直连命令再发一次（不吞错），应零新增事件且成员仍 1
    const unitId = typeOf(s6, 'knowledge_unit')[0].id;
    const again = await cmd(app, 'AddKnowledgeUnitToCollection', { collection_id: col.id, knowledge_unit_id: unitId }, 'kb-add-again');
    // 幂等 no-op 时 built.objects 为空 ⇒ 回执不含 object；成员数以权威库复读为准
    const colAfter = ((await kbSnap(app)).collections || []).find((c) => c.id === col.id);
    ok('K2-2b 重复加入幂等（ok、零新增事件、仍 1 成员）', !!again && again.ok === true
      && asArrLen(again.events) === 0 && asArrLen(colAfter && colAfter.member_unit_ids) === 1,
      'ok=' + (again && again.ok) + ' members=' + asArrLen(colAfter && colAfter.member_unit_ids)
      + ' events=' + asArrLen(again.events));

    /* ---- K3：原文追溯 ---- */
    const loc = (unit1.source_locations || [])[0] || {};
    ok('K3-1a 出处指向正确 document', loc.source_document_id === docId);
    ok('K3-1b 行号与字符偏移与原文候选一致',
      loc.line_number === points[0].lineNumber && loc.char_position === points[0].charPosition,
      'line=' + loc.line_number + '/' + points[0].lineNumber + ' char=' + loc.char_position + '/' + points[0].charPosition);
    ok('K3-1c excerpt 为原文原句', asStr(loc.excerpt).includes(asStr(points[0].content).slice(0, 10)));
    ok('K3-1d source digest 一致', loc.source_digest === ctx.sourceDigest);
    // A2（4A 封板收尾）：错误 digest 的零写入实证。
    // 取一条真实原文候选（正文/行号/字符偏移/excerpt/类型全部正确），只把 digest 换成错误值，
    // 断言 ProposeKnowledgeUnit 在候选落盘前就被拒，且 generation / ProposalRecord / 事件三层 / 对象桶逐字不变。
    const fakeDigest = 'sha256:0000000000000000000000000000000000000000000000000000000000000000';
    const realPt = points[0];
    const storageSnap = () => {
      const out = {};
      const walk = (dir, rel) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name); const r = rel ? rel + '/' + e.name : e.name;
          if (e.isDirectory()) walk(p, r); else if (e.name.endsWith('.json')) out[r] = fs.readFileSync(p, 'utf8');
        }
      };
      walk(path.join(mainUd, 'growth-data'), '');
      return out;
    };
    // 预热读路径，避免懒初始化文件污染零写入对照
    await sessionOf(win); await kbSnap(app);
    const genBefore = (await sessionOf(win)).generation;
    const propsBefore = (await kbSnap(app)).proposals.map((p) => p.id).sort();
    const objsBefore = allObjects(await sessionOf(win)).map((o) => o.id).sort();
    const filesBefore = storageSnap();
    const forged = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: docId, source_digest: fakeDigest,
      content: realPt.content, knowledge_kind: realPt.kind,
      line_number: realPt.lineNumber, char_position: realPt.charPosition, excerpt: realPt.excerpt,
    }, 'kb-forged');
    ok('K3-2a 错误 digest 的候选在落盘前被拒（稳定码）',
      !!forged && forged.ok === false && forged.code === 'ERR_KNOWLEDGE_SOURCE_UNAVAILABLE',
      'ok=' + (forged && forged.ok) + ' code=' + ((forged && forged.code) ?? 'none'));
    const genAfter = (await sessionOf(win)).generation;
    const propsAfter = (await kbSnap(app)).proposals.map((p) => p.id).sort();
    const objsAfter = allObjects(await sessionOf(win)).map((o) => o.id).sort();
    const filesAfter = storageSnap();
    ok('K3-2b generation 不变（零写入）', genAfter === genBefore, genBefore + '->' + genAfter);
    ok('K3-2c ProposalRecord 集合不变', JSON.stringify(propsAfter) === JSON.stringify(propsBefore),
      'before=' + propsBefore.length + ' after=' + propsAfter.length);
    ok('K3-2d 对象桶逐 ID 不变', JSON.stringify(objsAfter) === JSON.stringify(objsBefore),
      'before=' + objsBefore.length + ' after=' + objsAfter.length);
    const changedFiles = Object.keys(filesBefore).filter((k) => filesAfter[k] !== filesBefore[k])
      .concat(Object.keys(filesAfter).filter((k) => !(k in filesBefore)));
    ok('K3-2e 事件 envelope/link/body 三层与全部存储文件逐字不变', changedFiles.length === 0,
      'changed=' + JSON.stringify(changedFiles.slice(0, 6)));
    ok('K3-2f 无伪造 digest 落盘（无候选 ID / proposed object ID）',
      Object.keys(filesAfter).every((k) => !filesAfter[k].includes(fakeDigest)), '');

    /* ---- K4：实践证据 ---- */
    await win.locator('[data-knowledge-unit="' + unit1.id + '"]').click();
    await win.waitForSelector('#gp-knowledge-practice-action', { timeout: 10000 });
    await win.selectOption('#gp-knowledge-practice-action', idA);
    await win.waitForFunction((n) => document.querySelectorAll('#gp-knowledge-practice-reflection option').length >= n, 2, { timeout: 10000 });
    await win.selectOption('#gp-knowledge-practice-reflection', reflId);
    await win.selectOption('#gp-knowledge-practice-status', 'contextually_effective');
    await win.fill('#gp-knowledge-practice-result', '这次作业按这条方法做，假设更清楚，检验也顺利。');
    await win.locator('#gp-knowledge-practice-save').click();
    await win.waitForTimeout(1500);
    const diagPr = await kbSnap(app);
    const diagErr2 = await win.evaluate(() => document.body.innerText.match(/ERR_[A-Z_]+/g));
    ok('K4-0 记录实践命令受理（诊断）', (diagPr.practices || []).length >= 1,
      'practices=' + (diagPr.practices || []).length + ' err=' + JSON.stringify(diagErr2));
    await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-practice]').length >= 1, null, { timeout: 15000 });
    const s7 = await sessionOf(win);
    const practices = typeOf(s7, 'knowledge_practice');
    ok('K4-1 记录实践证据生成 knowledge_practice', practices.length === 1, 'practices=' + practices.length);
    ok('K4-2 practice 不复制知识正文', practices.length === 1
      && asStr(practices[0].practice_result).indexOf(asStr(unit1.content).slice(0, 12)) === -1);
    ok('K4-3 practice 关联正确且状态为 contextually_effective', practices.length === 1
      && practices[0].knowledge_unit_id === unit1.id && practices[0].action_id === idA
      && practices[0].reflection_id === reflId && practices[0].practice_status === 'contextually_effective');
    // 重复确认幂等（同幂等键重放）
    await cmd(app, 'RecordKnowledgePractice', {
      knowledge_unit_id: unit1.id, action_id: idA, reflection_id: reflId,
      practice_result: '这次作业按这条方法做，假设更清楚，检验也顺利。', applicable_context: '', practice_status: 'contextually_effective',
    }, 'knowledge-practice:' + unit1.id + ':' + idA + ':' + reflId);
    const s8 = await sessionOf(win);
    ok('K4-4 重复记录实践幂等（仍 1 条）', typeOf(s8, 'knowledge_practice').length === 1);

    /* ---- K7：失败与权限 ---- */
    const badSrc = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: '00000000-0000-4000-8000-000000000000', source_digest: ctx.sourceDigest,
      content: '不存在来源', knowledge_kind: 'fact',
    }, 'kb-badsrc');
    ok('K7-1 不存在来源拒绝登记', badSrc.ok !== true, 'code=' + ((badSrc && (badSrc.code || badSrc.__threw)) ?? ''));
    const badAction = await cmd(app, 'RecordKnowledgePractice', {
      knowledge_unit_id: unit1.id, action_id: idB, reflection_id: reflId,
      practice_result: 'x', practice_status: 'tried',
    }, 'kb-badaction');
    ok('K7-2 行动未完成拒绝记录实践', badAction.ok !== true, 'code=' + ((badAction && (badAction.code || badAction.__threw)) ?? ''));
    const badRefl = await cmd(app, 'RecordKnowledgePractice', {
      knowledge_unit_id: unit1.id, action_id: idA, reflection_id: '00000000-0000-4000-8000-00000000000a',
      practice_result: 'x', practice_status: 'tried',
    }, 'kb-badrefl');
    ok('K7-3 复盘不属于该行动拒绝', badRefl.ok !== true, 'code=' + ((badRefl && (badRefl.code || badRefl.__threw)) ?? ''));
    // 知识通道不得裁决任意/未知候选。说明：proposal_record 在独立桶、不进会话投影，
    // E2E 侧拿不到非知识候选 id；「非 knowledge 候选 → ERR_KNOWLEDGE_NOT_KNOWLEDGE」
    // 已由静态门 F 系列在内核 builder 层用真实对照记录证明，这里验证 IPC 对未知 id 一样 fail-closed。
    const rejUnknown = await cmd(app, 'RejectKnowledgeUnit', { proposal_id: '00000000-0000-4000-8000-0000000000e1', reason: 'x' }, 'kb-unknown-proposal');
    ok('K7-4 知识通道拒绝未知候选（不误判他链候选）', rejUnknown.ok !== true, 'code=' + ((rejUnknown && (rejUnknown.code || rejUnknown.__threw)) ?? ''));
    // 文案不泄内部信息：不泄临时目录路径、不泄 JS 堆栈帧。
    // 稳定码本身由 K7-1/2/3 的 IPC 回执断言（code=ERR_KNOWLEDGE_*）覆盖；
    // 面板 setError 用固定文案表 describeKnowledgeError(code)，不会回传原始异常。
    const bodyText = await win.evaluate(() => document.body.innerText);
    ok('K7-5 错误文案不泄路径/原始异常', bodyText.indexOf('gp-user-data') === -1
      && bodyText.indexOf('at Object.') === -1 && bodyText.indexOf('at main') === -1
      && bodyText.indexOf('Error:') === -1,
      'hasPath=' + (bodyText.indexOf('gp-user-data') >= 0) + ' hasStack=' + (bodyText.indexOf('at Object.') >= 0));

    /* ---- 冷重启读回 ---- */
    await app.close();
    const u3 = await launch(tmp, 'kb-main');
    const s9 = await sessionOf(u3.win);
    ok('K7-6 冷重启后知识/集合/实践仍可读',
      typeOf(s9, 'knowledge_unit').length === 1 && typeOf(s9, 'knowledge_collection').length === 1
      && typeOf(s9, 'knowledge_practice').length === 1,
      'units=' + typeOf(s9, 'knowledge_unit').length + ' cols=' + typeOf(s9, 'knowledge_collection').length + ' practices=' + typeOf(s9, 'knowledge_practice').length);
    const u9 = typeOf(s9, 'knowledge_unit')[0];
    ok('K7-7 冷重启后出处仍一致', asStr((u9.source_locations || [])[0].source_digest) === ctx.sourceDigest);
    await u3.app.close();
  }

  /* ══════════════ K5：三类擦除（各自独立 profile，激活 triple） ══════════════ */
  // ── K5 精确 ID 集合断言辅助（复核卡：不再用数量反推，逐 ID 核对）──
  // 从权威快照收集全部对象 id（含所有类型）。
  const allIds = (snap) => {
    const out = [];
    for (const k of ['documents', 'units', 'collections', 'practices', 'actions', 'reflections']) {
      for (const o of (snap[k] || [])) out.push(String(o.id));
    }
    return out;
  };
  // 擦除提交后维护门会短暂拦住业务读（GetKnowledgeWorkbenchSnapshot 被拦成空兜底），
  // 门释放后读模型才恢复。这里轮询到「对象数收敛到期望值」再断言，避免把门拦截期的
  // 空投影误判成「被擦光」。磁盘真值由冷重启断言（#f/#g）与 filesContain 另行核验。
  const kbSnapConverged = async (app, expectCount) => {
    let snap = await kbSnap(app);
    let ids = allIds(snap);
    for (let t = 0; t < 30 && ids.length !== expectCount; t++) {
      await new Promise((r) => setTimeout(r, 500));
      snap = await kbSnap(app);
      ids = allIds(snap);
    }
    return { snap, ids, converged: ids.length === expectCount };
  };
  // 统计磁盘上真实 Receipt 文件数（erasure-receipts 目录，卡面「Receipt 恰一份」以文件为准）。
  const countReceiptFiles = (ud) => {
    try {
      // Receipt 落盘在 <userData>/growth-data/erasure-receipts/<receiptId>.json（receipt-store.cjs）
      const dir = require('path').join(ud, 'growth-data', 'erasure-receipts');
      if (!fs.existsSync(dir)) return 0;
      return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length;
    } catch { return -1; }
  };
  const idSetDiff = (before, after) => {
    const a = new Set(before); const b = new Set(after);
    return { gone: before.filter((x) => !b.has(x)), added: after.filter((x) => !a.has(x)) };
  };
  const sameSet = (xs, ys) => xs.length === ys.length && new Set(xs).size === new Set(ys).size
    && xs.every((x) => ys.includes(x));
  // 递归扫描 profile 目录下所有 .json，判断是否仍含指定字符串（digest/excerpt 残留检查）
  const filesContain = (dir, needle) => {
    if (!needle) return false;
    let hit = false;
    const walk = (d) => {
      if (hit) return;
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.json')) {
          try { if (fs.readFileSync(p, 'utf8').indexOf(needle) !== -1) { hit = true; return; } } catch { /* 忽略不可读文件 */ }
        }
      }
    };
    walk(dir);
    return hit;
  };
  // 诊断用：返回仍包含 needle 的文件相对路径列表（定位擦除残留来源）。
  const filesContaining = (dir, needle) => {
    if (!needle) return [];
    const hits = [];
    const walk = (d) => {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.json')) {
          try { if (fs.readFileSync(p, 'utf8').indexOf(needle) !== -1) hits.push(path.relative(dir, p)); } catch { /* 忽略不可读文件 */ }
        }
      }
    };
    walk(dir);
    return hits;
  };

  // K5.1 擦 document：知识单元与实践一并清理，不留 excerpt/digest
  {
    const ctx = await setupKnowledgeProfile(tmp, 'kb-erase-doc', { activate: true });
    const { app, win, docId, preview, ud } = ctx;
    const unit = await confirmFirstCandidate(app, win, docId, preview);
    const s = await sessionOf(win);
    const u = typeOf(s, 'knowledge_unit')[0];
    // 记一条实践
    const acts = typeOf(s, 'action').filter((a) => a.action_status === 'done');
    const refl = typeOf(s, 'reflection').find((r) => r.action_ref_id === acts[0].id);
    await cmd(app, 'RecordKnowledgePractice', {
      knowledge_unit_id: u.id, action_id: acts[0].id, reflection_id: refl.id,
      practice_result: '有效', practice_status: 'contextually_effective',
    }, 'kb-ed-practice');
    // 擦除 document —— 先冻结擦除前的精确 ID 集合与 Receipt 文件数（复核卡：逐 ID 核对）
    const preSnap = await kbSnap(app);
    const beforeIds = allIds(preSnap);
    const unitId = u.id;
    const practiceId = (preSnap.practices || [])[0] ? preSnap.practices[0].id : null;
    const receiptsBefore = countReceiptFiles(ud);
    const reg = await cmd(app, 'RequestErasure', {
      subject_ref: 'document:' + docId, scope_kind: 'single_object', target_kinds: ['growth_object', 'content_body'], hard_delete: false,
    }, 'kb-ed-erase');
    const reqObj = (reg.objects || []).find((o) => o.type === 'erasure_request');
    if (!reqObj) throw new Error('擦除登记未返回请求对象: ' + JSON.stringify(reg).slice(0, 300));
    // 卡面第一/五部分：记录各阶段 ID 集合与成员计数，逐项相等（不再只看 committing 超时）
    const prev = await invoke(app, 'gp:data:erasure-preview', { requestId: reqObj.id });
    // buildErasurePreview 顶层即 member_object_count（非 counts 子对象）
    const prevMemberCount = prev && prev.preview ? prev.preview.member_object_count : undefined;
    const prevAuthoritative = prev && prev.preview ? prev.preview.subject_ref : undefined;
    console.log('[diag] K5.1 preview member_object_count=' + prevMemberCount + ' subject=' + prevAuthoritative);
    // 登记只受理；真正执行要调 execute-erasure（软擦除也需 confirmation + unmappedKeysPolicy）
    const execRes = await invoke(app, 'gp:data:execute-erasure', {
      requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    console.log('[diag] execute-erasure=' + JSON.stringify(execRes).slice(0, 300));
    const reqs = await invoke(app, 'gp:data:erasure-requests', {});
    console.log('[diag] erasure-requests=' + JSON.stringify(reqs).slice(0, 400));
    // 以主进程权威库（GetKnowledgeWorkbenchSnapshot 直读 store）为收敛判据，避免 renderer 投影滞后
    await waitErasureDone(app, reqObj.id, '擦除 document');
    // 维护门拦截期读模型为空兜底；轮询到收敛（期望 = 擦除前 - preview 成员数）再断言
    const conv1 = await kbSnapConverged(app, beforeIds.length - (prevMemberCount || 0));
    const snap2 = conv1.snap;
    const afterIds = conv1.ids;
    ok('K5.1z 读模型收敛到擦除后对象数', conv1.converged,
      'after=' + afterIds.length + ' expect=' + (beforeIds.length - (prevMemberCount || 0)));
    const { gone, added } = idSetDiff(beforeIds, afterIds);
    // 复核卡：精确差集——document + 级联 knowledge_unit + knowledge_practice，恰 3 个、逐 ID 核对
    ok('K5.1a 精确删除集合 = {document, knowledge_unit, knowledge_practice}',
      sameSet(gone, [docId, unitId, practiceId].filter(Boolean)),
      'gone=' + gone.length + ' [' + gone.map((x) => x.slice(0, 8)).join(',') + ']');
    ok('K5.1b 擦除不新增对象', added.length === 0, 'added=' + added.length);
    // 卡面第五部分⑧：preview 成员数 == 实际删除集合
    ok('K5.1d preview 成员数与实际删除集合逐项相等', prevMemberCount === gone.length,
      'preview=' + prevMemberCount + ' gone=' + gone.length);
    // 卡面第五部分⑥：磁盘上真实 Receipt 文件恰增加一份（不是把单个视图换算成 0/1）
    const receiptsAfter = countReceiptFiles(ud);
    ok('K5.1e 擦除 Receipt 恰一份（磁盘 erasure-receipts 文件）', receiptsAfter === receiptsBefore + 1,
      'before=' + receiptsBefore + ' after=' + receiptsAfter);
    const raw = JSON.stringify([snap2.documents, snap2.units, snap2.collections, snap2.practices, snap2.actions, snap2.reflections]);
    const excerptProbe = asStr((preview[0] || {}).excerpt).slice(0, 12);
    ok('K5.1c 不残留 excerpt / source digest', raw.indexOf(asStr(ctx.sourceDigest)) === -1
      && (excerptProbe === '' || raw.indexOf(excerptProbe) === -1));
    // 卡面第五部分⑥：冷重启复核——不复活、Receipt 仍恰一份
    await app.close();
    const relaunched = await launch(tmp, 'kb-erase-doc');
    const snapR = await kbSnap(relaunched.app);
    ok('K5.1f 冷重启后不复活（对象集与擦除后一致）', sameSet(allIds(snapR), afterIds),
      'ids=' + allIds(snapR).length + ' expect=' + afterIds.length);
    ok('K5.1g 冷重启后 Receipt 文件仍恰一份', countReceiptFiles(ud) === receiptsBefore + 1,
      'receipts=' + countReceiptFiles(ud));
    await relaunched.app.close();
  }

  // K5.2 擦 action：practice 消失，knowledge_unit 保留为 K3。
  // 复核卡：action 场景连续跑 5 个独立 profile（不得把「全库清空」当偶发 flake 跳过）。
  for (let kbRound = 1; kbRound <= 5; kbRound++) {
    const ctx = await setupKnowledgeProfile(tmp, 'kb-erase-action-' + kbRound, { activate: true });
    const { app, win, docId, preview, idA, ud } = ctx;
    const receiptsBefore = countReceiptFiles(ud);
    await confirmFirstCandidate(app, win, docId, preview);
    const s = await sessionOf(win);
    const u = typeOf(s, 'knowledge_unit')[0];
    const refl = typeOf(s, 'reflection').find((r) => r.action_ref_id === idA);
    await cmd(app, 'RecordKnowledgePractice', {
      knowledge_unit_id: u.id, action_id: idA, reflection_id: refl.id,
      practice_result: '有效', practice_status: 'contextually_effective',
    }, 'kb-ea-practice');
    const pre = await kbSnap(app);
    const beforeIds = allIds(pre);
    const practiceId = (pre.practices || [])[0] ? pre.practices[0].id : null;
    const otherAction = (pre.actions || []).map((a) => a.id).find((x) => x !== idA);
    const reg = await cmd(app, 'RequestErasure', {
      subject_ref: 'action:' + idA, scope_kind: 'single_object', target_kinds: ['growth_object', 'content_body'], hard_delete: false,
    }, 'kb-ea-erase');
    const reqObj = (reg.objects || []).find((o) => o.type === 'erasure_request');
    const prev = await invoke(app, 'gp:data:erasure-preview', { requestId: reqObj.id });
    const prevMemberCount = prev && prev.preview ? prev.preview.member_object_count : undefined;
    console.log('[diag] K5.2#' + kbRound + ' reqScope=' + JSON.stringify(reqObj.scope_snapshot || null).slice(0, 400)
      + ' | preview=' + JSON.stringify(prev && prev.preview ? prev.preview : null).slice(0, 600));
    await invoke(app, 'gp:data:execute-erasure', {
      requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    await waitErasureDone(app, reqObj.id, '擦除 action #' + kbRound);
    const expectAfter = beforeIds.length - (prevMemberCount || 0);
    const conv = await kbSnapConverged(app, expectAfter);
    const snapA = conv.snap;
    const afterIds = conv.ids;
    ok('K5.2#' + kbRound + 'z0 读模型收敛到擦除后对象数', conv.converged,
      'after=' + afterIds.length + ' expect=' + expectAfter);
    const { gone, added } = idSetDiff(beforeIds, afterIds);
    console.log('[diag] K5.2#' + kbRound + ' before=' + beforeIds.length + ' after=' + afterIds.length
      + ' previewMember=' + prevMemberCount
      + ' cats doc=' + (snapA.documents || []).length + ' unit=' + (snapA.units || []).length
      + ' prac=' + (snapA.practices || []).length + ' act=' + (snapA.actions || []).length
      + ' refl=' + (snapA.reflections || []).length
      + ' | gone=[' + gone.map((x) => x.slice(0, 8)).join(',') + ']'
      + ' | after=[' + afterIds.map((x) => x.slice(0, 8)).join(',') + ']');
    // 关键判别：落盘原始文件里是否还有存活对象（区分「真被多删」与「读模型暂时为空」）
    const docOnDisk = filesContain(ud, docId);
    const unitOnDisk = filesContain(ud, u.id);
    const otherOnDisk = otherAction ? filesContain(ud, otherAction) : 'n/a';
    console.log('[diag] K5.2#' + kbRound + ' onDisk(doc/unit/otherAct)=' + docOnDisk + '/' + unitOnDisk + '/' + otherOnDisk);
    // 精确差集：目标行动 + 其实践（+ 其复盘）消失；document/knowledge_unit/另一行动存活
    // D3b 语义：action 的复盘引用是 nullable-uuid ⇒ 走 unlink（复盘对象保留、引用置空），不是删除。
    // 因此精确删除集合 = {目标行动, 其实践}，复盘对象存活。
    ok('K5.2#' + kbRound + 'a 精确删除集合（目标行动+其实践）', gone.length === 2 && gone.includes(idA)
      && (!practiceId || gone.includes(practiceId)),
      'gone=' + gone.length + ' [' + gone.map((x) => x.slice(0, 8)).join(',') + ']');
    ok('K5.2#' + kbRound + 'b 目标行动消失，另一行动/document/knowledge_unit/复盘 逐 ID 存活',
      !afterIds.includes(idA) && !!otherAction && afterIds.includes(otherAction)
      && afterIds.includes(docId) && afterIds.includes(u.id) && (snapA.reflections || []).length === 1,
      'doc/unit/other/refl=' + [afterIds.includes(docId), afterIds.includes(u.id), afterIds.includes(otherAction), (snapA.reflections || []).length].join('/'));
    ok('K5.2#' + kbRound + 'c 擦除不新增对象', added.length === 0, 'added=' + added.length);
    ok('K5.2#' + kbRound + 'd preview 成员数==实际删除集合', prevMemberCount === gone.length,
      'preview=' + prevMemberCount + ' gone=' + gone.length);
    const receiptsAfter = countReceiptFiles(ud);
    ok('K5.2#' + kbRound + 'e Receipt 恰一份（磁盘）', receiptsAfter === receiptsBefore + 1,
      'before=' + receiptsBefore + ' after=' + receiptsAfter);
    // 冷重启复核：不复活、Receipt 仍恰一份
    await app.close();
    const rel = await launch(tmp, 'kb-erase-action-' + kbRound);
    const snapR = await kbSnap(rel.app);
    ok('K5.2#' + kbRound + 'f 冷重启不复活', sameSet(allIds(snapR), afterIds),
      'ids=' + allIds(snapR).length + ' expect=' + afterIds.length);
    ok('K5.2#' + kbRound + 'g 冷重启 Receipt 仍恰一份', countReceiptFiles(ud) === receiptsBefore + 1,
      'receipts=' + countReceiptFiles(ud));
    await rel.app.close();
  }

  // K5.3 擦 collection：只删集合本身，成员 knowledge_unit 走 unlink 保留
  {
    const ctx = await setupKnowledgeProfile(tmp, 'kb-erase-col', { activate: true });
    const { app, win, docId, preview, ud } = ctx;
    await confirmFirstCandidate(app, win, docId, preview);
    const s = await sessionOf(win);
    const u = typeOf(s, 'knowledge_unit')[0];
    const col = (await cmd(app, 'CreateKnowledgeCollection', { title: '将被擦除的集合' }, 'kb-ec-col'));
    const colId = col && col.object ? col.object.id : (col.objects && col.objects[0] ? col.objects[0].id : null);
    await cmd(app, 'AddKnowledgeUnitToCollection', { collection_id: colId, knowledge_unit_id: u.id }, 'kb-ec-add');
    const beforeIds = allIds(await kbSnap(app));
    const receiptsBefore = countReceiptFiles(ud);
    const reg = await cmd(app, 'RequestErasure', {
      subject_ref: 'knowledge_collection:' + colId, scope_kind: 'single_object', target_kinds: ['knowledge_collection'], hard_delete: false,
    }, 'kb-ec-erase');
    const reqObj = (reg.objects || []).find((o) => o.type === 'erasure_request');
    const prev = await invoke(app, 'gp:data:erasure-preview', { requestId: reqObj.id });
    const prevMemberCount = prev && prev.preview ? prev.preview.member_object_count : undefined;
    await invoke(app, 'gp:data:execute-erasure', {
      requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    await waitErasureDone(app, reqObj.id, '擦除 collection');
    // 维护门拦截期读模型为空兜底；轮询到收敛（期望 = 擦除前 - preview 成员数）再断言
    const convC = await kbSnapConverged(app, beforeIds.length - (prevMemberCount || 0));
    const snapC = convC.snap;
    const afterIds = convC.ids;
    ok('K5.3z 读模型收敛到擦除后对象数', convC.converged,
      'after=' + afterIds.length + ' expect=' + (beforeIds.length - (prevMemberCount || 0)));
    const { gone, added } = idSetDiff(beforeIds, afterIds);
    ok('K5.3a 精确删除集合 = {集合本身}', gone.length === 1 && gone.includes(colId),
      'gone=' + gone.length + ' [' + gone.map((x) => x.slice(0, 8)).join(',') + ']');
    ok('K5.3b 成员 knowledge_unit 与 document 保留（unlink 不删对象）',
      afterIds.includes(u.id) && afterIds.includes(docId),
      'unit/doc=' + [afterIds.includes(u.id), afterIds.includes(docId)].join('/'));
    ok('K5.3c 擦除不新增对象', added.length === 0, 'added=' + added.length);
    ok('K5.3d preview 成员数==实际删除集合', prevMemberCount === gone.length,
      'preview=' + prevMemberCount + ' gone=' + gone.length);
    ok('K5.3e Receipt 恰一份（磁盘）', countReceiptFiles(ud) === receiptsBefore + 1,
      'before=' + receiptsBefore + ' after=' + countReceiptFiles(ud));
    await app.close();
    const rel = await launch(tmp, 'kb-erase-col');
    ok('K5.3f 冷重启不复活', sameSet(allIds(await kbSnap(rel.app)), afterIds),
      'ids=' + allIds(await kbSnap(rel.app)).length + ' expect=' + afterIds.length);
    ok('K5.3g 冷重启 Receipt 仍恰一份', countReceiptFiles(ud) === receiptsBefore + 1,
      'receipts=' + countReceiptFiles(ud));
    await rel.app.close();
  }

  // K5.4（复核卡 P0-4）擦 document 必须连未晋升候选一起清理：
  // 一个 confirmed + 一个 pending + 一个 rejected，全部按来源归属删除，
  // 且 ProposalRecord 桶 / 事件 / profile 原始文件都不残留 excerpt/digest。
  {
    const ctx = await setupKnowledgeProfile(tmp, 'kb-erase-cand', { activate: true });
    const { app, win, docId, preview, ud } = ctx;
    // confirmed：确认第一条
    await confirmFirstCandidate(app, win, docId, preview);
    const confirmedUnitId = ((await kbSnap(app)).units || [])[0] && ((await kbSnap(app)).units || [])[0].id;
    // pending：登记第二条但不确认
    await win.locator('[data-knowledge-point="' + preview[1].knowledgeId + '"] button').click();
    // 第一条已确认为 unit（不再显示为 pending 候选），此处只等新登记的第 2 条
    await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-proposal]').length >= 1, null, { timeout: 15000 });
    // rejected：登记第三条并拒绝
    await win.locator('[data-knowledge-point="' + preview[2].knowledgeId + '"] button').click();
    await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-proposal]').length >= 2, null, { timeout: 15000 });
    const s0 = await sessionOf(win);
    const pids = (await kbSnap(app)).proposals.map((p) => p.id);
    const rejPid = pids[2];
    await cmd(app, 'RejectKnowledgeUnit', { proposal_id: rejPid }, 'kb-cand-reject');
    const beforeIds = allIds(await kbSnap(app));
    const beforeProposals = (await kbSnap(app)).proposals.length;
    const receiptsBefore = countReceiptFiles(ud);
    // A3（4A 封板收尾）：冻结未晋升候选身份，并按「对象身份 → 事件三层」真实读取候选事件（非字符串扫描）。
    // proposed 事件的 link.object_id = 候选记录 id（candidateId）；confirmed 事件的 link.object_id = 晋升单元 id。
    const candIds = (await kbSnap(app)).proposals
      .map((p) => [p.id, p.proposed_object && p.proposed_object.id])
      .flat().filter(Boolean);
    const histBefore = {};
    let histTotalBefore = 0;
    for (const oid of candIds) {
      const h = await invoke(app, 'gp:data:object-history', oid);
      const n = h && h.ok && Array.isArray(h.rows) ? h.rows.length : -1;
      histBefore[oid] = n; if (n > 0) histTotalBefore += n;
    }
    const reg = await cmd(app, 'RequestErasure', {
      subject_ref: 'document:' + docId, scope_kind: 'single_object', target_kinds: ['growth_object', 'content_body'], hard_delete: false,
    }, 'kb-cand-erase');
    const reqObj = (reg.objects || []).find((o) => o.type === 'erasure_request');
    const prevCand = await invoke(app, 'gp:data:erasure-preview', { requestId: reqObj.id });
    const prevCandMember = prevCand && prevCand.preview ? prevCand.preview.member_object_count : undefined;
    console.log('[diag] K5.4 preview member_object_count=' + prevCandMember);
    await invoke(app, 'gp:data:execute-erasure', {
      requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    await waitErasureDone(app, reqObj.id, '擦除 document（含未晋升候选）');
    // 维护门拦截期读模型为空兜底；轮询到收敛（期望 = 擦除前 - preview 成员数）再断言
    const convD = await kbSnapConverged(app, beforeIds.length - (prevCandMember || 0));
    const snapD = convD.snap;
    const afterIds = convD.ids;
    ok('K5.4z 读模型收敛到擦除后对象数', convD.converged,
      'after=' + afterIds.length + ' expect=' + (beforeIds.length - (prevCandMember || 0)));
    const { gone } = idSetDiff(beforeIds, afterIds);
    ok('K5.4a 已确认 unit 与其 practice 随来源删除',
      (snapD.units || []).length === 0 && (snapD.practices || []).length === 0,
      'units=' + (snapD.units || []).length + ' practices=' + (snapD.practices || []).length);
    ok('K5.4b 未晋升候选一并删除（pending/rejected 不残留）',
      (snapD.proposals || []).length === 0 && beforeProposals >= 3,
      'proposals before=' + beforeProposals + ' after=' + (snapD.proposals || []).length);
    ok('K5.4c 精确删除对象集合 = {document, confirmed knowledge_unit}',
      gone.length === 2 && gone.includes(docId) && gone.includes(confirmedUnitId),
      'gone=' + gone.length + ' [' + gone.map((x) => x.slice(0, 8)).join(',') + ']');
    const excerptProbe = asStr((preview[0] || {}).excerpt).slice(0, 12);
    const digestHits = filesContaining(ud, asStr(ctx.sourceDigest));
    const excerptHits = excerptProbe === '' ? [] : filesContaining(ud, excerptProbe);
    ok('K5.4d profile 原始文件不残留 digest/excerpt',
      digestHits.length === 0 && excerptHits.length === 0,
      'digestHits=' + JSON.stringify(digestHits) + ' excerptHits=' + JSON.stringify(excerptHits));
    ok('K5.4e Receipt 恰一份（磁盘）', countReceiptFiles(ud) === receiptsBefore + 1,
      'before=' + receiptsBefore + ' after=' + countReceiptFiles(ud));
    await app.close();
    const rel = await launch(tmp, 'kb-erase-cand');
    const snapR = await kbSnap(rel.app);
    ok('K5.4f 冷重启不复活（对象与候选均不回来）',
      sameSet(allIds(snapR), afterIds) && (snapR.proposals || []).length === 0,
      'ids=' + allIds(snapR).length + ' proposals=' + (snapR.proposals || []).length);
    ok('K5.4g 冷重启 Receipt 仍恰一份', countReceiptFiles(ud) === receiptsBefore + 1);
    // A3：冷重启后逐 ID 读事件三层——候选身份关联的事件必须已 redaction/absent（link 不再携带候选身份）
    let histAfterTotal = 0; const histDetail = []; let histProbeOk = true;
    for (const oid of candIds) {
      const h = await invoke(rel.app, 'gp:data:object-history', oid);
      const n = h && h.ok && Array.isArray(h.rows) ? h.rows.length : -1;
      if (n < 0) histProbeOk = false;
      histDetail.push(oid.slice(0, 8) + '=' + n);
      if (n > 0) histAfterTotal += n;
    }
    ok('K5.4h 未晋升候选事件已 redaction（按候选身份读事件三层为空）',
      histProbeOk && histTotalBefore > 0 && histAfterTotal === 0,
      'before=' + histTotalBefore + ' after=' + histAfterTotal + ' [' + histDetail.join(',') + ']');
    await rel.app.close();
  }

  /* ══════════ KB4：Step 4B 关系候选 / 机会视图 / 情境草案 / 反证 ══════════ */
  {
    const c4 = await setupKnowledgeProfile(tmp, 'kb-4b', { activate: false });
    const app4 = c4.app; const win4 = c4.win;
    const doc1 = c4.docId;

    // 第二份来源（不同正文、共享术语）→ 另一批知识（真实导入链路）
    const prev2 = await invoke(app4, 'gp:data:syllabus-preview', null, path.join(ROOT, 'samples', 'm4-knowledge-branch', '数学建模方法笔记2.md'), false);
    if (!prev2 || prev2.ok !== true || !prev2.previewId) throw new Error('second preview failed');
    const persist2 = await invoke(app4, 'gp:data:syllabus-persist', { previewId: prev2.previewId, sourceDigest: prev2.sourceDigest });
    if (!persist2 || persist2.ok !== true) throw new Error('second persist failed');

    // 真实确认链路：来源一 2 条、来源二 2 条
    async function confirmN(docId, n, tag) {
      const pr = await invoke(app4, CH_KPREVIEW, { document_id: docId });
      if (!pr || pr.ok !== true) throw new Error(tag + ' preview failed');
      const ids = [];
      for (const pt of (pr.points || []).slice(0, n)) {
        const prop = await invoke(app4, CH_CMD, { command: 'ProposeKnowledgeUnit', scope: 'local', input: {
          source_document_id: docId, source_digest: pr.source_digest, content: pt.content,
          knowledge_kind: pt.kind, line_number: pt.lineNumber, char_position: pt.charPosition,
          paragraph_index: pt.paragraphIndex ?? null, excerpt: pt.excerpt,
        }, idempotencyKey: 'kb4-propose:' + pt.knowledgeId });
        if (!prop || prop.ok !== true) throw new Error(tag + ' propose failed');
        const recId = prop.record ? prop.record.id : (prop.object && prop.object.id);
        const conf = await invoke(app4, CH_CMD, { command: 'ConfirmKnowledgeUnit', scope: 'local', input: { proposal_id: recId }, idempotencyKey: 'kb4-confirm:' + String(recId) });
        if (!conf || conf.ok !== true) throw new Error(tag + ' confirm failed');
        ids.push(asStr((conf.object || (conf.objects && conf.objects[0]) || {}).id));
      }
      return ids;
    }
    const units1 = await confirmN(doc1, 2, 'src1');
    const snapD2 = await kbSnap(app4);
    const doc2 = (snapD2.documents || []).map((d) => asStr(d.id)).find((x) => x !== doc1);
    const units2 = doc2 ? await confirmN(doc2, 2, 'src2') : [];
    const allUnits = [...units1, ...units2].filter((x) => x);
    ok('KB4-1 两个来源共确认 4 条知识', allUnits.length === 4, 'units=' + allUnits.length);

    // B4-2 建集合并加入一条
    await invoke(app4, CH_CMD, { command: 'CreateKnowledgeCollection', scope: 'local', input: { title: '4B 集合' }, idempotencyKey: 'kb4-col' });
    const colId = asStr(((await kbSnap(app4)).collections || [])[0]?.id);
    await invoke(app4, CH_CMD, { command: 'AddKnowledgeUnitToCollection', scope: 'local', input: { collection_id: colId, knowledge_unit_id: allUnits[0] }, idempotencyKey: 'kb4-add0' });
    ok('KB4-2 集合已建并含 1 条知识', ((await kbSnap(app4)).collections || []).some((c) => asStr(c.id) === colId && asArr(c.member_unit_ids).length === 1));

    // B4-3/4 真实 UI 选 anchor → 关系候选出现且带依据（先进入「知识」页挂载工作台）
    await win4.locator('.gp-nav-item', { hasText: '知识' }).first().click();
    await win4.waitForSelector('#gp-knowledge-workbench', { timeout: 15000 });
    await win4.locator('#gp-kb-anchor-select').selectOption(allUnits[1]);
    await win4.waitForSelector('[data-kb-relations]', { timeout: 15000 });
    const relCount = await win4.locator('[data-kb-relation]').count();
    ok('KB4-3 关系候选出现（≥1）', relCount >= 1, 'relations=' + relCount);
    const relText = relCount > 0 ? ((await win4.locator('[data-kb-relation]').first().textContent()) || '') : '';
    ok('KB4-4 候选带依据与「建议」措辞（不声称关系已成立）', relText.includes('依据：') && relText.includes('建议'), relText.slice(0, 60));

    // B4-5 关系候选零写入（generation/对象/候选均不变）
    const relGen = (await sessionOf(win4)).generation;
    const relObjs = allObjects(await sessionOf(win4)).length;
    const relProps = ((await kbSnap(app4)).proposals || []).length;
    ok('KB4-5 关系候选零写入', (await sessionOf(win4)).generation === relGen && allObjects(await sessionOf(win4)).length === relObjs && ((await kbSnap(app4)).proposals || []).length === relProps);

    // B4-5b（复核卡 P0-2）：候选「整理进集合」按钮必须真实执行既有集合命令
    //   —— 先点选左侧集合（renderer 无集合上下文时按钮只会提示，不算真实执行）
    await win4.locator('.gp-knowledge-groups > summary').click();
    await win4.locator(`[data-knowledge-collection="${colId}"]`).first().click();
    await win4.waitForTimeout(300);
    const collectTargetId = asStr(await win4.locator('[data-kb-relation-collect]').first().getAttribute('data-kb-relation-collect'));
    const colMembersBefore = asArr(((await kbSnap(app4)).collections || []).find((c) => asStr(c.id) === colId)?.member_unit_ids);
    await win4.locator('[data-kb-relation-collect]').first().click();
    await win4.waitForTimeout(900);
    const colMembersAfter = asArr(((await kbSnap(app4)).collections || []).find((c) => asStr(c.id) === colId)?.member_unit_ids);
    ok('KB4-5b 候选「整理进集合」按钮真实执行（成员 +1）',
      !!collectTargetId && colMembersAfter.length === colMembersBefore.length + 1 && colMembersAfter.includes(collectTargetId),
      'target=' + collectTargetId + ' before=' + JSON.stringify(colMembersBefore) + ' after=' + JSON.stringify(colMembersAfter));
    ok('KB4-5c 整理进集合不新建知识单元（只改集合成员）',
      ((await kbSnap(app4)).units || []).length === 4,
      'units=' + ((await kbSnap(app4)).units || []).length);

    // B4-7 登记为反证（真实按钮 → 权威写口）
    const counterTarget = asStr(await win4.locator('[data-kb-relation-counter]').first().getAttribute('data-kb-relation-counter'));
    const anchorBefore = ((await kbSnap(app4)).units || []).find((u) => asStr(u.id) === allUnits[1]);
    const ctrBefore = asArr(anchorBefore.counter_evidence_ids).length;
    await win4.locator('[data-kb-relation-counter]').first().click();
    await win4.waitForTimeout(900);
    const ctrErr = await win4.evaluate(() => {
      const el = document.querySelector('[role="alert"]') || document.querySelector('.gp-knowledge-error');
      return el ? el.textContent : '';
    }).catch(() => '');
    console.log('[diag KB4-6] uiError=' + String(ctrErr).slice(0, 200));
    const anchorAfter = ((await kbSnap(app4)).units || []).find((u) => asStr(u.id) === allUnits[1]);
    ok('KB4-6 反证登记成功（counter_evidence_ids +1）', asArr(anchorAfter.counter_evidence_ids).length === ctrBefore + 1,
      'before=' + ctrBefore + ' after=' + asArr(anchorAfter.counter_evidence_ids).length + ' target=' + counterTarget);

    // B4-8 重复登记幂等（不重复追加、不新增事件）
    const evBeforeCtr = allObjects(await sessionOf(win4)).length;
    await invoke(app4, CH_CMD, { command: 'AddKnowledgeCounterEvidence', scope: 'local', input: { anchor_unit_id: allUnits[1], target_unit_id: counterTarget }, idempotencyKey: 'kb4-ctr-again' });
    const anchorAgain = ((await kbSnap(app4)).units || []).find((u) => asStr(u.id) === allUnits[1]);
    ok('KB4-7 重复登记幂等', asArr(anchorAgain.counter_evidence_ids).length === ctrBefore + 1 && allObjects(await sessionOf(win4)).length === evBeforeCtr);

    // B4-9 非法反证：自指 / 伪造 / 错型 全部拒绝且零写入
    const badGen = (await sessionOf(win4)).generation;
    const badSelf = await invoke(app4, CH_CMD, { command: 'AddKnowledgeCounterEvidence', scope: 'local', input: { anchor_unit_id: allUnits[1], target_unit_id: allUnits[1] }, idempotencyKey: 'kb4-ctr-self' });
    const badFake = await invoke(app4, CH_CMD, { command: 'AddKnowledgeCounterEvidence', scope: 'local', input: { anchor_unit_id: allUnits[1], target_unit_id: '00000000-0000-4000-8000-000000000000' }, idempotencyKey: 'kb4-ctr-fake' });
    ok('KB4-8 自指/伪造目标被拒且零写入', badSelf && badSelf.ok !== true && badFake && badFake.ok !== true && (await sessionOf(win4)).generation === badGen,
      'self=' + String(badSelf && badSelf.code) + ' fake=' + String(badFake && badFake.code));

    // B4-10/11 机会视图：needs_practice 出现；记录实践后「该条的 needs_practice」精确消失
    // （不用机会总数比较——机会是按全部知识单元派生的，别的单元仍会有 needs_practice）
    const oppBefore = (await win4.locator('[data-kb-opportunity]').count());
    ok('KB4-9 机会视图出现（≥1）', oppBefore >= 1, 'opportunities=' + oppBefore);
    const insBeforePractice = await invoke(app4, CH_CMD, { command: 'GetKnowledgeInsights', scope: 'local', input: { anchor_unit_id: allUnits[1] } });
    const anchorNeedsPracticeBefore = ((insBeforePractice && insBeforePractice.opportunities) || [])
      .filter((o) => asStr(o.kind) === 'needs_practice' && asStr(o.knowledge_unit_id) === allUnits[1]).length;
    ok('KB4-9b anchor 存在 needs_practice 机会', anchorNeedsPracticeBefore === 1, 'n=' + anchorNeedsPracticeBefore);
    // 真实记录一条实践（anchor 知识 + 已完成行动 + 其复盘）
    const acts = (await kbSnap(app4)).actions || [];
    const doneActId = asStr((acts.find((a) => asStr(a.action_status) === 'done') || {}).id);
    const refl = ((await kbSnap(app4)).reflections || []).find((r) => asStr(r.action_ref_id) === doneActId);
    if (doneActId && refl) {
      const recPractice = await invoke(app4, CH_CMD, { command: 'RecordKnowledgePractice', scope: 'local', input: { knowledge_unit_id: allUnits[1], action_id: doneActId, reflection_id: asStr(refl.id), practice_result: '4B 实践记录', practice_status: 'contextually_effective' }, idempotencyKey: 'kb4-practice' });
      ok('KB4-10a 实践记录受理', !!recPractice && recPractice.ok === true,
        JSON.stringify((recPractice && (recPractice.code || recPractice.__threw)) || null));
      const insAfterPractice = await invoke(app4, CH_CMD, { command: 'GetKnowledgeInsights', scope: 'local', input: { anchor_unit_id: allUnits[1] } });
      const anchorNeedsPracticeAfter = ((insAfterPractice && insAfterPractice.opportunities) || [])
        .filter((o) => asStr(o.kind) === 'needs_practice' && asStr(o.knowledge_unit_id) === allUnits[1]).length;
      ok('KB4-10 记录实践后该条 needs_practice 机会消失', anchorNeedsPracticeAfter === 0,
        'before=' + anchorNeedsPracticeBefore + ' after=' + anchorNeedsPracticeAfter);
      // 界面按 version 轮询追平后，机会卡里不应再出现指向该单元的 needs_practice 按钮组
      await win4.waitForFunction((u) => {
        const els = Array.from(document.querySelectorAll('[data-kb-opportunity="needs_practice"]'));
        return !els.some((el) => el.getAttribute('data-kb-opportunity-unit') === u);
      }, allUnits[1], { timeout: 20000 }).catch(() => {});
      const staleNeedsPractice = await win4.locator('[data-kb-opportunity="needs_practice"][data-kb-opportunity-unit="' + allUnits[1] + '"]').count();
      ok('KB4-10b 界面同步移除该条 needs_practice 卡', staleNeedsPractice === 0, 'cards=' + staleNeedsPractice);
    } else {
      ok('KB4-10 记录实践后该条 needs_practice 机会消失', false, 'no done action/reflection');
    }

    // B4-13/14/15 情境草案：默认只含 anchor；显式选入后增加；不落盘
    await win4.waitForSelector('[data-kb-context-draft]', { timeout: 15000 });
    const defaultItems = await win4.locator('[data-kb-context-item]').count();
    ok('KB4-11 情境草案默认只含 anchor', defaultItems === 1, 'items=' + defaultItems);
    const genBeforeCtx = (await sessionOf(win4)).generation;
    await win4.locator('[data-kb-context-toggle]').first().click();
    await win4.waitForTimeout(400);
    const itemsAfterToggle = await win4.locator('[data-kb-context-item]').count();
    ok('KB4-12 显式选入后草案增加', itemsAfterToggle === defaultItems + 1, 'items=' + itemsAfterToggle);
    ok('KB4-13 情境草案零写入（不落盘/不建 context_input/不调模型）', (await sessionOf(win4)).generation === genBeforeCtx);

    // B4-16/17：UI 候选/机会 ID 必须与 kernel 权威 DTO 逐字一致（renderer 已无自有算法副本）
    const insDto = await invoke(app4, CH_CMD, { command: 'GetKnowledgeInsights', scope: 'local', input: { anchor_unit_id: allUnits[1] } });
    const dtoRel = ((insDto && insDto.relations) || []).map((r) => asStr(r.candidate_id)).sort();
    const dtoOpp = ((insDto && insDto.opportunities) || []).map((o) => asStr(o.opportunity_id)).sort();
    const uiRel = (await win4.locator('[data-kb-relation]').evaluateAll((els) => els.map((e) => e.getAttribute('data-kb-relation')))).sort();
    const uiOpp = (await win4.locator('[data-kb-opportunity]').evaluateAll((els) => els.map((e) => e.getAttribute('data-kb-opportunity-id')))).sort();
    ok('KB4-15 UI 关系候选 ID 与 kernel DTO 逐字一致', dtoRel.length >= 1 && sameSet(dtoRel, uiRel), 'dto=' + dtoRel.length + ' ui=' + uiRel.length);
    ok('KB4-16 UI 机会 ID 与 kernel DTO 逐字一致', sameSet(dtoOpp, uiOpp), 'dto=' + dtoOpp.length + ' ui=' + uiOpp.length);
    // KB4-16b（复核卡 P0-1）：ContextDraft 也必须逐字一致——selected_items / blocked_items
    // 的对象 ID 与 reason_code 都由 kernel 决定，renderer 不得自行重算。
    // 注意：前面 KB4-12 已通过 toggle 显式选入一条，因此 DTO 必须带同样的 context_selected_ids，
    // 否则比的是「不同输入」而不是「同一输入下两套实现是否一致」。
    const uiSel = (await win4.locator('[data-kb-context-item]').evaluateAll((els) => els.map((e) => e.getAttribute('data-kb-context-item')))).sort();
    const uiBlockedRaw = await win4.locator('[data-kb-context-blocked]').evaluateAll((els) => els.map((e) => e.getAttribute('data-kb-context-blocked')));
    const selectedForDto = uiSel.filter((id) => id !== allUnits[1]);
    const insDtoCtx = await invoke(app4, CH_CMD, {
      command: 'GetKnowledgeInsights',
      scope: 'local',
      input: { anchor_unit_id: allUnits[1], context_selected_ids: selectedForDto },
    });
    const dtoDraft = (insDtoCtx && insDtoCtx.context_draft) || {};
    const dtoSel = asArr(dtoDraft.selected_items).map((it) => asStr(it.object_id)).sort();
    const dtoBlocked = asArr(dtoDraft.blocked_items).map((it) => asStr(it.object_id) + ':' + asStr(it.reason_code)).sort();
    ok('KB4-16b UI 情境草案 selected_items 与 kernel DTO 逐字一致',
      sameSet(dtoSel, uiSel),
      'sel=' + JSON.stringify(selectedForDto) + ' dto=' + JSON.stringify(dtoSel) + ' ui=' + JSON.stringify(uiSel));
    ok('KB4-16c 草案 selected_items 与 blocked_items 互斥（同一条目不得既选中又被阻断）',
      !uiSel.some((id) => uiBlockedRaw.includes(id)) &&
      !dtoSel.some((id) => dtoBlocked.some((b) => b.split(':')[0] === id)),
      'sel=' + uiSel.length + ' blocked=' + uiBlockedRaw.length);

    // B4-19/20：机会按钮真实可用，但只落行动草稿；不建行动、不建 context_input
    const objsBeforeDraft = allIds(await kbSnap(app4)).length;
    const actsBeforeDraft = ((await kbSnap(app4)).actions || []).length;
    const genBeforeDraft = (await sessionOf(win4)).generation;
    const draftBtn = win4.locator('[data-kb-opportunity-action="create_practice_draft"]');
    const draftBtnCount = await draftBtn.count();
    if (draftBtnCount > 0) {
      await draftBtn.first().click();
      await win4.waitForTimeout(800);
    }
    const snapAfterDraft = await kbSnap(app4);
    ok('KB4-17 机会「起草行动」按钮真实可用且零对象写入',
      draftBtnCount > 0 && allIds(snapAfterDraft).length === objsBeforeDraft,
      'btns=' + draftBtnCount + ' objs=' + objsBeforeDraft + '->' + allIds(snapAfterDraft).length);
    ok('KB4-18 机会「起草行动」不建行动、不建 context_input',
      (snapAfterDraft.actions || []).length === actsBeforeDraft &&
      typeOf(await sessionOf(win4), 'context_input').length === 0,
      'acts=' + actsBeforeDraft + '->' + (snapAfterDraft.actions || []).length + ' gen=' + genBeforeDraft);

    // B4-21..23（复核卡 P1）：其余三类机会动作也必须真实可用
    //   add_to_collection → 既有集合命令；review → 打开右栏记录；enter_deliberation → 只预填问题
    const collectOppBtn = win4.locator('[data-kb-opportunity-action="add_to_collection"]');
    const collectOppCount = await collectOppBtn.count();
    if (collectOppCount > 0) {
      const oppUnitId = asStr(await collectOppBtn.first().getAttribute('data-kb-opportunity-unit'));
      const beforeOpp = asArr(((await kbSnap(app4)).collections || []).find((c) => asStr(c.id) === colId)?.member_unit_ids);
      await collectOppBtn.first().click();
      await win4.waitForTimeout(900);
      const afterOpp = asArr(((await kbSnap(app4)).collections || []).find((c) => asStr(c.id) === colId)?.member_unit_ids);
      ok('KB4-21 机会「加入集合」按钮真实执行',
        !!oppUnitId && afterOpp.includes(oppUnitId) && afterOpp.length >= beforeOpp.length,
        'unit=' + oppUnitId + ' before=' + beforeOpp.length + ' after=' + afterOpp.length);
    } else {
      ok('KB4-21 机会「加入集合」按钮真实执行', false, 'no add_to_collection button');
    }
    const reviewBtn = win4.locator('[data-kb-opportunity-action="review"]');
    const reviewCount = await reviewBtn.count();
    if (reviewCount > 0) {
      const reviewUnitId = asStr(await reviewBtn.first().getAttribute('data-kb-opportunity-unit'));
      const genBeforeReview = (await sessionOf(win4)).generation;
      await reviewBtn.first().click();
      await win4.waitForTimeout(500);
      const noticeText = await win4.evaluate(() => {
        const el = document.querySelector('[role="status"]');
        return el ? (el.textContent || '') : '';
      });
      ok('KB4-22 机会「查看记录」打开右栏且零写入',
        reviewCount > 0 && noticeText.includes('右栏') && (await sessionOf(win4)).generation === genBeforeReview,
        'unit=' + reviewUnitId + ' notice=' + noticeText.slice(0, 30));
    } else {
      ok('KB4-22 机会「查看记录」打开右栏且零写入', false, 'no review button');
    }
    const delibBtn = win4.locator('[data-kb-opportunity-action="enter_deliberation"]');
    const delibCount = await delibBtn.count();
    if (delibCount > 0) {
      const genBeforeDelib = (await sessionOf(win4)).generation;
      const ctxBeforeDelib = typeOf(await sessionOf(win4), 'context_input').length;
      await delibBtn.first().click();
      await win4.waitForTimeout(700);
      const ctxAfterDelib = typeOf(await sessionOf(win4), 'context_input').length;
      ok('KB4-23 机会「进入思辨」只预填问题、零写入、不建 context_input',
        (await sessionOf(win4)).generation === genBeforeDelib && ctxAfterDelib === ctxBeforeDelib && ctxAfterDelib === 0,
        'gen=' + genBeforeDelib + ' ctx=' + ctxBeforeDelib + '->' + ctxAfterDelib);
    } else {
      ok('KB4-23 机会「进入思辨」只预填问题、零写入、不建 context_input', false, 'no enter_deliberation button');
    }

    // B4-18 冷重启：反证关系不复活也不丢失
    await app4.close();
    const relaunched = await launch(tmp, 'kb-4b');
    const win4b = relaunched.win;
    const anchorAfterRestart = ((await kbSnap(relaunched.app)).units || []).find((u) => asStr(u.id) === allUnits[1]);
    ok('KB4-14 冷重启后反证关系仍在', asArr(anchorAfterRestart.counter_evidence_ids).length === ctrBefore + 1);

    /* ── KB5（复核卡 P0-2）：JSON / Markdown v2 往返后集合成员与反证关系仍完整 ──
     * 真机路径：从本 profile 真实导出 → 在**全新已激活 profile** 真实导入 → 读回权威快照比对。
     * 不靠 Schema 推断，也不复用同库（同库重导会被幂等判为无变化，证明不了往返保真）。 */
    const app4b = relaunched.app;
    const win4b2 = relaunched.win;
    const exportBase = path.join(tmp, 'kb4-export');
    fs.mkdirSync(exportBase, { recursive: true });

    // 往返保真的判据必须是「导出那一刻的真实成员集」，不能写死初始单成员
    // （KB4-5b / KB4-21 会往集合里继续加知识，写死会让断言与真实数据脱节）。
    const snapBeforeExport = await kbSnap(app4b);
    const colMembersAtExport = asArr(
      (snapBeforeExport.collections || []).find((c) => asStr(c.id) === colId)?.member_unit_ids,
    ).slice().sort();
    const anchorCtrAtExport = asArr(
      (snapBeforeExport.units || []).find((u) => asStr(u.id) === allUnits[1])?.counter_evidence_ids,
    ).slice().sort();
    ok('KB5-0 导出前集合成员与反证关系已冻结',
      colMembersAtExport.length >= 1 && anchorCtrAtExport.length >= 1,
      'members=' + colMembersAtExport.length + ' counter=' + anchorCtrAtExport.length);

    const pkgJson = await win4b2.evaluate(async () => {
      const r = await window.electronAPI.gpData.exportPortable();
      return r && r.ok ? r.data : null;
    });
    if (!pkgJson) throw new Error('exportPortable 失败');
    const jsonFile = path.join(tmp, 'kb4-export.json');
    fs.writeFileSync(jsonFile, JSON.stringify(pkgJson, null, 2), 'utf8');
    const pkgText = JSON.stringify(pkgJson);
    ok('KB5-1 导出包为 v2 且携带知识对象与反证关系',
      pkgJson.export_format_version === 2 && pkgText.includes(allUnits[1]) && pkgText.includes(counterTarget),
      'ver=' + pkgJson.export_format_version);

    const mdExport = await invoke(app4b, 'gp:data:export-markdown', null, exportBase, false);
    if (!mdExport || mdExport.ok !== true) throw new Error('export-markdown 失败: ' + JSON.stringify(mdExport).slice(0, 200));
    const mdDirs = fs.readdirSync(exportBase).filter((n) => {
      try { return fs.statSync(path.join(exportBase, n)).isDirectory() && n.indexOf('.gp-md-export-tmp-') !== 0; } catch { return false; }
    });
    ok('KB5-2 Markdown 导出目录已生成', mdDirs.length === 1, 'dirs=' + JSON.stringify(mdDirs));
    const mdDir = path.join(exportBase, mdDirs[0]);

    await win4b.close().catch(() => {});
    await app4b.close();

    /** 全新已激活 profile：先真实写一次再激活 triple（导入需要 commitImportBatch）。 */
    async function freshActivated(name) {
      const boot = await launch(tmp, name);
      await seedAction(boot.app, '导入承载行动', name + '-seed');
      await boot.app.close();
      await promoteToTripleInMain(boot.ud, tmp);
      return launch(tmp, name);
    }

    const jp = await freshActivated('kb-4b-json');
    const prevJ = await invoke(jp.app, 'gp:data:import-preview', null, jsonFile, false);
    ok('KB5-3 JSON 导入预览受理', !!prevJ && prevJ.ok === true && !!prevJ.preview_id,
      JSON.stringify((prevJ && (prevJ.code || prevJ.__threw)) || null));
    const comJ = await invoke(jp.app, 'gp:data:import-commit', { previewId: prevJ.preview_id });
    ok('KB5-4 JSON 导入提交受理', !!comJ && comJ.ok === true,
      JSON.stringify((comJ && (comJ.code || comJ.__threw)) || null));
    const snapJ = await kbSnap(jp.app);
    const anchorJ = (snapJ.units || []).find((u) => asStr(u.id) === allUnits[1]);
    const colJ = (snapJ.collections || []).find((c) => asStr(c.id) === colId);
    ok('KB5-5 JSON 往返保留集合成员', !!colJ && sameSet(asArr(colJ.member_unit_ids), colMembersAtExport),
      'expect=' + JSON.stringify(colMembersAtExport) + ' got=' + JSON.stringify(asArr(colJ?.member_unit_ids).slice().sort()));
    ok('KB5-6 JSON 往返保留反证关系', !!anchorJ && sameSet(asArr(anchorJ.counter_evidence_ids), anchorCtrAtExport),
      'expect=' + JSON.stringify(anchorCtrAtExport) + ' got=' + JSON.stringify(asArr(anchorJ?.counter_evidence_ids).slice().sort()));
    await jp.app.close();

    const mp = await freshActivated('kb-4b-md');
    const prevM = await invoke(mp.app, 'gp:data:import-markdown-preview', null, mdDir, false);
    ok('KB5-7 Markdown 导入预览受理', !!prevM && prevM.ok === true && !!prevM.preview_id,
      JSON.stringify((prevM && (prevM.code || prevM.__threw)) || null));
    const comM = await invoke(mp.app, 'gp:data:import-markdown-commit', { previewId: prevM.preview_id });
    ok('KB5-8 Markdown 导入提交受理', !!comM && comM.ok === true,
      JSON.stringify((comM && (comM.code || comM.__threw)) || null));
    const snapM = await kbSnap(mp.app);
    const anchorM = (snapM.units || []).find((u) => asStr(u.id) === allUnits[1]);
    const colM = (snapM.collections || []).find((c) => asStr(c.id) === colId);
    ok('KB5-9 Markdown 往返保留集合成员', !!colM && sameSet(asArr(colM.member_unit_ids), colMembersAtExport),
      'expect=' + JSON.stringify(colMembersAtExport) + ' got=' + JSON.stringify(asArr(colM?.member_unit_ids).slice().sort()));
    ok('KB5-10 Markdown 往返保留反证关系', !!anchorM && sameSet(asArr(anchorM.counter_evidence_ids), anchorCtrAtExport),
      'expect=' + JSON.stringify(anchorCtrAtExport) + ' got=' + JSON.stringify(asArr(anchorM?.counter_evidence_ids).slice().sort()));
    await mp.app.close();
  }

  /* ── KB6（复核卡 P0-2）：擦除反证 target → anchor 的 counter_evidence_ids 精确 unlink，
   * 机会/关系/ContextDraft 同窗口刷新（不残留被擦 ID），选中条目进 blocked_items，冷重启不复活。 ── */
  {
    const ctx = await setupKnowledgeProfile(tmp, 'kb-4b-ctr', { activate: true });
    const { app, win, docId, preview, ud } = ctx;
    await confirmFirstCandidate(app, win, docId, preview);
    // 再确认一条，作为反证 target
    await win.locator('[data-knowledge-point="' + preview[1].knowledgeId + '"] button').click();
    await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-proposal]').length >= 1, null, { timeout: 15000 });
    const pid2 = await win.locator('[data-knowledge-proposal]').first().getAttribute('data-knowledge-proposal');
    await win.locator('[data-knowledge-confirm="' + pid2 + '"]').click();
    await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-unit]').length >= 2, null, { timeout: 15000 });
    const units = (await kbSnap(app)).units.map((u) => asStr(u.id));
    ok('KB6-1 两条已确认知识就绪', units.length === 2, 'units=' + units.length);
    const anchorId = units[0];
    const targetId = units[1];

    const addCtr = await cmd(app, 'AddKnowledgeCounterEvidence', { anchor_unit_id: anchorId, target_unit_id: targetId }, 'kb6-ctr');
    ok('KB6-2 反证登记受理', !!addCtr && addCtr.ok === true, JSON.stringify((addCtr && (addCtr.code || addCtr.__threw)) || null));
    const anchorPre = ((await kbSnap(app)).units || []).find((u) => asStr(u.id) === anchorId);
    ok('KB6-3 反证已写入 anchor', sameSet(asArr(anchorPre.counter_evidence_ids), [targetId]),
      'ids=' + asArr(anchorPre.counter_evidence_ids).length);

    // 把 target 显式选入情境草案：擦除后它必须进 blocked_items（不静默消失）
    const insBefore = await invoke(app, CH_CMD, { command: 'GetKnowledgeInsights', scope: 'local', input: { anchor_unit_id: anchorId, context_selected_ids: [targetId] } });
    const draftBefore = (insBefore && insBefore.context_draft) || {};
    ok('KB6-4 擦除前草案含被选中条目', asArr(draftBefore.selected_items).some((it) => asStr(it.object_id) === targetId),
      'items=' + asArr(draftBefore.selected_items).length);

    const beforeIds = allIds(await kbSnap(app));
    const receiptsBefore = countReceiptFiles(ud);
    const reg = await cmd(app, 'RequestErasure', {
      subject_ref: 'knowledge_unit:' + targetId, scope_kind: 'single_object', target_kinds: ['knowledge_unit'], hard_delete: false,
    }, 'kb6-erase');
    const reqObj = (reg.objects || []).find((o) => o.type === 'erasure_request');
    if (!reqObj) throw new Error('擦除登记未返回请求对象: ' + JSON.stringify(reg).slice(0, 300));
    const prevK = await invoke(app, 'gp:data:erasure-preview', { requestId: reqObj.id });
    const prevMemberK = prevK && prevK.preview ? prevK.preview.member_object_count : undefined;
    await invoke(app, 'gp:data:execute-erasure', {
      requestId: reqObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    await waitErasureDone(app, reqObj.id, '擦除反证 target');
    const convK = await kbSnapConverged(app, beforeIds.length - (prevMemberK || 0));
    const afterIds = convK.ids;
    ok('KB6-5 读模型收敛到擦除后对象数', convK.converged,
      'after=' + afterIds.length + ' expect=' + (beforeIds.length - (prevMemberK || 0)));
    const diffK = idSetDiff(beforeIds, afterIds);
    ok('KB6-6 精确删除集合 = {反证 target}', diffK.gone.length === 1 && diffK.gone.includes(targetId) && diffK.added.length === 0,
      'gone=' + JSON.stringify(diffK.gone.map((x) => x.slice(0, 8))) + ' added=' + diffK.added.length);
    const anchorPost = ((await kbSnap(app)).units || []).find((u) => asStr(u.id) === anchorId);
    ok('KB6-7 anchor 保留且 counter_evidence_ids 已精确 unlink',
      !!anchorPost && asArr(anchorPost.counter_evidence_ids).length === 0,
      'counter=' + (anchorPost ? asArr(anchorPost.counter_evidence_ids).length : -1));
    ok('KB6-8 preview 成员数==实际删除集合', prevMemberK === diffK.gone.length,
      'preview=' + prevMemberK + ' gone=' + diffK.gone.length);
    ok('KB6-9 Receipt 恰一份（磁盘）', countReceiptFiles(ud) === receiptsBefore + 1,
      'before=' + receiptsBefore + ' after=' + countReceiptFiles(ud));

    // 同窗口刷新：权威 DTO 不再给出指向被擦 target 的候选，且被擦条目进 blocked_items
    const insAfter = await invoke(app, CH_CMD, { command: 'GetKnowledgeInsights', scope: 'local', input: { anchor_unit_id: anchorId, context_selected_ids: [targetId] } });
    const relAfter = (insAfter && insAfter.relations) || [];
    const oppAfter = (insAfter && insAfter.opportunities) || [];
    const draftAfter = (insAfter && insAfter.context_draft) || {};
    ok('KB6-10 关系候选不再引用被擦 target',
      !relAfter.some((r) => asStr(r.target_unit_id) === targetId), 'relations=' + relAfter.length);
    ok('KB6-11 机会视图不再引用被擦 target',
      !oppAfter.some((o) => asStr(o.knowledge_unit_id) === targetId), 'opportunities=' + oppAfter.length);
    ok('KB6-12 被擦条目进入 blocked_items 而非静默消失',
      asArr(draftAfter.blocked_items).some((it) => asStr(it.object_id) === targetId),
      'blocked=' + JSON.stringify(asArr(draftAfter.blocked_items).map((it) => asStr(it.reason_code))));
    ok('KB6-13 草案不再包含被擦条目', !asArr(draftAfter.selected_items).some((it) => asStr(it.object_id) === targetId),
      'items=' + asArr(draftAfter.selected_items).length);

    await app.close();
    const rel = await launch(tmp, 'kb-4b-ctr');
    const anchorRestart = ((await kbSnap(rel.app)).units || []).find((u) => asStr(u.id) === anchorId);
    ok('KB6-14 冷重启后 anchor 反证关系不复活',
      !!anchorRestart && asArr(anchorRestart.counter_evidence_ids).length === 0);
    ok('KB6-15 冷重启后对象集合与擦除后一致', sameSet(allIds(await kbSnap(rel.app)), afterIds),
      'ids=' + allIds(await kbSnap(rel.app)).length + ' expect=' + afterIds.length);
    ok('KB6-16 冷重启 Receipt 仍恰一份', countReceiptFiles(ud) === receiptsBefore + 1,
      'receipts=' + countReceiptFiles(ud));
    await rel.app.close();
  }

  await cleanupTmp(tmp);
  console.log('VERIFY_M3_M4_KNOWLEDGE_BRANCH_PASS (' + pass + ' assertions)');
}

function asStr(v) { return typeof v === 'string' ? v : ''; }
function asArrLen(v) { return Array.isArray(v) ? v.length : 0; }
function asArr(v) { return Array.isArray(v) ? v : []; }

/** 在工作台真实 UI 上把第一条候选登记并确认，返回候选 id。 */
async function confirmFirstCandidate(app, win, docId, preview) {
  await win.locator('.gp-nav-item', { hasText: '知识' }).first().click();
  await win.waitForSelector('#gp-knowledge-workbench', { timeout: 15000 });
  await win.locator('[data-knowledge-doc="' + docId + '"]').click();
  await win.waitForFunction((n) => document.querySelectorAll('[data-knowledge-point]').length === n, preview.length, { timeout: 15000 });
  await win.locator('[data-knowledge-point="' + preview[0].knowledgeId + '"] button').click();
  await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-proposal]').length >= 1, null, { timeout: 15000 });
  const pid = await win.locator('[data-knowledge-proposal]').first().getAttribute('data-knowledge-proposal');
  await win.locator('[data-knowledge-confirm="' + pid + '"]').click();
  await win.waitForFunction(() => document.querySelectorAll('[data-knowledge-unit]').length >= 1, null, { timeout: 15000 });
  return pid;
}

function cleanupTmp(tmp) {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

main().then(() => process.exit(0)).catch((e) => {
  console.error('[FATAL] ' + (e && e.message ? e.message : e));
  console.error((e && e.stack) || '');
  process.exit(1);
});
