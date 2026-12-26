'use strict';
/**
 * W3「桌面自用 · UI 精修」真机端到端（Electron + 隔离 profile，零仓库写入）。
 *
 * 覆盖开工卡四件事：
 *   1 主路径统一：工作台完整主链（推荐→装配→确认→运行→创建行动）+ saved 后
 *     「去「此刻」完成它」导航按钮真实切页。
 *   2 视觉精修：卡片背景实底化（非 transparent）、placeholder 对比度（muted）、
 *     工作台沙漏背景让位（backdrop opacity=0.5）；明/暗双主题截图存证。
 *   3 卡住出路：空推荐 →「去知识库补充资料」导航；回看对象被擦除 →
 *     gp-backflow-stale 如实提示（不静默退化）。
 *   4 验收入口：侧栏档案徽标（存储模式 + 档案目录）常驻可见；冷重启后
 *     徽标仍在、复盘仍可读回。
 * 附：recordVideo 连续录屏 + 明暗截图落 artifacts/w3-signoff/。
 *
 * 运行：node scripts/verify-w3-desktop-polish.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const SIGNOFF_DIR = path.join(ROOT, 'artifacts', 'w3-signoff');

const CH_CMD = 'gp:data:command';
const CH_ERASURE_REQUESTS = 'gp:data:erasure-requests';
const CH_ERASURE_STATUS = 'gp:data:erasure-status';
const CH_EXECUTE_ERASURE = 'gp:data:execute-erasure';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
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
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
    } finally {
      dialog.showOpenDialog = prev;
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled });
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

async function launch(tmp, name, videoDir) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'],
    recordVideo: videoDir ? { dir: videoDir, size: { width: 1440, height: 900 } } : undefined,
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return { app, win, ud };
}

async function session(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}

const objects = (s) => ((s && s.projection && s.projection.objects) || []);
const activeActions = (s) => objects(s).filter((o) => o.type === 'action' && o.status === 'active');
const reflectionsOf = (s) => objects(s).filter((o) => o.type === 'reflection');
const actionById = (s, id) => objects(s).find((o) => o.type === 'action' && o.id === id) || null;

async function seedAction(app, title, key, opts) {
  const created = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local',
    input: { title }, idempotencyKey: key + '-create',
  });
  if (!created || created.ok !== true) throw new Error('CreateAction 失败: ' + JSON.stringify(created).slice(0, 200));
  const actionId = created.object.id;
  if (opts && opts.done) {
    const done = await invoke(app, CH_CMD, {
      command: 'CompleteAction', scope: 'local',
      input: { completion_mode: 'direct', action_id: actionId },
      idempotencyKey: key + '-done',
    });
    if (!done || done.ok !== true) throw new Error('CompleteAction 失败: ' + JSON.stringify(done).slice(0, 200));
  }
  if (opts && opts.reflection) {
    const refl = await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: actionId, content: opts.reflection, reflection_source: 'freeform' },
      idempotencyKey: key + '-refl',
    });
    if (!refl || refl.ok !== true) throw new Error('AddReflection 失败: ' + JSON.stringify(refl).slice(0, 200));
  }
  return actionId;
}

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

function completeBtnFor(win, title) {
  return win.locator('div')
    .filter({ hasText: title })
    .filter({ has: win.locator('button[aria-label="标记完成"]') })
    .last()
    .locator('button[aria-label="标记完成"]');
}

const SYLLABUS = [
  '# 数学建模课程大纲', '',
  '## 课程安排', '',
  '第 1 讲：数学建模流程与问题定义',
  '第 2 讲：变量关系、模型假设与检验', '',
  '## 本周作业', '',
  '作业一：完成一次完整的数学建模时间规划练习，截止 2026-12-20。',
  '作业二：完成数学建模作业二的模型检验与灵敏度分析，截止 2026-12-22。', '',
  '要求：先画变量关系图，把模型假设写清楚，再开始检验模型。', '',
].join('\n');

const ACTION_C_TITLE = '完成一次灵敏度分析练习';
const RESULT_C = '把灵敏度分析练习做完了，整理出三个关键因子的清单。';
const JUDGMENT_C = '这次灵敏度分析练习让我确认：先固定其他变量、每次只动一个因子，归因才可靠。';
const ACTION_D_TITLE = '整理相册并备份原始文件';
const REFLECTION_D = '归档前先备份原始文件，目录命名统一带上日期，之后回溯会省很多时间。';

async function main() {
  console.log('\n── W3 桌面自用 UI 精修真机端到端（主链 + 视觉 + 出路 + 验收入口）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-w3-polish-e2e-'));
  fs.mkdirSync(SIGNOFF_DIR, { recursive: true });
  const videoDir = path.join(tmp, 'video');
  fs.mkdirSync(videoDir, { recursive: true });
  let app = null;
  let win = null;
  try {
    const syllabusFile = path.join(tmp, 'syllabus.md');
    fs.writeFileSync(syllabusFile, SYLLABUS, 'utf8');
    const u = await launch(tmp, 'ud-w3', videoDir);
    app = u.app;
    win = u.win;
    const sess = () => session(win);
    win.on('pageerror', (e) => console.log('[pageerror]', String(e && e.message || e).slice(0, 200)));

    /* ══ V1 档案徽标（验收入口）：存储模式 + 档案目录一眼可见 ══ */
    const badge = win.locator('[data-test-id="gp-storage-badge"]').first();
    await badge.waitFor({ state: 'visible', timeout: 15000 });
    const badgeText = (await badge.textContent()) || '';
    ok('V1 侧栏档案徽标显示存储模式与本机档案（文件模式 · 本机档案）',
      /文件模式/.test(badgeText) && /(本机档案|growth-data)/.test(badgeText), badgeText.trim());
    const badgeTitle = (await badge.getAttribute('title')) || '';
    ok('V1b 徽标悬停含完整数据目录路径', /growth-data/.test(badgeTitle), badgeTitle);

    /* ══ V2 主链：大纲 → 行动 → 知识播种 → 工作台创建行动（W2 同链回归）══ */
    await win.click('#gp-sidebar-syllabus');
    await win.waitForSelector('#gp-syllabus-panel', { timeout: 10000 });
    // S3 起课程大纲走 renderer 侧全格式解码（docx/pdf/xlsx…），不再 mock 主进程 dialog：
    // 直接把文件交给隐藏 input，等价于用户在选择器里选中这份大纲。
    await win.locator('#gp-syllabus-file').setInputFiles(syllabusFile);
    await win.waitForFunction(() => document.querySelectorAll('[data-candidate-id]').length === 2, null, { timeout: 15000 });
    await win.click('#gp-syllabus-persist');
    await win.waitForFunction(() => /已保存来源/.test(document.getElementById('gp-syllabus-status')?.textContent || ''), null, { timeout: 10000 });
    for (let i = 0; i < 2; i += 1) {
      await win.waitForFunction(() => document.querySelector('button[data-confirm-id]:not([disabled])') !== null, null, { timeout: 10000 });
      const btn = await win.$('button[data-confirm-id]:not([disabled])');
      await btn.click();
      await win.waitForFunction(() => /已确认/.test(document.getElementById('gp-syllabus-status')?.textContent || ''), null, { timeout: 10000 });
    }
    ok('V2 大纲链确认两条行动（主链入口可用）', activeActions(await sess()).length >= 2);
    await win.locator('button[aria-label="关闭安排表"]').click();
    await win.waitForTimeout(400);

    const notesFile = path.join(tmp, 'w3-notes.md');
    fs.writeFileSync(notesFile, [
      '# 数学建模灵敏度分析笔记', '',
      '## 灵敏度分析', '',
      '要求：数学建模的灵敏度分析要先固定其他变量，每次只调整一个因子。',
      '方法：对每个关键因子做扰动，记录结果变化并按影响排序。',
      '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总灵敏度排序。',
      '注意：灵敏度分析前必须确认基线模型已经通过检验。',
      '原则：灵敏度排序要回看变量关系图，防止漏掉耦合因子。', '',
      '## 时间规划', '',
      '要求：数学建模时间规划要把建模、求解、写作三段分开排期。',
      '方法：按三天节奏排：第一天建模，第二天求解，第三天写作与检验。',
      '步骤：先列任务清单，再逐项估时，最后留出半天缓冲。',
      '注意：时间规划要包含数据清洗与格式检查的时间。',
      '原则：每轮迭代后更新剩余任务的排期。', '',
    ].join('\n'), 'utf8');
    const kPrev = await invoke(app, 'gp:data:syllabus-preview', null, notesFile, false);
    if (!kPrev || kPrev.ok !== true || !kPrev.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(kPrev).slice(0, 200));
    const kPersist = await invoke(app, 'gp:data:syllabus-persist', { previewId: kPrev.previewId, sourceDigest: kPrev.sourceDigest });
    if (!kPersist || kPersist.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(kPersist).slice(0, 200));
    const seedDoc = objects(await sess()).filter((o) => o.type === 'document')
      .find((d) => (d.title || '').includes('灵敏度分析笔记'))
      || objects(await sess()).filter((o) => o.type === 'document').pop();
    const kPreview = await invoke(app, 'gp:data:knowledge-preview', { document_id: seedDoc.id });
    if (!kPreview || kPreview.ok !== true || !(kPreview.points || []).length) {
      throw new Error('knowledge-preview 失败: ' + JSON.stringify(kPreview).slice(0, 200));
    }
    const relevantPoints = kPreview.points.filter((p) => /数学建模/.test(p.content || ''));
    const kPoints = (relevantPoints.length >= 3 ? relevantPoints : kPreview.points).slice(0, 3);
    for (let i = 0; i < kPoints.length; i += 1) {
      const p = kPoints[i];
      const propose = await invoke(app, CH_CMD, {
        command: 'ProposeKnowledgeUnit', scope: 'local',
        input: {
          source_document_id: seedDoc.id, source_digest: kPreview.source_digest, content: p.content,
          knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
          char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
        },
        idempotencyKey: `w3-ku-propose-${i}`,
      });
      if (!propose || propose.ok !== true) throw new Error(`ProposeKnowledgeUnit#${i} 失败: ` + JSON.stringify(propose).slice(0, 200));
      const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
      const confirm = await invoke(app, CH_CMD, {
        command: 'ConfirmKnowledgeUnit', scope: 'local',
        input: { proposal_id: proposalId }, idempotencyKey: `w3-ku-confirm-${i}`,
      });
      if (!confirm || confirm.ok !== true) throw new Error(`ConfirmKnowledgeUnit#${i} 失败: ` + JSON.stringify(confirm).slice(0, 200));
    }
    ok('V2b 知识单元播种 ≥1（工作台锚点可用）',
      objects(await sess()).filter((o) => o.type === 'knowledge_unit' && o.status === 'active').length >= 1);

    /* ══ V3–V6 视觉断言：卡片实底 / placeholder 对比度 / 沙漏让位 ══ */
    await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').first().click();
    await win.locator('textarea').first().waitFor({ state: 'visible', timeout: 10000 });
    const hero = win.locator('.gp-hero-backdrop').first();
    await hero.waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
    const backdropOpacity = await win.evaluate(() => {
      const el = document.querySelector('.gp-hero-backdrop');
      return el ? getComputedStyle(el).opacity : null;
    });
    // 「让位」是可读性要求，不是某个具体小数：只要不高于半透明就算退到背后。
    // 写死等值曾把一次正当的视觉调整（云端时间场 .2）判成回归。
    const backdropNumeric = backdropOpacity === null ? null : Number(backdropOpacity);
    ok('V3 工作台沙漏背景让位（backdrop opacity ≤ 0.5）',
      backdropNumeric !== null && Number.isFinite(backdropNumeric) && backdropNumeric <= 0.5,
      'opacity=' + backdropOpacity);
    const pageAttr = await win.evaluate(() => document.documentElement.dataset.gpPage);
    ok('V3b data-gp-page=workbench 已写到 html（页面级让位生效前提）', pageAttr === 'workbench', String(pageAttr));
    const cardBg = await win.evaluate(() => {
      const el = document.querySelector('[data-test-id="gp-backflow-panel"]') || document.querySelector('section');
      return el ? getComputedStyle(el).backgroundColor : null;
    });
    const alphaOf = (c) => {
      if (!c || c === 'transparent') return 0;
      const m = /\/\s*([\d.]+)\s*\)/.exec(c); // color(srgb r g b / a) 或 rgba(r, g, b, a)
      if (m) return parseFloat(m[1]);
      return /^rgb\(/.test(c) ? 1 : -1;
    };
    ok('V4 工作台卡片背景实底化（非透明，沙漏不再直透）', alphaOf(cardBg) >= 0.9, 'bg=' + cardBg);
    const placeholderColor = await win.evaluate(() => {
      const ta = document.querySelector('textarea');
      return ta ? getComputedStyle(ta, '::placeholder').color : null;
    });
    ok('V5 输入框 placeholder 用 muted 对比度（浅色=#6F6A62）',
      placeholderColor === 'rgb(111, 106, 98)', 'color=' + placeholderColor);
    const btnClassOk = await win.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find((x) => (x.textContent || '').includes('找相关资料'));
      return b ? b.className : null;
    });
    ok('V6 主按钮走全局 gp-btn-primary 类（按钮体系统一）', btnClassOk === 'gp-btn-primary', String(btnClassOk));

    /* ══ V7–V10 主链续：推荐→装配→确认→运行→创建行动 C ══ */
    await win.locator('textarea').first().fill('我要准备数学建模比赛，先做一次灵敏度分析练习');
    await win.locator('button', { hasText: '找相关资料' }).first().click();
    const recSection = win.locator('section', { hasText: '这次用哪些资料' }).first();
    await recSection.waitFor({ state: 'visible', timeout: 20000 });
    const checkboxCount = await recSection.locator('input[type="checkbox"]').count();
    for (let i = 0; i < checkboxCount; i += 1) {
      await recSection.locator('input[type="checkbox"]').nth(i).check().catch(() => {});
    }
    ok('V7 推荐区出现可勾选材料/能力', checkboxCount > 0, 'checkboxes=' + checkboxCount);
    await win.locator('button', { hasText: '查看发送内容' }).first().click();
    await win.locator('button', { hasText: '确认发送内容' }).first().waitFor({ state: 'visible', timeout: 20000 });
    await win.locator('button', { hasText: '确认发送内容' }).first().click();
    const authLabel = win.locator('label', { hasText: '授权本次云端发送' }).first();
    await authLabel.waitFor({ state: 'visible', timeout: 20000 });
    await authLabel.locator('input[type="checkbox"]').check();
    await win.locator('button', { hasText: '授权并启动运行' }).first().click();
    await win.locator('section', { hasText: '编辑草稿' }).first().waitFor({ state: 'visible', timeout: 90000 });
    await win.locator('label', { hasText: '行动标题' }).first().locator('input').fill(ACTION_C_TITLE);
    await win.locator('button', { hasText: '创建行动' }).first().click();
    await win.locator('section', { hasText: '行动已创建' }).first().waitFor({ state: 'visible', timeout: 20000 });
    const actionC = activeActions(await sess()).find((o) => (o.title || '') === ACTION_C_TITLE);
    ok('V8 工作台确认创建的行动 C 已入权威库', !!actionC && actionC.action_status === 'pending', actionC && actionC.id);

    /* ══ V9 saved 后导航出路：去「此刻」完成它 ══ */
    const gotoNow = win.locator('button', { hasText: '去「此刻」完成它' }).first();
    await gotoNow.waitFor({ state: 'visible', timeout: 10000 });
    await gotoNow.click();
    await win.waitForFunction(() => document.documentElement.dataset.gpPage === 'now', null, { timeout: 10000 });
    ok('V9 saved 引导按钮真实导航到「此刻」页', true);

    /* ══ V10 行动 C 完成 + 复盘（为回看与重启读回供素材）══ */
    /* 「更多安排」现在默认收起，先真实展开一次再操作明细行。 */
    {
      const box = win.locator('details.gp-now-details').first();
      if (await box.count() && !(await box.evaluate((node) => node.open))) {
        await box.locator('summary').click();
        await win.waitForTimeout(200);
      }
    }
    const cbC = completeBtnFor(win, ACTION_C_TITLE);
    await cbC.waitFor({ state: 'visible', timeout: 15000 });
    await cbC.click();
    await win.waitForTimeout(400);
    await win.locator('[aria-label="完成方式"] button', { hasText: '留一句' }).first().click();
    await win.locator('textarea[placeholder^="比如"]').first().fill(RESULT_C);
    await win.locator('button.gp-btn-primary').filter({ hasText: '完成' }).last().click();
    await waitFor(async () => {
      const a = actionById(await sess(), actionC.id);
      return a && a.action_status === 'done' && a.completion_mode === 'brief';
    }, 15000, '行动 C brief 完成');
    await win.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    await win.locator('button', { hasText: '本周复盘' }).first().click();
    await win.locator('button', { hasText: '自己写复盘' }).first().click();
    const chipC = win.locator('button[aria-pressed]', { hasText: '灵敏度分析练习' }).first();
    await chipC.waitFor({ state: 'visible', timeout: 15000 });
    await chipC.click();
    await win.locator('textarea').first().fill(JUDGMENT_C);
    await win.locator('button', { hasText: '保存复盘' }).first().click();
    await waitFor(async () => !(await win.locator('button', { hasText: '保存复盘' }).first().isVisible().catch(() => false)),
      15000, '行动 C 复盘弹窗关闭');
    ok('V10 行动 C 完成说明与判断均落权威存储',
      reflectionsOf(await sess()).some((r) => r.action_ref_id === actionC.id && r.content === JUDGMENT_C)
      && reflectionsOf(await sess()).some((r) => r.action_ref_id === actionC.id && r.content === RESULT_C));

    /* ══ V11 明暗双主题截图 + 深色下卡片仍实底（明暗都可读）══ */
    await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').first().click();
    await win.locator('[data-test-id="gp-backflow-panel"]').first().waitFor({ state: 'visible', timeout: 15000 });
    await win.waitForTimeout(600);
    await win.screenshot({ path: path.join(SIGNOFF_DIR, 'w3-workbench-light.png') });
    await win.evaluate(() => {
      localStorage.setItem('gp:dark', '1');
      localStorage.setItem('gp:appearance', JSON.stringify({
        orbShape: 'circle', accentColor: '#C84B2B', dark: true, paperTexture: true,
        theme: 'ink-journal', breathIntensity: 'soft', ringIntensity: 'soft',
      }));
    });
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').first().click();
    await win.locator('[data-test-id="gp-backflow-panel"]').first().waitFor({ state: 'visible', timeout: 15000 });
    await win.waitForTimeout(600);
    const darkCardBg = await win.evaluate(() => {
      const el = document.querySelector('[data-test-id="gp-backflow-panel"]') || document.querySelector('section');
      return el ? getComputedStyle(el).backgroundColor : null;
    });
    ok('V11 深色主题下卡片背景仍实底（非透明）', alphaOf(darkCardBg) >= 0.9, 'bg=' + darkCardBg);
    await win.screenshot({ path: path.join(SIGNOFF_DIR, 'w3-workbench-dark.png') });
    // 切回浅色（后续断言与截图基准一致）
    await win.evaluate(() => {
      localStorage.setItem('gp:dark', '0');
      localStorage.setItem('gp:appearance', JSON.stringify({
        orbShape: 'circle', accentColor: '#C84B2B', dark: false, paperTexture: true,
        theme: 'ink-journal', breathIntensity: 'soft', ringIntensity: 'soft',
      }));
    });
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').first().click();
    await win.locator('[data-test-id="gp-backflow-panel"]').first().waitFor({ state: 'visible', timeout: 15000 });

    /* ══ V12 卡住出路 2：空推荐 → 去知识库补充资料（真实导航）══ */
    await win.locator('textarea').first().fill('帮我写一首关于四季更替的现代诗');
    await win.locator('button', { hasText: '找相关资料' }).first().click();
    const recSection2 = win.locator('section', { hasText: '这次用哪些资料' }).first();
    await recSection2.waitFor({ state: 'visible', timeout: 20000 });
    const emptyHint = recSection2.locator('span', { hasText: '现有资料里没有与这句需求明显相关的材料' }).first();
    await emptyHint.waitFor({ state: 'visible', timeout: 10000 });
    const gotoKnowledge = recSection2.locator('button', { hasText: '去知识库补充资料' }).first();
    await gotoKnowledge.waitFor({ state: 'visible', timeout: 10000 });
    await gotoKnowledge.click();
    await win.waitForFunction(() => document.documentElement.dataset.gpPage === 'knowledge', null, { timeout: 10000 });
    ok('V12 空推荐给出路：去知识库补充资料按钮真实导航', true);

    /* ══ V13–V14 冷重启读回：徽标仍在、复盘仍可读 ══ */
    await app.close(); app = null; win = null;
    await promoteToTripleInMain(u.ud, tmp);
    const u2 = await launch(tmp, 'ud-w3', null);
    app = u2.app;
    win = u2.win;
    const sess2 = () => session(win);
    await win.locator('[data-test-id="gp-storage-badge"]').first().waitFor({ state: 'visible', timeout: 15000 });
    ok('V13 冷重启后档案徽标仍常驻', /文件模式/.test((await win.locator('[data-test-id="gp-storage-badge"]').first().textContent()) || ''));
    await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').first().click();
    const sel2 = win.locator('[data-test-id="gp-backflow-select"]').first();
    await sel2.waitFor({ state: 'visible', timeout: 15000 });
    await sel2.selectOption({ label: (await sel2.locator('option', { hasText: '灵敏度分析练习' }).first().textContent()) });
    await win.locator('[data-test-id="gp-backflow-review"]').first().waitFor({ state: 'visible', timeout: 10000 });
    const judgmentAfter = await win.locator('[data-test-id="gp-backflow-judgment"]').first().textContent();
    ok('V14 冷重启后行动 C 的判断仍可读回（文件权威层）', /先固定其他变量/.test(judgmentAfter || ''), judgmentAfter);
    ok('V14b 重启后权威层行动与复盘完整',
      actionById(await sess2(), actionC.id).action_status === 'done'
      && reflectionsOf(await sess2()).some((r) => r.action_ref_id === actionC.id && r.content === RESULT_C));

    /* ══ V15–V17 卡住出路 1：出处失效 → 如实提示（不静默退化；擦除门要求已迁移激活，故置于冷重启后）══ */
    const actionDId = await seedAction(app, ACTION_D_TITLE, 'w3-seed-d', { done: true, reflection: REFLECTION_D });
    ok('V15 对照组 D（普通行动+复盘）已播种', !!actionDId);
    await win.waitForTimeout(5200); // 等 generation 轮询带进 renderer 读模型
    const sel = win.locator('[data-test-id="gp-backflow-select"]').first();
    const labelD = await sel.locator('option', { hasText: ACTION_D_TITLE }).first().textContent();
    await sel.selectOption({ label: labelD });
    await win.waitForTimeout(300);
    ok('V15b 手动选中 D 后能回看其判断', /备份原始文件/.test(
      (await win.locator('[data-test-id="gp-backflow-judgment"]').first().textContent()) || ''));
    const regD = await invoke(app, CH_CMD, {
      command: 'RequestErasure', scope: 'local',
      input: {
        subject_ref: 'action:' + actionDId, scope_kind: 'single_object',
        target_kinds: ['growth_object', 'content_body'], hard_delete: false,
        reason: 'W3 桌面自用验收：出处失效后回看面板如实提示',
      },
      idempotencyKey: 'w3-erase-d',
    });
    ok('V16 对照组来源擦除登记成功且 ready', regD && regD.ok === true && regD.execution_availability === 'ready',
      'code=' + ((regD && (regD.code || regD.execution_availability)) ?? null));
    const reqDObj = (regD.objects || []).find((o) => o.type === 'erasure_request');
    const execD = await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: reqDObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    ok('V16b 对照组来源真实擦除受理', execD && execD.ok === true, 'code=' + ((execD && execD.code) ?? null));
    await waitFor(async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, reqDObj.id);
      const rq = st && st.request;
      return rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle';
    }, 60000, '对照组来源擦除收敛');
    await win.waitForTimeout(13000); // 等 generation 轮询追平读模型
    const staleHint = win.locator('[data-test-id="gp-backflow-stale"]').first();
    await staleHint.waitFor({ state: 'visible', timeout: 20000 });
    ok('V17 出处失效后回看面板出现「原行动已不在当前档案」提示（不静默退化）',
      /原行动已不在当前档案/.test((await staleHint.textContent()) || ''));
    ok('V17b 选择器不再列出被擦行动',
      (await win.locator('[data-test-id="gp-backflow-select"] option', { hasText: ACTION_D_TITLE }).count()) === 0);

    /* ══ 收尾：录屏落 artifacts/w3-signoff/ ══ */
    try {
      const video = win.video();
      await app.close(); app = null; win = null;
      if (video) {
        const vpath = await video.path();
        if (vpath && fs.existsSync(vpath)) {
          fs.copyFileSync(vpath, path.join(SIGNOFF_DIR, 'w3-main-chain.webm'));
          console.log('[VIDEO] 已保存 ' + path.join(SIGNOFF_DIR, 'w3-main-chain.webm'));
        }
      }
    } catch (e) {
      console.log('[VIDEO] 录屏保存跳过: ' + String(e && e.message || e).slice(0, 120));
    }
  } finally {
    if (app) { try { await app.close(); } catch { /* 已退出 */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('\nVERIFY_W3_DESKTOP_POLISH_PASS (' + pass + ' assertions)');
  console.log('SIGNOFF_DIR=' + SIGNOFF_DIR);
}

main().catch((e) => {
  console.error('VERIFY_W3_DESKTOP_POLISH_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
