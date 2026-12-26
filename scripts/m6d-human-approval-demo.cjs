#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * M6D 真人验收入口（集中验收实走用）。
 *
 * 同一进程内实走完整链：建隔离技能仓（tmpdir 域，主仓零写入）→ 准备审查
 * （M6C 正式入口全量评测 + 限定 Canvas 制品的行级 diff）→ 终端展示五要素
 * → 等待人明确输入 approve / reject → 批准则实际合入并打印合入回执 →
 * 再询问是否回滚 → 回滚则恢复到合入前版本并读回验证。
 *
 * 注意：批准/回执账本随进程退出失效，因此 approve → 合入 → rollback 必须
 * 在本进程内一次走完。
 *
 * 用法：
 *   node scripts/m6d-human-approval-demo.cjs [--candidate <候选文件路径>]
 * 不带 --candidate 时使用内置诚实候选（electron/lib/skill-eval/canvas-skill-candidate.cjs）。
 */
const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline/promises');

const ROOT = path.resolve(__dirname, '..');
const GATE = require(path.join(ROOT, 'electron/lib/skill-repo/skill-repo-gate.cjs'));

async function ask(rl, question, validAnswers, attempts) {
  for (let i = 0; i < attempts; i += 1) {
    const answer = (await rl.question(question)).trim().toLowerCase();
    if (validAnswers.includes(answer)) return answer;
    console.log('[M6D demo] 未识别的输入，请输入: ' + validAnswers.join(' / '));
  }
  throw new Error('连续 ' + attempts + ' 次未给出有效选择，流程终止');
}

async function main() {
  const flagIndex = process.argv.indexOf('--candidate');
  const candidatePath = flagIndex >= 0 && process.argv[flagIndex + 1]
    ? path.resolve(process.argv[flagIndex + 1])
    : path.join(ROOT, 'electron/lib/skill-eval/canvas-skill-candidate.cjs');
  if (!fs.existsSync(candidatePath)) {
    console.error('[M6D demo] 候选文件不存在: ' + candidatePath);
    process.exitCode = 1;
    return;
  }

  console.log('[M6D demo] 建立隔离技能仓（只写 os.tmpdir() 域，主仓零写入）…');
  const repo = GATE.createIsolatedSkillRepo({});
  console.log('[M6D demo] 隔离仓根: ' + repo.root);
  console.log('[M6D demo] 候选文件: ' + candidatePath);
  console.log('');

  const review = await GATE.prepareSkillMergeReview({ repo, candidatePath });
  console.log(GATE.formatReviewForHuman(review));
  console.log('');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const decision = await ask(rl, '[M6D demo] 请选择 (approve=批准合入 / reject=拒绝): ', ['approve', 'reject'], 3);
    const approvalOrRejection = GATE.decideReview(review, decision);

    if (decision === 'reject') {
      console.log('');
      console.log('[M6D demo] 你拒绝了这次合入，隔离仓保持当前版本不变。拒绝回执：');
      console.log(GATE.canonicalJson(approvalOrRejection));
      return;
    }

    console.log('');
    console.log('[M6D demo] 你批准了这次合入，正在写入隔离仓…');
    const receipt = await GATE.applyApprovedMerge({ repo, approval: approvalOrRejection, candidatePath });
    console.log('[M6D demo] 合入回执：');
    console.log(GATE.canonicalJson(receipt));
    console.log('[M6D demo] 生效版本: ' + receipt.after_version);

    const rollbackAnswer = await ask(rl, '[M6D demo] 是否回滚到合入前版本? (rollback=回滚 / keep=保留): ', ['rollback', 'keep'], 3);
    if (rollbackAnswer === 'rollback') {
      const rollbackReceipt = GATE.rollbackMerge({ repo, mergeReceipt: receipt });
      console.log('[M6D demo] 回滚回执（已读回验证字节与版本身份）：');
      console.log(GATE.canonicalJson(rollbackReceipt));
      console.log('[M6D demo] 当前版本: ' + repo.headVersion());
    } else {
      console.log('[M6D demo] 保留合入结果，当前版本: ' + repo.headVersion());
    }
  } finally {
    rl.close();
  }
}

main().catch((error) => {
  console.error('[M6D demo] 流程失败: ' + (error && error.code ? error.code + ' ' + error.message : (error && error.stack) || error));
  process.exitCode = 1;
});
