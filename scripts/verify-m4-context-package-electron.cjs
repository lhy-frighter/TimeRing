'use strict';
/**
 * M4 Step 4C：Context Package 交接边界 —— Electron 真机专项验收。
 *
 * 覆盖《M4 Step 4C 规格》第五节 16 项验收（编号 CP-*），外加 UI 预览区冒烟
 * （显式选择 → 预览 → 默认仅 anchor → 选择增加 → 明示未发送 → 无 Agent 入口）。
 *
 * 硬边界自证：
 *  - 只读预览全程零写入（generation / ProposalRecord / 对象 / 全部存储文件逐字不变）；
 *  - ModelGateway.runStream 调用次数为 0（主进程内 wrap 计数）；
 *  - 全程无 context_input 新增；
 *  - JSON / Markdown 导出不含临时 preview，也不含被擦除对象；
 *  - renderer 伪造 commitment / package 时，主进程忽略并重算。
 *
 * 运行：node scripts/verify-m4-context-package-electron.cjs
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const CH_KPREVIEW = 'gp:data:knowledge-preview';
const SAMPLE1 = path.join(ROOT, 'samples', 'm4-knowledge-branch', '数学建模方法笔记.md');
const SAMPLE2 = path.join(ROOT, 'samples', 'm4-knowledge-branch', '数学建模方法笔记2.md');
const FAKE_ID_A = '00000000-0000-4000-8000-0000000000e2';
const FAKE_ID_B = '00000000-0000-4000-8000-0000000000e3';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) {
    const tail = extra === undefined ? '' : ' | ' + String(extra).slice(0, 400);
    throw new Error('FAIL ' + name + tail);
  }
  pass += 1;
  console.log('  ok - ' + name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  let lastErr = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(300);
  }
  throw new Error('waitFor timeout: ' + label + (lastErr ? ' | ' + String(lastErr).slice(0, 200) : ''));
}
const asStr = (v) => (typeof v === 'string' ? v : '');
const asArr = (v) => (Array.isArray(v) ? v : []);
const asArrLen = (v) => (Array.isArray(v) ? v.length : 0);

async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(
    async ({ ipcMain, dialog, BrowserWindow }, opts) => {
      const originalShowOpenDialog = dialog.showOpenDialog;
      if (opts.filePath || opts.canceled) {
        dialog.showOpenDialog = async () => (opts.canceled
          ? { canceled: true, filePaths: [] }
          : { canceled: false, filePaths: [opts.filePath] });
      }
      try {
        const handler = ipcMain._invokeHandlers.get(opts.channel);
        if (!handler) return { __threw: 'no handler for ' + opts.channel };
        const wc = BrowserWindow.getAllWindows()[0].webContents;
        return await handler({ sender: wc }, opts.arg);
      } catch (e) {
        return { __threw: String((e && e.message) || e).slice(0, 300) };
      } finally {
        dialog.showOpenDialog = originalShowOpenDialog;
      }
    },
    { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled },
  );
}
const cmd = (app, command, input, key) =>
  invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: key });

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
const sessionOf = (win) => win.evaluate(() => window.electronAPI.gpData.session());
const allObjects = (s) => (s && s.objects) || (s && s.projection && s.projection.objects) || [];
const typeOf = (s, t) => allObjects(s).filter((o) => o && o.type === t);
const kbSnap = async (app) => {
  const r = await cmd(app, 'GetKnowledgeWorkbenchSnapshot', {}, undefined);
  return r && r.ok ? r : { documents: [], units: [], collections: [], practices: [], actions: [], reflections: [], proposals: [] };
};

async function waitErasureDone(app, requestId, label) {
  return waitFor(async () => {
    const r = await invoke(app, 'gp:data:erasure-requests', {});
    const reqs = asArr(r && r.requests);
    return reqs.some((x) => x && x.id === requestId && x.request_status === 'completed');
  }, 120000, 'erasure done ' + label);
}

async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-cp-' + activationId.slice(0, 8));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'cp-activation-' + activationId.slice(0, 8) + '.json');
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

/** 建号档案：seed 行动/复盘 → （可选）激活 → 重启 → 导入两份笔记 → 返回知识预览。 */
async function setupProfile(tmp, name, opts) {
  let ctx = await launch(tmp, name);
  let session = await sessionOf(ctx.win);
  const seedAction = async (title, key) => {
    const r = await cmd(ctx.app, 'CreateAction', { title }, key);
    if (!r || r.ok !== true || !(r.object && r.object.id)) {
      throw new Error('CreateAction 失败 (' + key + '): ' + JSON.stringify(r).slice(0, 300));
    }
    return r.object.id;
  };
  const doneId = await seedAction('完成一次知识工作台演练', 'cp-seed-1');
  await cmd(ctx.app, 'CompleteAction', { action_id: doneId, completion_mode: 'direct' }, 'cp-seed-1-done');
  const reflRes = await cmd(
    ctx.app,
    'AddReflectionToCompletedAction',
    { action_id: doneId, content: '演练复盘：先画变量关系图，再检验拟合优度。' },
    'cp-seed-1-refl',
  );
  const reflId = reflRes.object ? reflRes.object.id : reflRes.objects[0].id;
  await seedAction('尚未开始的行动', 'cp-seed-2');
  await ctx.app.close();

  if (opts && opts.activate) {
    await promoteToTripleInMain(ctx.ud, tmp);
  }
  // 无论是否激活都重启一次（与原 knowledge-branch 脚本一致：fresh window 状态）
  ctx = await launch(tmp, name);

  // 导入第一份笔记
  const prev1 = await invoke(ctx.app, 'gp:data:syllabus-preview', {}, SAMPLE1, false);
  await invoke(ctx.app, 'gp:data:syllabus-persist', { previewId: prev1.previewId, sourceDigest: prev1.sourceDigest });
  session = await sessionOf(ctx.win);
  const doc1 = typeOf(session, 'document').find((d) => asStr(d.title).includes('数学建模方法笔记'));
  if (!doc1) throw new Error('doc1 not found');
  const kp1 = await invoke(ctx.app, CH_KPREVIEW, { document_id: doc1.id });
  if (!(kp1 && kp1.ok && asArrLen(kp1.points) >= 3)) throw new Error('doc1 preview insufficient');

  // 导入第二份笔记
  const prev2 = await invoke(ctx.app, 'gp:data:syllabus-preview', {}, SAMPLE2, false);
  await invoke(ctx.app, 'gp:data:syllabus-persist', { previewId: prev2.previewId, sourceDigest: prev2.sourceDigest });
  session = await sessionOf(ctx.win);
  const doc2 = typeOf(session, 'document').find((d) => d.id !== doc1.id);
  if (!doc2) throw new Error('doc2 not found');
  const kp2 = await invoke(ctx.app, CH_KPREVIEW, { document_id: doc2.id });
  if (!(kp2 && kp2.ok && asArrLen(kp2.points) >= 1)) throw new Error('doc2 preview insufficient');

  return {
    ...ctx,
    doc1: doc1.id,
    doc2: doc2.id,
    points1: kp1.points,
    points2: kp2.points,
    sourceDigest1: kp1.source_digest,
    sourceDigest2: kp2.source_digest,
    doneId,
    reflId,
  };
}

