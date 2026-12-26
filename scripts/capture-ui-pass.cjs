/**
 * UI 粗修前后对照截图：同一份隔离示例档案、同一组页面、1440x900。
 * 用法：node scripts/capture-ui-pass.cjs --out artifacts/ui-pass/before
 * 数据全部走真实主进程命令，不伪造渲染端状态。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const outArgIdx = process.argv.indexOf('--out');
const OUT = path.resolve(ROOT, outArgIdx > -1 ? process.argv[outArgIdx + 1] : 'artifacts/ui-pass/shot');
const sizeArgIdx = process.argv.indexOf('--size');
const SIZE = (() => {
  const raw = sizeArgIdx > -1 ? String(process.argv[sizeArgIdx + 1] || '') : '';
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(raw);
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1440, height: 900 };
})();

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
  const list = (result && result.objects) || [];
  const hit = list.find((o) => o && o.type === type);
  if (hit) return hit.id;
  if (result && result.record && result.record.id) return result.record.id;
  if (result && result.object && result.object.id) return result.object.id;
  return null;
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-ui-pass-'));
  const ud = path.join(tmp, 'profile');
  fs.mkdirSync(OUT, { recursive: true });
  console.log('TMP=' + tmp);

  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await win.setViewportSize(SIZE);

  // ── 示例数据：两个行动（一个已完成带复盘）、两个长期场景、两条 AI 连接
  const a1 = await cmd(app, 'CreateAction', { title: '机器学习学习计划', action_kind: 'task', execution_mode: 'self' }, 'ui-a1');
  const a1Id = idOf(a1, 'action');
  const a2 = await cmd(app, 'CreateAction', { title: '论文资料整理', action_kind: 'task', execution_mode: 'self' }, 'ui-a2');
  const a2Id = idOf(a2, 'action');
  const a3 = await cmd(app, 'CreateAction', { title: '经济统计课程报告', action_kind: 'task', execution_mode: 'self' }, 'ui-a3');
  const a3Id = idOf(a3, 'action');
  await cmd(app, 'CompleteActionWithReflection', {
    action_id: a1Id,
    content: '注意力机制那部分先自己推导了一遍再跑实验，返工明显少了。',
    reflection_source: 'freeform',
  }, 'ui-r1');
  await cmd(app, 'CompleteActionWithReflection', {
    action_id: a3Id,
    content: '先把数据口径写清楚，再画图，改的次数少了很多。',
    reflection_source: 'freeform',
  }, 'ui-r3');

  await cmd(app, 'SceneInstanceCreate', {
    title: '机器学习', purpose: 'knowledge_review', goal_text: '把注意力机制和 Transformer 吃透',
    cadence: { kind: 'manual' },
  }, 'ui-s1');
  await cmd(app, 'SceneInstanceCreate', {
    title: '硕士准备', purpose: 'world_exploration', goal_text: '整理三个研究方向并联系导师',
    cadence: { kind: 'weekly' },
  }, 'ui-s2');

  const add1 = await invoke(app, 'gp:mcp:client-add', { name: 'Minis PA' });
  const add2 = await invoke(app, 'gp:mcp:client-add', { name: 'Codex' });
  const allTools = ['timering_today', 'timering_week', 'timering_list_actions', 'timering_recall_experience', 'timering_search_knowledge'];
  if (add1 && add1.ok) {
    await invoke(app, 'gp:mcp:client-update', { id: add1.client.id, tools: allTools, scope_mode: 'pool', enabled: true });
  }
  if (add2 && add2.ok) {
    await invoke(app, 'gp:mcp:client-update', {
      id: add2.client.id,
      tools: ['timering_today', 'timering_week', 'timering_list_actions', 'timering_recall_experience'],
      scope_mode: 'selected', action_ids: [a2Id], enabled: true,
    });
    await invoke(app, 'gp:mcp:client-pause', { id: add2.client.id });
  }

  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await win.waitForTimeout(1200);

  const shots = [];
  async function shoot(name, ready) {
    if (ready) await win.waitForSelector(ready, { timeout: 20000 }).catch(() => {});
    await win.waitForTimeout(700);
    const file = path.join(OUT, name);
    await win.screenshot({ path: file });
    shots.push(file);
    console.log('SHOT ' + file);
  }

  // 窄窗（≤600px）侧栏会把子页收起来：改从「工作空间」首页的入口进，保证同一份数据在窄窗也能走到。
  async function child(pageKey, mobileFallback) {
    const direct = win.locator(`.gp-sidebar-children [data-page="${pageKey}"]`).first();
    if (await direct.count()) {
      try {
        await direct.click({ timeout: 4000 });
        return;
      } catch {
        /* 窄窗下不可见，落到下面的入口按钮 */
      }
    }
    await mobileFallback();
  }

  // ① 工作台
  await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
  await child('workbench', async () => {
    const btn = win.locator('.gp-workspace-home button:has-text("手动写目标")').first();
    if (await btn.count()) await btn.click();
  });
  await shoot('02-workbench.png', '[data-page="workbench"], .gp-page');

  // ② 长期场景
  await child('scenes', async () => {
    await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
    await win.locator('.gp-workspace-home button:has-text("管理长期场景"), .gp-workspace-home button:has-text("创建或管理长期场景")').first().click();
  });
  await shoot('03-scenes.png', '[data-page="scenes"]');

  // ③ 跨场景汇总
  await child('synthesis', async () => {
    await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
    await win.locator('.gp-workspace-home button:has-text("跨场景汇总")').first().click();
  });
  await shoot('04-synthesis.png', '[data-page="synthesis"]');

  // ④ 成长证据
  await win.locator('.gp-nav-item[data-page="growth"]').first().click();
  await win.waitForTimeout(600);
  await child('evidence', async () => {
    await win.locator('.gp-nav-item[data-page="growth"]').first().click();
  });
  await shoot('05-evidence.png', '[data-page="evidence"]');

  // ⑤ AI 连接 + ⑥ 档案与数据安全
  // 宽窗走侧栏底部的 gp-sidebar-profile；窄窗侧栏收起，只有 gp-sidebar-mobile-profile。
  // 两者不能拼成一个 .first()：窄窗那个在宽窗里是 display:none，点它会一直等可见。
  const desktopProfile = win.locator('button.gp-sidebar-profile').first();
  const mobileProfile = win.locator('aside .gp-sidebar-mobile-profile').first();
  if (await desktopProfile.isVisible().catch(() => false)) {
    await desktopProfile.click();
  } else {
    await mobileProfile.click();
  }
  await win.waitForSelector('[data-testid="gp-profile-page"]', { timeout: 20000 }).catch(() => {});
  await win.waitForTimeout(500);
  const modelTab = win.locator('[data-testid="gp-profile-tab-model-data"]').first();
  if (await modelTab.count()) await modelTab.click();
  await win.waitForTimeout(800);
  await shoot('01-ai-connections.png', '[data-testid="gp-mcp-panel"]');
  const backup = win.locator('[data-testid="gp-backup-panel"]').first();
  if (await backup.count()) {
    await backup.scrollIntoViewIfNeeded().catch(() => {});
    await win.waitForTimeout(400);
  }
  await shoot('06-data-safety.png', '[data-testid="gp-backup-panel"]');

  await app.close();
  console.log('DONE ' + shots.length + ' shots -> ' + OUT);
}

main().catch(async (e) => {
  console.error('CAPTURE_FAIL', e && e.stack || e);
  process.exit(1);
});
