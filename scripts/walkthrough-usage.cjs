/**
 * 以使用者身份把整个应用走一遍：同一份隔离示例档案，按一个新人真实会走的顺序进每一页，
 * 每页留一张 1440x900 截图 + 一份「页面上真实写着的字」文本转储，供写使用感受时对照。
 *
 * 用法：node scripts/walkthrough-usage.cjs [--out artifacts/usage-walkthrough]
 * 数据全部走真实主进程命令；不伪造渲染端状态。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const outArgIdx = process.argv.indexOf('--out');
const OUT = path.resolve(ROOT, outArgIdx > -1 ? process.argv[outArgIdx + 1] : 'artifacts/usage-walkthrough');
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
  if (!r || r.ok !== true) throw new Error(command + ' failed: ' + JSON.stringify(r).slice(0, 400));
  return r;
}

function idOf(result, type) {
  // 主进程回执的形状：{ ok, receipt, object, event } / 或带 objects 数组的批量形状
  if (result && result.object && result.object.type === type) return result.object.id;
  const list = (result && result.objects) || [];
  const hit = list.find((o) => o && o.type === type);
  if (hit) return hit.id;
  if (result && result.record && result.record.id) return result.record.id;
  return null;
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-walk-'));
  const ud = path.join(tmp, 'profile');
  console.log('TMP=' + tmp);

  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await win.setViewportSize({ width: 1440, height: 900 });

  // ── 示例档案：三条行动（两条完成带复盘）、两个长期场景、两条 AI 连接、三条「暂时认识」候选（确认一条）
  const a1 = await cmd(app, 'CreateAction', { title: '机器学习学习计划', action_kind: 'task', execution_mode: 'self' }, 'w-a1');
  const a1Id = idOf(a1, 'action');
  const a2 = await cmd(app, 'CreateAction', { title: '论文资料整理', action_kind: 'task', execution_mode: 'self' }, 'w-a2');
  const a2Id = idOf(a2, 'action');
  const a3 = await cmd(app, 'CreateAction', { title: '经济统计课程报告', action_kind: 'task', execution_mode: 'self' }, 'w-a3');
  const a3Id = idOf(a3, 'action');

  const r1 = await cmd(app, 'CompleteActionWithReflection', {
    action_id: a1Id,
    content: '注意力机制那部分先自己推导了一遍再跑实验，返工明显少了。',
    reflection_source: 'freeform',
  }, 'w-r1');
  const ref1 = idOf(r1, 'reflection');
  const r3 = await cmd(app, 'CompleteActionWithReflection', {
    action_id: a3Id,
    content: '先把数据口径写清楚，再画图，改的次数少了很多。',
    reflection_source: 'freeform',
  }, 'w-r3');
  const ref3 = idOf(r3, 'reflection');

  await cmd(app, 'SceneInstanceCreate', {
    title: '机器学习', purpose: 'knowledge_review', goal_text: '把注意力机制和 Transformer 吃透',
    cadence: { kind: 'manual' },
  }, 'w-s1');
  await cmd(app, 'SceneInstanceCreate', {
    title: '硕士准备', purpose: 'world_exploration', goal_text: '整理三个研究方向并联系导师',
    cadence: { kind: 'weekly' },
  }, 'w-s2');

  const add1 = await invoke(app, 'gp:mcp:client-add', { name: 'Minis PA' });
  const add2 = await invoke(app, 'gp:mcp:client-add', { name: 'Codex' });
  const allTools = ['timering_today', 'timering_week', 'timering_list_actions', 'timering_recall_experience', 'timering_search_knowledge'];
  if (add1 && add1.ok) await invoke(app, 'gp:mcp:client-update', { id: add1.client.id, tools: allTools, scope_mode: 'pool', enabled: true });
  if (add2 && add2.ok) {
    await invoke(app, 'gp:mcp:client-update', {
      id: add2.client.id, tools: ['timering_today', 'timering_week', 'timering_list_actions', 'timering_recall_experience'],
      scope_mode: 'selected', action_ids: [a2Id], enabled: true,
    });
    await invoke(app, 'gp:mcp:client-pause', { id: add2.client.id });
  }

  // 三条候选认识；确认第一条，留下两条待确认（对照用户截图里「已确认 + 待确认」并存）
  const p1 = await cmd(app, 'ProposeWeeklyModel', {
    action_id: a1Id, reflection_id: ref1, dimension: '学习方式',
    content: '先自己推导一遍再动手做实验，比直接跑现成代码更省返工。',
    rationale: '来自本周「机器学习学习计划」的复盘。', scope: '偏理论的技术学习',
  }, 'w-p1');
  const p1Id = idOf(p1, 'proposal_record');
  await cmd(app, 'ProposeWeeklyModel', {
    action_id: a1Id, reflection_id: ref1, dimension: '时间安排',
    content: '上午做需要推导的硬活，下午处理资料和排版。',
    rationale: '同一份复盘里反复出现的时段差异。', scope: null,
  }, 'w-p2');
  await cmd(app, 'ProposeWeeklyModel', {
    action_id: a3Id, reflection_id: ref3, dimension: '写作顺序',
    content: '先把口径和数据表定死，再写结论，正文反而更短。',
    rationale: '来自「经济统计课程报告」的复盘。', scope: '数据分析类作业',
  }, 'w-p3');
  if (p1Id) await cmd(app, 'ConfirmWeeklyProposal', { proposal_id: p1Id, decision: 'confirmed' }, 'w-p1-ok');

  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await win.waitForTimeout(1400);

  const pages = [];
  async function visit(key, label, nav) {
    await nav();
    await win.waitForTimeout(1100);
    const dump = await win.evaluate(() => {
      const root = document.querySelector('.gp-main') || document.body;
      const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
      const nodes = Array.from(root.querySelectorAll('h1,h2,h3,p,li,button,label,th,td,summary,span')).slice(0, 400);
      const seen = new Set();
      const lines = [];
      for (const n of nodes) {
        const t = clean(n.innerText);
        if (!t || t.length > 200) continue;
        if (seen.has(t)) continue;
        seen.add(t);
        lines.push(t);
      }
      return {
        title: document.title,
        heading: clean((root.querySelector('h1') || {}).innerText),
        lines,
        text: clean(root.innerText).slice(0, 4000),
      };
    });
    const file = path.join(OUT, key + '.png');
    await win.screenshot({ path: file });
    pages.push({ key, label, shot: path.relative(ROOT, file), ...dump });
    console.log('VISIT ' + key + ' :: ' + (dump.heading || '(no h1)'));
  }

  const navTop = (k) => async () => { await win.locator(`.gp-nav-item[data-page="${k}"]`).first().click(); };
  const navChild = (parent, child) => async () => {
    await win.locator(`.gp-nav-item[data-page="${parent}"]`).first().click();
    await win.waitForTimeout(500);
    const c = win.locator(`.gp-sidebar-children [data-page="${child}"]`).first();
    if (await c.count()) await c.click();
  };

  await visit('01-now', '此刻（首页）', async () => { await win.waitForTimeout(200); });
  await visit('02-confirmations', '待确认', navTop('confirmations'));
  await visit('03-knowledge', '知识工作台', navChild('knowledge', 'knowledge'));
  await visit('04-knowledge-map', '知识地图', navChild('knowledge', 'knowledge-map'));
  await visit('05-growth', '成长', navTop('growth'));
  await visit('06-evidence', '能力证据', navChild('growth', 'evidence'));
  await visit('07-workspace', '工作空间', navTop('workspace'));
  await visit('08-workbench', '临时工作台', navChild('workspace', 'workbench'));
  await visit('09-scenes', '长期场景', navChild('workspace', 'scenes'));
  await visit('10-synthesis', '跨场景汇总', navChild('workspace', 'synthesis'));
  await visit('11-skills', '能力', navTop('skills'));

  // 我的：知识卡 + 模型与数据
  const openProfile = async () => {
    const d = win.locator('button.gp-sidebar-profile').first();
    if (await d.isVisible().catch(() => false)) await d.click(); else await win.locator('aside .gp-sidebar-mobile-profile').first().click();
    await win.waitForSelector('[data-testid="gp-profile-page"]', { timeout: 15000 }).catch(() => {});
    await win.waitForTimeout(700);
  };
  await visit('12-profile-knowledge', '我的（知识）', openProfile);

  // 周复盘弹窗（成长页入口）
  await navTop('growth')();
  await win.waitForTimeout(700);
  const weekly = win.locator('button:has-text("周复盘"), button:has-text("本周复盘")').first();
  if (await weekly.count()) {
    await weekly.click().catch(() => {});
    await win.waitForTimeout(1100);
    const file = path.join(OUT, '13-weekly-review.png');
    await win.screenshot({ path: file });
    const text = await win.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 2500));
    pages.push({ key: '13-weekly-review', label: '周复盘（弹窗）', shot: path.relative(ROOT, file), heading: '周复盘', lines: [], text });
    console.log('VISIT 13-weekly-review');
    await win.keyboard.press('Escape').catch(() => {});
    await win.waitForTimeout(500);
  }

  fs.writeFileSync(path.join(OUT, 'text.json'), JSON.stringify(pages, null, 2), 'utf8');
  await app.close();
  console.log('WALKTHROUGH_DONE pages=' + pages.length + ' -> ' + OUT);
}

main().catch((e) => {
  console.error('WALKTHROUGH_FAIL ' + ((e && e.stack) || e));
  process.exit(1);
});
