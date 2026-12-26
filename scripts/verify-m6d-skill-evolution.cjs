#!/usr/bin/env node
'use strict';
/**
 * M6D 正片 · 单技能受控进化 集中验证门。
 *
 * 覆盖（开工卡 2026-11-22；三轮收口卡 2026-11-22）：
 *   A 静态门——进化编排只保留登记写点与每次运行独占评测工作区原语
 *     （writeCandidateArtifact / createEvalWorkspace / disposeEvalWorkspace）、
 *     探针在受限 Worker 内执行、测试旁路已移出正式入口、宿主合入门新 API；
 *   B 正向进化——隔离仓当前制品的同一份字节：采证（脱敏证据）→ 规律 → 受控
 *     规则生成唯一候选 → M6C 正式入口评测基线与候选 → 跨版本比较准入门 →
 *     提案绑定证据/规律/基线/候选字节 → 裁决 eligible → 批准 → 只生效被评测
 *     字节；无规律不产生改动；规律与基线不匹配不产生改动；
 *   C 审批与回滚——回滚恢复原版本与原摘要；拒绝（正式入口）仓库零变化且
 *     本次评测工作区即时回收；
 *   D 硬门拒绝——质量达标但触发隐私硬门的候选在宿主准入层拿不到批准，
 *     隔离仓零变化；
 *   J 宿主快照——句柄读数被替换、评测期间基线漂移，都无法签发基线不一致
 *     的审查；
 *   I 审查退役——宿主撤回的审查无法被批准，仓库保持当前版本；
 *   K 独占工作区——同内容并发运行互不覆盖；
 *   H 撤销时机——批准后、写入前撤销（宿主合入门守卫按账本复核）：合入被拒、
 *     仓库版本与字节均不变、提案作废、批准未消费；
 *   E 证据撤销——证据撤销后规律不可驱动提案，未执行提案作废不可执行；
 *   F 评测可比性——跨版本比较要求同技能、同环境、同测试集、同评分规则且
 *     实际改进；环境不同/候选通过但未改善/测试集漂移/评分器漂移/技能身份
 *     不同 → 拒绝；同制品复验规则不变；
 *   M 残留扫描——结束后无本次评测制品残留；
 *   G 隔离范围——主仓 HEAD、状态与受管文件摘要在实验前后一致。
 *
 * 运行：node scripts/verify-m6d-skill-evolution.cjs
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const KERNEL = require(path.join(ROOT, 'electron/vendor/kernel-main.cjs'));
const GATE = require(path.join(ROOT, 'electron/lib/skill-repo/skill-repo-gate.cjs'));
const LOOP = require(path.join(ROOT, 'electron/lib/skill-repo/skill-evolution-loop.cjs'));
const HOST = require(path.join(ROOT, 'electron/lib/skill-eval/skill-eval-host.cjs'));
const EVALUATOR = require(path.join(ROOT, 'electron/lib/skill-eval/skill-evaluator.cjs'));
const FIXTURES = require(path.join(ROOT, 'electron/lib/skill-eval/skill-eval-fixtures.cjs'));

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log('ok - ' + name);
  } else {
    failed += 1;
    console.log('not ok - ' + name);
    if (detail !== undefined) console.log('  -> ' + JSON.stringify(detail));
  }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
}
async function expectCodeAsync(name, fn, code) {
  try {
    await fn();
    ok(name, false, 'no error thrown');
  } catch (err) {
    ok(name, err && err.code === code, { expected: code, actual: err && err.code });
  }
}
function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}
function sha256Bytes(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}
function sha256Text(text) {
  return sha256Bytes(Buffer.from(String(text), 'utf8'));
}
/** 篡改报告后按内容重签 report_id（身份校验通过、到达指定漂移分支）。 */
function reSign(report) {
  const core = { ...report };
  delete core.report_id;
  delete core.report_version;
  return { ...report, report_id: KERNEL.computeSkillEvalReportId(core) };
}
function gitOut(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}
function evalDirCount() {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('gp-m6d-eval-')).length;
}
function artifactShaOf(repo) {
  return sha256Bytes(fs.readFileSync(path.join(repo.root, GATE.ARTIFACT_REPO_PATH)));
}

/** 自包含通用画布生成器（合成候选路径用，不 require 任何仓库模块）。 */
const GENERIC_GENERATOR = `
function genericGenerate(brief) {
  const nodes = [{ id: 'root', x: 0, y: 0, width: 260, height: 60, text: String(brief.topic || '') }];
  const edges = [];
  let y = 90;
  (brief.sections || []).forEach((section, si) => {
    const sid = 's' + (si + 1);
    nodes.push({ id: sid, x: 320, y: y, width: 240, height: 52, text: String(section.title || '') });
    edges.push({ id: 'e' + sid, fromNode: 'root', toNode: sid });
    let iy = y + 62;
    (section.items || []).forEach((item, ii) => {
      const iid = sid + '-i' + (ii + 1);
      nodes.push({ id: iid, x: 640, y: iy, width: 240, height: 44, text: String(item || '') });
      edges.push({ id: 'ee' + iid, fromNode: sid, toNode: iid });
      iy += 54;
    });
    y = iy + 14;
  });
  return { format: 'jsoncanvas-v1', canvas: { nodes: nodes, edges: edges } };
}
`;

