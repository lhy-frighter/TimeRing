/**
 * B 包验收：备份与恢复（真实 Electron，连续冷重启）。
 *
 * 按补交卡第 1 节重写：预检零写入 → 明确确认 → 冷启动两侧一起落地。
 * 断言链：
 *  1. 播种 A/B，用真实排期面板给 A 排 09:00 30 分钟（产品写回，不是测试 setItem）
 *  2. 导出备份（stub 保存对话框）；备份清单标明受管键、排除项；范围外 gp: 键不进备份
 *  3. 备份后新增行动 C 并真实排期（不该进备份）
 *  4. 损坏备份 → 预检拒绝，数据不变
 *  5. 有效备份 → 预检摘要 → 先「不恢复」退出 → 冷重启：C 与 C 的排期仍在
 *  6. 再次预检 → 确认 → 只暂存，未重启前 C 仍在
 *  7. 冷重启 → A/B 在、C 不在、只剩 A 的排期；本地设置与档案同一版本；范围外键保留
 *  8. 再改一次（新增 D）→ 用 GP_TEST_RESTORE_SWAP_FAIL 模拟启动落地失败 → 冷重启后 D 仍在、
 *     本机排期仍是改动后的版本（两侧回原状），并留下失败原因
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const SCHEDULE_KEY = 'gp:action-schedule-v1';
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

let passed = 0;
function ok(name, cond, extra) {
  if (cond) { passed += 1; console.log('[PASS] ' + name + (extra ? ' :: ' + extra : '')); }
  else { throw new Error('[FAIL] ' + name + (extra ? ' :: ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __threw: 'NO_HANDLER:' + opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try { return await handler({ sender: wc }, opts.arg); } catch (e) { return { __threw: String((e && e.message) || e) }; }
  }, { channel, arg: arg === undefined ? null : arg });
}

async function launch(ud, extraEnv) {
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod', ...(extraEnv || {}) },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  return { app, win };
}

async function createAction(app, title, key) {
  const res = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local', input: { title, due_date: null }, idempotencyKey: key,
  });
  if (!res || res.ok !== true) throw new Error('CreateAction failed: ' + JSON.stringify(res));
  return res.object.id;
}

async function session(win) { return win.evaluate(() => window.electronAPI.gpData.session()); }

function titlesOf(snap) {
  const objects = (snap && snap.projection && snap.projection.objects) || [];
  return objects.filter((o) => o && o.type === 'action').map((o) => o.title).sort();
}

function localInput(d, h, m) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(h)}:${pad(m)}`;
}

function plansOf(win) {
  return win.evaluate((key) => {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Object.values(parsed.plans || {});
    } catch (_) { return []; }
  }, SCHEDULE_KEY);
}

async function rendererStorage(win) {
  return win.evaluate(() => {
    const out = {};
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith('gp:')) out[k] = localStorage.getItem(k);
    }
    return out;
  });
}

async function openNow(win) {
  await win.locator('.gp-nav-item[data-page="now"]').first().click();
  await win.locator('[data-testid="gp-time-plan"]').first().waitFor({ state: 'visible', timeout: 20000 });
}

async function scheduleAction(win, title, startInput, minutes) {
  const row = win.locator('.gp-plan-unscheduled li').filter({ hasText: title }).first();
  await row.waitFor({ state: 'visible', timeout: 10000 });
  await row.getByRole('button', { name: '排期' }).click();
  const editor = win.locator('[data-testid="gp-time-plan-editor"]');
  await editor.waitFor({ state: 'visible', timeout: 5000 });
  await editor.locator('input[type="datetime-local"]').fill(startInput);
  await editor.locator('select').selectOption(String(minutes));
  await editor.getByRole('button', { name: /保存排期/ }).click();
  await editor.waitFor({ state: 'detached', timeout: 5000 });
}

async function exportBackup(app, win, target) {
  await app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
  }, target);
  const res = await invoke(app, 'gp:data:backup-export', { rendererStorage: await rendererStorage(win) });
  await app.evaluate(({ dialog }) => { dialog.showSaveDialog = async () => ({ canceled: true, filePath: '' }); });
  return res;
}

async function inspectBackup(app, filePath) {
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, filePath);
  const res = await invoke(app, 'gp:data:backup-inspect');
  await app.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] }); });
  return res;
}

function mutateBackup(src, dest) {
  const bundle = JSON.parse(fs.readFileSync(src, 'utf8'));
  const target = bundle.growth_data_files.find((f) => f.path.endsWith('.json')) || bundle.growth_data_files[0];
  if (!target) throw new Error('备份里没有可篡改的文件');
  target.text = target.text.replace('"', '“');
  fs.writeFileSync(dest, JSON.stringify(bundle), 'utf8');
}

async function refreshToNow(app, win) {
  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await openNow(win);
  await sleep(300);
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-bbackup-'));
  const ud = path.join(tmp, 'profile');
  const backupPath = path.join(tmp, 'round-b.gpbackup.json');
  const corruptPath = path.join(tmp, 'corrupt.gpbackup.json');
  const today = new Date();
  const startA = localInput(today, 9, 0);
  const startC = localInput(today, 11, 0);
  const startD = localInput(today, 13, 0);
  console.log('TMP=' + tmp);

  let { app, win } = await launch(ud);
  await createAction(app, '备份前的行动 A', 'b-backup-a');
  await createAction(app, '备份前的行动 B', 'b-backup-b');
  let snap = await session(win);
  ok('B1 播种 A/B 成功', titlesOf(snap).length === 2, titlesOf(snap).join(','));

  await refreshToNow(app, win);
  await scheduleAction(win, '备份前的行动 A', startA, 30);
  let plans = await plansOf(win);
  ok('B2 真实排期面板写好 A（09:00 / 30 分钟）', plans.length === 1 && new Date(plans[0].planned_start).getHours() === 9 && plans[0].estimated_minutes === 30, JSON.stringify(plans[0] || null));

  // 范围外键：不属于受管白名单，恢复时不应被动
  await win.evaluate(() => localStorage.setItem('gp:notes-outside', 'keep-me'));

  const exported = await exportBackup(app, win, backupPath);
  ok('B3 导出成功', exported && exported.ok === true && fs.existsSync(backupPath), JSON.stringify(exported && exported.file_count));
  const bundle = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  ok('B4 备份 schema 与逐文件 sha256', bundle.schema === 'gp-backup-v1' && bundle.growth_data_files.every((f) => /^[a-f0-9]{64}$/.test(f.sha256)), 'files=' + bundle.growth_data_files.length);
  const manifest = bundle.overlay_manifest || [];
  const schedEntry = manifest.find((m) => m.key === SCHEDULE_KEY);
  ok('B5 备份清单标明受管键与是否包含', Boolean(schedEntry && schedEntry.present === true && schedEntry.label), JSON.stringify(schedEntry || null));
  ok('B6 备份明确排除项', Array.isArray(bundle.excluded) && bundle.excluded.length >= 3, JSON.stringify((bundle.excluded || []).map((x) => x.group)));
  ok('B7 范围外 gp: 键不进备份', !Object.prototype.hasOwnProperty.call(bundle.renderer_storage, 'gp:notes-outside') && !Object.prototype.hasOwnProperty.call(bundle.renderer_storage, 'gp:backup-probe'), Object.keys(bundle.renderer_storage || {}).join(','));
  ok('B8 模型配置剔除密钥字段', !Object.keys(bundle.renderer_storage || {}).some((k) => /apikey|token|secret/i.test(bundle.renderer_storage[k] || '')), '');

  // 备份后改动：新增 C 并真实排期
  await createAction(app, '备份后的行动 C', 'b-backup-c');
  await refreshToNow(app, win);
  await scheduleAction(win, '备份后的行动 C', startC, 45);
  plans = await plansOf(win);
  ok('B9 改动后本机有两笔排期', plans.length === 2, String(plans.length));

  // 损坏备份必须拒绝
  mutateBackup(backupPath, corruptPath);
  const corrupt = await inspectBackup(app, corruptPath);
  ok('B10 损坏备份预检被拒绝', corrupt && corrupt.ok === false && corrupt.code === 'ERR_BACKUP_CORRUPT', JSON.stringify(corrupt && corrupt.code));
  ok('B11 拒绝后数据不变（C 与两笔排期仍在）', titlesOf(await session(win)).includes('备份后的行动 C') && (await plansOf(win)).length === 2, '');

  // 有效预检 → 先退出
  const firstInspect = await inspectBackup(app, backupPath);
  ok('B12 预检返回可核对摘要', firstInspect && firstInspect.ok === true && firstInspect.inspection && firstInspect.inspection.file_count > 0 && Array.isArray(firstInspect.inspection.overlay) && firstInspect.inspection.plaintext === true, JSON.stringify(firstInspect.inspection && firstInspect.inspection.file_count));
  ok('B13 预检摘要点名排除项与本机影响', firstInspect.inspection.excluded.length >= 3 && /growth-data/.test(firstInspect.inspection.affected), firstInspect.inspection.affected);
  ok('B14 预检零写入（没有 pending）', !fs.existsSync(path.join(ud, 'gp-pending-restore.json')), '');
  await invoke(app, 'gp:data:backup-cancel', { token: firstInspect.inspection.token });
  ok('B15 取消预检后也没有 pending', !fs.existsSync(path.join(ud, 'gp-pending-restore.json')), '');

  await app.close();
  ({ app, win } = await launch(ud));
  ok('B16 预检退出后冷重启：C 与两笔排期都还在', titlesOf(await session(win)).includes('备份后的行动 C') && (await plansOf(win)).length === 2, '');

  // 再次预检 → 确认（只暂存）
  const secondInspect = await inspectBackup(app, backupPath);
  ok('B17 再次预检成功', secondInspect && secondInspect.ok === true && Boolean(secondInspect.inspection.token), '');
  const committed = await invoke(app, 'gp:data:backup-commit', {
    token: secondInspect.inspection.token,
    currentRendererStorage: await rendererStorage(win),
  });
  ok('B18 确认后只暂存并明确需要重启', committed && committed.ok === true && committed.restart_required === true && fs.existsSync(path.join(ud, 'gp-pending-restore.json')), JSON.stringify(committed && committed.code));
  ok('B19 重启前业务值一个字节没动', titlesOf(await session(win)).includes('备份后的行动 C') && (await plansOf(win)).length === 2, '');

  await app.close();
  ({ app, win } = await launch(ud));
  const titlesAfter = titlesOf(await session(win));
  const plansAfter = await plansOf(win);
  ok('B20 冷启动后正式档案回到备份时状态（C 不在）', titlesAfter.includes('备份前的行动 A') && titlesAfter.includes('备份前的行动 B') && !titlesAfter.includes('备份后的行动 C'), titlesAfter.join(','));
  ok('B21 本机排期同一版本（只剩 A 的 09:00 / 30 分钟）', plansAfter.length === 1 && new Date(plansAfter[0].planned_start).getHours() === 9 && plansAfter[0].estimated_minutes === 30, JSON.stringify(plansAfter.map((p) => ({ s: p.planned_start, m: p.estimated_minutes }))));
  const restoreRecord = JSON.parse(fs.readFileSync(path.join(ud, 'gp-last-restore.json'), 'utf8'));
  ok('B22 启动恢复记录为成功且留有恢复前档案', restoreRecord.schema === 'gp-last-restore-v2' && restoreRecord.ok === true && Boolean(restoreRecord.previous_backup && fs.existsSync(restoreRecord.previous_backup)), JSON.stringify(restoreRecord.restored_files));
  ok('B23 pending 已消费', !fs.existsSync(path.join(ud, 'gp-pending-restore.json')), '');
  ok('B24 范围外配置保留', (await win.evaluate(() => localStorage.getItem('gp:notes-outside'))) === 'keep-me', '');

  // 启动落地失败：两侧回原状（进程会退出，重启后验证）
  await createAction(app, '失败恢复前的行动 D', 'b-backup-d');
  await refreshToNow(app, win);
  await scheduleAction(win, '失败恢复前的行动 D', startD, 60);
  const beforeFail = await plansOf(win);
  ok('B25 失败场景播种完成', beforeFail.length === 2, String(beforeFail.length));
  const thirdInspect = await inspectBackup(app, backupPath);
  const thirdCommit = await invoke(app, 'gp:data:backup-commit', {
    token: thirdInspect.inspection.token,
    currentRendererStorage: await rendererStorage(win),
  });
  ok('B26 第三次确认暂存成功', thirdCommit && thirdCommit.ok === true, '');
  await app.close();

  const failed = await launch(ud, { GP_TEST_RESTORE_SWAP_FAIL: '1', GP_TEST_NO_RELAUNCH: '1' });
  await sleep(2500);
  try { await failed.app.close(); } catch (_) { /* 回退流程会主动退出 */ }

  ({ app, win } = await launch(ud));
  const titlesFail = titlesOf(await session(win));
  const plansFail = await plansOf(win);
  ok('B27 落地失败后正式档案不动（D 仍在）', titlesFail.includes('失败恢复前的行动 D'), titlesFail.join(','));
  ok('B28 落地失败后本机排期也回到恢复前（两笔，含 D）', plansFail.length === 2, String(plansFail.length));
  const failRecord = JSON.parse(fs.readFileSync(path.join(ud, 'gp-last-restore.json'), 'utf8'));
  ok('B29 失败原因可见且标记已回退', failRecord.ok === false && failRecord.rolled_back === true && failRecord.reason === 'swap_failed', JSON.stringify(failRecord.reason));
  const lastViaApi = await win.evaluate(() => window.electronAPI.gpData.backupRestoreResult());
  ok('B30 面板可读到本次回退结果', Boolean(lastViaApi && lastViaApi.ok && lastViaApi.result && lastViaApi.result.ok === false && lastViaApi.result.rolled_back === true), JSON.stringify(lastViaApi && lastViaApi.result && lastViaApi.result.reason));

  await win.screenshot({ path: path.join(tmp, 'backup-after-rollback.png') });
  await app.close();
  console.log('\nVERIFY_B_BACKUP_PASS (' + passed + ' assertions)');
}

main().catch((err) => {
  console.error('VERIFY_B_BACKUP_FAIL');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
