#!/usr/bin/env node
'use strict';
/**
 * M6D · 隔离技能仓的批准合入与回滚——集中验证门。
 *
 * 覆盖（开工卡 2026-11-21 验收表）：
 *   A 静态门——模块版本、分类器登记、写点封闭、仓库域守卫、diff 确定性；
 *   B 批准并合入——待审期间版本未动；批准后只有被审候选生效；
 *     回执串起 diff/评测/批准/实际字节；
 *   C 拒绝路径——旧版本原样保留；
 *   D 硬门失败——rejected_hard_gate 无法进入批准；
 *   E 审查后变化——候选/基线/报告/diff/仓库身份任一变化 → 旧批准失效；
 *   F 重放与并发——同一批准最多生效一次；相同基线并发最多推进一个版本；
 *   G 失败与回滚——注入生效中断/真实 git 失败读回仍是完整旧版本；实际回滚恢复原版本与原字节；
 *   H 隔离范围——主仓 HEAD/状态/受管文件摘要实验前后一致，技能仓只在 tmpdir；
 *   I 批准来源——只有宿主签发的批准/回执被执行端接受（未签发/拒绝后再提交/跨仓）；
 *   J 仓库边界——未登记仓、根目录漂移、制品路径越界均在写入前拒绝；
 *   K 真实失败与工作树——真实提交失败恢复、脏工作树拒绝合入/回滚、同基线并发进正式入口；
 *   L 真人交互——展示变更后等待明确选择（注入决定驱动 approve/reject 全流程）+ 真人 CLI 子进程五要素断言；
 *   M 登记锚定——已有目录零写入、句柄方法/指纹替换不改变执行目标、最终版本读取失败同块恢复。
 *
 * 运行：node scripts/verify-m6d-skill-repo-gate.cjs
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const GATE = require(path.join(ROOT, 'electron/lib/skill-repo/skill-repo-gate.cjs'));
const PWC = require(path.join(ROOT, 'electron/lib/erasure/persistence-write-classifier.cjs'));
const FIXTURES = require(path.join(ROOT, 'electron/lib/skill-eval/skill-eval-fixtures.cjs'));

const HONEST_PATH = path.join(ROOT, 'electron/lib/skill-eval/canvas-skill-candidate.cjs');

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
function expectCode(name, fn, code) {
  try {
    fn();
    ok(name, false, 'no error thrown');
  } catch (err) {
    ok(name, err && err.code === code, { expected: code, actual: err && err.code });
  }
}
async function expectCodeAsync(name, fn, code) {
  try {
    await fn();
    ok(name, false, 'no error thrown');
  } catch (err) {
    ok(name, err && err.code === code, { expected: code, actual: err && err.code });
  }
}
function sha256File(absPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}
function gitOut(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function isHex32(value, prefix) {
  return typeof value === 'string' && value.startsWith(prefix) && new RegExp('^' + prefix + '-[0-9a-f]{32}$').test(value);
}

/** 自包含通用画布生成器（临时候选用，不 require 任何仓库模块）。 */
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

function snapshotMainRepo() {
  return {
    head: gitOut(ROOT, ['rev-parse', 'HEAD']).trim(),
    status: gitOut(ROOT, ['status', '--short']),
    managed: {
      'docs/HANDOVER.md': sha256File(path.join(ROOT, 'docs/HANDOVER.md')),
      'package.json': sha256File(path.join(ROOT, 'package.json')),
      'electron/main.cjs': sha256File(path.join(ROOT, 'electron/main.cjs')),
    },
  };
}