/** 4B confirmN 模式：直接 IPC 提案 + 确认，返回 knowledge_unit id 列表。 */
async function confirmPoints(app, docId, points, n, tag, sourceDigest) {
  const ids = [];
  for (const p of points.slice(0, n)) {
    const propRes = await cmd(
      app,
      'ProposeKnowledgeUnit',
      {
        source_document_id: docId,
        source_digest: sourceDigest,
        content: p.content,
        knowledge_kind: p.kind,
        line_number: p.lineNumber,
        char_position: p.charPosition,
        paragraph_index: p.paragraphIndex ?? null,
        excerpt: p.excerpt,
      },
      'cp4c-propose:' + tag + ':' + p.knowledgeId,
    );
    if (!(propRes && propRes.ok === true)) {
      throw new Error('propose failed ' + tag + ': ' + JSON.stringify(propRes).slice(0, 200));
    }
    const recId = propRes.record ? propRes.record.id : (propRes.object && propRes.object.id);
    const confRes = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: recId }, 'cp4c-confirm:' + tag + ':' + String(recId));
    if (!(confRes && confRes.ok === true)) {
      throw new Error('confirm failed ' + tag + ': ' + JSON.stringify(confRes).slice(0, 200));
    }
    const unit = confRes.object || (asArr(confRes.objects)[0] || null);
    if (!unit || unit.type !== 'knowledge_unit') {
      throw new Error('confirm missing unit ' + tag + ': ' + JSON.stringify(confRes).slice(0, 200));
    }
    ids.push(unit.id);
  }
  return ids;
}

