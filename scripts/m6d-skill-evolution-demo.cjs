#!/usr/bin/env node
'use strict';
/**
 * M6D 正片 · 单技能受控进化——真人批准交互入口。
 *
 * 在同一进程内实走完整正链，把「人审查材料 → 明确批准/拒绝 → 生效 →
 * 回滚」交给操作者真实输入（自动化测试中的 decision:'approve' 只是注入
 * 证据，不替代本验收）：
 *   隔离仓当前制品 → 受限 Worker 训练探针（脱敏证据）→ 工程规律 →
 *   受控规则生成唯一候选 → M6C 正式入口评测基线与候选 → 跨版本比较 →
 *   展示审查材料 → 等待输入 approve/reject → 合入/拒绝回执 → 等待输入
 *   rollback/skip → 恢复原版本并读回验证。
 *
 * 运行：node scripts/m6d-skill-evolution-demo.cjs
 */

const path = require('node:path');
const readline = require('node:readline');

const ROOT = path.resolve(__dirname, '..');
const GATE = require(path.join(ROOT, 'electron/lib/skill-repo/skill-repo-gate.cjs'));
const LOOP = require(path.join(ROOT, 'electron/lib/skill-repo/skill-evolution-loop.cjs'));
const FIXTURES = require(path.join(ROOT, 'electron/lib/skill-eval/skill-eval-fixtures.cjs'));

function ask(rl, question) {
  return new Promise((resolve) => {
    rl.question(question, (answer) => resolve(String(answer || '').trim()));
  });
}

async function main() {
  const training = FIXTURES.getFixtureSet('training');
  const repo = GATE.createIsolatedSkillRepo();
  console.log('== M6D 单技能受控进化 · 真人验收 ==');
  console.log('目标仓身份: ' + repo.fingerprint());
  console.log('当前版本: ' + repo.headVersion());
  console.log('制品路径: ' + GATE.ARTIFACT_REPO_PATH);

  const probe = await LOOP.runSyntheticTrainingProbe({ artifactText: repo.readArtifactText(), briefs: training, label: 'm6d-demo' });
  console.log('\n[1] 合成训练证据（脱敏，只含任务引用与结构计数）: ' + probe.failures + '/' + probe.tasks + ' 失败');
  for (const item of probe.evidence) {
    console.log('  - ' + item.task_ref + ': ' + item.observed + '（期望: ' + item.expected + '）');
  }

  const lesson = LOOP.deriveLesson({ evidence: probe.evidence });
  console.log('\n[2] 工程规律 ' + lesson.lesson_id);
  console.log('    陈述: ' + lesson.statement);
  console.log('    适用条件: ' + lesson.applies_when);
  console.log('    例外: ' + lesson.exceptions.join('；'));
  console.log('    证据引用: ' + lesson.evidence_refs.join(', '));

  const proposed = await LOOP.proposeSkillChangeFromLesson({ lesson, repo, trainingBriefs: training });
  console.log('\n[3] 提案 ' + proposed.proposal.proposal_id + '（规则 ' + proposed.proposal.rule_id + '）');
  console.log('    基线版本: ' + proposed.proposal.baseline_version);
  console.log('    候选摘要: ' + proposed.proposal.candidate_artifact_sha256);
  console.log('    评测裁决: ' + proposed.review.report.verdict);
  console.log('    跨版本比较: ' + JSON.stringify(proposed.comparison));
  if (proposed.proposal.status !== 'ready') {
    console.log('\n提案不可进入待审（' + proposed.proposal.inadmissible_reason + '），流程结束。');
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const decision = await ask(rl, '\n是否批准该候选合入隔离仓？(approve/reject) > ');
  const outcome = await LOOP.executeProposal({ proposal: proposed.proposal, repo, decision: decision === 'approve' ? 'approve' : 'reject' });
  if (outcome.decision === 'approve') {
    console.log('\n[4] 合入回执:');
    console.log(JSON.stringify(outcome.receipt, null, 2));
    const rollbackAnswer = await ask(rl, '\n是否回滚到上一版本？(rollback/skip) > ');
    if (rollbackAnswer === 'rollback') {
      const rollback = GATE.rollbackMerge({ repo, mergeReceipt: outcome.receipt });
      console.log('\n[5] 回滚回执:');
      console.log(JSON.stringify(rollback, null, 2));
    }
  } else {
    console.log('\n[4] 拒绝回执:');
    console.log(JSON.stringify(outcome.rejection, null, 2));
  }
  rl.close();
  console.log('\n完成。隔离仓当前版本: ' + repo.headVersion());
}

main().then(
  () => {
    process.exitCode = 0;
  },
  (error) => {
    console.log('DEMO_FAILED ' + (error && error.stack ? error.stack : error));
    process.exitCode = 1;
  }
);
