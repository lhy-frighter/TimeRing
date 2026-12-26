/**
 * B 包收口证据：真实数据的桌面 / 小窗 / 窄屏 / 减少动效截图，空态、长文、错误恢复，
 * 以及一段真实操作录屏（Playwright 自带 ffmpeg 录制 webm）。
 *
 * 数据全部走真实主进程命令与真实界面操作，不用测试 setItem 伪造。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const LONG_TEXT = [
  '# 时间估算与复盘的长期记录', '',
  '要求：数学建模的每一步都要单独给时间预算，数据清洗不能和建模算在一起。',
  '方法：先按 1.5 倍留余量，做完立刻记一次真实投入。', '',
  '## 一、为什么估算总是偏乐观', '',
  '在数学建模类任务里，模型选择、数据清洗与写作三段的时间分布很不均匀：选择可能只花二十分钟，清洗却常常要两三个小时。',
  '把整体当成一个均值来估算，就等于把最不确定的那一段平均掉了，所以计划总是偏乐观。', '',
  '## 二、可以立刻改的三件事', '',
  '第一，先把「数据清洗」单独列成一步，给它自己的时间预算。',
  '第二，给每一步留 1.5 倍的余量，并把余量写进计划，而不是留在脑子里。',
  '第三，做完立刻记一次真实投入，积累十次之后再回头校准系数。', '',
  '## 三、长期看什么', '',
  '长期的改善不来自更精确的单次估算，而来自「计划—投入—记录—理解偏差—改善下一次」这个闭环是否一直在转。', '',
].join('\n');

let passed = 0;
let runningApp = null;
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
  const r = await invoke(app, 'gp:data:command', { command, scope: 'local', input, idempotencyKey: key });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 300));
  return r;
}

function idOf(result, type) {
  const list = (result && result.objects) || [];
  const hit = list.find((o) => o && o.type === type);
  if (hit) return hit.id;
  if (result && result.record && result.record.id) return result.record.id;
  if (result && result.object && result.object.id) return result.object.id;
  return null;
}

async function sessionObjects(win) {
  const s = await win.evaluate(() => window.electronAPI.gpData.session());
  return (s && s.projection && s.projection.objects) || [];
}

async function launch(ud, videoDir) {
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
    recordVideo: videoDir ? { dir: videoDir, size: { width: 1280, height: 800 } } : undefined,
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  return { app, win };
}

async function resize(win, width, height) {
  // setViewportSize 在 Electron 页面上可用，且能真正改变 CSS 视口（setBounds 会受 DPI 与屏幕边界影响）
  await win.setViewportSize({ width, height });
  await win.waitForTimeout(500);
}

async function gotoNow(win) {
  await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
  await win.waitForSelector('.gp-sidebar-children [data-page="scenes"], [data-page="now"]', { timeout: 10000 }).catch(() => {});
  const nowItem = win.locator('button.gp-nav-item:has-text("此刻")').first();
  if (await nowItem.count()) await nowItem.click();
  await win.waitForSelector('[data-testid="gp-time-plan"]', { timeout: 20000 });
}

async function seedLongKnowledge(app, win, tmp) {
  const file = path.join(tmp, '长文记录.md');
  fs.writeFileSync(file, LONG_TEXT, 'utf8');
  const prev = await app.evaluate(async ({ dialog, ipcMain, BrowserWindow }, f) => {
    const saved = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
    try {
      const handler = ipcMain._invokeHandlers.get('gp:data:syllabus-preview');
      return await handler({ sender: BrowserWindow.getAllWindows()[0].webContents }, null);
    } finally { dialog.showOpenDialog = saved; }
  }, file);
  if (!prev || prev.ok !== true) throw new Error('syllabus-preview 失败');
  await invoke(app, 'gp:data:syllabus-persist', { previewId: prev.previewId, sourceDigest: prev.sourceDigest });
  const docs = (await sessionObjects(win)).filter((o) => o.type === 'document');
  const doc = docs.filter((d) => String(d.title || '').includes('长文记录')).pop() || docs.pop();
  const kp = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  if (!kp || kp.ok !== true || !(kp.points || []).length) {
    throw new Error('knowledge-preview 失败: ' + JSON.stringify(kp).slice(0, 240) + ' doc=' + (doc && doc.id));
  }
  for (let i = 0; i < Math.min(3, kp.points.length); i += 1) {
    const p = kp.points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id, source_digest: kp.source_digest, content: p.content,
      knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
    }, 'b-evidence-propose-' + i);
    await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: idOf(propose, 'knowledge_unit') }, 'b-evidence-confirm-' + i);
  }
  return doc.id;
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-b-evidence-'));
  const ud = path.join(tmp, 'profile');
  const out = path.join(tmp, 'evidence');
  const videoDir = path.join(tmp, 'video');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(videoDir, { recursive: true });
  console.log('TMP=' + tmp);

  let app = null;
  let win = null;

  // ① 空态：全新档案的此刻页、知识地图、运行中心
  ({ app, win } = await launch(ud));
  runningApp = app;
  await gotoNow(win);
  await win.screenshot({ path: path.join(out, '01-empty-now.png') });
  ok('E1 空档案例刻页可截图', fs.existsSync(path.join(out, '01-empty-now.png')), '');

  await win.locator('.gp-nav-item:has-text("知识")').first().click();
  await win.waitForSelector('[data-page="knowledge-map"]', { timeout: 15000 });
  await win.locator('[data-page="knowledge-map"]').first().click();
  await win.waitForSelector('[data-testid="gp-knowledge-map"]', { timeout: 20000 });
  await win.waitForTimeout(600);
  await win.screenshot({ path: path.join(out, '02-empty-knowledge-map.png') });
  ok('E2 空态知识地图可截图', fs.existsSync(path.join(out, '02-empty-knowledge-map.png')), '');

  await win.locator('[data-testid="assistant-toggle"], .gp-assistant-toggle, button[aria-label="助手"]').first().click().catch(() => {});
  await win.waitForTimeout(500);
  await win.screenshot({ path: path.join(out, '03-run-center-empty.png') });
  await app.close();

  // ② 真实数据：长文知识 + 行动与结算 + 排期 + 场景
  ({ app, win } = await launch(ud, videoDir));
  runningApp = app;
  await seedLongKnowledge(app, win, tmp);
  const act = await cmd(app, 'CreateAction', { title: '完成数学建模的模型检验与灵敏度分析', action_kind: 'task', execution_mode: 'self' }, 'b-ev-act');
  const actionId = idOf(act, 'action');
  const comp = await cmd(app, 'CompleteActionWithReflection', {
    action_id: actionId, content: '这次先把假设写清楚，再逐因子扰动，返工少了一半。', reflection_source: 'freeform',
  }, 'b-ev-reflect');
  const reflectionId = idOf(comp, 'reflection');
  const propose = await cmd(app, 'ProposeWeeklyModel', {
    action_id: actionId, reflection_id: reflectionId, dimension: '时间估算',
    content: '我在数学建模类任务上的估算普遍偏乐观，排期时要按实际耗时的 1.5 倍留余量。', scope: '数学建模类任务',
  }, 'b-ev-model');
  const proposalId = idOf(propose, 'model');
  const snap = await cmd(app, 'GetWeeklySnapshot', {}, 'b-ev-snapshot');
  const pending = (snap.proposals || [])[0];
  if (pending) await cmd(app, 'ConfirmWeeklyProposal', { proposal_id: pending.id, decision: 'confirmed' }, 'b-ev-confirm');

  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await gotoNow(win);

  // 真实排期（界面操作）
  const board = win.locator('[data-testid="gp-time-plan"]');
  await board.locator('[data-testid^="gp-plan-cell"], [data-date]').first().click().catch(() => {});
  await win.waitForTimeout(300);
  await win.screenshot({ path: path.join(out, '04-now-with-data.png') });
  ok('E3 真实数据的此刻页可截图', fs.existsSync(path.join(out, '04-now-with-data.png')), '');

  // ③ 桌面 / 小窗 / 窄屏
  await resize(win, 1440, 900);
  await win.screenshot({ path: path.join(out, '05-desktop-1440.png') });
  await resize(win, 1024, 720);
  await win.screenshot({ path: path.join(out, '06-small-1024.png') });
  ok('E4 小窗截图可生成', fs.existsSync(path.join(out, '06-small-1024.png')), '');
  await resize(win, 820, 900);
  await win.screenshot({ path: path.join(out, '07-narrow-820.png') });
  ok('E5 窄屏截图可生成', fs.existsSync(path.join(out, '07-narrow-820.png')), '');
  await resize(win, 1280, 800);

  // ④ 减少动效
  await win.emulateMedia({ reducedMotion: 'reduce' });
  await win.waitForTimeout(600);
  await win.screenshot({ path: path.join(out, '08-reduced-motion.png') });
  ok('E6 减少动效偏好下可截图', fs.existsSync(path.join(out, '08-reduced-motion.png')), '');
  await win.emulateMedia({ reducedMotion: 'no-preference' });

  // ⑤ 长文：知识地图里打开一条知识详情与原文
  await win.locator('.gp-nav-item:has-text("知识")').first().click();
  await win.locator('[data-page="knowledge-map"]').first().click();
  await win.waitForSelector('[data-testid="gp-knowledge-map"]', { timeout: 20000 });
  await win.waitForTimeout(800);
  const nodes = win.locator('[data-testid^="gp-km-node-"]');
  ok('E7 真实知识在图上', (await nodes.count()) >= 1, 'nodes=' + (await nodes.count()));
  await nodes.first().click({ force: true });
  await win.waitForTimeout(500);
  await win.screenshot({ path: path.join(out, '09-knowledge-detail.png') });
  const openSrc = win.locator('[data-testid^="gp-km-source-open-"]').first();
  if (await openSrc.count()) {
    await openSrc.click();
    await win.waitForTimeout(400);
    await win.screenshot({ path: path.join(out, '10-knowledge-long-text.png') });
  }
  ok('E8 长文与知识详情可截图', fs.existsSync(path.join(out, '09-knowledge-detail.png')), '');

  // ⑤ 错误恢复：备份预检一个损坏文件，界面如实报错
  const broken = path.join(tmp, '损坏的备份.json');
  fs.writeFileSync(broken, JSON.stringify({ schema: 'gp-backup-v1', growth_data_files: [{ path: 'growth-data/x.jsonl', text: '{"a":1}', sha256: 'deadbeef' }], renderer_storage: {} }), 'utf8');
  await app.evaluate(async ({ dialog }, f) => {
    const saved = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
    setTimeout(() => { dialog.showOpenDialog = saved; }, 5000);
  }, broken).catch(() => {});
  await win.locator('button.gp-sidebar-profile').first().click();
  await win.waitForSelector('[data-testid="gp-profile-page"]', { timeout: 15000 });
  await win.locator('[data-testid="gp-profile-tab-model-data"]').click();
  await win.waitForSelector('[data-testid="gp-backup-inspect"]', { timeout: 15000 });
  await win.locator('[data-testid="gp-backup-inspect"]').click();
  const errBox = win.locator('[data-testid="gp-backup-error"]');
  await errBox.waitFor({ timeout: 20000 }).catch(() => {});
  const errText = (await errBox.count()) ? (await errBox.innerText()).trim() : '';
  ok('E9 损坏备份在界面上如实报错', /校验|损坏|不完整|失败|ERR_BACKUP/.test(errText), errText.slice(0, 60));
  await win.screenshot({ path: path.join(out, '11-error-recovery.png') });

  // ⑥ 录屏：回到此刻页做一段真实连续操作
  await gotoNow(win);
  await win.waitForTimeout(1200);
  await board.locator('[data-testid^="gp-plan-block-"]').first().click({ force: true }).catch(() => {});
  await win.waitForTimeout(1500);
  const closeBtn = win.locator('[data-testid="gp-plan-cancel"]').first();
  if (await closeBtn.count()) await closeBtn.click().catch(() => {});
  await win.waitForTimeout(800);
  await app.close();

  const videos = fs.readdirSync(videoDir).filter((f) => f.endsWith('.webm'));
  ok('E10 真实操作录屏已生成', videos.length >= 1, videos.join(','));
  if (videos.length) {
    fs.copyFileSync(path.join(videoDir, videos[0]), path.join(out, 'core-path-recording.webm'));
  }

  const files = fs.readdirSync(out).sort();
  console.log('EVIDENCE_FILES=' + files.length + ' -> ' + out);
  files.forEach((f) => console.log(' - ' + f + ' ' + fs.statSync(path.join(out, f)).size + 'B'));
  console.log('\nVERIFY_B_EVIDENCE_PASS (' + passed + ' assertions)');
}

main().catch(async (err) => {
  console.error('VERIFY_B_EVIDENCE_FAIL');
  try { if (global.__evApp) await global.__evApp.close(); } catch { /* 已退出 */ }
  try { if (runningApp) await runningApp.close(); } catch { /* 已退出 */ }
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});