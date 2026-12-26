'use strict';
/**
 * 校验五模式提示词在两处保持同步：
 *  - packages/model-gateway/src/prompts.ts（legacy/web 链路）
 *  - electron/lib/model-gateway.cjs（主进程 file 链路）
 * 任一模式的特征句缺失即失败，避免再次出现"主进程忽略模式 / 两边文案漂移"。
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const ts = fs.readFileSync(path.join(root, 'packages/model-gateway/src/prompts.ts'), 'utf8');
const cjs = fs.readFileSync(path.join(root, 'electron/lib/model-gateway.cjs'), 'utf8');

const MARKERS = {
  common: '你是成长伙伴，不是教练或导师',
  organize: '帮用户把散乱的想法结构化',
  decide: '通过对话把模糊愿望变成清晰目标',
  action: '拆成 15 分钟内可完成的最小步骤',
  review: '引导用户对比预期与实际',
  reflect: '一次只问一个最关键的问题',
};

let fail = 0;
for (const [key, phrase] of Object.entries(MARKERS)) {
  const inTs = ts.includes(phrase);
  const inCjs = cjs.includes(phrase);
  if (!inTs || !inCjs) {
    fail++;
    console.error(`FAIL [${key}] phrase "${phrase}"  prompts.ts=${inTs} model-gateway.cjs=${inCjs}`);
  } else {
    console.log(`PASS [${key}] 两处均含特征句`);
  }
}

// 主进程不得再忽略模式名
if (/function buildSystemPrompt\(\s*_modeIntent/.test(cjs)) {
  fail++;
  console.error('FAIL model-gateway.cjs 仍用 _modeIntent 忽略对话模式');
} else {
  console.log('PASS 主进程 buildSystemPrompt 已使用 modeIntent');
}

if (fail) { console.error(`\nDIALOGUE MODES SYNC FAIL：${fail} 项不一致`); process.exit(1); }
console.log('\nDIALOGUE MODES SYNC PASS（五模式 + 通用约束在两条链路一致）');