function storageSnapFor(ud) {
  const growth = path.join(ud, 'growth-data');
  const snap = {};
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith('.json')) snap[path.relative(growth, p).split(path.sep).join('/')] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(growth);
  return snap;
}
function countCtxInput(files) {
  let n = 0;
  for (const [k, v] of Object.entries(files)) {
    if (k.includes('context_input') || v.includes('context_input')) n += 1;
  }
  return n;
}
function allIds(snap) {
  const ids = [];
  for (const k of ['documents', 'units', 'collections', 'practices', 'actions', 'reflections']) {
    for (const o of asArr(snap[k])) if (o && o.id) ids.push(o.id);
  }
  return ids;
}
function countReceiptFiles(ud) {
  const dir = path.join(ud, 'growth-data', 'erasure-receipts');
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length;
}
async function kbSnapConverged(app, expectTotal, label) {
  return waitFor(async () => {
    const ids = allIds(await kbSnap(app));
    return ids.length === expectTotal ? ids : null;
  }, 30000, 'kb converge ' + label);
}

/** 主进程内 wrap ModelGateway.runStream 计数（验收 #14）。 */
async function installGatewayCounter(app) {
  return app.evaluate(() => {
    let req = null;
    try { req = require; } catch (e) { req = null; }
    if (typeof req !== 'function') req = (process.mainModule && process.mainModule.require) || null;
    if (typeof req !== 'function') return { patched: false, reason: 'no-require' };
    let gw;
    try {
      gw = req(req('path').join(process.cwd(), 'electron', 'lib', 'model-gateway.cjs'));
    } catch (e) {
      return { patched: false, reason: 'require-failed: ' + String((e && e.message) || e).slice(0, 120) };
    }
    if (!gw || typeof gw.runStream !== 'function') return { patched: false, reason: 'no-runStream' };
    if (!gw.__e2e_patched) {
      const orig = gw.runStream;
      gw.runStream = function (...args) {
        gw.__e2e_calls = (gw.__e2e_calls || 0) + 1;
        return orig.apply(this, args);
      };
      gw.__e2e_patched = true;
    }
    gw.__e2e_calls = 0;
    return { patched: true };
  });
}
async function gatewayCalls(app) {
  return app.evaluate(() => {
    let req = null;
    try { req = require; } catch (e) { req = null; }
    if (typeof req !== 'function') req = (process.mainModule && process.mainModule.require) || null;
    if (typeof req !== 'function') return -1;
    try {
      const gw = req(req('path').join(process.cwd(), 'electron', 'lib', 'model-gateway.cjs'));
      return typeof gw.__e2e_calls === 'number' ? gw.__e2e_calls : -1;
    } catch (e) {
      return -1;
    }
  });
}

const previewOn = (app, purpose, anchorType, anchorId, selectedIds) =>
  invoke(app, CH_CMD, {
    command: 'GetKnowledgeContextPackagePreview',
    scope: 'local',
    input: { purpose, anchor: { type: anchorType, id: anchorId }, selected_ids: selectedIds || [] },
  });
