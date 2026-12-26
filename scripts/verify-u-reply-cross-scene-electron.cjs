#!/usr/bin/env node
/**
 * 体验精修 · 从「较早的对话回复」发起跨场景任务（真实 Electron，legacy 工作数据链路）
 *
 * 为什么用 legacy 链路：正式助手回复由主进程的模型链路提交（renderer 不可达），
 * 本机没有 API 密钥时无法在 file 权威模式下产出真实回复。这里沿用产品自己的
 * 旧链路（gp:chat-threads → ChatPanel 渲染），只把「一条较早的回复」准备好，
 * 之后点的是产品真实的「发起跨场景任务」按钮，走的是真实对话框与真实预填。
 *
 * 断言只读真实界面结果：按钮来自那条较早回复、对话框问题框带着回复正文。
 */
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const results = [];
function ok(label, pass, detail) {
  results.push({ label, pass: !!pass });
  console.log((pass ? '[PASS] ' : '[FAIL] ') + label + (detail ? ' — ' + detail : ''));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout, what) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const got = await fn().catch(() => null);
    if (got) return got;
    await sleep(200);
  }
  throw new Error('等待超时: ' + what);
}

const REPLY = [
  '先固定灵敏度分析的三个参数，再做一遍排序，把结论写成一段可以直接交给老师看的话。',
  '这一步只谈建模作业，不扩散到别的课。',
].join('');

const THREADS = {
  schema: 'gp-chat-threads-v1',
  threads: [
    {
      id: 'u-thread-earlier',
      title: '较早的一次建模讨论',
      createdAt: new Date(Date.now() - 3 * 86400000).toISOString(),
      updatedAt: new Date(Date.now() - 3 * 86400000).toISOString(),
      messages: [
        { id: 'u-msg-user', role: 'user', content: '建模作业卡在灵敏度分析这一步。' },
        { id: 'u-msg-reply', role: 'assistant', content: REPLY },
      ],
    },
  ],
  activeId: 'u-thread-earlier',
};

async function main() {
  console.log('\n── 较早的对话回复 → 跨场景任务（真实 Electron） ──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ureply-'));
  const ud = path.join(tmp, 'profile');
  let app = null;
  try {
    app = await electron.launch({
      executablePath: require('electron'),
      args: [ROOT, '--gp-user-data=' + ud],
      cwd: ROOT,
      env: { ...process.env, ELECTRON_MODE: 'prod' },
    });
    const win = await app.firstWindow();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 30000 });
    await win.setViewportSize({ width: 1440, height: 950 });

    await win.evaluate((state) => {
      window.localStorage.setItem('gp:chat-threads', JSON.stringify(state));
    }, THREADS);
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 30000 });
    await sleep(1200);

    await win.getByTitle('询问合伙人').click();
    await win.waitForSelector('[data-testid="assistant-panel"]', { timeout: 15000 });
    await win.locator('button.gp-assistant-main[data-page="chat"]').click();
    await win.waitForSelector('textarea[placeholder="说点什么，继续推进这件事…"]', { timeout: 20000 });
    await sleep(800);

    const replyButton = win.locator('[data-testid="gp-open-cross-scene-u-msg-reply"]');
    const visible = await waitFor(async () => ((await replyButton.count()) > 0 ? true : null), 15000, '那条较早回复上的跨场景入口');
    ok('R1 较早的那条回复上确实有「发起跨场景任务」入口', visible === true);

    const replyShown = await win.getByText('先固定灵敏度分析的三个参数', { exact: false }).count();
    ok('R2 界面上能读到这条较早回复的正文', replyShown > 0, 'hits=' + replyShown);

    await replyButton.first().click();
    await win.waitForSelector('[data-testid="gp-cross-scene-dialog"]', { timeout: 15000 });
    ok('R3 点它真的打开跨场景任务对话框（不是跳页占位）', await win.locator('[data-testid="gp-cross-scene-dialog"]').isVisible());

    const question = await win.locator('[data-testid="gp-cross-scene-question"]').inputValue();
    ok('R4 问题框预填的就是这条回复的正文', question.includes('先固定灵敏度分析的三个参数'), 'question=' + question.slice(0, 60));

    const before = await win.evaluate(() => {
      try { return Object.keys(JSON.parse(localStorage.getItem('gp:cross-scene-plan-v1') || '{}').plans || {}).length; } catch (_) { return 0; }
    });
    ok('R5 打开对话框这一步没有偷偷建方案/发起运行', before === 0, 'plans=' + before);

    await win.locator('[data-testid="gp-cross-scene-close"]').click();
    await win.waitForSelector('[data-testid="gp-cross-scene-dialog"]', { state: 'detached', timeout: 8000 });
    ok('R6 关掉后不留下遮罩或残留对话框', (await win.locator('[data-testid="gp-cross-scene-dialog"]').count()) === 0);

    await win.screenshot({ path: path.join(tmp, 'reply-cross-scene.png') });
    // 已知边界：这里的对话框在 legacy 链路下没有进行中场景可列，空态如实提示；
    // 从对话框往后（分工落盘、逐场景执行、采纳草稿到正式行动）由
    // verify-u-continuous-electron.cjs 在 file 权威模式下连续验证。
    // 重新打开读一次场景列表：legacy 链路下这里读不到权威场景时会走 error 提示，
    // 断言只看「没有伪造可选场景」+「界面上有一句如实的说明」。
    await replyButton.first().click();
    await win.waitForSelector('[data-testid="gp-cross-scene-dialog"]', { timeout: 15000 });
    await sleep(1200);
    const emptyNote = await win.locator('[data-testid="gp-cross-scene-empty"]').count();
    const alertNote = await win.locator('[data-testid="gp-cross-scene-dialog"] [role="alert"]').count();
    const rows = await win.locator('[data-testid="gp-cross-scene-scenes"] li').count();
    ok(
      'R7 没有进行中场景时对话框如实说明（不伪造可选场景）',
      rows === 0 && (emptyNote > 0 || alertNote > 0),
      'rows=' + rows + ' empty=' + emptyNote + ' alert=' + alertNote,
    );
  } catch (err) {
    ok('执行未抛异常', false, err && err.message);
    console.error(err);
  } finally {
    try { if (app) await app.close(); } catch {}
  }
  const passed = results.filter((r) => r.pass).length;
  console.log(`\nVERIFY_U_REPLY_${results.every((r) => r.pass) ? 'PASS' : 'FAIL'} (${results.length} assertions, ${passed} passed)`);
  console.log('TMP=' + tmp);
  if (!results.every((r) => r.pass)) process.exitCode = 1;
}

main();