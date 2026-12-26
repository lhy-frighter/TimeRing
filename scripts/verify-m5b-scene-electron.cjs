#!/usr/bin/env node
/**
 * M5B-1 · OpenMAIC 互动学习室真实 PoC Electron 真机验收（用户开工卡 m01421）。
 *
 * 真实纵切：用户显式选材料 → 主进程重验 Context Package → 可信 SceneSession + 一次性票据
 *   → 独立 Worker 跑 pinned OpenMAIC（确定性模型双）→ ≤2 CandidateEnvelope → 用户裁决
 *   → SceneReceipt → 退出权限收敛。
 * 成功路径使用真实 OpenMAIC worker（禁 FakeHarness/模拟候选）。
 *
 * 用法：node scripts/verify-m5b-scene-electron.cjs
 * 成功输出：VERIFY_M5B_SCENE_E2E_PASS (N assertions)
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');

// 宿主（DSH）可能注入 ELECTRON_RUN_AS_NODE=1，会让 electron.launch 直接失败——必须删掉
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const PINNED_SHA = '2da5a456e4f0330fe0963fbd0da22869c6fb9870';
const VENDOR_ROOT = process.env.GP_OPENMAIC_VENDOR_ROOT || '';
if (!VENDOR_ROOT) {
  console.error('SKIP: 这组真机验收需要 GP_OPENMAIC_VENDOR_ROOT 指向本机 OpenMAIC vendor 目录（含 packages/@openmaic/generation/dist/index.js）。');
  process.exit(0);
}

/** 生成临时知识来源文档（16 条可提取知识点的笔记行；与官方样例同构）。 */
function writeSampleNotes(tmp) {
  const lines = [
    '# 互动学习室验收笔记', '',
    '## 方法一', '',
    '要求：学习前先明确本次要解决的具体问题。',
    '方法：把新材料和已有经验做对比，记录差异。',
    '步骤：先通读一遍，再逐段提问，最后合上书复述。',
    '注意：疲劳时只做复习，不开新材料。',
    '原则：每次学习结束必须写下三条收获。',
    '',
    '## 方法二', '',
    '要求：练习题做完必须核对答案并标注错因。',
    '方法：错题按知识点点分类，而不是按章节。',
    '步骤：先独立重做错题，再对照解析，最后改写题目条件。',
    '注意：连续三次做对的错题移出待复习清单。',
    '原则：每周固定一个时间块专门处理错题本。',
    '',
    '## 方法三', '',
    '要求：向他人讲解之前先自己完整推演一遍。',
    '方法：讲解时先给整体框架，再补细节例子。',
    '步骤：先讲问题背景，再讲解法，最后讲容易错的地方。',
    '注意：听众卡住时先回到上一个共同理解点。',
    '原则：讲解结束后立即收集反馈并修订讲稿。',
  ];
  const file = path.join(tmp, 'm5b-notes.md');
  fs.writeFileSync(file, lines.join('\n'), 'utf-8');
  return file;
}

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) {
    throw new Error(`FAIL: ${name}${extra !== undefined ? ' | ' + JSON.stringify(extra) : ''}`);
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

async function launch(tmp, name) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod', GP_OPENMAIC_VENDOR_ROOT: VENDOR_ROOT },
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

function typeOf(s, type) {
  return allObjects(s).filter((o) => o.type === type);
}

async function kernelState(win) {
  const s = await sessionOf(win);
  return {
    generation: s.generation,
    objects: allObjects(s).map((o) => ({ type: o.type, id: o.id })),
  };
}

function fingerprint(state) {
  return JSON.stringify({ generation: state.generation, ids: state.objects.map((o) => `${o.type}:${o.id}`).sort() });
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try { last = await fn(); } catch { last = null; }
    if (last) return last;
    if (Date.now() > deadline) throw new Error(`timeout waiting: ${label}`);
    await sleep(150);
  }
}