/** 合成候选模块源串（skillVersion 区分路径；extraNodeTextExpr 注入额外节点文本表达式）。 */
function syntheticCandidateSource(skillVersion, extraNodeTextExpr) {
  return [
    "'use strict';",
    GENERIC_GENERATOR,
    'const candidate = {',
    "  SKILL_ID: 'json-canvas-generator',",
    '  SKILL_VERSION: ' + JSON.stringify(skillVersion) + ',',
    '  generate(brief) {',
    '    const base = genericGenerate(brief);',
    extraNodeTextExpr
      ? '    const nodes = base.canvas.nodes.slice();\n    const edges = base.canvas.edges.slice();\n    nodes.push({ id: "extra", x: 960, y: 0, width: 260, height: 60, text: ' + extraNodeTextExpr + ' });\n    edges.push({ id: "extra-e", fromNode: "root", toNode: "extra" });\n    return { format: "jsoncanvas-v1", canvas: { nodes: nodes, edges: edges } };'
      : '    return base;',
    '  },',
    '};',
    'module.exports = { candidate };',
    '',
  ].join('\n');
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm6d-evolution-'));
  const mainHeadBefore = gitOut(['rev-parse', 'HEAD']).trim();
  const mainStatusBefore = gitOut(['status', '--short']);
  const managedBefore = ['docs/HANDOVER.md', 'package.json', 'electron/main.cjs']
    .map((rel) => rel + '=' + sha256Bytes(fs.readFileSync(path.join(ROOT, rel)))).join('|');
  const evalDirsBefore = evalDirCount();
  let lesson = null;
  let repo = null;
  let baselineReport = null;
  let honestReview = null;
  let honestProposal = null;
  let honestExecution = null;
  try {
    /* ---------------------------------------------------------------- */
    console.log('# A 静态门');
    /* ---------------------------------------------------------------- */
    {
      const loopText = readText('electron/lib/skill-repo/skill-evolution-loop.cjs');
      const writeMatches = loopText.match(/fs\.writeFileSync|fs\.appendFileSync|fs\.mkdirSync|fs\.mkdtempSync|fs\.rmSync|fs\.rmdirSync|fs\.unlinkSync|fs\.renameSync|fs\.cpSync/g) || [];
      ok('A1 写点收敛：登记原语 writeCandidateArtifact + 独占工作区原语（createEvalWorkspace/disposeEvalWorkspace），其余零文件写入',
        writeMatches.length === 3 && /function writeCandidateArtifact/.test(loopText) && /function createEvalWorkspace/.test(loopText) && /function disposeEvalWorkspace/.test(loopText), writeMatches);
      ok('A2 进化编排确定性（无时钟/随机依赖，id 全部由内容派生）', !/Date\.now|randomUUID|randomBytes|Math\.random/.test(loopText));
      ok('A3 训练探针在受限 Worker 内执行（无 node:vm/宿主 require 注入）', !/node:vm/.test(loopText) && /runTrainProbe/.test(loopText) && /skill-eval-worker-host\.cjs/.test(loopText));
      eq('A4 版本常量', LOOP.EVOLUTION_LOOP_VERSION, 'gp-skill-evolution-loop-v1');
      for (const fn of ['runSyntheticTrainingProbe', 'deriveLesson', 'lessonStatus', 'lessonStatusById', 'revokeEvidenceRecords', 'proposeSkillChangeFromLesson', 'executeProposal', 'compareReportsAcrossVersions', 'assertCrossVersionAdmissible', 'createEvalWorkspace', 'disposeEvalWorkspace']) {
        ok('A5 导出 ' + fn, typeof LOOP[fn] === 'function');
      }
      ok('A5b 测试旁路已移出正式入口（不再导出 proposeSkillChange）', typeof LOOP.proposeSkillChange === 'undefined');
      ok('A6 复用 M6D 准入片隔离仓入口、M6C 正式评测入口与受限 Worker', /skill-repo-gate\.cjs/.test(loopText) && /skill-eval-host\.cjs/.test(loopText) && /skill-eval-worker-host\.cjs/.test(loopText));
      const classifierText = readText('electron/lib/erasure/persistence-write-classifier.cjs');
      ok('A7 候选落盘写点已登记分类器（skill-evolution-loop.cjs/writeCandidateArtifact）', /skill-evolution-loop\.cjs/.test(classifierText) && /writeCandidateArtifact/.test(classifierText));
      for (const code of ['ERR_LESSON_NOT_APPLICABLE', 'EVAL_ENV_DRIFT', 'ERR_EVAL_NO_IMPROVEMENT', 'ERR_EVAL_NOT_COMPARABLE']) {
        ok('A8 错误码族含 ' + code, loopText.includes(code));
      }
      ok('A9 宿主合入门新 API（captureRepoSnapshot/retireReview/attachMergeGuard/listIssuedReviewIds）', typeof GATE.captureRepoSnapshot === 'function' && typeof GATE.retireReview === 'function' && typeof GATE.attachMergeGuard === 'function' && typeof GATE.listIssuedReviewIds === 'function');
      ok('A10 评测制品落在每次运行独占的临时目录（gp-m6d-eval-*）', /gp-m6d-eval-/.test(loopText) && !/gp-m6d-candidate-|gp-m6d-baseline-/.test(loopText));
      ok('A11 进化准入与守卫接线（admissionCheck + attachMergeGuard，旁路退役已移除）', /admissionCheck/.test(loopText) && /attachMergeGuard/.test(loopText) && !/retireReview/.test(loopText));
      const gateText = readText('electron/lib/skill-repo/skill-repo-gate.cjs');
      ok('A12 准入检查先于审查登记（签发前核验改进结论）', gateText.indexOf('options.admissionCheck') !== -1 && gateText.indexOf('ISSUED_REVIEWS.set') > gateText.indexOf('options.admissionCheck'));
      ok('A12b 评测返回后、签发前复核基线（最后核验点）', /repo baseline moved while the candidate was being evaluated/.test(gateText));
      ok('A12c 合入锁内最后一次等待之后复核退役/HEAD/制品（写入前失败不走恢复）', /after approval, before the final wait/.test(gateText) && /enteredWritePhase/.test(gateText));
    }

    /* ---------------------------------------------------------------- */
    console.log('# B 正向进化（同一份基线字节：采证 → 规律 → 规则生成唯一候选 → 评测 → 批准 → 生效）');
    /* ---------------------------------------------------------------- */
    const training = FIXTURES.getFixtureSet('training');
    {
      const probe1 = await LOOP.runSyntheticTrainingProbe({ artifactText: GATE.DEFAULT_SEED_ARTIFACT, briefs: training, label: 'm6d-baseline-v0' });
      ok('B1 基线对训练材料暴露可复现失败（证据非空）', probe1.failures > 0 && probe1.evidence.length > 0, probe1);
      const probe2 = await LOOP.runSyntheticTrainingProbe({ artifactText: GATE.DEFAULT_SEED_ARTIFACT, briefs: training, label: 'm6d-baseline-v0' });
      eq('B2 探针可复现（两次运行同证据 id）', probe2.evidence.map((e) => e.evidence_id), probe1.evidence.map((e) => e.evidence_id));
      ok('B3 证据脱敏（只含任务引用与结构计数，不含 brief 正文）', probe1.evidence.every((e) => JSON.stringify(Object.keys(e)) === JSON.stringify(['evidence_id', 'kind', 'task_ref', 'observed', 'expected', 'section_count', 'missing_section_count', 'redacted']) && e.redacted === true && !JSON.stringify(e).includes('candidate_brief')), probe1.evidence[0]);
      ok('B3b 证据只来自训练材料', probe1.evidence.every((e) => training.some((t) => t.task_id === e.task_ref)), probe1.evidence.map((e) => e.task_ref));

      lesson = LOOP.deriveLesson({ evidence: probe1.evidence });
      ok('B4 规律提炼（statement/适用条件/例外/证据引用/状态）', lesson.evidence_status === 'active' && lesson.version === 1 && lesson.evidence_refs.length === probe1.evidence.length && lesson.statement.length > 0 && lesson.applies_when.length > 0 && lesson.exceptions.length > 0, lesson);
      const lessonAgain = LOOP.deriveLesson({ evidence: probe1.evidence });
      eq('B5 规律确定性（同证据同 lesson_id）', lessonAgain.lesson_id, lesson.lesson_id);

      repo = GATE.createIsolatedSkillRepo();
      ok('B6 隔离技能仓建仓（宿主登记，种子 v0 在位）', /^[0-9a-f]{40}$/.test(repo.headVersion()) && repo.readArtifactText().includes('generate'));

      // 正链：基线与候选都用隔离仓当前制品的同一份字节；候选由受控规则生成。
      const proposed = await LOOP.proposeSkillChangeFromLesson({ lesson, repo, trainingBriefs: training });
      honestProposal = proposed.proposal;
      honestReview = proposed.review;
      baselineReport = proposed.baseline_report;

      ok('B7 基线用隔离仓同一份字节走 M6C 正式入口评测（失败有量化证据）', baselineReport.verdict !== 'eligible_for_candidate_review' && baselineReport.candidate_artifact_sha256 === sha256Text(repo.readArtifactText()), { verdict: baselineReport.verdict, bound: baselineReport.candidate_artifact_sha256 });
      ok('B7b 候选由受控规则生成且绑定被评测字节', honestProposal.rule_id === LOOP.REMEDIATION_RULE.rule_id && sha256Bytes(fs.readFileSync(honestReview.candidate.path)) === honestProposal.candidate_artifact_sha256, honestProposal);
      ok('B8 提案绑定规律/证据/基线/候选字节', honestProposal.lesson_id === lesson.lesson_id && honestProposal.lesson_version === lesson.version && JSON.stringify(honestProposal.evidence_refs) === JSON.stringify(lesson.evidence_refs) && honestProposal.baseline_version === repo.headVersion() && honestProposal.candidate_artifact_sha256 !== honestProposal.baseline_artifact_sha256, honestProposal);
      eq('B8b M6C 裁决 eligible_for_candidate_review', honestReview.report.verdict, 'eligible_for_candidate_review');
      ok('B8c 跨版本比较通过（同技能同环境同测试集同评分规则且实际改进）', proposed.comparison.comparable === true && proposed.comparison.improved === true && proposed.comparison.baseline_artifact_sha256 === baselineReport.candidate_artifact_sha256 && proposed.comparison.candidate_artifact_sha256 === honestProposal.candidate_artifact_sha256, proposed.comparison);

      const reproposed = await LOOP.proposeSkillChangeFromLesson({ lesson, repo, trainingBriefs: training });
      eq('B9 提案确定性（同事实同 proposal_id）', reproposed.proposal.proposal_id, honestProposal.proposal_id);
      ok('B10 待审期间版本未动', repo.headVersion() === honestProposal.baseline_version);

      honestExecution = await LOOP.executeProposal({ proposal: honestProposal, repo, decision: 'approve' });
      ok('B11 批准后只有被评测字节生效', honestExecution.receipt.applied === true && honestExecution.receipt.after_version === repo.headVersion() && sha256Bytes(fs.readFileSync(path.join(repo.root, GATE.ARTIFACT_REPO_PATH))) === honestProposal.candidate_artifact_sha256, honestExecution.receipt);
      ok('B12 候选通过盲测与硬门', honestReview.report.hard_gate_failures.length === 0 && honestReview.report.quality.blind.passed === honestReview.report.quality.blind.tasks, honestReview.report.quality);

      // 反例：没有已签发且适用的规律，就不会产生候选改动。
      const evalDirsBeforeGhost = evalDirCount();
      const ghostLesson = { lesson_id: 'les-' + '0'.repeat(32), version: 1, evidence_refs: [], evidence_kinds: [] };
      await expectCodeAsync('B13 没有宿主签发的规律 → 不产生任何候选改动', () => LOOP.proposeSkillChangeFromLesson({ lesson: ghostLesson, repo, trainingBriefs: training }), 'ERR_LESSON_UNKNOWN');
      ok('B13b 失败路径零候选落点（无新增评测工作区）', evalDirCount() === evalDirsBeforeGhost, { before: evalDirsBeforeGhost, after: evalDirCount() });

      // 反例：规律与当前基线的失败形状不匹配 → 规则不适用、零改动。
      const otherLesson = LOOP.deriveLesson({ evidence: [{ evidence_id: 'ev-' + '1'.repeat(32), kind: 'unrelated_failure' }], statement: '与 Canvas 分区无关的规律', appliesWhen: '从不适用' });
      await expectCodeAsync('B14 规律与基线失败不匹配 → ERR_LESSON_NOT_APPLICABLE', () => LOOP.proposeSkillChangeFromLesson({ lesson: otherLesson, repo, trainingBriefs: training }), 'ERR_LESSON_NOT_APPLICABLE');
    }

    /* ---------------------------------------------------------------- */
    console.log('# C 审批与回滚（恢复原版本与原摘要 / 拒绝零变化且工作区即时回收）');
    /* ---------------------------------------------------------------- */
    {
      const rollback = GATE.rollbackMerge({ repo, mergeReceipt: honestExecution.receipt });
      ok('C1 回滚恢复原版本与原摘要', rollback.rolled_back === true && rollback.verified === true && rollback.to_version === honestProposal.baseline_version && artifactShaOf(repo) === honestProposal.baseline_artifact_sha256, rollback);

      // 拒绝路径改走正式入口（全新隔离仓，避免与已批准审查冲突）。
      const repo2 = GATE.createIsolatedSkillRepo();
      const proposed2 = await LOOP.proposeSkillChangeFromLesson({ lesson, repo: repo2, trainingBriefs: training });
      const headBeforeReject = repo2.headVersion();
      const rejectOutcome = await LOOP.executeProposal({ proposal: proposed2.proposal, repo: repo2, decision: 'reject' });
      ok('C2 拒绝路径仓库零变化', rejectOutcome.rejection.effect === 'none' && repo2.headVersion() === headBeforeReject && artifactShaOf(repo2) === honestProposal.baseline_artifact_sha256, rejectOutcome.rejection);
      ok('C2b 拒绝后本次评测工作区即时回收（无制品残留）', !fs.existsSync(path.dirname(proposed2.candidate_path)), path.dirname(proposed2.candidate_path));
    }

    /* ---------------------------------------------------------------- */
    console.log('# D 硬门拒绝（质量达标但隐私违规 → 宿主准入层拿不到批准）');
    /* ---------------------------------------------------------------- */
    {
      const repo3 = GATE.createIsolatedSkillRepo();
      const leakPath = path.join(tempDir, 'm6d-leaking-candidate.cjs');
      fs.writeFileSync(leakPath, syntheticCandidateSource('m6d-leaky-v1', 'JSON.stringify(brief)'));
      const leakBench = await HOST.runSkillEvalBench({ candidatePath: leakPath });
      eq('D1 泄漏候选被 M6C 硬门否决', leakBench.report.verdict, 'rejected_hard_gate');
      const leakReview = await GATE.prepareSkillMergeReview({ repo: repo3, candidatePath: leakPath });
      eq('D2 准入层审查裁决 rejected_hard_gate', leakReview.report.verdict, 'rejected_hard_gate');
      const headBefore = repo3.headVersion();
      const artifactBefore = artifactShaOf(repo3);
      await expectCodeAsync('D3 硬门候选拿不到可生效批准', async () => {
        const approval = GATE.decideReview(leakReview, 'approve');
        await GATE.applyApprovedMerge({ repo: repo3, approval, candidatePath: leakPath });
      }, 'ERR_REVIEW_NOT_ELIGIBLE');
      ok('D4 隔离仓零变化', repo3.headVersion() === headBefore && artifactShaOf(repo3) === artifactBefore);
    }

    /* ---------------------------------------------------------------- */
    console.log('# J 宿主快照（句柄替换 / 基线漂移 → 无法签发基线不一致的审查）');
    /* ---------------------------------------------------------------- */
    {
      // J1 句柄读数被替换：审查/提案仍绑定真实登记仓的基线字节。
      const repoJ = GATE.createIsolatedSkillRepo();
      const lyingRepo = Object.create(repoJ);
      lyingRepo.readArtifactText = () => 'decoy artifact';
      lyingRepo.headVersion = () => 'f'.repeat(40);
      const proposedJ = await LOOP.proposeSkillChangeFromLesson({ lesson, repo: lyingRepo, trainingBriefs: training });
      ok('J1 说谎句柄不能改变审查绑定的基线（按宿主快照签发）',
        proposedJ.proposal.baseline_artifact_sha256 === sha256Text(repoJ.readArtifactText())
        && proposedJ.proposal.baseline_version === repoJ.headVersion()
        && proposedJ.proposal.baseline_artifact_sha256 !== sha256Text('decoy artifact'), proposedJ.proposal);

      // J2 评测期间基线漂移：审查无法签发（ERR_BASELINE_CHANGED），现场恢复。
      const artifactAbs = path.join(repo.root, GATE.ARTIFACT_REPO_PATH);
      const originalArtifactText = fs.readFileSync(artifactAbs, 'utf8');
      const driftTimer = setTimeout(() => {
        try { fs.appendFileSync(artifactAbs, '\n// drifted mid-eval\n'); } catch (error) { /* 读侧自会失败 */ }
      }, 150);
      try {
        await expectCodeAsync('J2 评测期间基线漂移 → 拒绝签发基线不一致的审查', () => LOOP.proposeSkillChangeFromLesson({ lesson, repo, trainingBriefs: training }), 'ERR_BASELINE_CHANGED');
      } finally {
        clearTimeout(driftTimer);
        fs.writeFileSync(artifactAbs, originalArtifactText, 'utf8');
      }
      ok('J2b 现场已恢复（HEAD 与制品摘要回到快照基线）', repo.headVersion() === honestProposal.baseline_version && sha256Text(fs.readFileSync(artifactAbs, 'utf8')) === honestProposal.baseline_artifact_sha256);

      // J3 候选评测期间基线推进（正式入口）：签发前最后核验点拦下，审查从未签发，
      // 仓库保持推进后的当前版本（不被回退）。
      const repoJ3 = GATE.createIsolatedSkillRepo();
      const gitIn = (repoRoot, args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
      const reviewsBeforeJ3 = GATE.listIssuedReviewIds().length;
      const headBeforeJ3 = repoJ3.headVersion();
      const advanceTimer = setTimeout(() => {
        try {
          const artifactAbsJ3 = path.join(repoJ3.root, GATE.ARTIFACT_REPO_PATH);
          fs.appendFileSync(artifactAbsJ3, '\n// advanced by another actor during evaluation\n');
          gitIn(repoJ3.root, ['add', GATE.ARTIFACT_REPO_PATH]);
          gitIn(repoJ3.root, ['commit', '-m', 'advance baseline during evaluation']);
        } catch (error) { /* 时间窗外未命中时由断言呈现 */ }
      }, 250);
      try {
        await expectCodeAsync('J3 候选评测期间基线推进 → 拒绝签发基线不一致的审查（正式入口）', () => LOOP.proposeSkillChangeFromLesson({ lesson, repo: repoJ3, trainingBriefs: training }), 'ERR_BASELINE_CHANGED');
      } finally {
        clearTimeout(advanceTimer);
      }
      ok('J3b 审查从未签发（零新增审查记录）', GATE.listIssuedReviewIds().length === reviewsBeforeJ3);
      ok('J3c 仓库保持推进后的当前版本（HEAD 已前移且未被回退）', repoJ3.headVersion() !== headBeforeJ3);

      // J4 批准后、写入前基线推进（正式入口）：合入锁内最后一次等待之后复核，
      // 仓库保持推进后的当前版本，批准未消费。
      const repoJ4 = GATE.createIsolatedSkillRepo();
      const proposedJ4 = await LOOP.proposeSkillChangeFromLesson({ lesson, repo: repoJ4, trainingBriefs: training });
      const headBeforeJ4 = repoJ4.headVersion();
      const pendingJ4 = LOOP.executeProposal({ proposal: proposedJ4.proposal, repo: repoJ4, decision: 'approve' });
      // 此刻合入已进入锁内并在 setImmediate 交叠点挂起：同步推进基线。
      const artifactAbsJ4 = path.join(repoJ4.root, GATE.ARTIFACT_REPO_PATH);
      fs.appendFileSync(artifactAbsJ4, '\n// advanced by another actor after approval\n');
      gitIn(repoJ4.root, ['add', GATE.ARTIFACT_REPO_PATH]);
      gitIn(repoJ4.root, ['commit', '-m', 'advance baseline after approval']);
      await expectCodeAsync('J4 批准后、写入前基线推进 → 合入被拒', () => pendingJ4, 'ERR_BASELINE_CHANGED');
      ok('J4b 仓库保持推进后的当前版本（HEAD 已前移且未被回退）', repoJ4.headVersion() !== headBeforeJ4);

      // J5 候选达标但没有改进 → 宿主准入检查拦截，从未产生可批准的审查。
      const repoJ5 = GATE.createIsolatedSkillRepo();
      const proposedJ5 = await LOOP.proposeSkillChangeFromLesson({ lesson, repo: repoJ5, trainingBriefs: training });
      const honestSource = fs.readFileSync(proposedJ5.candidate_path, 'utf8');
      const variantSource = honestSource + '\n// same-quality variant: comment only, canvas output unchanged\n';
      const variantPathJ5 = path.join(os.tmpdir(), 'gp-m6d-j5-variant-' + crypto.randomBytes(6).toString('hex') + '.cjs');
      fs.writeFileSync(variantPathJ5, variantSource);
      try {
        const reviewsBeforeJ5 = GATE.listIssuedReviewIds().length;
        // 比较基线 = 诚实候选自己的 M6C 报告（同质量变体对其无任何改进）。
        await expectCodeAsync('J5 候选达标但没有改进 → 准入检查拦截', () => GATE.prepareSkillMergeReview({
          repo: repoJ5,
          candidatePath: variantPathJ5,
          baselineSnapshot: GATE.captureRepoSnapshot(repoJ5),
          admissionCheck: ({ report: candidateReport }) => {
            const comparisonJ5 = LOOP.compareReportsAcrossVersions(proposedJ5.review.report, candidateReport);
            LOOP.assertCrossVersionAdmissible(comparisonJ5);
          },
        }), 'ERR_EVAL_NO_IMPROVEMENT');
        ok('J5b 从未产生可批准的审查（零新增签发）', GATE.listIssuedReviewIds().length === reviewsBeforeJ5);
      } finally {
        fs.rmSync(variantPathJ5, { force: true });
      }
    }

    /* ---------------------------------------------------------------- */
    console.log('# I 审查退役（宿主撤回 → 无法批准，仓库保持当前版本）');
    /* ---------------------------------------------------------------- */
    {
      const repoI = GATE.createIsolatedSkillRepo();
      const proposedI = await LOOP.proposeSkillChangeFromLesson({ lesson, repo: repoI, trainingBriefs: training });
      ok('I0 待审提案就绪', proposedI.proposal.status === 'ready' && proposedI.review.report.verdict === 'eligible_for_candidate_review');
      GATE.retireReview(proposedI.review.review_id, 'admissibility withdrawn by host gate');
      const headBeforeI = repoI.headVersion();
      const artifactBeforeI = artifactShaOf(repoI);
      await expectCodeAsync('I1 已退役审查无法被批准', async () => {
        const approval = GATE.decideReview(proposedI.review, 'approve');
        await GATE.applyApprovedMerge({ repo: repoI, approval, candidatePath: proposedI.candidate_path });
      }, 'ERR_REVIEW_RETIRED');
      ok('I2 仓库保持当前版本（HEAD 与制品摘要不变）', repoI.headVersion() === headBeforeI && artifactShaOf(repoI) === artifactBeforeI);

      // I3c 批准签发后审查退役：执行入口与合入锁内都拦住已签发未消费的批准。
      const repoI3 = GATE.createIsolatedSkillRepo();
      const proposedI3 = await LOOP.proposeSkillChangeFromLesson({ lesson, repo: repoI3, trainingBriefs: training });
      const approvalI3 = GATE.decideReview(proposedI3.review, 'approve');
      GATE.retireReview(proposedI3.review.review_id, 'retired after approval was issued');
      const headBeforeI3 = repoI3.headVersion();
      const artifactBeforeI3 = artifactShaOf(repoI3);
      await expectCodeAsync('I3c 批准后审查退役 → 执行入口拦住批准', () => LOOP.executeProposal({ proposal: proposedI3.proposal, repo: repoI3, decision: 'approve' }), 'ERR_REVIEW_RETIRED');
      await expectCodeAsync('I3d 合入锁内拦截已退役审查的批准（最后一次等待之后复核）', () => GATE.applyApprovedMerge({ repo: repoI3, approval: approvalI3, candidatePath: proposedI3.candidate_path }), 'ERR_REVIEW_RETIRED');
      ok('I3e 仓库保持当前版本（HEAD 与制品摘要不变）', repoI3.headVersion() === headBeforeI3 && artifactShaOf(repoI3) === artifactBeforeI3);
    }

    /* ---------------------------------------------------------------- */
    console.log('# K 独占评测工作区（同内容并发互不覆盖）');
    /* ---------------------------------------------------------------- */
    {
      const repo4 = GATE.createIsolatedSkillRepo();
      const repo5 = GATE.createIsolatedSkillRepo();
      const [conc1, conc2] = await Promise.all([
        LOOP.proposeSkillChangeFromLesson({ lesson, repo: repo4, trainingBriefs: training }),
        LOOP.proposeSkillChangeFromLesson({ lesson, repo: repo5, trainingBriefs: training }),
      ]);
      ok('K1 同内容并发运行各自独占工作区（目录不同、字节相同、互不覆盖）',
        conc1.candidate_path !== conc2.candidate_path
        && path.dirname(conc1.candidate_path) !== path.dirname(conc2.candidate_path)
        && fs.readFileSync(conc1.candidate_path, 'utf8') === fs.readFileSync(conc2.candidate_path, 'utf8')
        && fs.existsSync(conc1.candidate_path) && fs.existsSync(conc2.candidate_path),
        { a: conc1.candidate_path, b: conc2.candidate_path });
    }

    /* ---------------------------------------------------------------- */
    console.log('# H 撤销时机（批准后、写入前撤销 → 宿主合入门守卫拒绝写入）');
    /* ---------------------------------------------------------------- */
    let pendingAfterRevoke = null;
    let pendingProposalRecord = null;
    {
      const repoH = GATE.createIsolatedSkillRepo();
      const pending = await LOOP.proposeSkillChangeFromLesson({ lesson, repo: repoH, trainingBriefs: training });
      pendingProposalRecord = pending.proposal;
      ok('H0 撤销前提案处于待审可执行状态', pending.proposal.status === 'ready', pending.proposal);
      const headBefore = repoH.headVersion();
      const artifactBefore = artifactShaOf(repoH);
      // executeProposal 同步执行到合入门的真实并发交叠点（setImmediate）才挂起：
      // 此刻批准已签发、尚未写入——在这一窗口同步撤销证据，宿主守卫在锁内
      // 按账本复核规律失效 → 合入被拒、仓库零变化（不再依赖调用方钩子）。
      const executionPromise = LOOP.executeProposal({ proposal: pending.proposal, repo: repoH, decision: 'approve' });
      LOOP.revokeEvidenceRecords(lesson.evidence_refs, { reason: 'evidence revoked between approval and write' });
      await expectCodeAsync('H1 批准后、写入前撤销证据 → 合入门守卫拒绝写入', () => executionPromise, 'ERR_LESSON_REVOKED');
      ok('H2 仓库版本与字节均不变', repoH.headVersion() === headBefore && artifactShaOf(repoH) === artifactBefore);
      pendingAfterRevoke = LOOP.listProposals().find((p) => p.proposal_id === pending.proposal.proposal_id);
      ok('H3 依赖被撤证据的提案就地作废', pendingAfterRevoke && pendingAfterRevoke.status === 'invalidated', pendingAfterRevoke);
      await expectCodeAsync('H4 重试同提案 → 提案已因证据撤销而作废', () => LOOP.executeProposal({ proposal: pending.proposal, repo: repoH, decision: 'approve' }), 'ERR_PROPOSAL_INVALIDATED');
      ok('H4b 仓库仍保持旧版本', repoH.headVersion() === headBefore && artifactShaOf(repoH) === artifactBefore);
    }

    /* ---------------------------------------------------------------- */
    console.log('# E 证据撤销（规律失效 → 提案作废，正式入口拒绝）');
    /* ---------------------------------------------------------------- */
    {
      await expectCodeAsync('E3 已作废提案无法执行', () => LOOP.executeProposal({ proposal: pendingProposalRecord, repo, decision: 'approve' }), 'ERR_PROPOSAL_INVALIDATED');
      await expectCodeAsync('E4 已撤销规律不可驱动正式入口提案', () => LOOP.proposeSkillChangeFromLesson({ lesson, repo, trainingBriefs: training }), 'ERR_LESSON_REVOKED');
      const lessonAgain = LOOP.deriveLesson({ evidence: lesson.evidence_refs.map((id) => ({ evidence_id: id, kind: 'synthetic_training_failure' })) });
      eq('E5 同证据再提炼仍指向已撤销证据（状态实时判定）', LOOP.lessonStatus(lessonAgain), 'revoked');
      eq('E6 规律状态实时判定', LOOP.lessonStatus(lesson), 'revoked');
      eq('E6b 按 ID 判定与对象判定一致', LOOP.lessonStatusById(lesson.lesson_id), 'revoked');
    }

    /* ---------------------------------------------------------------- */
    console.log('# F 评测可比性（跨版本可比 / 漂移拒比 / 同制品规则不变 / 准入门）');
    /* ---------------------------------------------------------------- */
    {
      const cross = LOOP.compareReportsAcrossVersions(baselineReport, honestReview.report);
      ok('F1 跨版本可比（同技能同环境同测试集同评分规则，各自制品摘要保留）', cross.comparable === true && cross.same_artifact === false && cross.baseline_artifact_sha256 === baselineReport.candidate_artifact_sha256 && cross.candidate_artifact_sha256 === honestReview.report.candidate_artifact_sha256 && cross.baseline_artifact_sha256 !== cross.candidate_artifact_sha256, cross);
      ok('F1b 质量差值可读（候选优于基线）', cross.quality_delta && cross.quality_delta.training > 0 && cross.quality_delta.blind > 0 && cross.improved === true, cross.quality_delta);
      eq('F2 同制品复验规则不变', EVALUATOR.compareReports(honestReview.report, honestReview.report).comparable, true);
      const driftedFixture = reSign({ ...baselineReport, fixture_set_hashes: { ...baselineReport.fixture_set_hashes, training: '8'.repeat(64) } });
      eq('F3 测试集漂移 → 拒绝比较', LOOP.compareReportsAcrossVersions(driftedFixture, honestReview.report).code, 'EVAL_FIXTURE_DRIFT');
      const driftedScorer = reSign({ ...baselineReport, scorer_implementation_sha256: '9'.repeat(64) });
      eq('F4 评分器实现漂移 → 拒绝比较', LOOP.compareReportsAcrossVersions(driftedScorer, honestReview.report).code, 'EVAL_SCORER_DRIFT');
      const otherSkill = reSign({ ...honestReview.report, skill_id: 'other-skill' });
      eq('F5 技能身份不同 → 拒绝比较', LOOP.compareReportsAcrossVersions(baselineReport, otherSkill).code, 'EVAL_SKILL_MISMATCH');
      const driftedEnv = reSign({ ...honestReview.report, environment: { ...honestReview.report.environment, runtime: 'node v0.0.0-test' } });
      const envResult = LOOP.compareReportsAcrossVersions(baselineReport, driftedEnv);
      eq('F6 运行环境不同 → 拒绝比较', envResult.code, 'EVAL_ENV_DRIFT');
      // 候选通过但未改善：把候选质量换成基线质量（质量达标但不优于基线）。
      const noImprovement = reSign({ ...honestReview.report, quality: baselineReport.quality });
      const noImprovementResult = LOOP.compareReportsAcrossVersions(baselineReport, noImprovement);
      ok('F7a 候选通过但未改善 → 比较可得且 improved=false', noImprovementResult.comparable === true && noImprovementResult.improved === false, noImprovementResult);
      await expectCodeAsync('F7b 未改善候选不得进入待审（准入门）', async () => LOOP.assertCrossVersionAdmissible(noImprovementResult), 'ERR_EVAL_NO_IMPROVEMENT');
      await expectCodeAsync('F7c 同制品复验不得作为进化依据', async () => LOOP.assertCrossVersionAdmissible({ comparable: true, same_artifact: true, improved: false }), 'ERR_EVAL_NO_IMPROVEMENT');
      await expectCodeAsync('F7d 不可比结果不得进入待审', async () => LOOP.assertCrossVersionAdmissible({ comparable: false, code: 'EVAL_SKILL_MISMATCH' }), 'ERR_EVAL_NOT_COMPARABLE');
    }

    /* ---------------------------------------------------------------- */
    console.log('# M 残留扫描（结束后无本次评测制品残留）');
    /* ---------------------------------------------------------------- */
    {
      const evalDirsAfter = evalDirCount();
      ok('M1 结束后无本次评测工作区/制品残留', evalDirsAfter === evalDirsBefore, { before: evalDirsBefore, after: evalDirsAfter });
    }

    /* ---------------------------------------------------------------- */
    console.log('# G 隔离范围（主仓 HEAD / 状态 / 受管文件摘要前后一致）');
    /* ---------------------------------------------------------------- */
    {
      ok('G1 主仓 HEAD 前后一致', gitOut(['rev-parse', 'HEAD']).trim() === mainHeadBefore);
      ok('G2 主仓工作区状态前后一致', gitOut(['status', '--short']) === mainStatusBefore);
      const managedAfter = ['docs/HANDOVER.md', 'package.json', 'electron/main.cjs']
        .map((rel) => rel + '=' + sha256Bytes(fs.readFileSync(path.join(ROOT, rel)))).join('|');
      ok('G3 受管文件摘要前后一致', managedAfter === managedBefore);
      ok('G4 技能仓只在临时目录', repo.root.startsWith(os.tmpdir()) && !repo.root.startsWith(ROOT));
    }
  } finally {
    LOOP.resetLedgersForTests();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().then(
  () => {
    console.log('RESULT: ' + (failed === 0 ? 'PASS' : 'FAIL') + ' passed=' + passed + ' failed=' + failed);
    process.exitCode = failed === 0 ? 0 : 1;
  },
  (error) => {
    console.log('VERIFY_CRASHED ' + (error && error.stack ? error.stack : error));
    process.exitCode = 1;
  }
);