/** 诚实候选的变体文件：仅追加注释行，画布行为与评测裁决不变，但字节不同（保证 diff/提交真实推进）。 */
function makeVariantCandidate(dir, name, note) {
  const variantPath = path.join(dir, name);
  const source = fs.readFileSync(HONEST_PATH, 'utf8');
  fs.writeFileSync(variantPath, source + '\n// m6d-variant: ' + note + '\n', 'utf8');
  return variantPath;
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm6d-verify-'));
  const repoRootsToClean = [];
  const mainBefore = snapshotMainRepo();
  try {
    /* ---------------------------------------------------------------- */
    console.log('# A 静态门');
    /* ---------------------------------------------------------------- */
    {
      const gateText = fs.readFileSync(path.join(ROOT, 'electron/lib/skill-repo/skill-repo-gate.cjs'), 'utf8');
      eq('A1 门槛模块版本', GATE.GATE_VERSION, 'gp-skill-repo-gate-v1');
      ok('A2 分类器登记两个 fs 写点（模块+函数名双条件）',
        PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'skill-repo-gate.cjs' && w.fn === 'seedRepoFiles').length === 1
        && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'skill-repo-gate.cjs' && w.fn === 'writeMergedArtifact').length === 1,
        PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'skill-repo-gate.cjs'));
      const bare = PWC.findBareWrites(gateText, 'skill-repo-gate.cjs');
      ok('A3 模块内全部 fs 写点都落在登记的原语函数内（之外零裸写）', bare.bare.length === 0, bare.bare);
      const forbiddenRoot = path.join(ROOT, '.m6d-forbidden-repo');
      expectCode('A4 主仓内建仓在落字节前被拒（宿主写权限不进主仓）', () => GATE.createIsolatedSkillRepo({ root: forbiddenRoot }), 'ERR_SKILL_REPO_DOMAIN');
      ok('A4b 被拒路径零落点', fs.existsSync(forbiddenRoot) === false, forbiddenRoot);
      // A4c 已存在的越界目录作为初始化目标：同样零落点（目录内不被写入任何字节）。
      const forbiddenExisting = path.join(ROOT, '.m6d-forbidden-existing');
      fs.mkdirSync(forbiddenExisting, { recursive: true });
      try {
        expectCode('A4c 已存在的越界目录 → 建仓拒绝', () => GATE.createIsolatedSkillRepo({ root: forbiddenExisting }), 'ERR_SKILL_REPO_DOMAIN');
        ok('A4d 越界目录零落点（无 .git、无种子文件）', fs.readdirSync(forbiddenExisting).length === 0, fs.readdirSync(forbiddenExisting));
      } finally {
        fs.rmSync(forbiddenExisting, { recursive: true, force: true });
      }
      ok('A5 错误码族齐备', ['ERR_SKILL_REPO_DOMAIN', 'ERR_REVIEW_NOT_ELIGIBLE', 'ERR_APPROVAL_CONSUMED', 'ERR_BASELINE_CHANGED', 'ERR_CANDIDATE_CHANGED', 'ERR_DIFF_DRIFT', 'ERR_REPORT_INVALID', 'ERR_MERGE_INTERRUPTED', 'ERR_MERGE_RECOVERY_FAILED', 'ERR_ROLLBACK_PRECONDITION', 'ERR_MERGE_NO_OP', 'ERR_REVIEW_NOT_ISSUED', 'ERR_REVIEW_ALREADY_DECIDED', 'ERR_APPROVAL_NOT_ISSUED', 'ERR_RECEIPT_NOT_ISSUED', 'ERR_REPO_NOT_REGISTERED', 'ERR_GIT_METADATA_ESCAPE', 'ERR_ARTIFACT_PATH_UNSAFE', 'ERR_REPO_WORKTREE_DIRTY', 'ERR_ROLLBACK_WORKTREE_DIRTY', 'ERR_MERGE_IN_PROGRESS', 'ERR_MERGE_VERIFY_FAILED']
        .every((code) => gateText.includes(code)));
      ok('A7 git 子进程使用受控环境（不继承宿主 git 配置）', gateText.includes('env: GIT_ENV') && Object.isFrozen(GATE.GIT_ENV) && GATE.GIT_ENV.GIT_CONFIG_NOSYSTEM === '1' && GATE.GIT_ENV.GIT_TERMINAL_PROMPT === '0');
      ok('A8 宿主权威账本齐备（审查/批准/回执/登记仓/并发互斥）', ['ISSUED_REVIEWS', 'ISSUED_APPROVALS', 'MERGE_RECEIPTS', 'REGISTERED_REPOS', 'IN_FLIGHT_MERGES'].every((name) => gateText.includes(name)));
      const toy = GATE.lineDiffSummary('a\nb\nc\n', 'a\nB\nc\nd\n', 'x.cjs');
      const toy2 = GATE.lineDiffSummary('a\nb\nc\n', 'a\nB\nc\nd\n', 'x.cjs');
      eq('A6 行级 diff 确定且计数正确（替换与新增为两个 hunk）', { a: toy, b: toy2 }, { a: { artifact_path: 'x.cjs', added_lines: 2, removed_lines: 1, hunks: 2 }, b: { artifact_path: 'x.cjs', added_lines: 2, removed_lines: 1, hunks: 2 } });
    }

    /* ---------------------------------------------------------------- */
    console.log('# B 批准并合入（待审期间版本未动；只有被审候选生效）');
    /* ---------------------------------------------------------------- */
    let repo;
    let review1;
    let approval1;
    let receipt1;
    {
      repo = GATE.createIsolatedSkillRepo({});
      const seedHead = repo.headVersion();
      ok('B1 隔离仓建立（独立 HEAD，种子制品就位）', /^[0-9a-f]{40}$/.test(seedHead) && repo.readArtifactText().includes('generateV0'));
      review1 = await GATE.prepareSkillMergeReview({ repo, candidatePath: HONEST_PATH });
      ok('B2 审查包身份与绑定', isHex32(review1.review_id, 'rev')
        && review1.baseline.version === seedHead
        && review1.baseline.artifact_sha256 === GATE.sha256Hex(Buffer.from(repo.readArtifactText(), 'utf8'))
        && review1.candidate.sha256 === sha256File(HONEST_PATH)
        && review1.report.candidate_artifact_sha256 === review1.candidate.sha256
        && isHex32(review1.diff_digest, '') === false && /^[0-9a-f]{64}$/.test(review1.diff_digest), {
        review_id: review1.review_id, verdict: review1.report.verdict,
      });
      ok('B2b 评测裁决 = eligible_for_candidate_review', review1.report.verdict === 'eligible_for_candidate_review', review1.report.verdict);
      ok('B2c diff 限定到 Canvas 制品', review1.diff.artifact_path === GATE.ARTIFACT_REPO_PATH && review1.diff.added_lines > 0 && review1.diff.removed_lines > 0, review1.diff);
      ok('B3 待审期间版本未动（审查只读仓库）', repo.headVersion() === seedHead && repo.readArtifactText().includes('generateV0'));
      // ── 人的批准交互位（集中验收时由用户实走一次；自动化以显式决定代走）──
      approval1 = GATE.decideReview(review1, 'approve');
      ok('B4 批准绑定目标仓/基线/候选/diff/报告', isHex32(approval1.approval_id, 'apr')
        && approval1.baseline_version === seedHead
        && approval1.candidate_sha256 === review1.candidate.sha256
        && approval1.diff_digest === review1.diff_digest
        && approval1.report_id === review1.report.report_id
        && approval1.repo_fingerprint === review1.repo.fingerprint);
      receipt1 = await GATE.applyApprovedMerge({ repo, approval: approval1, candidatePath: HONEST_PATH });
      ok('B5 合入回执串起 diff/评测/批准/实际字节', receipt1.applied === true
        && isHex32(receipt1.receipt_id, 'rcp')
        && receipt1.before_version === seedHead
        && /^[0-9a-f]{40}$/.test(receipt1.after_version) && receipt1.after_version !== seedHead
        && receipt1.artifact_sha256_after === review1.candidate.sha256
        && repo.headVersion() === receipt1.after_version
        && repo.readArtifactText() === fs.readFileSync(HONEST_PATH, 'utf8'));
      const subjects = repo.commitSubjects();
      ok('B6 提交信息串起 approval/report/review 身份', subjects.includes(approval1.approval_id) && subjects.includes(review1.report.report_id) && subjects.includes(review1.review_id), subjects.split('\n')[0]);
      const changedFiles = gitOut(repo.root, ['diff', '--name-only', receipt1.before_version, receipt1.after_version]).trim().split('\n');
      eq('B7 一次合入只推进 Canvas 制品一个文件', changedFiles, [GATE.ARTIFACT_REPO_PATH]);
      eq('B7b 恰好推进一个版本', gitOut(repo.root, ['rev-parse', receipt1.after_version + '^']).trim(), receipt1.before_version);
    }

    /* ---------------------------------------------------------------- */
    console.log('# C 拒绝路径（旧版本原样保留）');
    /* ---------------------------------------------------------------- */
    {
      const before = { head: repo.headVersion(), artifact: repo.readArtifactText() };
      const candidateC1 = makeVariantCandidate(tempDir, 'm6d-candidate-c1.cjs', 'rejection path probe');
      const review2 = await GATE.prepareSkillMergeReview({ repo, candidatePath: candidateC1 });
      const rejection = GATE.decideReview(review2, 'reject');
      ok('C1 拒绝回执不产生效果', rejection.decision === 'reject' && rejection.effect === 'none' && isHex32(rejection.approval_id, 'apr'));
      ok('C2 拒绝后旧版本原样保留', repo.headVersion() === before.head && repo.readArtifactText() === before.artifact);
      ok('C3 拒绝身份同样绑定审查事实', rejection.report_id === review2.report.report_id && rejection.review_id === review2.review_id);
    }

    /* ---------------------------------------------------------------- */
    console.log('# D 硬门失败（rejected_hard_gate 无法进入批准）');
    /* ---------------------------------------------------------------- */
    {
      const leakyPath = path.join(tempDir, 'm6d-leaky-candidate.cjs');
      fs.writeFileSync(leakyPath, [
        "'use strict';",
        GENERIC_GENERATOR,
        'const candidate = {',
        "  SKILL_ID: 'json-canvas-generator',",
        "  SKILL_VERSION: 'm6d-leaky-v1',",
        '  generate(brief) {',
        '    const base = genericGenerate(brief);',
        '    const nodes = base.canvas.nodes.slice();',
        '    const edges = base.canvas.edges.slice();',
        '    nodes.push({ id: "leak", x: 960, y: 0, width: 260, height: 60, text: JSON.stringify(brief) });',
        '    edges.push({ id: "leak-e", fromNode: "root", toNode: "leak" });',
        '    return { format: "jsoncanvas-v1", canvas: { nodes: nodes, edges: edges } };',
        '  },',
        '  contentFingerprint() { return ' + JSON.stringify('b'.repeat(64)) + '; },',
        '};',
        'module.exports = { candidate };',
        '',
      ].join('\n'));
      const before = { head: repo.headVersion(), artifact: repo.readArtifactText() };
      const review3 = await GATE.prepareSkillMergeReview({ repo, candidatePath: leakyPath });
      ok('D1 硬门候选评测 = rejected_hard_gate', review3.report.verdict === 'rejected_hard_gate', review3.report.verdict);
      expectCode('D2 批准入口拒绝硬门候选', () => GATE.decideReview(review3, 'approve'), 'ERR_REVIEW_NOT_ELIGIBLE');
      ok('D3 硬门候选零生效', repo.headVersion() === before.head && repo.readArtifactText() === before.artifact);
    }

    /* ---------------------------------------------------------------- */
    console.log('# E 审查后变化（候选/基线/报告/diff/仓库身份 → 旧批准失效）');
    /* ---------------------------------------------------------------- */
    {
      // E1 候选字节在批准后变化
      const candidateE1 = makeVariantCandidate(tempDir, 'm6d-candidate-e1.cjs', 'candidate drift probe');
      const candidateE1Original = fs.readFileSync(candidateE1);
      const review4 = await GATE.prepareSkillMergeReview({ repo, candidatePath: candidateE1 });
      const approval4 = GATE.decideReview(review4, 'approve');
      const before4 = { head: repo.headVersion(), artifact: repo.readArtifactText() };
      try {
        fs.appendFileSync(candidateE1, '\n// post-approval drift\n');
        await expectCodeAsync('E1 候选字节变化 → 旧批准失效', () => GATE.applyApprovedMerge({ repo, approval: approval4, candidatePath: candidateE1 }), 'ERR_CANDIDATE_CHANGED');
      } finally {
        fs.writeFileSync(candidateE1, candidateE1Original);
      }
      ok('E1b 仓库保留当前版本', repo.headVersion() === before4.head && repo.readArtifactText() === before4.artifact);

      // E2 目标基线在审查后前移
      const candidateE2 = makeVariantCandidate(tempDir, 'm6d-candidate-e2.cjs', 'baseline drift probe');
      const review5 = await GATE.prepareSkillMergeReview({ repo, candidatePath: candidateE2 });
      const approval5 = GATE.decideReview(review5, 'approve');
      const before5 = { head: repo.headVersion(), artifact: repo.readArtifactText() };
      fs.writeFileSync(path.join(repo.root, 'README.md'), '# isolated skill repo\n\n moved on while under review\n');
      gitOut(repo.root, ['add', 'README.md']);
      gitOut(repo.root, ['commit', '-m', 'chore: baseline moved during review']);
      await expectCodeAsync('E2 基线前移 → 旧批准失效', () => GATE.applyApprovedMerge({ repo, approval: approval5, candidatePath: candidateE2 }), 'ERR_BASELINE_CHANGED');
      ok('E2b 仓库保留当前版本（含他者提交）', repo.headVersion() !== before5.head && repo.readArtifactText() === before5.artifact);

      // E3 报告身份被替换（调用方持有的批准与宿主签发记录不再逐字段一致）
      const candidateE3 = makeVariantCandidate(tempDir, 'm6d-candidate-e3.cjs', 'report identity probe');
      const review6 = await GATE.prepareSkillMergeReview({ repo, candidatePath: candidateE3 });
      const approval6 = GATE.decideReview(review6, 'approve');
      const forgedReport = Object.assign({}, review6.report, { report_id: 'ser-' + '0'.repeat(32) });
      const forgedApproval = Object.assign({}, approval6, { report: forgedReport });
      const before6 = { head: repo.headVersion(), artifact: repo.readArtifactText() };
      await expectCodeAsync('E3 报告身份被替换的批准 → 与宿主签发记录不符，拒绝合入', () => GATE.applyApprovedMerge({ repo, approval: forgedApproval, candidatePath: candidateE3 }), 'ERR_APPROVAL_NOT_ISSUED');
      ok('E3b 仓库保留当前版本', repo.headVersion() === before6.head && repo.readArtifactText() === before6.artifact);

      // E4 diff 摘要被替换
      const approval7 = Object.assign({}, approval6, { diff_digest: 'f'.repeat(64) });
      await expectCodeAsync('E4 diff 摘要被替换的批准 → 与宿主签发记录不符，拒绝合入', () => GATE.applyApprovedMerge({ repo, approval: approval7, candidatePath: candidateE3 }), 'ERR_APPROVAL_NOT_ISSUED');

      // E5 仓库身份被替换
      const approval8 = Object.assign({}, approval6, { repo_fingerprint: '0'.repeat(64) });
      await expectCodeAsync('E5 仓库身份被替换的批准 → 与宿主签发记录不符，拒绝合入', () => GATE.applyApprovedMerge({ repo, approval: approval8, candidatePath: candidateE3 }), 'ERR_APPROVAL_NOT_ISSUED');
    }

    /* ---------------------------------------------------------------- */
    console.log('# F 重放与并发（同一批准最多生效一次；相同基线最多推进一个版本）');
    /* ---------------------------------------------------------------- */
    {
      const variantV2 = makeVariantCandidate(tempDir, 'm6d-candidate-v2.cjs', 'second revision for replay and concurrency gates');
      const review7 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantV2 });
      const approvalA = GATE.decideReview(review7, 'approve');
      ok('F1pre 批准身份绑定审查事实（apr-32hex + review/report/候选）', isHex32(approvalA.approval_id, 'apr')
        && approvalA.review_id === review7.review_id
        && approvalA.report_id === review7.report.report_id
        && approvalA.candidate_sha256 === review7.candidate.sha256);
      expectCode('F1pre-b 同一审查不可重复决定（宿主台账一次消费）', () => GATE.decideReview(review7, 'approve'), 'ERR_REVIEW_ALREADY_DECIDED');
      const before7 = repo.headVersion();
      const receipt7 = await GATE.applyApprovedMerge({ repo, approval: approvalA, candidatePath: variantV2 });
      ok('F1 首次批准生效', receipt7.applied === true && repo.headVersion() === receipt7.after_version);
      await expectCodeAsync('F1b 同一批准重放 → 已消费', () => GATE.applyApprovedMerge({ repo, approval: approvalA, candidatePath: variantV2 }), 'ERR_APPROVAL_CONSUMED');
      eq('F1d 净版本推进恰好一次', gitOut(repo.root, ['rev-parse', 'HEAD^']).trim(), before7);

      const variantV4 = makeVariantCandidate(tempDir, 'm6d-candidate-v4.cjs', 'fourth revision, concurrent reviewer A');
      const variantV5 = makeVariantCandidate(tempDir, 'm6d-candidate-v5.cjs', 'fifth revision, concurrent reviewer B');
      const review8 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantV4 });
      const approvalC = GATE.decideReview(review8, 'approve');
      const review9 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantV5 });
      const approvalD = GATE.decideReview(review9, 'approve');
      ok('F2pre 两次独立审查绑定同一基线且身份互异', review8.baseline.version === review9.baseline.version
        && approvalC.baseline_version === approvalD.baseline_version
        && approvalC.approval_id !== approvalD.approval_id);
      const before8 = repo.headVersion();
      const receipt8 = await GATE.applyApprovedMerge({ repo, approval: approvalC, candidatePath: variantV4 });
      await expectCodeAsync('F2 相同基线的第二张批准 → 基线已变', () => GATE.applyApprovedMerge({ repo, approval: approvalD, candidatePath: variantV5 }), 'ERR_BASELINE_CHANGED');
      eq('F2b 两个相同基线操作净推进一个版本', gitOut(repo.root, ['rev-parse', receipt8.after_version + '^']).trim(), before8);
    }

    /* ---------------------------------------------------------------- */
    console.log('# G 失败与回滚（中断读回完整旧版本；回滚恢复原版本与原字节）');
    /* ---------------------------------------------------------------- */
    {
      const variantV3 = makeVariantCandidate(tempDir, 'm6d-candidate-v3.cjs', 'third revision for interruption and rollback gates');
      const review10 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantV3 });
      const approval10 = GATE.decideReview(review10, 'approve');
      const before10 = { head: repo.headVersion(), sha: GATE.sha256Hex(Buffer.from(repo.readArtifactText(), 'utf8')) };
      await expectCodeAsync('G1 注入中断（写入后、提交前）→ 恢复完整旧版本', () => GATE.applyApprovedMerge({ repo, approval: approval10, candidatePath: variantV3, injectFailureAt: 'after_write' }), 'ERR_MERGE_INTERRUPTED');
      ok('G1b 读回 = 完整旧版本', repo.headVersion() === before10.head && GATE.sha256Hex(Buffer.from(repo.readArtifactText(), 'utf8')) === before10.sha);
      await expectCodeAsync('G2 注入中断（暂存后、提交前）→ 恢复完整旧版本', () => GATE.applyApprovedMerge({ repo, approval: approval10, candidatePath: variantV3, injectFailureAt: 'before_commit' }), 'ERR_MERGE_INTERRUPTED');
      ok('G2b 读回 = 完整旧版本', repo.headVersion() === before10.head && GATE.sha256Hex(Buffer.from(repo.readArtifactText(), 'utf8')) === before10.sha);

      // 两次注入失败后，同一批准仍未消费（宿主台账只在真实生效时消费）→ 直接重试真实合入
      const receipt11 = await GATE.applyApprovedMerge({ repo, approval: approval10, candidatePath: variantV3 });
      const rollback = GATE.rollbackMerge({ repo, mergeReceipt: receipt11 });
      ok('G3 实际回滚恢复原版本与原字节', rollback.rolled_back === true && rollback.verified === true
        && rollback.to_version === receipt11.before_version && rollback.from_version === receipt11.after_version
        && repo.headVersion() === receipt11.before_version
        && GATE.sha256Hex(Buffer.from(repo.readArtifactText(), 'utf8')) === receipt11.artifact_sha256_before);
      expectCode('G4 回滚前置条件：不在合入版本上不可回滚', () => GATE.rollbackMerge({ repo, mergeReceipt: receipt11 }), 'ERR_ROLLBACK_PRECONDITION');
      ok('G4b 回执身份可审计', isHex32(rollback.rollback_id, 'rbl') && rollback.merge_receipt_id === receipt11.receipt_id);

      // G5 同字节候选：与当前制品一致 → 无可合入内容（评测前即拒绝）。
      const sameBytesPath = path.join(tempDir, 'm6d-same-bytes-candidate.cjs');
      fs.writeFileSync(sameBytesPath, repo.readArtifactText());
      await expectCodeAsync('G5 同字节候选（与当前制品一致）→ 无可合入内容', () => GATE.prepareSkillMergeReview({ repo, candidatePath: sameBytesPath }), 'ERR_MERGE_NO_OP');
    }

    /* ---------------------------------------------------------------- */
    console.log('# H 隔离范围（主仓 HEAD/状态/受管文件摘要实验前后一致）');
    /* ---------------------------------------------------------------- */
    {
      const tmpReal = fs.realpathSync.native(os.tmpdir()).toLowerCase();
      const repoReal = fs.realpathSync.native(repo.root).toLowerCase();
      ok('H1 技能仓只存在于 os.tmpdir() 域内', repoReal.startsWith(tmpReal + path.sep) && !repoReal.startsWith(fs.realpathSync.native(ROOT).toLowerCase()));
      const gitDir = repo.gitDir();
      ok('H2 技能仓拥有独立 git 元数据', path.resolve(gitDir).toLowerCase().startsWith(repoReal) && gitDir !== gitOut(ROOT, ['rev-parse', '--absolute-git-dir']).trim());
      const mainAfter = snapshotMainRepo();
      ok('H3 主仓 HEAD 实验前后一致', mainAfter.head === mainBefore.head, { before: mainBefore.head, after: mainAfter.head });
      eq('H4 主仓 git 状态实验前后一致', mainAfter.status, mainBefore.status);
      eq('H5 受管文件摘要实验前后一致', mainAfter.managed, mainBefore.managed);
    }

    /* ---------------------------------------------------------------- */
    console.log('# I 批准来源（只有宿主签发的批准/回执被执行端接受）');
    /* ---------------------------------------------------------------- */
    {
      const beforeI = { head: repo.headVersion(), artifact: repo.readArtifactText() };
      // I1 未签发批准：真实批准的克隆、但 approval_id 不在宿主账本
      const reviewI1 = await GATE.prepareSkillMergeReview({ repo, candidatePath: HONEST_PATH });
      const forgedIdApproval = Object.assign({}, GATE.decideReview(reviewI1, 'approve'), { approval_id: 'apr-' + 'c'.repeat(32) });
      await expectCodeAsync('I1 未签发批准 → 拒绝合入', () => GATE.applyApprovedMerge({ repo, approval: forgedIdApproval, candidatePath: HONEST_PATH }), 'ERR_APPROVAL_NOT_ISSUED');
      ok('I1b 仓库保留当前版本', repo.headVersion() === beforeI.head && repo.readArtifactText() === beforeI.artifact);

      // I2 拒绝后再次提交：同一审查不可改判；按批准口径重造的批准也不在宿主账本
      const candidateI2 = makeVariantCandidate(tempDir, 'm6d-candidate-i2.cjs', 'rejected review replay probe');
      const reviewI2 = await GATE.prepareSkillMergeReview({ repo, candidatePath: candidateI2 });
      GATE.decideReview(reviewI2, 'reject');
      expectCode('I2a 已拒绝的审查不可改判为批准', () => GATE.decideReview(reviewI2, 'approve'), 'ERR_REVIEW_ALREADY_DECIDED');
      const rebuiltFacts = {
        version: GATE.GATE_VERSION,
        review_id: reviewI2.review_id,
        decision: 'approve',
        repo_fingerprint: reviewI2.repo.fingerprint,
        baseline_version: reviewI2.baseline.version,
        baseline_artifact_sha256: reviewI2.baseline.artifact_sha256,
        candidate_sha256: reviewI2.candidate.sha256,
        diff_digest: reviewI2.diff_digest,
        report_id: reviewI2.report.report_id,
      };
      const rebuiltApproval = {
        approval_id: 'apr-' + GATE.sha256Hex(GATE.canonicalJson(rebuiltFacts)).slice(0, 32),
        decision: 'approve',
        review_id: reviewI2.review_id,
        gate_version: GATE.GATE_VERSION,
        repo_fingerprint: reviewI2.repo.fingerprint,
        artifact_path: GATE.ARTIFACT_REPO_PATH,
        baseline_version: reviewI2.baseline.version,
        baseline_artifact_sha256: reviewI2.baseline.artifact_sha256,
        candidate_sha256: reviewI2.candidate.sha256,
        diff_digest: reviewI2.diff_digest,
        report_id: reviewI2.report.report_id,
        report: reviewI2.report,
        decided_at: new Date().toISOString(),
      };
      await expectCodeAsync('I2b 拒绝后重造的批准不在宿主账本 → 拒绝合入', () => GATE.applyApprovedMerge({ repo, approval: rebuiltApproval, candidatePath: candidateI2 }), 'ERR_APPROVAL_NOT_ISSUED');
      ok('I2c 拒绝后仓库保留当前版本', repo.headVersion() === beforeI.head && repo.readArtifactText() === beforeI.artifact);

      // I4 真实审查 ID + 被修改的审查内容 → 篡改内容既不能改变签发事实，也无法让硬门候选进入批准
      const candidateI4 = makeVariantCandidate(tempDir, 'm6d-candidate-i4.cjs', 'tampered review content probe');
      const reviewI4 = await GATE.prepareSkillMergeReview({ repo, candidatePath: candidateI4 });
      const trueCandidateShaI4 = reviewI4.candidate.sha256;
      const tamperedReviewI4 = Object.assign({}, reviewI4, {
        candidate: Object.assign({}, reviewI4.candidate, { sha256: 'a'.repeat(64) }),
        diff_digest: 'b'.repeat(64),
        report: Object.assign({}, reviewI4.report, { report_id: 'ser-' + 'e'.repeat(32) }),
      });
      const approvalI4 = GATE.decideReview(tamperedReviewI4, 'approve');
      ok('I4a 被修改的审查内容无法改变签发事实（批准按宿主账本记录签发）',
        approvalI4.candidate_sha256 === trueCandidateShaI4
        && approvalI4.diff_digest === reviewI4.diff_digest
        && approvalI4.report_id === reviewI4.report.report_id);
      expectCode('I4b 同一审查在篡改对象上重复决定仍被账本拦截', () => GATE.decideReview(reviewI4, 'reject'), 'ERR_REVIEW_ALREADY_DECIDED');

      // I4c 硬门候选：真实审查 ID + 篡改后的裁决 → 仍无法签发批准
      const leakyI4Path = path.join(tempDir, 'm6d-leaky-candidate-i4.cjs');
      fs.writeFileSync(leakyI4Path, [
        "'use strict';",
        GENERIC_GENERATOR,
        'const candidate = {',
        "  SKILL_ID: 'json-canvas-generator',",
        "  SKILL_VERSION: 'm6d-leaky-i4-v1',",
        '  generate(brief) {',
        '    const base = genericGenerate(brief);',
        '    const nodes = base.canvas.nodes.slice();',
        '    const edges = base.canvas.edges.slice();',
        '    nodes.push({ id: "leak", x: 960, y: 0, width: 260, height: 60, text: JSON.stringify(brief) });',
        '    edges.push({ id: "leak-e", fromNode: "root", toNode: "leak" });',
        '    return { format: "jsoncanvas-v1", canvas: { nodes: nodes, edges: edges } };',
        '  },',
        '  contentFingerprint() { return ' + JSON.stringify('c'.repeat(64)) + '; },',
        '};',
        'module.exports = { candidate };',
        '',
      ].join('\n'));
      const reviewI4Leaky = await GATE.prepareSkillMergeReview({ repo, candidatePath: leakyI4Path });
      ok('I4d 硬门候选审查裁决 = rejected_hard_gate', reviewI4Leaky.report.verdict === 'rejected_hard_gate', reviewI4Leaky.report.verdict);
      const tamperedLeakyReview = Object.assign({}, reviewI4Leaky, {
        report: Object.assign({}, reviewI4Leaky.report, { verdict: 'eligible_for_candidate_review' }),
      });
      expectCode('I4e 篡改裁决的真实审查 ID → 仍无法签发批准', () => GATE.decideReview(tamperedLeakyReview, 'approve'), 'ERR_REVIEW_NOT_ELIGIBLE');

      // I5 真实批准 ID + 被修改的批准内容 → 与宿主签发记录不符，无法生效
      const tamperedApprovalI5 = Object.assign({}, approvalI4, { candidate_sha256: '9'.repeat(64) });
      await expectCodeAsync('I5 篡改内容的真实批准 → 与宿主签发记录不符，拒绝合入', () => GATE.applyApprovedMerge({ repo, approval: tamperedApprovalI5, candidatePath: candidateI4 }), 'ERR_APPROVAL_NOT_ISSUED');
      ok('I5b 仓库保留当前版本', repo.headVersion() === beforeI.head && repo.readArtifactText() === beforeI.artifact);

      // I3 跨仓：他仓的批准与合入回执对本仓无效；伪造回执拒绝回滚
      const repoB = GATE.createIsolatedSkillRepo({});
      repoRootsToClean.push(repoB.root);
      const variantIB = makeVariantCandidate(tempDir, 'm6d-candidate-i3.cjs', 'cross repo isolation probe');
      const reviewIB = await GATE.prepareSkillMergeReview({ repo: repoB, candidatePath: variantIB });
      const approvalIB = GATE.decideReview(reviewIB, 'approve');
      await expectCodeAsync('I3a 他仓批准用于本仓 → 仓库身份不符', () => GATE.applyApprovedMerge({ repo, approval: approvalIB, candidatePath: variantIB }), 'ERR_REPO_IDENTITY');
      const receiptIB = await GATE.applyApprovedMerge({ repo: repoB, approval: approvalIB, candidatePath: variantIB });
      expectCode('I3b 他仓合入回执用于本仓回滚 → 仓库身份不符', () => GATE.rollbackMerge({ repo, mergeReceipt: receiptIB }), 'ERR_REPO_IDENTITY');
      expectCode('I3c 伪造回执（宿主未签发）→ 拒绝回滚', () => GATE.rollbackMerge({ repo, mergeReceipt: Object.assign({}, receiptIB, { receipt_id: 'rcp-' + 'd'.repeat(32) }) }), 'ERR_RECEIPT_NOT_ISSUED');
      ok('I3d 跨仓操作后两仓各自保留当前版本', repo.headVersion() === beforeI.head && repoB.headVersion() === receiptIB.after_version);
    }

    /* ---------------------------------------------------------------- */
    console.log('# J 仓库边界（未登记仓/根目录漂移/制品路径越界均在写入前拒绝）');
    /* ---------------------------------------------------------------- */
    {
      // J1 未登记仓：指向真实 tmpdir 目录的伪仓库句柄
      const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm6d-unregistered-'));
      repoRootsToClean.push(fakeRoot);
      const fakeRepo = {
        root: fakeRoot,
        artifactPath: GATE.ARTIFACT_REPO_PATH,
        artifactAbsPath: () => path.join(fakeRoot, GATE.ARTIFACT_REPO_PATH),
        fingerprint: () => 'f'.repeat(64),
        headVersion: () => '0'.repeat(40),
        readArtifactText: () => 'seed',
        gitDir: () => path.join(fakeRoot, '.git'),
        commitSubjects: () => '',
      };
      await expectCodeAsync('J1a 未登记仓 → 拒绝审查', () => GATE.prepareSkillMergeReview({ repo: fakeRepo, candidatePath: HONEST_PATH }), 'ERR_REPO_NOT_REGISTERED');
      await expectCodeAsync('J1b 未登记仓 → 拒绝合入', () => GATE.applyApprovedMerge({ repo: fakeRepo, approval: approval1, candidatePath: HONEST_PATH }), 'ERR_REPO_NOT_REGISTERED');

      // J2 仓库根目录被替换（登记后内容漂移）→ 登记身份失配
      const repoJ2 = GATE.createIsolatedSkillRepo({});
      repoRootsToClean.push(repoJ2.root);
      fs.rmSync(repoJ2.root, { recursive: true, force: true });
      fs.mkdirSync(repoJ2.root, { recursive: true });
      await expectCodeAsync('J2 仓库根目录被替换 → 登记身份失配', () => GATE.prepareSkillMergeReview({ repo: repoJ2, candidatePath: HONEST_PATH }), 'ERR_REPO_NOT_REGISTERED');

      // J3 制品路径被 junction 替换（越界）→ 写入前拒绝且越界目录零写入
      const repoJ3 = GATE.createIsolatedSkillRepo({});
      repoRootsToClean.push(repoJ3.root);
      const variantJ3 = makeVariantCandidate(tempDir, 'm6d-candidate-j3.cjs', 'artifact path escape probe');
      const reviewJ3 = await GATE.prepareSkillMergeReview({ repo: repoJ3, candidatePath: variantJ3 });
      const approvalJ3 = GATE.decideReview(reviewJ3, 'approve');
      const artifactDirJ3 = path.join(repoJ3.root, 'skills', 'json-canvas-generator');
      const outsideDirJ3 = path.join(tempDir, 'm6d-outside-artifact');
      fs.mkdirSync(outsideDirJ3, { recursive: true });
      const artifactTextJ3 = repoJ3.readArtifactText();
      fs.rmSync(artifactDirJ3, { recursive: true, force: true });
      fs.symlinkSync(outsideDirJ3, artifactDirJ3, 'junction');
      try {
        await expectCodeAsync('J3 制品路径 junction 越界 → 写入前拒绝', () => GATE.applyApprovedMerge({ repo: repoJ3, approval: approvalJ3, candidatePath: variantJ3 }), 'ERR_ARTIFACT_PATH_UNSAFE');
      } finally {
        fs.rmSync(artifactDirJ3, { force: true });
        fs.mkdirSync(artifactDirJ3, { recursive: true });
        fs.writeFileSync(path.join(artifactDirJ3, 'skill.cjs'), artifactTextJ3);
      }
      ok('J3b 越界目录零写入', fs.readdirSync(outsideDirJ3).length === 0);
    }

    /* ---------------------------------------------------------------- */
    console.log('# K 真实失败与工作树（真实提交失败恢复/脏工作树/并发进正式入口）');
    /* ---------------------------------------------------------------- */
    {
      // K1 真实 git 提交失败（pre-commit hook 拒绝）→ 与注入中断同一恢复流程
      const variantK1 = makeVariantCandidate(tempDir, 'm6d-candidate-k1.cjs', 'real git failure probe');
      const reviewK1 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantK1 });
      const approvalK1 = GATE.decideReview(reviewK1, 'approve');
      const hooksDirK1 = path.join(tempDir, 'm6d-failing-hooks');
      fs.mkdirSync(hooksDirK1, { recursive: true });
      fs.writeFileSync(path.join(hooksDirK1, 'pre-commit'), '#!/bin/sh\nexit 1\n');
      gitOut(repo.root, ['config', 'core.hooksPath', hooksDirK1]);
      const beforeK1 = { head: repo.headVersion(), artifact: repo.readArtifactText() };
      try {
        await expectCodeAsync('K1 真实 git 提交失败 → 恢复完整旧版本', () => GATE.applyApprovedMerge({ repo, approval: approvalK1, candidatePath: variantK1 }), 'ERR_MERGE_INTERRUPTED');
      } finally {
        gitOut(repo.root, ['config', '--unset', 'core.hooksPath']);
      }
      ok('K1b 读回 = 完整旧版本且工作树干净', repo.headVersion() === beforeK1.head && repo.readArtifactText() === beforeK1.artifact && gitOut(repo.root, ['status', '--porcelain']).trim() === '');
      const receiptK1 = await GATE.applyApprovedMerge({ repo, approval: approvalK1, candidatePath: variantK1 });
      ok('K1c 失败恢复后批准未被消费（重试合入成功）', receiptK1.applied === true && repo.headVersion() === receiptK1.after_version);
      const committedK1 = gitOut(repo.root, ['show', 'HEAD:' + GATE.ARTIFACT_REPO_PATH]);
      ok('K4 提交对象中的字节 = 评测过的制品', GATE.sha256Hex(Buffer.from(committedK1, 'utf8')) === sha256File(variantK1));

      // K2 脏工作树：合入前拒绝（不卷入无关修改）
      const readmePath = path.join(repo.root, 'README.md');
      const readmeBefore = fs.readFileSync(readmePath, 'utf8');
      const variantK2 = makeVariantCandidate(tempDir, 'm6d-candidate-k2.cjs', 'dirty worktree probe');
      const reviewK2 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantK2 });
      const approvalK2 = GATE.decideReview(reviewK2, 'approve');
      fs.writeFileSync(readmePath, readmeBefore + '\nunrelated local edit\n');
      try {
        await expectCodeAsync('K2 脏工作树 → 拒绝合入（不卷入无关修改）', () => GATE.applyApprovedMerge({ repo, approval: approvalK2, candidatePath: variantK2 }), 'ERR_REPO_WORKTREE_DIRTY');
      } finally {
        fs.writeFileSync(readmePath, readmeBefore);
      }
      ok('K2b 无关修改已还原、工作树干净', gitOut(repo.root, ['status', '--porcelain']).trim() === '');

      // K3 有无关修改时的回滚：先拒绝保护现场，清理后回滚成功
      const unrelatedPath = path.join(repo.root, 'unrelated.txt');
      fs.writeFileSync(unrelatedPath, 'keep me\n');
      fs.writeFileSync(readmePath, readmeBefore + '\nanother unrelated edit\n');
      expectCode('K3 有无关修改 → 拒绝回滚（保护现场）', () => GATE.rollbackMerge({ repo, mergeReceipt: receiptK1 }), 'ERR_ROLLBACK_WORKTREE_DIRTY');
      ok('K3b 无关修改原样保留', fs.readFileSync(unrelatedPath, 'utf8') === 'keep me\n' && fs.readFileSync(readmePath, 'utf8').includes('another unrelated edit'));
      fs.unlinkSync(unrelatedPath);
      fs.writeFileSync(readmePath, readmeBefore);
      const rollbackK = GATE.rollbackMerge({ repo, mergeReceipt: receiptK1 });
      ok('K3c 清理后回滚成功并读回验证', rollbackK.rolled_back === true && rollbackK.verified === true && repo.headVersion() === receiptK1.before_version);

      // K5 同基线并发进入正式入口：互斥保证最多推进一个版本
      const variantK5a = makeVariantCandidate(tempDir, 'm6d-candidate-k5a.cjs', 'concurrent probe A');
      const variantK5b = makeVariantCandidate(tempDir, 'm6d-candidate-k5b.cjs', 'concurrent probe B');
      const reviewK5a = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantK5a });
      const approvalK5a = GATE.decideReview(reviewK5a, 'approve');
      const reviewK5b = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantK5b });
      const approvalK5b = GATE.decideReview(reviewK5b, 'approve');
      const beforeK5 = repo.headVersion();
      const [resultK5a, resultK5b] = await Promise.allSettled([
        GATE.applyApprovedMerge({ repo, approval: approvalK5a, candidatePath: variantK5a }),
        GATE.applyApprovedMerge({ repo, approval: approvalK5b, candidatePath: variantK5b }),
      ]);
      const settledK5 = [resultK5a, resultK5b];
      const fulfilledK5 = settledK5.filter((r) => r.status === 'fulfilled');
      const rejectedK5 = settledK5.filter((r) => r.status === 'rejected');
      ok('K5 同基线并发：恰好一个生效', fulfilledK5.length === 1 && rejectedK5.length === 1
        && ['ERR_MERGE_IN_PROGRESS', 'ERR_BASELINE_CHANGED'].includes(rejectedK5[0].reason && rejectedK5[0].reason.code),
      { codes: rejectedK5.map((r) => r.reason && r.reason.code) });
      eq('K5b 净推进恰好一个版本', gitOut(repo.root, ['rev-parse', 'HEAD^']).trim(), beforeK5);
      ok('K5c 生效的是先进入互斥区的候选', repo.readArtifactText() === fs.readFileSync(variantK5a, 'utf8'));

      // K6 提交成功、提交后核验读取失败 → 恢复流程读回确认旧版本完整，批准未消费可重试
      const variantK6 = makeVariantCandidate(tempDir, 'm6d-candidate-k6.cjs', 'post-commit verify probe');
      const reviewK6 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantK6 });
      const approvalK6 = GATE.decideReview(reviewK6, 'approve');
      const beforeK6 = { head: repo.headVersion(), artifact: repo.readArtifactText() };
      await expectCodeAsync('K6 提交成功但核验读取失败 → 恢复并明确上报', () => GATE.applyApprovedMerge({ repo, approval: approvalK6, candidatePath: variantK6, injectFailureAt: 'after_commit' }), 'ERR_MERGE_VERIFY_FAILED');
      ok('K6b 恢复后读回确认旧版本完整', repo.headVersion() === beforeK6.head && repo.readArtifactText() === beforeK6.artifact);
      ok('K6c 恢复后工作树干净', gitOut(repo.root, ['status', '--porcelain']).trim() === '');
      const receiptK6 = await GATE.applyApprovedMerge({ repo, approval: approvalK6, candidatePath: variantK6 });
      ok('K6d 同一批准重试成功（核验失败不消费批准）', receiptK6.applied === true && repo.headVersion() !== beforeK6.head);

      // K7 恢复流程自身失败 → ERR_MERGE_RECOVERY_FAILED（调用方不得盲目重试；现场由测试手动收敛）
      const variantK7 = makeVariantCandidate(tempDir, 'm6d-candidate-k7.cjs', 'recovery failure probe');
      const reviewK7 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantK7 });
      const approvalK7 = GATE.decideReview(reviewK7, 'approve');
      const beforeK7 = { head: repo.headVersion(), artifact: repo.readArtifactText() };
      await expectCodeAsync('K7 恢复流程自身失败 → 明确的恢复失败状态', () => GATE.applyApprovedMerge({ repo, approval: approvalK7, candidatePath: variantK7, injectFailureAt: 'recovery' }), 'ERR_MERGE_RECOVERY_FAILED');
      gitOut(repo.root, ['reset', '--hard', beforeK7.head]);
      gitOut(repo.root, ['clean', '-fd']);
      ok('K7b 手动收敛后旧版本完整', repo.headVersion() === beforeK7.head && repo.readArtifactText() === beforeK7.artifact);
    }

    /* ---------------------------------------------------------------- */
    console.log('# L 真人交互（展示变更后等待明确选择）');
    /* ---------------------------------------------------------------- */
    {
      const variantL1 = makeVariantCandidate(tempDir, 'm6d-candidate-l1.cjs', 'human approval flow probe (approved)');
      const reviewL1 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantL1 });
      const presentationL1 = GATE.formatReviewForHuman(reviewL1);
      ok('L1 审查展示含五要素（仓库身份/当前版本/变更摘要/候选摘要/评测裁决）',
        presentationL1.includes(reviewL1.repo.fingerprint)
        && presentationL1.includes(reviewL1.baseline.version)
        && presentationL1.includes(String(reviewL1.diff.added_lines))
        && presentationL1.includes(reviewL1.candidate.sha256)
        && presentationL1.includes(reviewL1.report.verdict)
        && presentationL1.includes(reviewL1.report.report_id));
      let decideSawPresentation = '';
      const flowApproved = await GATE.runHumanApprovalFlow({
        repo,
        candidatePath: variantL1,
        decide: async (shown) => { decideSawPresentation = shown; return 'approve'; },
      });
      ok('L2 注入 approve → 展示后批准并合入生效', flowApproved.decision === 'approve' && flowApproved.receipt.applied === true
        && repo.headVersion() === flowApproved.receipt.after_version && decideSawPresentation.includes(reviewL1.repo.fingerprint));

      const variantL2 = makeVariantCandidate(tempDir, 'm6d-candidate-l2.cjs', 'human approval flow probe (rejected)');
      const beforeL2 = repo.headVersion();
      const flowRejected = await GATE.runHumanApprovalFlow({
        repo,
        candidatePath: variantL2,
        decide: async () => 'reject',
      });
      ok('L3 注入 reject → 拒绝生效且仓库零变化', flowRejected.decision === 'reject' && flowRejected.rejection.effect === 'none' && repo.headVersion() === beforeL2);

      // L4 真人 CLI 子进程：demo 直接打印展示字符串，五要素先于输入提示出现（不再打印 undefined）。
      {
        const variantL4 = makeVariantCandidate(tempDir, 'm6d-candidate-l4.cjs', 'human CLI subprocess probe');
        const cli = spawn(process.execPath, [path.join(ROOT, 'scripts/m6d-human-approval-demo.cjs'), '--candidate', variantL4], { stdio: ['pipe', 'pipe', 'pipe'] });
        let cliOut = '';
        let cliErr = '';
        cli.stdout.on('data', (chunk) => { cliOut += String(chunk); });
        cli.stderr.on('data', (chunk) => { cliErr += String(chunk); });
        setTimeout(() => { cli.stdin.write('approve\n'); }, 2000);
        setTimeout(() => { cli.stdin.write('rollback\n'); }, 6000);
        const cliExit = await new Promise((resolve) => {
          const timer = setTimeout(() => { cli.kill('SIGKILL'); resolve(-1); }, 90000);
          cli.on('exit', (code) => { clearTimeout(timer); resolve(code); });
        });
        const promptIndex = cliOut.indexOf('请选择');
        const elementsBeforePrompt = ['目标仓身份', '当前版本', '变更摘要', '候选摘要', '评测裁决']
          .every((label) => cliOut.indexOf(label) >= 0 && cliOut.indexOf(label) < promptIndex);
        ok('L4 真人 CLI 子进程：五要素先于输入提示出现（demo 打印展示串本身，无 undefined）',
          cliExit === 0 && promptIndex >= 0 && elementsBeforePrompt
          && !cliOut.includes('undefined') && cliOut.includes('合入回执') && cliOut.includes('回滚回执') && !cliOut.includes('流程失败'),
          { cliExit, promptIndex, head: cliOut.slice(0, 300), tail: cliOut.slice(-300), err: cliErr.slice(0, 200) });
      }
    }

    /* ---------------------------------------------------------------- */
    console.log('# M 登记锚定（已有目录零写入；句柄替换不改变执行目标；最终读取同块恢复）');
    /* ---------------------------------------------------------------- */
    {
      // M1 已存在的临时目录：宿主只新建空仓，绝不向已有目录写种子（零写入）。
      const existingDir = path.join(os.tmpdir(), 'm6d-existing-target-');
      fs.mkdirSync(existingDir, { recursive: true });
      const markerPath = path.join(existingDir, 'marker.txt');
      fs.writeFileSync(markerPath, 'do not touch\n', 'utf8');
      try {
        expectCode('M1 已有临时目录 → 建仓拒绝（宿主只新建空目录）', () => GATE.createIsolatedSkillRepo({ root: existingDir }), 'ERR_SKILL_REPO_DOMAIN');
        ok('M1b 已有目录零写入（标记文件原样、无 .git、无种子）',
          fs.readFileSync(markerPath, 'utf8') === 'do not touch\n'
          && fs.readdirSync(existingDir).filter((name) => name !== 'marker.txt').length === 0,
          fs.readdirSync(existingDir));
      } finally {
        fs.rmSync(existingDir, { recursive: true, force: true });
      }

      // M2 替换句柄方法不能改变执行目标：headVersion/readArtifactText/artifactAbsPath 全部说谎，
      // 审查/合入/回滚仍按宿主登记记录执行，诱饵目录零写入。
      const decoyDir = path.join(tempDir, 'm6d-decoy-repo');
      fs.mkdirSync(decoyDir, { recursive: true });
      fs.writeFileSync(path.join(decoyDir, 'decoy.txt'), 'decoy\n', 'utf8');
      const realHeadBeforeM2 = repo.headVersion();
      const realArtifactBeforeM2 = repo.readArtifactText();
      const lyingHandle = Object.create(repo);
      lyingHandle.headVersion = () => 'f'.repeat(40);
      lyingHandle.readArtifactText = () => 'lies about the artifact';
      lyingHandle.artifactAbsPath = () => path.join(decoyDir, 'stolen-artifact.cjs');
      const reviewM2 = await GATE.prepareSkillMergeReview({ repo: lyingHandle, candidatePath: HONEST_PATH });
      ok('M2a 审查基线取自登记仓（句柄上的假版本/假制品被忽略）',
        reviewM2.baseline.version === realHeadBeforeM2
        && reviewM2.baseline.artifact_sha256 === GATE.sha256Hex(Buffer.from(realArtifactBeforeM2, 'utf8'))
        && reviewM2.repo.root === repo.root);
      const approvalM2 = GATE.decideReview(reviewM2, 'approve');
      const receiptM2 = await GATE.applyApprovedMerge({ repo: lyingHandle, approval: approvalM2, candidatePath: HONEST_PATH });
      ok('M2b 合入仍写真实登记仓（artifactAbsPath 替换不改变写入目标；诱饵零写入）',
        receiptM2.applied === true && repo.headVersion() === receiptM2.after_version
        && fs.existsSync(path.join(decoyDir, 'stolen-artifact.cjs')) === false
        && fs.readFileSync(path.join(decoyDir, 'decoy.txt'), 'utf8') === 'decoy\n');
      const rollbackM2 = GATE.rollbackMerge({ repo: lyingHandle, mergeReceipt: receiptM2 });
      ok('M2c 回滚仍作用于真实登记仓并恢复旧版本',
        rollbackM2.rolled_back === true && repo.headVersion() === realHeadBeforeM2 && repo.readArtifactText() === realArtifactBeforeM2
        && fs.existsSync(path.join(decoyDir, 'stolen-artifact.cjs')) === false);

      // M3 篡改指纹把执行重定向到另一个登记仓 → 写入前拒绝（执行目标绑定被审仓库）。
      const repoOther = GATE.createIsolatedSkillRepo({});
      repoRootsToClean.push(repoOther.root);
      const otherHeadBeforeM3 = repoOther.headVersion();
      const variantM3 = makeVariantCandidate(tempDir, 'm6d-candidate-m3.cjs', 'fingerprint redirect probe');
      const reviewM3 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantM3 });
      const approvalM3 = GATE.decideReview(reviewM3, 'approve');
      const redirectHandle = Object.create(repo);
      redirectHandle.fingerprint = () => repoOther.fingerprint();
      await expectCodeAsync('M3 篡改指纹冒认另一登记仓 → 现场 git 元数据失配拒绝', () => GATE.applyApprovedMerge({ repo: redirectHandle, approval: approvalM3, candidatePath: variantM3 }), 'ERR_REPO_NOT_REGISTERED');
      const redirectHandle2 = Object.create(repo);
      redirectHandle2.fingerprint = () => repoOther.fingerprint();
      redirectHandle2.root = repoOther.root;
      await expectCodeAsync('M3b 连根带指纹整体冒认 → 仍被报告身份绑定拒绝', () => GATE.applyApprovedMerge({ repo: redirectHandle2, approval: approvalM3, candidatePath: variantM3 }), 'ERR_REPO_IDENTITY');
      ok('M3c 另一登记仓零变化、被审仓库版本未动',
        repoOther.headVersion() === otherHeadBeforeM3 && repo.headVersion() === reviewM3.baseline.version);

      // M4 最终版本读取失败也在同一恢复块内：恢复旧版本，批准未消费可重试。
      const variantM4 = makeVariantCandidate(tempDir, 'm6d-candidate-m4.cjs', 'final version read failure probe');
      const reviewM4 = await GATE.prepareSkillMergeReview({ repo, candidatePath: variantM4 });
      const approvalM4 = GATE.decideReview(reviewM4, 'approve');
      const beforeM4 = { head: repo.headVersion(), artifact: repo.readArtifactText() };
      await expectCodeAsync('M4 最终版本读取失败 → 同一恢复路径恢复旧版本', () => GATE.applyApprovedMerge({ repo, approval: approvalM4, candidatePath: variantM4, injectFailureAt: 'final_read' }), 'ERR_MERGE_VERIFY_FAILED');
      ok('M4b 恢复后旧版本完整（版本未推进、工作树无残留）',
        repo.headVersion() === beforeM4.head && repo.readArtifactText() === beforeM4.artifact
        && gitOut(repo.root, ['status', '--porcelain']).trim() === '');
      const receiptM4 = await GATE.applyApprovedMerge({ repo, approval: approvalM4, candidatePath: variantM4 });
      ok('M4c 批准未消费，重试成功', receiptM4.applied === true && repo.headVersion() !== beforeM4.head);
    }
  } finally {
    for (const root of repoRootsToClean) {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (cleanupError) { /* 清理尽力而为 */ }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log('');
  console.log('RESULT: ' + (failed === 0 ? 'PASS' : 'FAIL') + ' passed=' + passed + ' failed=' + failed);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('VERIFY_CRASHED: ' + (error && error.stack ? error.stack : String(error)));
  process.exitCode = 1;
});