/** 导入知识来源文档并确认 n 条知识单元（IPC 直连，无 UI）。返回确认的 unit id 列表。 */
async function seedKnowledgeUnits(app, win, sampleFile, count, tag) {
  const prev = await invoke(app, 'gp:data:syllabus-preview', null, sampleFile, false);
  if (!prev || prev.ok !== true || !prev.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(prev).slice(0, 200));
  const persist = await invoke(app, 'gp:data:syllabus-persist', { previewId: prev.previewId, sourceDigest: prev.sourceDigest });
  if (!persist || persist.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(persist).slice(0, 200));
  const s0 = await sessionOf(win);
  const objs = allObjects(s0);
  const doc = objs.filter((o) => o.type === 'document').find((d) => (d.title || '').includes('互动学习室验收笔记'))
    || objs.filter((o) => o.type === 'document').pop();
  if (!doc) throw new Error('来源文档未落库: ' + JSON.stringify(objs.map((o) => o.type)));
  const preview = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  if (!preview || preview.ok !== true || !(preview.points || []).length) throw new Error('knowledge-preview 失败: ' + JSON.stringify(preview).slice(0, 200));
  const points = preview.points;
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

async function runStatus(win) {
  return win.textContent('[data-m5b="run-status"]');
}

/** 先取主进程只读场景预览（CP+投影预算），再携带 expected_* 三重 CAS 启动场景（第二次短收口语义）。 */
async function previewThenStart(app, anchor, selectedIds, key) {
  const preview = await cmd(app, 'ScenePreview', {
    scene_id: 'learning-room',
    anchor_unit_id: anchor,
    selected_ids: selectedIds,
  }, `${key}-preview`);
  if (!preview || preview.ok !== true || !preview.context_package || !preview.projection) {
    return { ok: false, code: 'ERR_SCENE_PREVIEW_UNAVAILABLE', preview };
  }
  return cmd(app, 'SceneStart', {
    scene_id: 'learning-room',
    anchor_unit_id: anchor,
    selected_ids: selectedIds,
    expected_commitment: preview.context_package.selection_commitment,
    expected_generation: preview.context_package.generation,
    expected_projection: { delivered_ids: preview.projection.delivered_ids },
  }, `${key}-start`);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m5b-'));
  console.log('[tmp] ' + tmp);
  let app = null;
  let win = null;
  try {
    ({ app, win } = await launch(tmp, 'm5b-main'));
    const mainPid = await app.evaluate(() => process.pid);

    // ---- 种子：15 条已确认知识（临时样例文档 16 个知识点，取前 15） ----
    const sampleFile = writeSampleNotes(tmp);
    const unitIds = await seedKnowledgeUnits(app, win, sampleFile, 15, 'm5b-seed');
    ok('M5B-0 种子知识单元就位（15 条 confirmed）', unitIds.length === 15, unitIds.length);
    const anchor = unitIds[0];

    // ---- 1) SceneDescribe：pinned 引擎 + fail-closed 权限 + 不泄路径 ----
    const desc = await cmd(app, 'SceneDescribe', {}, 'm5b-desc-1');
    ok('M5B-1 SceneDescribe 返回 pinned 引擎（commit/adapter/网络关闭）',
      desc.ok === true && desc.engine.commit_sha === PINNED_SHA && desc.engine.adapter_version === 'm5b-adapter-v1'
      && desc.capability.network_access.enabled === false && desc.scene.max_candidates === 2,
      { engine: desc.engine, capability: desc.capability });
    ok('M5B-2 SceneDescribe 不泄漏 vendor 路径/盘符', !/[A-Za-z]:[\\/]/.test(JSON.stringify(desc)) && !JSON.stringify(desc).includes('openmaic-vendor'));
    ok('M5B-3 引擎已配置（vendor 就绪）', desc.engine.vendor_configured === true);

    // ---- 2) UI：进入场景页，引擎边界可见 ----
    // S1 IA：场景不再是独立一级导航，改走「工作空间 → 长期场景」子项。
  await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
  await win.locator('.gp-sidebar-children [data-page="scenes"]').first().click();
    await win.locator('[data-testid="gp-scene-prototype-open"]').click().catch(() => {});
    await win.waitForSelector('#gp-scene-prototype', { timeout: 20000 });
    await win.waitForSelector('[data-m5b="engine-info"]', { timeout: 10000 });
    const engineText = await win.textContent('[data-m5b="engine-info"]');
    ok('M5B-4 引擎信息卡：固定版本/网络关闭/模型如实标注/产物验真/不写长期记忆',
      engineText.includes('OpenMAIC') && engineText.includes(PINNED_SHA.slice(0, 12))
      && engineText.includes('网络：关闭') && engineText.includes('本地确定性测试双')
      && engineText.includes('SHA-256 验真') && engineText.includes('不会写入长期记忆'),
      engineText.slice(0, 200));
    ok('M5B-5 未配置 vendor 时会明示缺失（当前已配置则不出现）', (await win.$$('[data-m5b="vendor-missing"]')).length === 0);

    // ---- 3) UI：显式选材料 → 主进程编译 CP 预览 ----
    await win.click(`[data-m5b="anchor"][data-m5b-anchor="${anchor}"]`);
    await win.click(`[data-m5b="material"][data-m5b-material="${unitIds[1]}"]`);
    await win.click(`[data-m5b="material"][data-m5b-material="${unitIds[2]}"]`);
    await win.waitForSelector('[data-m5b="preview"]', { timeout: 10000 });
    // 预览收敛：等待 UI 预览承诺等于主进程对"最终选择组合"的编译结果（防乱序响应的陈旧预览覆盖）
    const expectedPreview = await cmd(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'knowledge_review', anchor: { type: 'knowledge_unit', id: anchor }, selected_ids: [unitIds[1], unitIds[2]],
    }, 'm5b-preview-expected');
    ok('M5B-6a 预览凭据可经 IPC 复算（主进程单一权威）', expectedPreview.ok === true && /^sha256:[0-9a-f]{64}$/.test(expectedPreview.context_package.selection_commitment), expectedPreview.ok);
    const expectedCommitment = expectedPreview.context_package.selection_commitment;
    await waitFor(async () => (await win.getAttribute('[data-m5b="preview"]', 'data-m5b-preview-commitment')) === expectedCommitment, 10000, 'preview commitment converged to final selection');
    const previewCommitment = await win.getAttribute('[data-m5b="preview"]', 'data-m5b-preview-commitment');
    ok('M5B-6 预览卡展示主进程编译的选定承诺（sha256 绑定）', previewCommitment === expectedCommitment, previewCommitment);
    // 第二次短收口 P0-2：投影预算在点击"开始"之前可见（送达项/拦下项/字节数）
    await win.waitForSelector('[data-m5b="projection-budget"]', { timeout: 10000 });
    const budgetText = await win.textContent('[data-m5b="projection-budget"]');
    ok('M5B-6b 投影预算启动前可见（送达/拦下/字节上限）',
      budgetText.includes('送达') && budgetText.includes('拦下') && budgetText.includes('KB') && budgetText.includes('上限'), budgetText.slice(0, 200));

    // ---- 4) 启动真实 OpenMAIC Worker 运行 ----
    const beforeRun = await kernelState(win);
    await win.click('[data-m5b="start-run"]');
    await win.waitForSelector('[data-m5b="run"], [data-m5b="error"]', { timeout: 15000 });
    const startBanner = await win.$$('[data-m5b="error"]');
    if (startBanner.length > 0) {
      throw new Error('场景启动失败，UI 错误横幅：' + (await win.textContent('[data-m5b="error"]')));
    }
    await win.waitForSelector('[data-m5b="run"]', { timeout: 10000 });
    await waitFor(async () => (await runStatus(win)).includes('已完成'), 60000, 'OpenMAIC run completed');
    ok('M5B-7 真实引擎运行完成（状态=已完成）', true);

    // ---- 5) 候选托盘：≤2 条真实候选（非模拟、绑定 CP） ----
    const candIds = await win.$$eval('[data-m5b="candidate"]', (els) => els.map((e) => e.getAttribute('data-m5b-candidate')));
    ok('M5B-8 产出至多两条候选（本片=2）', candIds.length === 2, candIds.length);
    const candTypes = await win.$$eval('[data-m5b="candidate"]', (els) => els.map((e) => e.getAttribute('data-m5b-candidate-type')));
    ok('M5B-9 候选类型为 learning_outline + action_step', candTypes.includes('learning_outline') && candTypes.includes('action_step'), candTypes);
    const cand0Text = await win.textContent('[data-m5b="candidate"]');
    ok('M5B-10 候选不是模拟候选（真实引擎标注 + 来源/事实推断边界）',
      cand0Text.includes('真实引擎') && !cand0Text.includes('模拟候选') && cand0Text.includes('来源') && cand0Text.includes('事实'), cand0Text.slice(0, 160));

    // ---- 6) Worker 真实执行证据 ----
    const runView = await cmd(app, 'SceneStatus', { run_id: (await win.getAttribute('[data-m5b="run"]', 'data-m5b-run-id')) || '' }, 'm5b-status-1').catch(() => null);
    const statusRes = runView && runView.ok ? runView : null;
    const evidence = statusRes && statusRes.worker_evidence;
    ok('M5B-11 Worker 证据：独立子进程 PID ≠ 主进程 PID + pinned commit + 组件',
      Boolean(evidence) && evidence.pid > 0 && evidence.pid !== mainPid && evidence.commit_sha === PINNED_SHA
      && (evidence.components || []).includes('@openmaic/generation'),
      { mainPid, evidence });

    // ---- 7) 用户裁决：接受 1 拒绝 1；内核零写入 ----
    await win.click('[data-m5b="candidate"] [data-m5b="accept"]');
    await win.click('[data-m5b="candidate"]:nth-child(2) [data-m5b="reject"]');
    await waitFor(async () => {
      const t = await win.textContent('[data-m5b="candidates"]');
      return t.includes('已接受') && t.includes('已拒绝');
    }, 10000, 'decisions recorded');
    const afterDecide = await kernelState(win);
    ok('M5B-12 裁决只记会话内计数，内核零变化（晋升留 M5D）', fingerprint(beforeRun) === fingerprint(afterDecide));

    // ---- 8) 退出：SceneReceipt + 权限收敛 ----
    const runIdAttr = await win.getAttribute('[data-m5b="run"]', 'data-m5b-run-id');
    await win.click('[data-m5b="exit-scene"]');
    await win.waitForSelector('[data-m5b="receipt"]', { timeout: 10000 });
    const receiptStatus = await win.getAttribute('[data-m5b="receipt"]', 'data-m5b-receipt-status');
    const receiptText = await win.textContent('[data-m5b="receipt"]');
    ok('M5B-13 SceneReceipt：status=completed + 计数（产出2/接受1/拒绝1）+ 权限收敛',
      receiptStatus === 'completed' && receiptText.includes('产出 2') && receiptText.includes('接受 1') && receiptText.includes('拒绝 1')
      && receiptText.includes('temporary_permissions_revoked=true'),
      { receiptStatus, receiptText: receiptText.slice(0, 240) });
    ok('M5B-14 SceneReceipt 绑定 Worker 证据且无正文/路径/密钥',
      receiptText.includes('Worker：PID') && !/[A-Za-z]:[\\/]/.test(receiptText) && !/openmaic-vendor/i.test(receiptText) && !/api[_-]?key/i.test(receiptText)
      && !receiptText.includes('间隔重复'),
      receiptText.slice(0, 200));
    const closedStatus = await cmd(app, 'SceneStatus', { run_id: runIdAttr }, 'm5b-status-closed');
    ok('M5B-15 退出后运行不可再访问（权限收敛）', closedStatus && closedStatus.ok === false && closedStatus.code === 'ERR_SCENE_RUN_UNKNOWN', closedStatus);

    // ---- 9) 反例：>12 项显式选择 → 超限进 blocked（不静默截断） ----
    const overflow = await previewThenStart(app, anchor, unitIds.slice(1), 'm5b-overflow');
    ok('M5B-16 超过 12 项：启动成功但超限项全部进 blocked_items',
      overflow.ok === true && overflow.context_package.selected_count === 12
      && overflow.context_package.blocked_items.length === unitIds.length - 12
      && overflow.context_package.blocked_items.every((b) => b.reason_code === 'CONTEXT_DRAFT_LIMIT_EXCEEDED'),
      { selected: overflow.context_package && overflow.context_package.selected_count, blocked: overflow.context_package && overflow.context_package.blocked_items.length });
    await cmd(app, 'SceneExit', { run_id: overflow.run_id }, 'm5b-exit-overflow');

    // ---- 10) 反例：预览身份不一致（CAS）→ ERR_SCENE_PREVIEW_STALE，Worker 零启动 ----
    const forged = 'sha256:' + 'f'.repeat(64);
    const forgedRes = await cmd(app, 'SceneStart', {
      scene_id: 'learning-room',
      anchor_unit_id: anchor,
      selected_ids: [unitIds[1]],
      expected_commitment: forged,
      expected_generation: 999,
    }, 'm5b-start-forged');
    ok('M5B-17 预览后来源/代数漂移：启动被拒（ERR_SCENE_PREVIEW_STALE），不签票不启动 Worker',
      forgedRes && forgedRes.ok === false && forgedRes.code === 'ERR_SCENE_PREVIEW_STALE' && !forgedRes.run_id,
      forgedRes);

    // ---- 11) 反例：错 scene_id / 空白 selected 的 anchor 缺失 fail-closed ----
    const badScene = await cmd(app, 'SceneStart', { scene_id: 'world-monitor', anchor_unit_id: anchor, selected_ids: [] }, 'm5b-start-badscene');
    ok('M5B-18 未登记场景 id 被拒（ERR_SCENE_UNKNOWN）', badScene && badScene.ok === false && badScene.code === 'ERR_SCENE_UNKNOWN', badScene);
    const badAnchor = await cmd(app, 'SceneStart', { scene_id: 'learning-room', anchor_unit_id: '00000000-0000-4000-8000-000000000000', selected_ids: [] }, 'm5b-start-badanchor');
    ok('M5B-19 不存在/未确认锚点被拒（CP 编译 fail-closed）', badAnchor && badAnchor.ok === false && badAnchor.code === 'ERR_SCENE_CONTEXT_PACKAGE', badAnchor);

    // ---- 12) 冷重启：场景不复活、候选不复活、内核一致 ----
    const beforeRestart = await kernelState(win);
    await app.close();
    app = null;
    ({ app, win } = await launch(tmp, 'm5b-main'));
    // S1 IA：场景不再是独立一级导航，改走「工作空间 → 长期场景」子项。
  await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
  await win.locator('.gp-sidebar-children [data-page="scenes"]').first().click();
    await win.locator('[data-testid="gp-scene-prototype-open"]').click().catch(() => {});
    await win.waitForSelector('#gp-scene-prototype', { timeout: 20000 });
    await win.waitForSelector('[data-m5b="engine-info"]', { timeout: 10000 });
    ok('M5B-20 冷重启后无运行中场景/候选托盘/回执残留',
      (await win.$$('[data-m5b="run"]')).length === 0 && (await win.$$('[data-m5b="receipt"]')).length === 0);
    const afterRestart = await kernelState(win);
    ok('M5B-21 冷重启后内核对象与重启前一致（场景零内核写入）', fingerprint(beforeRestart) === fingerprint(afterRestart));

    console.log(`VERIFY_M5B_SCENE_E2E_PASS (${pass} assertions)`);
  } finally {
    if (app) await app.close().catch(() => {});
  }
})().catch((e) => {
  console.error(e && e.message ? e.message : e);
  process.exit(1);
});
