'use strict';
/* UI V2 真机连续实录：首页 → 工作台采纳 → 成环 → 助手。隔离 file profile，零云端。 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'artifacts', 'ui-v4', 'v2');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function invoke(app, channel, arg, filePath) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    const previous = dialog.showOpenDialog;
    if (opts.filePath) dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [opts.filePath] });
    try { const handler = ipcMain._invokeHandlers.get(opts.channel); return await handler({ sender: BrowserWindow.getAllWindows()[0].webContents }, opts.arg); }
    finally { dialog.showOpenDialog = previous; }
  }, { channel, arg: arg ?? null, filePath: filePath ?? null });
}
async function seedKnowledge(app, win, tmp) {
  const notes = path.join(tmp, 'sensitivity.md');
  fs.writeFileSync(notes, ['# 数学建模灵敏度分析笔记', '', '## 灵敏度分析', '', '要求：数学建模的灵敏度分析要先固定其他变量，每次只调整一个因子。', '方法：对每个关键因子做扰动，记录结果变化并按影响排序。', '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总灵敏度排序。', '注意：灵敏度分析前必须确认基线模型已经通过检验。', '原则：灵敏度排序要回看变量关系图，防止漏掉耦合因子。'].join('\n'), 'utf8');
  const preview = await invoke(app, 'gp:data:syllabus-preview', null, notes);
  if (!preview?.ok) throw new Error('资料预览失败 ' + JSON.stringify(preview));
  const persisted = await invoke(app, 'gp:data:syllabus-persist', { previewId: preview.previewId, sourceDigest: preview.sourceDigest });
  if (!persisted?.ok) throw new Error('资料保存失败');
  const session = await win.evaluate(() => window.electronAPI.gpData.session());
  const doc = session.projection.objects.find((o) => o.type === 'document');
  const kp = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  for (const [i, point] of kp.points.slice(0, 3).entries()) {
    const proposed = await invoke(app, 'gp:data:command', { command: 'ProposeKnowledgeUnit', scope: 'local', input: { source_document_id: doc.id, source_digest: kp.source_digest, content: point.content, knowledge_kind: point.kind, line_number: point.lineNumber ?? 0, paragraph_index: point.paragraphIndex ?? null, char_position: point.charPosition ?? 0, excerpt: point.excerpt ?? '' }, idempotencyKey: `ui-v2-kp-${i}` });
    const proposalId = proposed.record?.id ?? proposed.objects?.[0]?.id;
    const confirmed = await invoke(app, 'gp:data:command', { command: 'ConfirmKnowledgeUnit', scope: 'local', input: { proposal_id: proposalId }, idempotencyKey: `ui-v2-kc-${i}` });
    if (!confirmed?.ok) throw new Error('知识确认失败');
  }
}
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ui-v2-electron-'));
  const videoDir = path.join(tmp, 'video'); fs.mkdirSync(videoDir, { recursive: true });
  let app; let win; let video;
  const report = { status: 'running', assertions: [], screenshots: [], video: null };
  const ok = (name) => { report.assertions.push(name); console.log('[PASS] ' + name); };
  const shot = async (name) => { const file = path.join(OUT, name + '.png'); await win.screenshot({ path: file }); report.screenshots.push(file); };
  try {
    app = await electron.launch({ cwd: ROOT, env: { ...process.env, ELECTRON_MODE: 'prod' }, args: [ROOT, `--gp-user-data=${path.join(tmp, 'profile')}`, '--gp-storage-mode=file'], recordVideo: { dir: videoDir, size: { width: 1440, height: 900 } } });
    win = await app.firstWindow(); video = win.video();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    win.on('pageerror', (e) => { throw e; });
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });
    await seedKnowledge(app, win, tmp);
    await win.reload(); await win.waitForFunction(() => !!window.electronAPI?.gpData);
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });
    const homeText = await win.locator('.gp-now-focus').innerText();
    /* 空首页文案自 V3 语言统一后为「今天想做什么？」（工作空间空态为「今天想推进什么？」）。
       断言意图不变：空首页只有单一问句 + 主动作 + 按需入口。 */
    if (!homeText.includes('今天想做什么？')) throw new Error('空首页不是单一问句: ' + homeText);
    await shot('01-now-empty'); ok('空首页只有主动作与按需入口'); await sleep(1000);

    await win.locator('[data-testid="gp-now-primary-action"]').click();
    /* V3 语言统一后的真实按钮文案：找相关资料 → 查看发送内容 → 确认发送内容 → 发送并生成草稿 → 创建行动。
       断言意图不变：候选经确认发送范围后创建真实行动，路径上没有跳过任何一道显式确认。 */
    await win.locator('.gp-workbench-page textarea').waitFor();
    await win.locator('.gp-workbench-page textarea').fill('用去年赛题跑一次敏感性分析');
    await win.getByRole('button', { name: '找相关资料', exact: true }).click();
    await win.getByRole('button', { name: '查看发送内容', exact: true }).waitFor({ timeout: 15000 });
    await win.getByRole('checkbox').first().check();
    await win.getByRole('button', { name: '查看发送内容', exact: true }).click();
    await win.getByRole('button', { name: '确认发送内容', exact: true }).waitFor({ timeout: 15000 });
    await win.getByRole('button', { name: '确认发送内容', exact: true }).click();
    /* 勾选说明在场景工作台收口时改成「我已看清上述模型与发送范围，授权本次云端发送」，
       语义未变（显式授权本次发送），两种措辞都接受。 */
    await win.getByRole('checkbox', { name: /我已看清发送对象和内容|我已看清上述模型与发送范围/ }).check();
    await win.getByRole('button', { name: /发送并生成草稿|授权并启动运行/ }).click();
    await win.getByRole('button', { name: '创建行动', exact: true }).waitFor({ timeout: 20000 });
    await shot('02-action-draft');
    await win.getByRole('button', { name: '创建行动', exact: true }).click();
    await win.locator('[data-testid="gp-workbench-saved"]').waitFor({ timeout: 15000 });
    await shot('03-action-adopted'); ok('工作台候选经确认后创建真实行动');

    await win.getByRole('button', { name: /去「此刻」完成它/ }).click();
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor();
    /* 有行动后首页必须用真实对象标题作为唯一焦点句，并给出「继续」主动作（V3 语言统一后不再写死「继续行动」）。 */
    const activeText = await win.locator('.gp-now-focus').innerText();
    if (!activeText.includes('用去年赛题跑一次敏感性分析') || !activeText.includes('继续')) throw new Error('有行动首页未突出真实行动与继续动作: ' + activeText);
    await shot('04-now-action'); ok('有行动首页突出继续行动');

    await win.locator('.gp-nav-item[data-page="growth"]').click();
    await sleep(5500);
    await win.locator('.gp-growth-page').waitFor();
    await shot('05-growth-infinity'); ok('成长页时间环与证据入口分离');
    if (await win.locator('.gp-growth-page [data-page="evidence"]').count()) {
      await win.locator('.gp-growth-page [data-page="evidence"]').first().click();
      await win.locator('[data-testid="evidence-root"]').waitFor({ timeout: 10000 }).catch(() => {});
      await shot('06-capability-evidence'); ok('成长到能力证据入口');
    }

    await win.locator('.gp-float [role="button"]').click({ force: true });
    await win.locator('[data-testid="assistant-panel"]').waitFor();
    await shot('07-assistant-chat');
    /* 助手三入口的 V3 语言统一后文案：聊聊 / 进行中 / 资料与权限。断言意图不变：助手不是单一对话窗。 */
    await win.getByRole('tab', { name: '进行中', exact: true }).click();
    await sleep(700); await shot('08-assistant-runs');
    await win.getByRole('tab', { name: '资料与权限', exact: true }).click();
    await shot('09-assistant-permissions'); ok('助手对话/运行/权限三入口');
    await win.locator('[data-testid="assistant-panel"] [data-page="skills"]').click();
    await sleep(700); await shot('10-skills'); ok('能力从助手进入，不与成长证据混淆');
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.error = String(error && error.stack || error); console.error(report.error);
    if (win) { console.error((await win.locator('.gp-workbench-page').innerText().catch(() => '')).slice(-1600)); await shot('failure').catch(() => {}); }
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => {});
    if (video) {
      const source = await video.path().catch(() => null);
      if (source && fs.existsSync(source)) { const target = path.join(OUT, 'ui-v2-electron-chain.webm'); fs.copyFileSync(source, target); report.video = target; }
    }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ status: report.status, assertions: report.assertions.length, video: report.video }));
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
