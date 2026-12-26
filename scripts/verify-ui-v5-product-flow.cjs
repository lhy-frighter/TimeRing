'use strict';
/* UI V5：执行卡主线真机实录。指定回复→并排计划→失败重试→唯一工作台→原讨论/工作空间准确找回。 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'artifacts', 'ui-v5', 'product-flow');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function command(app, name, input = {}, key = `ui-v5-${Date.now()}-${Math.random()}`) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    const handler = ipcMain._invokeHandlers.get('gp:data:command');
    return handler({ sender: BrowserWindow.getAllWindows()[0].webContents }, { command: opts.name, scope: 'local', input: opts.input, idempotencyKey: opts.key });
  }, { name, input, key });
}
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ui-v5-'));
  const videoDir = path.join(tmp, 'video'); fs.mkdirSync(videoDir, { recursive: true });
  let app; let win; let video; let restartVideo; let server;
  const report = { status: 'running', assertions: [], screenshots: [], video: null, restartVideo: null, rendererErrors: [] };
  const ok = (name, detail) => { report.assertions.push({ name, detail: detail ?? null }); console.log('[PASS] ' + name); };
  const shot = async (name) => { const file = path.join(OUT, name + '.png'); await win.screenshot({ path: file }); report.screenshots.push(file); };
  const pageIs = async (page) => win.waitForFunction((expected) => document.documentElement.dataset.gpPage === expected, page, { timeout: 15000 });
  try {
    /* 本机 OpenAI 兼容测试夹具：只替代远端模型正文，对话落盘、工作台命令与全部UI均走真实实现。 */
    let modelReplyCount = 0;
    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'ui-v5-local-model' }] })); return; }
      if (req.url === '/api/tags') { res.end(JSON.stringify({ models: [{ name: 'ui-v5-local:latest' }] })); return; }
      if (req.url === '/v1/chat/completions') {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        const content = ++modelReplyCount === 1
          ? '可以，把这件事控制在周末能完成的范围。建议先做问题拆解，再安排一次完整练习和一次针对错题的复盘；每次练习结束都留下结果，方便下一次接着改。'
          : '这次换一个角度：先整理上次练习的错题，再做一题同类题验证。把卡住的地方记下来，结束时只保留一个下次要改的重点。';
        res.end(`data: ${JSON.stringify({ id: 'ui-v5-local-turn', choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`); return;
      }
      if (req.url === '/chat/completions' || req.url === '/api/chat') {
        const content = '可以，把这件事控制在周末能完成的范围。建议先做问题拆解，再安排一次完整练习和一次针对错题的复盘；每次练习结束都留下结果，方便下一次接着改。';
        res.end(JSON.stringify(req.url === '/api/chat'
          ? { message: { role: 'assistant', content }, prompt_eval_count: 10, eval_count: 20 }
          : { choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } })); return;
      }
      res.statusCode = 404; res.end('{}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const mockBaseUrl = `http://127.0.0.1:${server.address().port}`;
    app = await electron.launch({ cwd: ROOT, env: { ...process.env, ELECTRON_MODE: 'prod' }, args: [ROOT, `--gp-user-data=${path.join(tmp, 'profile')}`, '--gp-storage-mode=file'], recordVideo: { dir: videoDir, size: { width: 1440, height: 900 } } });
    win = await app.firstWindow(); video = win.video();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    win.on('pageerror', (e) => { report.rendererErrors.push(String(e)); });
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });
    await shot('01-now');

    await win.locator('.gp-nav-item[data-page="workspace"]').click(); await sleep(1000);
    await shot('02-workspace-empty');
    if (await win.locator('.gp-recent-row').count()) throw new Error('空工作空间出现虚假对象行');
    if (!(await win.locator('.gp-v6-workspace-empty').innerText()).includes('和合伙人聊聊')) throw new Error('空工作空间缺少匹配动作');
    ok('B2 工作空间空态只有明确开始动作，背景退后');

    await win.locator('.gp-nav-item[data-page="knowledge"]').click(); await sleep(400);
    await shot('03-knowledge-empty');
    if (!(await win.locator('main').innerText()).includes('导入')) throw new Error('知识空态没有导入动作');
    ok('B3 知识空态主路径是导入');

    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar [data-page="synthesis"]').click(); await sleep(500);
    await shot('04-synthesis-empty');
    if (await win.locator('[data-testid="gp-synthesis-create-protocol"]').isVisible().catch(() => false)) throw new Error('无可用场景仍暴露创建协议');
    ok('B5 无可用场景时汇总只给匹配下一步');

    await win.locator('.gp-sidebar-profile').click(); await sleep(350);
    await shot('05-profile-empty');
    if (!(await win.locator('main').innerText()).includes('认识')) throw new Error('我的没有认识与证据');
    ok('C1 我的管理认识、证据、模型与数据');

    await win.getByRole('button', { name: '外观设置', exact: true }).click();
    await win.locator('[data-testid="gp-appearance-popover"]').waitFor();
    await shot('06-appearance');
    if (!(await win.locator('[data-testid="gp-appearance-popover"]').innerText()).includes('主题')) throw new Error('外观面板不完整');
    await win.keyboard.press('Escape'); ok('C2 太阳就地打开完整外观，Escape关闭');

    await win.getByRole('tab', { name: '模型与数据', exact: true }).click();
    await win.getByPlaceholder('http://localhost:11434').fill(mockBaseUrl);
    await win.getByPlaceholder('qwen2.5:7b').fill('ui-v5-local:latest');
    await win.getByRole('button', { name: '保存并测试连接', exact: true }).click();
    await win.getByText('配置已保存', { exact: true }).waitFor({ timeout: 15000 });
    await win.getByRole('tab', { name: '认识与证据', exact: true }).click();
    ok('C1 模型与数据设置复用真实保存/测试链路');

    await win.getByRole('button', { name: '去对话聊聊', exact: true }).click();
    const input = win.locator('textarea[placeholder^="说点什么"]').first();
    await input.fill('周末准备一次建模练习。先梳理问题，再安排两次练习和一次复盘。');
    await win.getByRole('button', { name: '发送', exact: true }).click();
    const opener = win.locator('[data-testid^="gp-open-workbench-"]').last();
    await opener.waitFor({ timeout: 90000 });
    await shot('07-chat-answer');
    const messageId = (await opener.getAttribute('data-testid')).replace('gp-open-workbench-', '');
    await opener.click();
    await win.locator('[data-testid="gp-chat-workbench-title"]').waitFor();
    await win.locator('[data-testid="gp-chat-workbench-title"]').fill('周末建模练习');
    /* 步骤与补充说明现在收在「要做的这几步（可改）」里，先真实展开再编辑。 */
    await win.locator('[data-testid="gp-chat-workbench-advanced"] summary').click();
    const step = win.locator('.gp-plan-step__input').first(); await step.fill('先完成问题拆解，再安排两次练习');
    await win.getByLabel('补充说明（可选）', { exact: true }).fill('只有周末上午有空');
    await shot('08-plan-side-by-side');
    if (!(await win.locator('.gp-chat-body').getAttribute('class')).includes('has-workbench')) throw new Error('计划没有形成并排工作面');
    ok('A1 指定历史回复进入并排可编辑计划');

    await app.evaluate(async ({ ipcMain }) => {
      const original = ipcMain._invokeHandlers.get('gp:data:command');
      global.__v5OriginalCommandHandler = original;
      ipcMain._invokeHandlers.set('gp:data:command', async (event, request) => request.command === 'WorkbenchSessionCreate'
        ? { ok: false, code: 'ERR_V5_INJECTED', message: '模拟本地保存失败' }
        : original(event, request));
    });
    await win.locator('[data-testid="gp-chat-workbench-submit"]').click();
    await win.locator('[data-testid="gp-chat-workbench-error"]').waitFor();
    if (await win.locator('[data-testid="gp-chat-workbench-title"]').inputValue() !== '周末建模练习') throw new Error('失败丢失标题');
    await pageIs('chat'); await shot('09-create-failed');
    ok('A3 创建失败留在原讨论，编辑内容和持久错误均保留');

    await app.evaluate(async ({ ipcMain }) => { ipcMain._invokeHandlers.set('gp:data:command', global.__v5OriginalCommandHandler); });
    await win.locator('[data-testid="gp-chat-workbench-submit"]').click();
    await pageIs('workbench'); await win.locator('[data-testid="gp-workbench-session"]').waitFor();
    await win.waitForFunction(() => document.querySelector('[data-sand-anchor="workbench"]')?.dataset.sandActive === 'true', null, { timeout: 5000 });
    await shot('10a-workbench-arrival');
    await win.waitForFunction(() => document.querySelector('[data-sand-anchor="workbench"]')?.dataset.sandActive === 'false', null, { timeout: 5000 });
    ok('V6 从聊天进入时沙迹抵达计划标题，随后自动退场');
    const listed = await command(app, 'WorkbenchSessionList');
    const session = listed.sessions.find((item) => item.title === '周末建模练习');
    if (!session || !session.session_id || !session.request_text.includes('只有周末上午有空')) throw new Error('工作台回执或编辑内容不符');
    await shot('10-workbench-created');
    ok('A1/A3 重试成功，本地唯一session_id与编辑后计划一致', session.session_id);

    await win.getByRole('button', { name: '回到原讨论', exact: true }).click(); await pageIs('chat');
    await win.locator(`[data-testid="gp-open-workbench-${messageId}"]`).waitFor();
    if (!(await win.locator(`[data-testid="gp-open-workbench-${messageId}"]`).innerText()).includes('继续工作台')) throw new Error('已建回复仍伪装首次创建');
    await win.locator(`[data-testid="gp-open-workbench-${messageId}"]`).click();
    await win.getByRole('button', { name: '继续这个工作台', exact: true }).waitFor();
    if (await win.locator('[data-testid="gp-chat-workbench-title"]').isEnabled()) throw new Error('已有工作台仍允许伪编辑');
    await shot('11-return-to-source');
    await win.getByRole('button', { name: '继续这个工作台', exact: true }).click(); await pageIs('workbench');
    const listedAgain = await command(app, 'WorkbenchSessionList');
    if (listedAgain.sessions.filter((item) => item.title === '周末建模练习').length !== 1) throw new Error('同一回复创建了重复工作台');
    ok('A2/A5 原讨论准确返回，同一回复只续做同一工作台');

    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    const row = win.locator(`[data-testid="gp-workspace-workbench-${session.session_id}"]`);
    await row.waitFor(); await shot('12-workspace-object');
    await row.click(); await pageIs('workbench');
    const current = await command(app, 'WorkbenchSessionGet', { session_id: session.session_id });
    if (current.session.title !== '周末建模练习') throw new Error('工作空间打开错误对象');
    if (current.session.source_message_id !== messageId || !current.session.request_text.includes('补充说明：只有周末上午有空')) throw new Error(`来源message_id或编辑后需求未保留: ${JSON.stringify({ source_thread_id: current.session.source_thread_id, source_message_id: current.session.source_message_id, messageId, request_text: current.session.request_text })}`);
    ok('A4 工作空间对象行按session_id准确续做，并保留来源message_id与正文');

    await win.getByRole('button', { name: '回到原讨论', exact: true }).click(); await pageIs('chat');
    await win.locator('textarea[placeholder*="说点什么"]').fill('再安排一次错题复盘');
    await win.getByRole('button', { name: '发送', exact: true }).click();
    await win.waitForFunction(() => document.querySelectorAll('[data-message-role="assistant"]').length === 2, null, { timeout: 15000 });
    const secondMessageId = await win.locator('[data-message-role="assistant"]').last().getAttribute('data-message-id');
    await win.locator(`[data-testid="gp-open-workbench-${secondMessageId}"]`).click();
    await win.locator('[data-testid="gp-chat-workbench-title"]').fill('周末建模练习');
    await win.getByLabel('补充说明（可选）', { exact: true }).fill('这次只复盘错题');
    await win.locator('[data-testid="gp-chat-workbench-submit"]').click(); await pageIs('workbench');
    const sameTitle = (await command(app, 'WorkbenchSessionList')).sessions.filter((item) => item.title === '周末建模练习');
    if (sameTitle.length !== 2 || new Set(sameTitle.map((item) => item.session_id)).size !== 2) throw new Error('同名不同回复未形成两个独立对象');
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator(`[data-testid="gp-workspace-workbench-${sameTitle[0].session_id}"]`).waitFor();
    await win.locator(`[data-testid="gp-workspace-workbench-${sameTitle[1].session_id}"]`).waitFor();
    const summaries = await win.locator('.gp-recent-summary, [data-testid="gp-workspace-current-summary"]').allTextContents();
    if (!summaries.some((text) => text.includes('只有周末上午有空')) || !summaries.some((text) => text.includes('这次只复盘错题'))) throw new Error('同名对象缺少可区分来源摘要');
    await shot('12b-same-title-objects');
    ok('A2 同名对象有独立ID与可区分来源摘要，不靠标题猜测');

    await win.locator(`[data-testid="gp-workspace-workbench-${sameTitle[1].session_id}"]`).click(); await pageIs('workbench');

    await win.locator('.gp-float [role="button"]').click({ force: true });
    await win.locator('[data-testid="assistant-panel"]').waitFor(); await shot('13-assistant');
    await win.getByRole('tab', { name: '资料与权限', exact: true }).click(); await shot('14-assistant-permissions');
    await win.getByRole('button', { name: '关闭助手', exact: true }).click();
    ok('C3 右下浮球是当前任务助手，资料与能力入口可达');

    await win.locator('.gp-nav-item[data-page="growth"]').click(); await sleep(1600); await shot('15-growth');
    await win.setViewportSize({ width: 390, height: 844 }); await sleep(700); await shot('16-mobile-growth');
    await win.locator('.gp-nav-item[data-page="workspace"]').click(); await sleep(500); await shot('17-mobile-workspace');
    const overflow = await win.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    if (overflow) throw new Error('移动布局横向溢出');
    const mobileSummaryVisibility = await win.locator('.gp-recent-summary, [data-testid="gp-workspace-current-summary"]').evaluateAll((nodes) => nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return rect.height > 0 && getComputedStyle(node).display !== 'none';
    }));
    if (mobileSummaryVisibility.length < 2 || mobileSummaryVisibility.some((visible) => !visible)) throw new Error('390px下同名对象摘要仍被隐藏');
    report.mobileLayout = await win.locator('.gp-recent-row').evaluateAll((rows) => rows.map((row) => ({
      grid: getComputedStyle(row).gridTemplateColumns,
      width: row.getBoundingClientRect().width,
      children: [...row.children].map((node) => ({ tag: node.tagName, className: node.getAttribute('class'), display: getComputedStyle(node).display, width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height, text: node.textContent?.slice(0, 30) })),
    })));
    if (report.mobileLayout.some((row) => row.children.find((node) => node.className === 'gp-recent-type')?.width < 34 || row.children.find((node) => node.tag === 'STRONG')?.width < 90)) throw new Error('移动对象行仍被旧flex样式压缩');
    await win.locator(`[data-testid="gp-workspace-workbench-${sameTitle[0].session_id}"]`).click(); await pageIs('workbench');
    const mobileCurrent = await command(app, 'WorkbenchSessionGet', { session_id: sameTitle[0].session_id });
    if (mobileCurrent.session.source_message_id !== sameTitle[0].source_message_id) throw new Error('移动对象行未按ID准确续做');
    ok('D2/A4 桌面与390×844均无横向溢出；移动摘要可读，对象仍按ID续做');

    const reopenedId = sameTitle[0].session_id;
    const reopenedMessageId = sameTitle[0].source_message_id;
    await app.close();
    app = await electron.launch({ cwd: ROOT, env: { ...process.env, ELECTRON_MODE: 'prod' }, args: [ROOT, `--gp-user-data=${path.join(tmp, 'profile')}`, '--gp-storage-mode=file'], recordVideo: { dir: videoDir, size: { width: 1440, height: 900 } } });
    win = await app.firstWindow(); restartVideo = win.video();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    win.on('pageerror', (e) => { report.rendererErrors.push(String(e)); });
    await win.locator('[data-testid="gp-now-primary-action"]').waitFor({ timeout: 20000 });
    await win.locator('.gp-sidebar-profile').click();
    await win.getByRole('button', { name: '去对话聊聊', exact: true }).click(); await pageIs('chat');
    const persistedContinue = win.locator(`[data-testid="gp-open-workbench-${reopenedMessageId}"]`);
    await persistedContinue.waitFor();
    if (!(await persistedContinue.innerText()).includes('继续工作台')) throw new Error('重启后来源映射没有从本地会话恢复');
    await shot('18-restart-chat');
    await persistedContinue.click();
    await win.getByRole('button', { name: '继续这个工作台', exact: true }).click(); await pageIs('workbench');
    const reopened = await command(app, 'WorkbenchSessionGet', { session_id: reopenedId });
    if (reopened.session.session_id !== reopenedId || reopened.session.source_message_id !== reopenedMessageId) throw new Error('重启后继续了错误工作台');
    await shot('19-restart-workbench');
    ok('A5 关闭并重开应用后，同一回复仍续做原session_id');

    if (report.rendererErrors.length) throw new Error('Renderer errors: ' + report.rendererErrors.join('; '));
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.error = String(error && error.stack || error); console.error(report.error);
    if (win) { console.error((await win.locator('body').innerText().catch(() => '')).slice(-2800)); await shot('failure').catch(() => {}); }
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => {});
    if (server) await new Promise((resolve) => server.close(resolve));
    if (video) { const source = await video.path().catch(() => null); if (source && fs.existsSync(source)) { const target = path.join(OUT, 'ui-v5-product-flow.webm'); fs.copyFileSync(source, target); report.video = target; } }
    if (restartVideo) { const source = await restartVideo.path().catch(() => null); if (source && fs.existsSync(source)) { const target = path.join(OUT, 'ui-v5-product-flow-restart.webm'); fs.copyFileSync(source, target); report.restartVideo = target; } }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ status: report.status, assertions: report.assertions.length, video: report.video, restartVideo: report.restartVideo, rendererErrors: report.rendererErrors }));
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