const previewErr = (r) => (r && r.__threw ? String(r.__threw) : null);

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-4c-context-'));
  console.log('tmp = ' + tmp);

  /* ════════ 档案 A：语义验收 + 只读边界 + UI 冒烟 ════════ */
  let pkg1 = null;
  {
    console.log('── 档案 A：cp-main ──');
    const ctx = await setupProfile(tmp, 'cp-main', { activate: false });
    const { app, win, ud, doc1, doc2, points1, points2, sourceDigest1, sourceDigest2 } = ctx;

    // 确认两份笔记的全部知识单元
    const units1 = await confirmPoints(app, doc1, points1, points1.length, 'd1', sourceDigest1);
    const units2 = await confirmPoints(app, doc2, points2, points2.length, 'd2', sourceDigest2);
    const units = [...units1, ...units2];
    console.log('  units: ' + units.length + ' (d1=' + units1.length + ', d2=' + units2.length + ')');

    // 用实践补足到 anchor + ≥13 个可选活体（12 项上限用真实对象证明）
    const practices = [];
    const needPractices = Math.max(1, 14 - units.length);
    for (let i = 0; i < needPractices; i++) {
      const aRes = await cmd(app, 'CreateAction', { title: '4C 实践行动 ' + i }, 'cp-act-' + i);
      const aid = (aRes.object || aRes.objects[0]).id;
      await cmd(app, 'CompleteAction', { action_id: aid, completion_mode: 'direct' }, 'cp-done-' + i);
      const rRes = await cmd(app, 'AddReflectionToCompletedAction', { action_id: aid, content: '4C 复盘 ' + i }, 'cp-refl-' + i);
      const rid = rRes.object ? rRes.object.id : rRes.objects[0].id;
      const pRes = await cmd(
        app,
        'RecordKnowledgePractice',
        {
          knowledge_unit_id: units[1],
          action_id: aid,
          reflection_id: rid,
          practice_result: '4C 实践结果=' + i,
          applicable_context: '',
          practice_status: 'contextually_effective',
        },
        'cp-prac-' + i,
      );
      const p = pRes.object || pRes.objects[0];
      if (!p || p.type !== 'knowledge_practice') throw new Error('practice ' + i + ' failed');
      practices.push(p.id);
    }
    const session0 = await sessionOf(win);
    const practice0 = typeOf(session0, 'knowledge_practice').find((p) => p.id === practices[0]);
    const practiceResultProbe = '4C 实践结果=' + needPractices; // 不存在的一个结果文本
    console.log('  practices: ' + practices.length);

    // 集合（错型 + 集合锚点用）
    const colRes = await cmd(app, 'CreateKnowledgeCollection', { title: '4C 集合' }, 'cp-col');
    const colId = (colRes.object || colRes.objects[0]).id;

    const preview = (purpose, anchorId, selectedIds, anchorType) =>
      previewOn(app, purpose, anchorType || 'knowledge_unit', anchorId, selectedIds);

    // ── 零写入基线（所有预览调用前）──
    const gwInstall = await installGatewayCounter(app);
    await sessionOf(win);
    await kbSnap(app);
    const genBefore = (await sessionOf(win)).generation;
    const propsBefore = asArr((await kbSnap(app)).proposals).map((p) => p.id).sort();
    const objsBefore = allObjects(await sessionOf(win)).map((o) => o.id).sort();
    const filesBefore = storageSnapFor(ud);
    const ctxInputBefore = countCtxInput(filesBefore);
    const receiptsBefore = countReceiptFiles(ud);

    // CP-1/CP-2：显式选择 anchor 后生成 package；默认只含 anchor
    const r1 = await preview('knowledge_review', units[0], []);
    ok('CP-1 预览 ok 且 version/purpose/generation 正确',
      !previewErr(r1) && r1.ok === true
      && r1.context_package.version === 'gp-context-package-v1'
      && r1.context_package.purpose === 'knowledge_review'
      && r1.context_package.generation === genBefore,
      previewErr(r1) || JSON.stringify(r1).slice(0, 160));
    pkg1 = r1.context_package;
    // M6A 起，知识工作台 UI 的预览与 Agent 运行同 purpose（deliberation，见 KnowledgeWorkbench.tsx
    // 「预览与运行必须同口径，否则 CAS 必失配」）。UI 冒烟的权威基线随之取同 purpose 编译。
    const pkg1Ui = (await preview('deliberation', units[0], [])).context_package;
    ok('CP-2 默认仅 anchor（selected_count=1，理由为锚点）',
      asArrLen(pkg1.selected_items) === 1
      && pkg1.selected_items[0].object_id === units[0]
      && pkg1.selected_items[0].object_type === 'knowledge_unit'
      && pkg1.selected_items[0].reason === '本次参考范围的锚点知识'
      && pkg1.budget.max_items === 12
      && pkg1.budget.selected_count === 1
      && asArrLen(pkg1.blocked_items) === 0);
    ok('CP-2b commitment 形态合法', /^sha256:[0-9a-f]{64}$/.test(pkg1.selection_commitment), pkg1.selection_commitment);
    ok('CP-2c 严格 Schema（恰 8 个顶层键，无多余载荷）',
      JSON.stringify(Object.keys(pkg1).sort()) === JSON.stringify(
        ['anchor', 'blocked_items', 'budget', 'generation', 'purpose', 'selected_items', 'selection_commitment', 'version'],
      ), 'actual keys=' + JSON.stringify(Object.keys(pkg1)));

    // CP-3：显式选择其他知识/实践后 package 增加（顺序保持；practice 携带三元组出处）
    const sel3 = [units[1], units[2], practices[0]];
    const pkg3 = (await preview('knowledge_review', units[0], sel3)).context_package;
    ok('CP-3a 显式选择进入 selected 且顺序保持',
      JSON.stringify(pkg3.selected_items.map((x) => x.object_id)) === JSON.stringify([units[0], units[1], units[2], practices[0]]));
    ok('CP-3b 知识条目理由与出处', pkg3.selected_items[1].reason === '已确认知识（用户显式选入本次参考范围）'
      && asArrLen(pkg3.selected_items[1].provenance_ids) >= 1);
    const p3 = pkg3.selected_items[3];
    ok('CP-3c 实践条目：类型/理由/三元组出处',
      p3.object_type === 'knowledge_practice'
      && p3.reason === '实践证据（用户显式选入本次参考范围）'
      && JSON.stringify(p3.provenance_ids) === JSON.stringify([practice0.knowledge_unit_id, practice0.action_id, practice0.reflection_id])
      && p3.provenance_ids[0] === units[1]);
    ok('CP-3d budget 反映 4 项', pkg3.budget.selected_count === 4);

    // CP-4：相同 generation、相同输入 → 逐字一致
    const pkg3b = (await preview('knowledge_review', units[0], sel3)).context_package;
    ok('CP-4 同代数同输入逐字一致', JSON.stringify(pkg3) === JSON.stringify(pkg3b));

    // CP-5：切换 purpose → commitment 必变
    const pkgDelib = (await preview('deliberation', units[0], sel3)).context_package;
    const pkgPlan = (await preview('practice_planning', units[0], sel3)).context_package;
    ok('CP-5 切换 purpose commitment 必变',
      pkgDelib.selection_commitment !== pkg3.selection_commitment
      && pkgPlan.selection_commitment !== pkg3.selection_commitment
      && pkgDelib.selection_commitment !== pkgPlan.selection_commitment
      && pkgDelib.purpose === 'deliberation' && pkgPlan.purpose === 'practice_planning');

    // CP-6：排序变化 → commitment 必变（顺序保持）
    const pkgRev = (await preview('knowledge_review', units[0], [units[2], units[1]])).context_package;
    ok('CP-6a 排序变化 commitment 必变', pkgRev.selection_commitment !== pkg3.selection_commitment);
    ok('CP-6b selected 顺序跟随输入', pkgRev.selected_items[1].object_id === units[2] && pkgRev.selected_items[2].object_id === units[1]);

    // CP-7：超过 12 项 → 其余进入 blocked_items（真实活体对象）
    const allSelectable = [...units.slice(1), ...practices];
    ok('CP-7 前置：anchor 之外可选活体 ≥ 13', allSelectable.length >= 13, 'n=' + allSelectable.length);
    const pkgMax = (await preview('knowledge_review', units[0], allSelectable)).context_package;
    const expectBlocked = allSelectable.length - 11;
    ok('CP-7a selected 截断在 12（anchor + 11）',
      pkgMax.budget.selected_count === 12 && asArrLen(pkgMax.selected_items) === 12
      && pkgMax.selected_items[0].object_id === units[0]
      && JSON.stringify(pkgMax.selected_items.slice(1).map((x) => x.object_id)) === JSON.stringify(allSelectable.slice(0, 11)));
    ok('CP-7b 其余进入 blocked_items（CONTEXT_DRAFT_LIMIT_EXCEEDED）',
      asArrLen(pkgMax.blocked_items) === expectBlocked
      && JSON.stringify(pkgMax.blocked_items.map((b) => b.object_id)) === JSON.stringify(allSelectable.slice(11))
      && pkgMax.blocked_items.every((b) => b.reason_code === 'CONTEXT_DRAFT_LIMIT_EXCEEDED'),
      'blocked=' + asArrLen(pkgMax.blocked_items) + ' expect=' + expectBlocked);

    // CP-8：错型 / 不存在 / 非法 anchor / 非法 purpose —— fail-closed，不进 selected
    const pkgBad = (await preview('knowledge_review', units[0], [colId, FAKE_ID_A, units[1]])).context_package;
    ok('CP-8a 错型（集合）→ blocked ERR_KNOWLEDGE_NOT_KNOWLEDGE，不进 selected',
      pkgBad.blocked_items.some((b) => b.object_id === colId && b.reason_code === 'ERR_KNOWLEDGE_NOT_KNOWLEDGE')
      && !pkgBad.selected_items.some((x) => x.object_id === colId));
    ok('CP-8b 不存在 → blocked ERR_KNOWLEDGE_UNIT_UNAVAILABLE，不进 selected',
      pkgBad.blocked_items.some((b) => b.object_id === FAKE_ID_A && b.reason_code === 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE')
      && !pkgBad.selected_items.some((x) => x.object_id === FAKE_ID_A));
    ok('CP-8c 有效选择不受影响', JSON.stringify(pkgBad.selected_items.map((x) => x.object_id)) === JSON.stringify([units[0], units[1]]));
    const badAnchor = await preview('knowledge_review', FAKE_ID_B, []);
    ok('CP-8d 无效 anchor fail-closed（不伪造 package）',
      !previewErr(badAnchor) && badAnchor.ok === false && badAnchor.code === 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE' && !badAnchor.context_package,
      previewErr(badAnchor) || JSON.stringify(badAnchor).slice(0, 120));
    const badPurpose = await preview('no_such_purpose', units[0], []);
    ok('CP-8e 非法 purpose fail-closed',
      !previewErr(badPurpose) && badPurpose.ok === false && badPurpose.code === 'ERR_PAYLOAD' && !badPurpose.context_package,
      previewErr(badPurpose) || JSON.stringify(badPurpose).slice(0, 120));

    // 集合锚点：可用，但不自动带入成员（只有 unit 锚点默认进 selected）
    const pkgCol = (await preview('knowledge_review', colId, [units[1]], 'knowledge_collection')).context_package;
    ok('CP-8f 集合锚点可用且不自动带入成员',
      pkgCol.anchor.type === 'knowledge_collection' && pkgCol.anchor.id === colId
      && JSON.stringify(pkgCol.selected_items.map((x) => x.object_id)) === JSON.stringify([units[1]]));

    // CP-12：package 不含正文 / 实践结果 / 原文摘录 / 路径 / endpoint / token
    const contentProbes = [];
    for (const p of [...points1, ...points2]) {
      const c = asStr(p.content).replace(/\s+/g, '');
      if (c.length >= 6) contentProbes.push(c.slice(0, 8));
    }
    contentProbes.push('4C 实践结果='); // practice_result 文本
    contentProbes.push(practiceResultProbe);
    contentProbes.push('演练复盘'); // reflection 文本
    contentProbes.push(asStr(sourceDigest1).slice(0, 16)); // 来源摘要
    contentProbes.push(ud); // 本机路径
    contentProbes.push('growth-data');
    contentProbes.push('http://');
    contentProbes.push('localhost');
    contentProbes.push('api.');
    const pkgText = JSON.stringify([pkg1, pkg3, pkgMax, pkgBad, pkgCol]);
    const leaked = contentProbes.filter((p) => p && pkgText.includes(p));
    ok('CP-12 无正文/结果/摘录/路径/endpoint/token 泄漏', leaked.length === 0, 'leaked=' + JSON.stringify(leaked));

    // CP-16：renderer 伪造 commitment / package → 主进程忽略并重算
    const forgedRes = await invoke(app, CH_CMD, {
      command: 'GetKnowledgeContextPackagePreview',
      scope: 'local',
      input: {
        purpose: 'knowledge_review',
        anchor: { type: 'knowledge_unit', id: units[0] },
        selected_ids: [units[1]],
        // 伪造字段：不应出现在结果中
        selection_commitment: 'sha256:' + 'f'.repeat(64),
        context_package: {
          version: 'gp-context-package-v1',
          purpose: 'knowledge_review',
          anchor: { type: 'knowledge_unit', id: colId },
          generation: 999999,
          selected_items: [{ object_id: colId, object_type: 'knowledge_unit', reason: '伪造条目', provenance_ids: [] }],
          blocked_items: [],
          budget: { max_items: 12, selected_count: 1 },
          selection_commitment: 'sha256:' + 'e'.repeat(64),
        },
      },
    });
    const honest1 = (await preview('knowledge_review', units[0], [units[1]])).context_package;
    const forged = forgedRes && forgedRes.context_package;
    ok('CP-16 伪造 commitment/package 被忽略，主进程重算',
      !previewErr(forgedRes) && forgedRes.ok === true
      && forged.selection_commitment === honest1.selection_commitment
      && forged.generation === honest1.generation
      && JSON.stringify(forged.selected_items) === JSON.stringify(honest1.selected_items)
      && !JSON.stringify(forged).includes('伪造')
      && !JSON.stringify(forged).includes('999999'),
      previewErr(forgedRes) || JSON.stringify(forged).slice(0, 200));

    // CP-9/CP-13/CP-14：零写入、零 context_input、零模型调用
    const genAfter = (await sessionOf(win)).generation;
    const propsAfter = asArr((await kbSnap(app)).proposals).map((p) => p.id).sort();
    const objsAfter = allObjects(await sessionOf(win)).map((o) => o.id).sort();
    const filesAfter = storageSnapFor(ud);
    const ctxInputAfter = countCtxInput(filesAfter);
    ok('CP-9a generation 不变', genAfter === genBefore, genBefore + ' -> ' + genAfter);
    ok('CP-9b ProposalRecord 零新增', JSON.stringify(propsAfter) === JSON.stringify(propsBefore));
    ok('CP-9c 对象集合零变化', JSON.stringify(objsAfter) === JSON.stringify(objsBefore));
    const changedFiles = Object.keys(filesBefore).filter((k) => filesBefore[k] !== filesAfter[k])
      .concat(Object.keys(filesAfter).filter((k) => !Object.prototype.hasOwnProperty.call(filesBefore, k)));
    ok('CP-9d 全部存储文件逐字不变（事件三层+台账）', changedFiles.length === 0, 'changed=' + JSON.stringify(changedFiles.slice(0, 5)));
    ok('CP-9e 擦除回执数不变', countReceiptFiles(ud) === receiptsBefore);
    ok('CP-13 无 context_input 新增（且全新档案本应为 0）', ctxInputAfter === ctxInputBefore && ctxInputAfter === 0,
      'before=' + ctxInputBefore + ' after=' + ctxInputAfter);
    const gwCalls = await gatewayCalls(app);
    ok('CP-14 ModelGateway 调用次数为 0', gwInstall.patched === true && gwCalls === 0,
      'patched=' + JSON.stringify(gwInstall) + ' calls=' + gwCalls);

    // ── UI 冒烟：知识工作台「本次将提供的参考范围」──
    await win.locator('.gp-nav-item', { hasText: '知识' }).first().click();
    await win.waitForSelector('#gp-knowledge-workbench', { timeout: 15000 });
    await win.locator('#gp-kb-anchor-select').selectOption(units[0]);
    await win.waitForSelector('[data-kb-context-package]', { timeout: 15000 });
    ok('CP-UI-1 显式选择 anchor 后界面出现预览，默认仅 anchor',
      (await win.locator('[data-kb-package-item]').count()) === 1
      && (await win.locator('[data-kb-package-item]').first().getAttribute('data-kb-package-item')) === units[0]);
    const uiCommit = await win.locator('[data-kb-package-commitment]').getAttribute('data-kb-package-commitment');
    ok('CP-UI-2 界面 commitment 与权威编译一致', uiCommit === pkg1Ui.selection_commitment, uiCommit + ' vs ' + pkg1Ui.selection_commitment);
    const statusText = await win.locator('[data-kb-package-status="not_sent"]').textContent();
    ok('CP-UI-3 明示「尚未发送给 AI」且不运行 Agent', statusText.includes('尚未发送给 AI') && statusText.includes('不运行任何 Agent'));
    await win.locator('[data-kb-context-toggle="' + units[1] + '"]').click();
    await win.waitForFunction(() => document.querySelectorAll('[data-kb-package-item]').length === 2, null, { timeout: 15000 });
    const secondItemText = await win.locator('[data-kb-package-item="' + units[1] + '"]').textContent();
    ok('CP-UI-4 选择其他知识后预览同步增加且带理由', secondItemText.includes('✓') && secondItemText.includes('已确认知识'));
    const agentButtons = await win.getByRole('button', { name: /Agent/ }).count();
    const bodyText = await win.evaluate(() => document.body.innerText);
    ok('CP-UI-5 无「开始 Agent」/运行入口',
      agentButtons === 0 && bodyText.indexOf('开始 Agent') === -1 && bodyText.indexOf('运行 Agent') === -1);

    await app.close();
  }

  /* ════════ 档案 B：擦除边界 + 冷重启 + 导出边界 ════════ */
  {
    console.log('── 档案 B：cp-erase ──');
    const ctx = await setupProfile(tmp, 'cp-erase', { activate: true });
    const { app, win, ud, doc1, points1 } = ctx;
    const units = await confirmPoints(app, doc1, points1, Math.min(3, points1.length), 'e', ctx.sourceDigest1);
    if (units.length < 3) throw new Error('profile B needs 3 units');
    const [anchor, target, keep] = units;

    const preview = (anchorId, selectedIds) => previewOn(app, 'knowledge_review', 'knowledge_unit', anchorId, selectedIds);
    const before = (await preview(anchor, [target, keep])).context_package;
    ok('CP-10 前置：擦除前三项均入选',
      JSON.stringify(before.selected_items.map((x) => x.object_id)) === JSON.stringify([anchor, target, keep]));

    const beforeIds = allIds(await kbSnap(app));
    // 擦除 target（复用 D3b/K5 擦除链）
    const eraseRes = await cmd(
      app,
      'RequestErasure',
      { subject_ref: 'knowledge_unit:' + target, scope_kind: 'single_object', target_kinds: ['knowledge_unit'], hard_delete: false },
      'cp-erase-target',
    );
    const reg = eraseRes && (eraseRes.object ? { objects: [eraseRes.object] } : eraseRes);
    const req = asArr(reg && reg.objects).find((o) => o && o.type === 'erasure_request');
    if (!req) throw new Error('erasure request not created: ' + JSON.stringify(eraseRes).slice(0, 200));
    const prev = await invoke(app, 'gp:data:erasure-preview', { requestId: req.id });
    const memberCount = prev && prev.preview ? prev.preview.member_object_count : 1;
    const exec = await invoke(app, 'gp:data:execute-erasure', {
      requestId: req.id,
      confirmation: 'gp-erasure-confirm-v1',
      unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    if (!(exec && exec.ok !== false)) throw new Error('execute-erasure failed: ' + JSON.stringify(exec).slice(0, 200));
    await waitErasureDone(app, req.id, 'cp-erase');
    await kbSnapConverged(app, beforeIds.length - memberCount, 'cp-erase');

    // CP-10：同一窗口重新预览 → target 进 blocked，不进 selected
    const after = (await preview(anchor, [target, keep])).context_package;
    const afterBlock = asArr(after.blocked_items).find((b) => b.object_id === target);
    ok('CP-10 擦除后同窗口重新预览：target 进 blocked、其余保留',
      !!afterBlock
      && ['ERR_KNOWLEDGE_UNIT_UNAVAILABLE', 'ERR_KNOWLEDGE_NOT_KNOWLEDGE'].includes(afterBlock.reason_code)
      && JSON.stringify(after.selected_items.map((x) => x.object_id)) === JSON.stringify([anchor, keep])
      && after.budget.selected_count === 2,
      JSON.stringify(after.blocked_items));
    ok('CP-10b 稳定原因码', typeof afterBlock.reason_code === 'string' && afterBlock.reason_code.length > 0, afterBlock.reason_code);

    // GetKnowledgeInsights 的 context_draft 与 4C 编译器一致（同一权威）
    const ins = await cmd(app, 'GetKnowledgeInsights', { anchor_unit_id: anchor, context_selected_ids: [target, keep] });
    ok('CP-10c GetKnowledgeInsights 情境草案同样 blocked',
      ins && ins.ok && asArr(ins.context_draft && ins.context_draft.blocked_items).some((b) => b.object_id === target));

    // CP-11：冷重启后不复活
    await app.close();
    const ctx2 = await launch(tmp, 'cp-erase');
    const s2 = await sessionOf(ctx2.win);
    ok('CP-11a 冷重启后对象桶无被擦对象', !allObjects(s2).some((o) => o && o.id === target));
    const after2 = (await previewOn(ctx2.app, 'knowledge_review', 'knowledge_unit', anchor, [target, keep])).context_package;
    ok('CP-11b 冷重启后重新预览仍 blocked、不复活',
      asArr(after2.blocked_items).some((b) => b.object_id === target)
      && !asArr(after2.selected_items).some((x) => x.object_id === target)
      && JSON.stringify(after2.selected_items.map((x) => x.object_id)) === JSON.stringify([anchor, keep]),
      JSON.stringify(after2.blocked_items));

    // CP-15：JSON / Markdown 导出不含临时 preview，也不含被擦对象
    const exp = await ctx2.win.evaluate(() => window.electronAPI.gpData.exportPortable());
    const expText = JSON.stringify(exp && exp.data !== undefined ? exp.data : exp);
    const previewProbes = ['context_package', 'selection_commitment', 'gp-context-package-v1', '参考范围', '本次将提供的参考范围'];
    const expBad = previewProbes.filter((p) => expText.includes(p)).concat(expText.includes(target) ? ['<erased target id>'] : []);
    ok('CP-15a JSON 导出不含临时 preview / commitment / 被擦对象', expBad.length === 0, 'found=' + JSON.stringify(expBad));

    const exportBase = path.join(tmp, 'cp-md-export');
    fs.mkdirSync(exportBase, { recursive: true });
    const mdRes = await invoke(ctx2.app, 'gp:data:export-markdown', null, exportBase, false);
    if (mdRes && mdRes.__threw) throw new Error('markdown export threw: ' + mdRes.__threw);
    const mdFiles = [];
    const walkExport = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (!ent.name.startsWith('.gp-md-export-tmp-')) walkExport(p);
        } else mdFiles.push(p);
      }
    };
    walkExport(exportBase);
    ok('CP-15b 前置：Markdown 导出非空', mdFiles.length > 0, 'files=' + mdFiles.length);
    const mdBad = [];
    for (const f of mdFiles) {
      const t = fs.readFileSync(f, 'utf8');
      for (const probe of previewProbes) if (t.includes(probe)) mdBad.push(path.basename(f) + ':' + probe);
      if (t.includes(target)) mdBad.push(path.basename(f) + ':<erased target id>');
    }
    ok('CP-15c Markdown 导出不含临时 preview / commitment / 被擦对象', mdBad.length === 0, 'found=' + JSON.stringify(mdBad.slice(0, 4)));
    await ctx2.app.close();
  }

  console.log('VERIFY_M4_CONTEXT_PACKAGE_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error(String((e && e.stack) || e));
  process.exit(1);
});
