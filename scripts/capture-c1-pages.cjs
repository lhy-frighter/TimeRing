/**
 * C1 证据截图：同一份隔离示例档案（file 模式），把这次改动到的页面在三档窗口下各拍一张。
 *
 * 用法：node scripts/capture-c1-pages.cjs [--out artifacts/ui-pass-c1]
 * 只读渲染、不伪造渲染端状态；数据全部走真实主进程命令。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const outArgIdx = process.argv.indexOf('--out');
const OUT = path.resolve(ROOT, outArgIdx > -1 ? process.argv[outArgIdx + 1] : 'artifacts/ui-pass-c1');
fs.mkdirSync(OUT, { recursive: true });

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
  if (!r || r.ok !== true) throw new Error(command + ' failed: ' + JSON.stringify(r).slice(0, 300));
  return r;
}

function idOf(result, type) {
  if (result && result.object && result.object.type === type) return result.object.id;
  const list = (result && result.objects) || [];
  const hit = list.find((o) => o && o.type === type);
  return hit ? hit.id : null;
}

const SIZES = [
  { tag: '1440x900', width: 1440, height: 900 },
  { tag: '960x640', width: 960, height: 640 },
  { tag: '390x844', width: 390, height: 844 },
];

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-c1-'));
  const ud = path.join(tmp, 'profile');
  console.log('TMP=' + tmp);
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });

  const a1 = await cmd(app, 'CreateAction', { title: '机器学习学习计划', action_kind: 'task', execution_mode: 'self' }, 'c1-a1');
  const a1Id = idOf(a1, 'action');
  const a2 = await cmd(app, 'CreateAction', { title: '论文资料整理', action_kind: 'task', execution_mode: 'self' }, 'c1-a2');
  const a3 = await cmd(app, 'CreateAction', { title: '经济统计课程报告', action_kind: 'task', execution_mode: 'self' }, 'c1-a3');
  const a3Id = idOf(a3, 'action');
  const r1 = await cmd(app, 'CompleteActionWithReflection', {
    action_id: a1Id, content: '注意力机制那部分先自己推导了一遍再跑实验，返工明显少了。', reflection_source: 'freeform',
  }, 'c1-r1');
  const ref1 = idOf(r1, 'reflection');
  const r3 = await cmd(app, 'CompleteActionWithReflection', {
    action_id: a3Id, content: '先把数据口径写清楚，再画图，改的次数少了很多。', reflection_source: 'freeform',
  }, 'c1-r3');
  const ref3 = idOf(r3, 'reflection');
  await cmd(app, 'SceneInstanceCreate', { title: '机器学习', purpose: 'knowledge_review', goal_text: '把注意力机制和 Transformer 吃透', cadence: { kind: 'manual' } }, 'c1-s1');
  await cmd(app, 'SceneInstanceCreate', { title: '硕士准备', purpose: 'world_exploration', goal_text: '整理三个研究方向并联系导师', cadence: { kind: 'weekly' } }, 'c1-s2');

  const p1 = await cmd(app, 'ProposeWeeklyModel', {
    action_id: a1Id, reflection_id: ref1, dimension: '学习方式',
    content: '先自己推导一遍再动手做实验，比直接跑现成代码更省返工。',
    rationale: '来自本周「机器学习学习计划」的复盘。', scope: '偏理论的技术学习',
  }, 'c1-p1');
  const p1Id = idOf(p1, 'proposal_record');
  const p2 = await cmd(app, 'ProposeWeeklyModel', {
    action_id: a1Id, reflection_id: ref1, dimension: '时间安排',
    content: '上午做需要推导的硬活，下午处理资料和排版。', rationale: '同一份复盘里反复出现的时段差异。', scope: null,
  }, 'c1-p2');
  const p2Id = idOf(p2, 'proposal_record');
  await cmd(app, 'ProposeWeeklyModel', {
    action_id: a3Id, reflection_id: ref3, dimension: '写作顺序',
    content: '先把口径和数据表定死，再写结论，正文反而更短。', rationale: '来自「经济统计课程报告」的复盘。', scope: '数据分析类作业',
  }, 'c1-p3');
  if (p1Id) await cmd(app, 'ConfirmWeeklyProposal', { proposal_id: p1Id, decision: 'confirmed' }, 'c1-p1-ok');
  if (p2Id) await cmd(app, 'ConfirmWeeklyProposal', { proposal_id: p2Id, decision: 'deferred' }, 'c1-p2-defer');

  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await win.waitForTimeout(1500);

  const shots = [];
  async function shoot(name, ready) {
    if (ready) await win.waitForSelector(ready, { timeout: 20000 }).catch(() => {});
    await win.waitForTimeout(700);
    const file = path.join(OUT, name);
    await win.screenshot({ path: file, fullPage: false });
    shots.push(file);
    console.log('SHOT ' + name);
  }

  async function child(pageKey, mobileFallback) {
    const direct = win.locator(`.gp-sidebar-children [data-page="${pageKey}"]`).first();
    if (await direct.count()) {
      try { await direct.click({ timeout: 4000 }); return; } catch { /* 窄窗回退 */ }
    }
    const nav = win.locator(`.gp-nav-item[data-page="${pageKey}"]`).first();
    if (await nav.count()) { try { await nav.click({ timeout: 3000 }); return; } catch { /* 继续 */ } }
    await mobileFallback();
  }

  for (const size of SIZES) {
    await win.setViewportSize({ width: size.width, height: size.height });
    await win.waitForTimeout(600);

    await win.locator('.gp-nav-item[data-page="now"]').first().click();
    await shoot(`01-now-${size.tag}.png`, '.gp-page, main');

    await win.locator('.gp-nav-item[data-page="confirmations"]').first().click();
    await shoot(`02-confirmations-${size.tag}.png`, '[data-testid="gp-confirmation-center"]');

    await win.locator('.gp-nav-item[data-page="growth"]').first().click();
    await shoot(`03-growth-${size.tag}.png`, '[data-page="growth"], .gp-page');

    await win.locator('.gp-nav-item[data-page="knowledge"]').first().click();
    await child('knowledge-map', async () => {
      await win.locator('.gp-nav-item[data-page="knowledge"]').first().click();
    });
    await shoot(`04-knowledge-map-${size.tag}.png`, '[data-page="knowledge-map"], .gp-page');

    await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
    await child('workbench', async () => {
      const btn = win.locator('.gp-workspace-home button:has-text("手动写目标")').first();
      if (await btn.count()) await btn.click();
    });
    await shoot(`05-workbench-${size.tag}.png`, '[data-page="workbench"], .gp-page');
  }

  await app.close();
  console.log('DONE ' + shots.length + ' shots -> ' + OUT);
}

main().catch((e) => { console.error('CAPTURE_FAIL ' + (e && e.stack || e)); process.exit(1); });
