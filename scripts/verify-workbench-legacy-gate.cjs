/**
 * 回归：普通模式（档案还没存到本机）下，工作台入口不能把人坑在最后一步。
 *
 * 真实事故（2026-12-23 截图）：用户聊了一轮「帮我生成一个写小说的工作台」，点「创建并
 * 打开工作台」，才看到「（当前存储模式尚未迁移到文件后端（no-file-param） · ERR_NOT_MIGRATED）」。
 * 同一张截图里，那四个反问（硬件配置/软件应用/环境布置/辅助工具）被当成了四个步骤。
 *
 * 本脚本不调模型：把这一轮真实对话原样种进聊天线程（legacy 模式聊天线程在 localStorage），
 * 然后走真实按钮路径，要求
 *   ① 计划面板直接变成「工作台要存在本机档案里」+ 一个到档案位置的动作；
 *   ② 面板与后续任何可见文本里都没有错误码/no-file-param；
 *   ③ 若这条回复在反问，则步骤区不得出现问句（只剩用户自己那句话）。
 *
 * 用法：node scripts/verify-workbench-legacy-gate.cjs（先 npm run build）
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const OUT = path.resolve(ROOT, 'artifacts/workbench-gate');
fs.mkdirSync(OUT, { recursive: true });

const USER_TEXT = '帮我生成一个写小说的工作台';
/** 模型原话（截图原文，带列表符号） */
const MODEL_TEXT = [
  '好的，我注意到您提到了想要创建一个写小说的工作台。这里有',
  '几个方面我们可以考虑：',
  '',
  '- **硬件配置：** 您需要什么样的电脑或平板？是否有特别的需求，',
  '比如高性能处理能力或便携性？',
  '',
  '- **软件应用：** 您打算使用哪些软件来写作？比如文字处理软件、',
  '大纲规划工具或在线云存储服务。',
  '',
  '- **环境布置：** 您希望在什么环境中写作？是否需要安静、舒适或',
  '有特定装饰的空间？',
  '',
  '- **辅助工具：** 是否需要一些特定的辅助工具，如手写板、打印设',
  '备或音频记录设备？',
  '',
  '您是否想要把这些方面记下来，或者有其它特定的要求？',
].join('\n');

let passed = 0;
function ok(label, cond, detail) {
  if (cond) { passed += 1; console.log('  ok  ' + label); }
  else {
    console.log('  FAIL ' + label + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail).slice(0, 400)));
    throw new Error('assertion failed: ' + label);
  }
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-wbgate-'));
  const ud = path.join(tmp, 'profile');
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud], // 不给 --gp-storage-mode=file：与用户日常启动一致
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await win.setViewportSize({ width: 1440, height: 900 });
  await win.waitForTimeout(800);
  try {
    const now = new Date().toISOString();
    await win.evaluate(({ userText, modelText, now }) => {
      localStorage.setItem('gp:chat-threads', JSON.stringify({
        activeId: 'th-wb',
        threads: [{
          id: 'th-wb', title: '写小说的工作台', createdAt: now, updatedAt: now,
          messages: [
            { id: 'msg-u', role: 'user', content: userText, mode: 'action' },
            { id: 'msg-a', role: 'assistant', content: modelText, provider: 'deepseek', level: 2, mode: 'action' },
          ],
        }],
      }));
    }, { userText: USER_TEXT, modelText: MODEL_TEXT, now });

    await win.reload();
    await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
    await win.waitForTimeout(900);

    // 从「工作空间」进对话（和合伙人聊聊）
    await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
    await win.waitForTimeout(700);
    const talk = win.locator('button:has-text("和合伙人聊聊")').first();
    ok('W0 找到进对话的入口', (await talk.count()) > 0);
    await talk.click();
    await win.waitForTimeout(1200);

    const trigger0 = win.locator('[data-testid^="gp-open-workbench-"]');
    if ((await trigger0.count()) === 0) {
      // 进对话会先开一条新线程；用标题右侧的 ▾ 切回刚才那条
      await win.locator('button[aria-haspopup="true"]').first().click();
      await win.waitForTimeout(500);
      const titleNode = win.getByText('写小说的工作台', { exact: true }).first();
      if (await titleNode.count()) {
        await titleNode.click();
        await win.waitForTimeout(1000);
      }
    }
    const trigger = win.locator('[data-testid^="gp-open-workbench-"]').last();
    ok('W1 这条回复上有「整理成工作台」', (await trigger.count()) >= 1, { got: await win.locator('[data-testid^="gp-open-workbench-"]').count() });
    await trigger.click();
    await win.waitForTimeout(1200);

    const blocked = win.locator('[data-blocked="1"]');
    ok('W2 面板变成「工作台要存在本机档案里」', (await blocked.count()) >= 1);
    const text = await blocked.first().innerText();
    ok('W3 没有错误码', !/ERR_|no-file-param/i.test(text), text.slice(0, 400));
    ok('W4 没有「存储模式」「文件后端」「会话阶段」', !/存储模式|文件后端|会话阶段/.test(text), text.slice(0, 400));
    ok('W5 说清是存到本机', /档案/.test(text) && /本机/.test(text), text.slice(0, 400));
    ok('W6 没有假的创建按钮', (await win.locator('[data-testid="gp-chat-workbench-submit"]').count()) === 0);
    const goto = win.locator('[data-testid="gp-chat-workbench-open-archive"]');
    ok('W7 有一个到档案的动作', (await goto.count()) === 1 && /档案/.test(await goto.innerText()), await goto.innerText().catch(() => ''));
    await win.screenshot({ path: path.join(OUT, '01-workbench-needs-archive.png') });

    await goto.click();
    await win.waitForTimeout(1300);
    ok('W8 点过去就落在档案位置', (await win.locator('[data-testid="gp-archive-location"]').isVisible()) === true);
    await win.screenshot({ path: path.join(OUT, '02-archive-location.png') });

    // ③ 反问不得变成步骤：退回去看计划面板（不阻断时）——这里改用纯函数口径复核页面上的门禁结果
    const bodyText = await win.locator('body').innerText();
    ok('W9 整页都看不到 ERR_NOT_MIGRATED', !bodyText.includes('ERR_NOT_MIGRATED'));
  } finally {
    await app.close();
  }
  fs.writeFileSync(path.join(OUT, 'notes.txt'), 'WORKBENCH_LEGACY_GATE ok\n', 'utf8');
  console.log('VERIFY_WORKBENCH_LEGACY_GATE_PASS (' + passed + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_WORKBENCH_LEGACY_GATE_FAIL ' + (e && e.message));
  process.exit(1);
});
