'use strict';
/**
 * M6D · 隔离技能仓的批准合入与回滚——宿主本地入口。
 *
 * 流程（DECISION-LOG/0017 §六 准入条件；开工卡 2026-11-21；收口卡 2026-11-22）：
 *   1) 先冻结再审查：prepareSkillMergeReview 对「隔离仓当前版本 → 候选字节」
 *      生成限定到 Canvas 制品的 diff，并复用 M6C 正式评测入口
 *      （runSkillEvalBench）对同一份候选字节做完整评测——审查材料 =
 *      目标仓身份 / 当前版本 / 变更摘要 / 候选摘要 / 评测裁决。
 *   2) 批准必须来自宿主：审查、批准、合入回执全部登记在宿主权威账本
 *      （ISSUED_REVIEWS / ISSUED_APPROVALS / MERGE_RECEIPTS）；执行端只认
 *      宿主签发过的标识。人的批准/拒绝经 presentReviewForHuman（真实本地
 *      交互：展示变更后等待明确选择）或 decideReview 进入宿主。
 *   3) applyApprovedMerge 写入前串行复核全部绑定事实（仓库登记与身份、
 *      HEAD 基线、基线制品、候选字节、diff、报告身份与裁决），写入范围
 *      限定到宿主登记仓内的固定 Canvas 制品路径；git 子进程使用受控环境；
 *      真实 git 失败与注入中断走同一恢复流程（工作树/索引恢复到完整旧版本）；
 *      提交后核验实际变更只有 Canvas 文件且提交字节等于评测制品。
 *   4) rollbackMerge 只接受同仓宿主签发的真实合入回执，以「当前版本 ==
 *      合入后版本且工作树干净」为前置条件，恢复到回执记录的上一版，
 *      读回校验字节摘要与版本身份后再报告成功。
 *
 * 隔离范围：技能仓只允许位于 os.tmpdir() 之下（assertRepoDomain：lstat 拒
 * reparse point + realpath 域包含性），且必须由本模块创建并登记
 * （REGISTERED_REPOS：仓库指纹 / git 元数据 / 制品路径三位一体核验），
 * 宿主写权限永不落在主仓。本模块 fs 写点只有两个（seedRepoFiles /
 * writeMergedArtifact），按「模块+函数」登记进 persistence-write-classifier。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { runSkillEvalBench } = require('../skill-eval/skill-eval-host.cjs');
const { compareReports } = require('../skill-eval/skill-evaluator.cjs');

const GATE_VERSION = 'gp-skill-repo-gate-v1';
/** 仓内唯一受管制品：Canvas 技能文件（diff/审查/合入都限定在该制品）。 */
const ARTIFACT_REPO_PATH = 'skills/json-canvas-generator/skill.cjs';

/** git 子进程受控环境：最小白名单 + 全局配置隔离（不继承宿主 git 配置）。 */
const GIT_ENV = Object.freeze({
  PATH: process.env.PATH,
  SYSTEMROOT: process.env.SYSTEMROOT,
  SYSTEMDRIVE: process.env.SYSTEMDRIVE,
  WINDIR: process.env.WINDIR,
  COMSPEC: process.env.COMSPEC,
  PATHEXT: process.env.PATHEXT,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  HOMEDRIVE: process.env.HOMEDRIVE,
  HOMEPATH: process.env.HOMEPATH,
  LANG: 'C',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: 'NUL',
  GIT_CONFIG_SYSTEM: 'NUL',
  GIT_TERMINAL_PROMPT: '0',
});

/** 缺省种子制品：Canvas 技能 v0（与候选不同的早期实现）。 */
const DEFAULT_SEED_ARTIFACT = [
  "'use strict';",
  '// json-canvas-generator skill v0（种子版本：单节点画布）',
  'function generateV0(brief) {',
  '  const topic = String((brief && brief.topic) || "");',
  '  return { format: "jsoncanvas-v1", canvas: { nodes: [{ id: "root", x: 0, y: 0, width: 260, height: 60, text: topic }], edges: [] } };',
  '}',
  'const candidate = { SKILL_ID: "json-canvas-generator", SKILL_VERSION: "v0-seed", generate: generateV0 };',
  'module.exports = { candidate: candidate };',
  '',
].join('\n');

// ── 宿主权威账本（批准必须来自宿主；执行端只认已签发标识）──────────────
/** review_id → 宿主签发的完整不可变审查记录（事实以账本为准，调用方对象只当指针） */
const ISSUED_REVIEWS = new Map();
// 审查决定单独记账：账本记录本身不可变（Object.freeze），决定状态只能走这里。
const REVIEW_DECISIONS = new Map();
/** approval_id → { record: 宿主签发的完整不可变批准记录, consumed: boolean } */
const ISSUED_APPROVALS = new Map();
/** receipt_id → { repoFingerprint, receipt }（真实合入回执，回滚只认同仓签发） */
const MERGE_RECEIPTS = new Map();
/** fingerprint → { root, realpath, gitDir, artifactPath }（宿主创建并登记的仓） */
const REGISTERED_REPOS = new Map();
/** 正在执行合入的仓库指纹（同仓并发合入互斥） */
const IN_FLIGHT_MERGES = new Set();
/** review_id → { reason, retired_at }（已退役审查：永远无法再被决定/批准） */
const RETIRED_REVIEWS = new Map();
/** review_id → 合入门守卫队列（宿主在合入锁内、任何写入前无条件逐个调用） */
const MERGE_GUARDS = new Map();

function gateError(code, message) {
  return Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** reparse point 防护（Windows junction 的 stat.isSymbolicLink() 恒 false，必须 lstat）。 */
function assertNoReparsePoint(target) {
  let stats;
  try {
    stats = fs.lstatSync(target);
  } catch (error) {
    throw gateError('ERR_SKILL_REPO_DOMAIN', 'skill repo path missing: ' + target);
  }
  if (stats.isSymbolicLink()) {
    throw gateError('ERR_SKILL_REPO_DOMAIN', 'skill repo path is a reparse point: ' + target);
  }
}

/** 技能仓必须位于 os.tmpdir() 之下——宿主写权限永不落在主仓（隔离范围硬门）。 */
function assertRepoDomain(root) {
  if (typeof root !== 'string' || root.length === 0) {
    throw gateError('ERR_SKILL_REPO_DOMAIN', 'repo root required');
  }
  assertNoReparsePoint(root);
  let real = '';
  try {
    real = fs.realpathSync.native(root);
  } catch (error) {
    throw gateError('ERR_SKILL_REPO_DOMAIN', 'repo root not resolvable: ' + root);
  }
  const tmpReal = fs.realpathSync.native(os.tmpdir()).toLowerCase();
  if (!(real.toLowerCase() + path.sep).startsWith(tmpReal + path.sep)) {
    throw gateError('ERR_SKILL_REPO_DOMAIN', 'skill repo must live under os.tmpdir(): ' + real);
  }
  return real;
}

/**
 * 仓库边界核验：必须是宿主创建并登记的仓（指纹在账本中且与现场一致），
 * git 元数据必须落在仓内，制品写入路径必须固定且无 reparse point。
 */
function assertRegisteredRepo(repo) {
  if (!repo || typeof repo.fingerprint !== 'function') {
    throw gateError('ERR_REPO_NOT_REGISTERED', 'repo handle was not issued by the host gate');
  }
  assertRepoDomain(repo.root);
  let fingerprint = '';
  try {
    fingerprint = repo.fingerprint();
  } catch (error) {
    if (error && typeof error.code === 'string' && error.code.startsWith('ERR_')) {
      throw error;
    }
    throw gateError('ERR_REPO_NOT_REGISTERED', 'repo fingerprint unavailable (root drifted or git metadata missing)');
  }
  const registered = REGISTERED_REPOS.get(fingerprint);
  if (!registered) {
    throw gateError('ERR_REPO_NOT_REGISTERED', 'repo was not created by the host gate: ' + fingerprint);
  }
  let liveGitDir = '';
  try {
    liveGitDir = git(repo.root, ['rev-parse', '--absolute-git-dir']).trim();
  } catch (error) {
    throw gateError('ERR_REPO_NOT_REGISTERED', 'live git metadata unavailable (repo root drifted or replaced): ' + String(error && error.message ? error.message : error));
  }
  if (path.resolve(liveGitDir).toLowerCase() !== path.resolve(registered.gitDir).toLowerCase()) {
    throw gateError('ERR_REPO_NOT_REGISTERED', 'git metadata drifted from the registered repo');
  }
  const rootReal = fs.realpathSync.native(repo.root);
  if (!(path.resolve(liveGitDir).toLowerCase() + path.sep).startsWith(rootReal.toLowerCase() + path.sep)) {
    throw gateError('ERR_GIT_METADATA_ESCAPE', 'git metadata lives outside the isolated repo: ' + liveGitDir);
  }
  return registered;
}

/** 制品写入目标必须固定在「登记仓根 × 常量路径」，逐级拒绝 reparse point。 */
function assertArtifactWriteTarget(repo) {
  const rootReal = fs.realpathSync.native(repo.root);
  const target = path.join(rootReal, ARTIFACT_REPO_PATH);
  const relative = path.relative(rootReal, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw gateError('ERR_ARTIFACT_PATH_UNSAFE', 'artifact target escapes the isolated repo');
  }
  let cursor = rootReal;
  const assertSegmentSafe = (candidate) => {
    try {
      assertNoReparsePoint(candidate);
    } catch (error) {
      // 越界语义归一：制品写入路径上的 reparse point 一律按路径不安全上报
      throw gateError('ERR_ARTIFACT_PATH_UNSAFE', 'artifact path crosses a reparse point: ' + candidate);
    }
  };
  for (const segment of relative.split(path.sep).slice(0, -1)) {
    cursor = path.join(cursor, segment);
    assertSegmentSafe(cursor);
  }
  assertSegmentSafe(target);
  return target;
}

/** git 子进程（全部经 execFileSync + 受控环境，隔离仓自己的元数据）。 */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV });
}

/** 工作树与索引必须干净——防止合入卷入无关暂存内容、回滚覆盖无关修改。 */
function assertCleanWorktree(root, errorCode) {
  const status = git(root, ['status', '--porcelain']);
  if (status.trim().length > 0) {
    throw gateError(errorCode, 'worktree/index is not clean: ' + status.trim().split('\n').join(' | '));
  }
}

/** 固定种子文件（正式入口只建宿主空临时仓 + 这一份固定内容；不接受调用方额外文件）。 */
const FIXED_SEED_FILES = Object.freeze({
  [ARTIFACT_REPO_PATH]: DEFAULT_SEED_ARTIFACT,
  'README.md': '# isolated skill repo\n\n decoy file：不属于 Canvas 制品，diff 不得覆盖。\n',
});

/** fs 写点 1/2（分类器登记）：创建隔离仓固定种子内容（只写登记路径，先核验后写入）。 */
function seedRepoFiles(root) {
  for (const rel of Object.keys(FIXED_SEED_FILES)) {
    const abs = path.join(root, rel);
    const relative = path.relative(root, abs);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw gateError('ERR_ARTIFACT_PATH_UNSAFE', 'seed target escapes the isolated repo: ' + rel);
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, FIXED_SEED_FILES[rel]);
  }
  return root;
}

/** 仓句柄一律从宿主登记记录构建——后续读写以登记记录为准，不再信任调用方路径。 */
function makeRepoHandle(registered, fingerprint) {
  const root = registered.root;
  const artifactAbs = path.join(root, registered.artifactPath);
  return {
    root,
    artifactPath: registered.artifactPath,
    artifactAbsPath: () => artifactAbs,
    gitDir: () => git(root, ['rev-parse', '--absolute-git-dir']).trim(),
    fingerprint: () => fingerprint,
    headVersion: () => git(root, ['rev-parse', 'HEAD']).trim(),
    readArtifactText: () => fs.readFileSync(artifactAbs, 'utf8'),
    commitSubjects: () => git(root, ['log', '--format=%s']).trim(),
  };
}

/** 登记记录的稳定指纹（与建仓登记时的账本键一致）。 */
function registeredFingerprint(registered) {
  return sha256Hex(canonicalJson({ root: registered.realpath, git_dir: registered.gitDir }));
}

/**
 * 从宿主登记记录构建可信句柄：审查/合入/回滚的一切读写都以登记记录为准。
 * 调用方传入的 repo 对象只用于确认「指纹在账 + 现场 git 元数据与登记一致」；
 * 其上的 root/headVersion/readArtifactText/artifactAbsPath 等方法即使被替换，
 * 也不能改变执行目标（写入路径、版本读取一律走宿主登记记录派生的句柄）。
 */
function trustedRepoHandle(repo) {
  const registered = assertRegisteredRepo(repo);
  return makeRepoHandle(registered, registeredFingerprint(registered));
}

/**
 * 宿主一次性捕获仓库快照：仓库身份、HEAD、制品字节与摘要。
 * 采证、基线评测、审查签发都只认这一份快照——调用方句柄上的读取方法被替换、
 * 或评测期间基线漂移时，后续按快照核验会拒绝签发基线不一致的审查。
 */
function captureRepoSnapshot(repo) {
  const trusted = trustedRepoHandle(repo);
  const artifactText = trusted.readArtifactText();
  return {
    repo_fingerprint: trusted.fingerprint(),
    root: trusted.root,
    artifact_path: trusted.artifactPath,
    head_version: trusted.headVersion(),
    artifact_text: artifactText,
    artifact_sha256: sha256Hex(Buffer.from(artifactText, 'utf8')),
    captured_at: new Date().toISOString(),
  };
}

/**
 * 创建隔离技能仓（独立 git 元数据；正式入口 = 宿主新建的空临时仓 + 固定种子文件）。
 * 路径核验先于任何写入：调用方指定的 root 必须先通过域核验（越界/不可解析 → 零落点拒绝）。
 * git 元数据落位后立即登记进宿主账本——此后一切读写以登记记录为准。
 * options: { root? }（root 仅测试注入用；正式入口不传）
 */
function createIsolatedSkillRepo(options) {
  const opts = options || {};
  const requestedRoot = typeof opts.root === 'string' && opts.root.length > 0 ? opts.root : '';
  // 越界仓库在落任何字节之前就拒绝（宿主写权限只落在 os.tmpdir() 域内）。
  if (requestedRoot) assertRepoDomain(requestedRoot);
  // 正式入口收敛到「宿主新建的空临时仓」：已存在的目录一律拒绝，零写入。
  if (requestedRoot && fs.existsSync(requestedRoot)) {
    throw gateError('ERR_SKILL_REPO_DOMAIN', 'host gate only creates fresh empty repos; target already exists: ' + requestedRoot);
  }
  const root = requestedRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m6d-skill-repo-'));
  seedRepoFiles(root);
  git(root, ['init']);
  git(root, ['config', 'user.email', 'skill-gate@example.local']);
  git(root, ['config', 'user.name', 'Skill Repo Gate']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'seed: isolated skill repo baseline']);
  const registered = {
    root,
    realpath: fs.realpathSync.native(root),
    gitDir: git(root, ['rev-parse', '--absolute-git-dir']).trim(),
    artifactPath: ARTIFACT_REPO_PATH,
  };
  const fingerprint = registeredFingerprint(registered);
  REGISTERED_REPOS.set(fingerprint, registered);
  return makeRepoHandle(registered, fingerprint);
}

/**
 * 确定性行级 diff 摘要（限定到单一制品；LCS，规模小、结果稳定）。
 * 输出 { artifact_path, added_lines, removed_lines, hunks }。
 */
function lineDiffSummary(beforeText, afterText, artifactPath) {
  const a = String(beforeText).split('\n');
  const b = String(afterText).split('\n');
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] = a[i] === b[j] ? dp[(i + 1) * width + (j + 1)] + 1 : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)]);
    }
  }
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  let hunks = 0;
  let inHunk = false;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      inHunk = false;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      removed += 1;
      if (!inHunk) { hunks += 1; inHunk = true; }
      i += 1;
    } else {
      added += 1;
      if (!inHunk) { hunks += 1; inHunk = true; }
      j += 1;
    }
  }
  if (i < n || j < m) {
    if (!inHunk) hunks += 1;
    removed += n - i;
    added += m - j;
  }
  return { artifact_path: artifactPath, added_lines: added, removed_lines: removed, hunks };
}

/**
 * 第一步：先冻结再审查（只读仓库，绝不改版本）。
 * options: { repo, candidatePath, now? } → review packet（含 M6C 完整报告）。
 * 同字节候选（与当前制品一致）在评测前即拒绝——无可合入内容。
 */
async function prepareSkillMergeReview(options) {
  // 读写一律以宿主登记记录为准：调用方句柄上的方法即使被替换也不改变执行目标。
  const repo = trustedRepoHandle(options.repo);
  // 宿主快照核验：采证/评测/审查必须共用同一份基线。调用方提供 snapshot 时，
  // 现场仓库身份、HEAD 与制品字节都必须与快照一致——评测期间基线漂移或
  // 句柄读数被替换时，无法签发基线不一致的审查。
  const snapshot = options.baselineSnapshot;
  if (snapshot) {
    if (snapshot.repo_fingerprint !== repo.fingerprint()) {
      throw gateError('ERR_REPO_IDENTITY', 'baseline snapshot was captured from a different repo');
    }
  }
  const liveHead = repo.headVersion();
  const liveArtifactText = repo.readArtifactText();
  const liveArtifactSha256 = sha256Hex(Buffer.from(liveArtifactText, 'utf8'));
  if (snapshot) {
    if (liveHead !== snapshot.head_version) {
      throw gateError('ERR_BASELINE_CHANGED', 'repo HEAD moved since the baseline snapshot was captured');
    }
    if (liveArtifactSha256 !== snapshot.artifact_sha256) {
      throw gateError('ERR_BASELINE_CHANGED', 'repo artifact bytes drifted since the baseline snapshot was captured');
    }
  }
  const repoFingerprint = repo.fingerprint();
  const baselineVersion = snapshot ? snapshot.head_version : liveHead;
  const baselineArtifactText = snapshot ? snapshot.artifact_text : liveArtifactText;
  const baselineArtifactSha256 = snapshot ? snapshot.artifact_sha256 : liveArtifactSha256;
  const candidateBytes = fs.readFileSync(options.candidatePath);
  const candidateSha256 = sha256Hex(candidateBytes);
  if (candidateSha256 === baselineArtifactSha256) {
    throw gateError('ERR_MERGE_NO_OP', 'candidate bytes equal the current artifact; nothing to merge');
  }
  // M6C 正式评测入口：同一份候选字节的完整评测（隔离沙箱 + 三套 fixture）。
  const bench = await runSkillEvalBench({ candidatePath: options.candidatePath });
  const report = bench.report;
  if (report.candidate_artifact_sha256 !== candidateSha256) {
    throw gateError('ERR_EVAL_CANDIDATE_DRIFT', 'evaluation did not bind the reviewed candidate bytes');
  }
  // 异步评测返回后、审查登记前：再次复核基线——评测期间 HEAD 或制品字节
  // 漂移时拒绝签发（审查事实必须仍与快照一致，签发前最后核验点）。
  let postEvalArtifactText = '';
  try {
    postEvalArtifactText = repo.readArtifactText();
  } catch (postEvalReadError) {
    if (postEvalReadError && typeof postEvalReadError.code === 'string' && postEvalReadError.code.startsWith('ERR_')) {
      throw postEvalReadError;
    }
    throw gateError('ERR_BASELINE_CHANGED', 'repo artifact became unreadable while the candidate was being evaluated');
  }
  if (repo.headVersion() !== baselineVersion || sha256Hex(Buffer.from(postEvalArtifactText, 'utf8')) !== baselineArtifactSha256) {
    throw gateError('ERR_BASELINE_CHANGED', 'repo baseline moved while the candidate was being evaluated');
  }
  // 宿主准入检查：签发可批准审查之前核验改进结论等待入事实。检查失败时
  // 审查尚未登记（ISSUED_REVIEWS 无记录）——不存在可被批准的审查。
  if (typeof options.admissionCheck === 'function') {
    options.admissionCheck({
      report,
      baseline: Object.freeze({ version: baselineVersion, artifact_sha256: baselineArtifactSha256 }),
      candidate_sha256: candidateSha256,
    });
  }
  const diff = lineDiffSummary(baselineArtifactText, candidateBytes.toString('utf8'), ARTIFACT_REPO_PATH);
  const diffDigest = sha256Hex(canonicalJson(diff));
  const reviewId = 'rev-' + sha256Hex(canonicalJson({
    version: GATE_VERSION,
    repo_fingerprint: repoFingerprint,
    baseline_version: baselineVersion,
    baseline_artifact_sha256: baselineArtifactSha256,
    candidate_sha256: candidateSha256,
    diff_digest: diffDigest,
    report_id: report.report_id,
  })).slice(0, 32);
  const createdAt = typeof options.now === 'function' ? options.now() : new Date().toISOString();
  if (!ISSUED_REVIEWS.has(reviewId)) {
    ISSUED_REVIEWS.set(reviewId, Object.freeze({
      reviewId,
      repoFingerprint,
      baselineVersion,
      baselineArtifactSha256,
      candidateSha256,
      diffDigest,
      reportId: report.report_id,
      verdict: report.verdict,
      artifactPath: ARTIFACT_REPO_PATH,
      report: Object.freeze(report),
      decision: null,
    }));
    REVIEW_DECISIONS.set(reviewId, null);
  }
  return Object.freeze({
    review_id: reviewId,
    gate_version: GATE_VERSION,
    repo: Object.freeze({ root: repo.root, fingerprint: repoFingerprint, artifact_path: ARTIFACT_REPO_PATH }),
    baseline: Object.freeze({ version: baselineVersion, artifact_sha256: baselineArtifactSha256 }),
    candidate: Object.freeze({ path: options.candidatePath, sha256: candidateSha256, bytes: candidateBytes.length }),
    diff: Object.freeze(diff),
    diff_digest: diffDigest,
    report,
    created_at: createdAt,
  });
}

/**
 * 第二步：人的决定进入宿主（集中验收时由用户实走一次）。
 * 只有宿主签发过的审查可被决定；决定事实一律取自宿主账本中的完整不可变
 * 记录——调用方传入的 review 对象只用来携带 review_id，其内容被篡改时
 * 既无法改变裁决口径，也无法签发出与账本不同的批准。
 * 同一审查只可决定一次；批准对象登记进宿主账本——执行端只认已签发的批准。
 */
function decideReview(review, decision, options) {
  if (decision !== 'approve' && decision !== 'reject') {
    throw gateError('ERR_APPROVAL_DECISION_INVALID', 'decision must be approve|reject: ' + String(decision));
  }
  const reviewId = review && typeof review.review_id === 'string' ? review.review_id : '';
  const issued = ISSUED_REVIEWS.get(reviewId);
  if (!issued) {
    throw gateError('ERR_REVIEW_NOT_ISSUED', 'review was not issued by the host gate: ' + reviewId);
  }
  // 已退役审查（失去准入资格/被宿主撤回）永远无法再被决定或批准。
  if (RETIRED_REVIEWS.has(reviewId)) {
    throw gateError('ERR_REVIEW_RETIRED', 'review was retired by the host gate: ' + reviewId);
  }
  if (REVIEW_DECISIONS.get(reviewId) !== null && REVIEW_DECISIONS.get(reviewId) !== undefined) {
    throw gateError('ERR_REVIEW_ALREADY_DECIDED', 'review already decided (' + REVIEW_DECISIONS.get(reviewId) + '): ' + reviewId);
  }
  const decidedAt = options && typeof options.now === 'function' ? options.now() : new Date().toISOString();
  // 批准身份绑定的事实全部来自宿主账本记录（不读调用方对象）。
  const facts = {
    version: GATE_VERSION,
    review_id: issued.reviewId,
    decision,
    repo_fingerprint: issued.repoFingerprint,
    baseline_version: issued.baselineVersion,
    baseline_artifact_sha256: issued.baselineArtifactSha256,
    candidate_sha256: issued.candidateSha256,
    diff_digest: issued.diffDigest,
    report_id: issued.reportId,
  };
  const approvalId = 'apr-' + sha256Hex(canonicalJson(facts)).slice(0, 32);
  if (decision === 'reject') {
    REVIEW_DECISIONS.set(reviewId, 'reject');
    return Object.freeze({ approval_id: approvalId, decision: 'reject', review_id: issued.reviewId, report_id: issued.reportId, effect: 'none', decided_at: decidedAt });
  }
  if (issued.verdict !== 'eligible_for_candidate_review') {
    throw gateError('ERR_REVIEW_NOT_ELIGIBLE', 'verdict ' + issued.verdict + ' cannot enter approval');
  }
  REVIEW_DECISIONS.set(reviewId, 'approve');
  const approvalRecord = Object.freeze({
    approval_id: approvalId,
    decision: 'approve',
    review_id: issued.reviewId,
    gate_version: GATE_VERSION,
    repo_fingerprint: issued.repoFingerprint,
    artifact_path: issued.artifactPath,
    baseline_version: issued.baselineVersion,
    baseline_artifact_sha256: issued.baselineArtifactSha256,
    candidate_sha256: issued.candidateSha256,
    diff_digest: issued.diffDigest,
    report_id: issued.reportId,
    report: issued.report,
    decided_at: decidedAt,
  });
  ISSUED_APPROVALS.set(approvalId, { record: approvalRecord, consumed: false });
  return approvalRecord;
}

/**
 * 宿主撤回审查（M6D 正片收口）：失去准入资格的审查由宿主退役——此后任何
 * 决定/批准都被拒绝（ERR_REVIEW_RETIRED），仓库保持当前版本。
 */
function retireReview(reviewId, reason) {
  if (!ISSUED_REVIEWS.has(reviewId)) {
    throw gateError('ERR_REVIEW_NOT_ISSUED', 'review was not issued by the host gate: ' + reviewId);
  }
  if (!RETIRED_REVIEWS.has(reviewId)) {
    RETIRED_REVIEWS.set(reviewId, Object.freeze({ review_id: reviewId, reason: String(reason || 'retired by host gate') }));
  }
  return RETIRED_REVIEWS.get(reviewId);
}

/**
 * 宿主合入门守卫登记（M6D 正片收口）：进化编排把「按账本复核规律/证据仍有效」
 * 的复核挂到宿主——合入锁内、任何写入之前由宿主无条件调用（不再依赖调用方
 * 是否自觉传入钩子）。
 */
function attachMergeGuard(reviewId, guard) {
  if (!ISSUED_REVIEWS.has(reviewId)) {
    throw gateError('ERR_REVIEW_NOT_ISSUED', 'review was not issued by the host gate: ' + reviewId);
  }
  if (typeof guard !== 'function') {
    throw gateError('ERR_MERGE_GUARD_INVALID', 'merge guard must be a function');
  }
  if (!MERGE_GUARDS.has(reviewId)) MERGE_GUARDS.set(reviewId, []);
  MERGE_GUARDS.get(reviewId).push(guard);
  return true;
}

/** fs 写点 2/2（分类器登记）：把评测过的候选字节写进隔离仓制品位。 */
function writeMergedArtifact(artifactAbsPath, candidateBytes) {
  fs.writeFileSync(artifactAbsPath, candidateBytes);
}

/**
 * 第三步：批准合入（写入前串行复核全部绑定事实）。
 * options: { repo, approval, candidatePath, injectFailureAt? }
 * injectFailureAt: 'after_write' | 'before_commit' | 'after_commit' | 'recovery'（仅测试注入）。
 * 批准必须是宿主签发的（ISSUED_APPROVALS）：调用方对象只用来携带 approval_id，
 * 其内容必须与宿主签发的完整不可变记录逐字段一致（canonical 全等），
 * 合入事实（基线/候选/diff/报告/仓库）全部取自账本记录。
 * 真实 git 失败、注入中断与提交后核验失败走同一恢复流程（恢复后读回确认
 * 旧版本完整才允许重试；无法确认时以 ERR_MERGE_RECOVERY_FAILED 明确上报）。
 * 并发合入同仓互斥。
 */
async function applyApprovedMerge(options) {
  // 读写一律以宿主登记记录为准：调用方句柄上的方法即使被替换也不改变执行目标。
  const repo = trustedRepoHandle(options.repo);
  const approval = options.approval;
  const injectFailureAt = typeof options.injectFailureAt === 'string' ? options.injectFailureAt : '';
  if (!isPlainObject(approval) || approval.decision !== 'approve' || typeof approval.approval_id !== 'string' || !/^apr-[0-9a-f]{32}$/.test(approval.approval_id)) {
    throw gateError('ERR_APPROVAL_INVALID', 'approval object invalid');
  }
  // 批准必须来自宿主账本，且调用方持有的内容与签发记录逐字段一致
  //（未签发/伪造/跨审查/部分字段被篡改的批准一律拒绝）。
  const issuedApproval = ISSUED_APPROVALS.get(approval.approval_id);
  if (!issuedApproval) {
    throw gateError('ERR_APPROVAL_NOT_ISSUED', 'approval was not issued by the host gate: ' + approval.approval_id);
  }
  if (canonicalJson(issuedApproval.record) !== canonicalJson(approval)) {
    throw gateError('ERR_APPROVAL_NOT_ISSUED', 'approval does not match the host-issued record: ' + approval.approval_id);
  }
  if (issuedApproval.consumed) {
    throw gateError('ERR_APPROVAL_CONSUMED', 'approval already consumed: ' + approval.approval_id);
  }
  const facts = issuedApproval.record;
  if (git(repo.root, ['log', '--format=%s', '--grep=' + facts.approval_id]).trim().length > 0) {
    throw gateError('ERR_APPROVAL_CONSUMED', 'approval already applied in repo history: ' + facts.approval_id);
  }
  if (repo.fingerprint() !== facts.repo_fingerprint) {
    throw gateError('ERR_REPO_IDENTITY', 'target repo changed between review and apply');
  }
  if (repo.headVersion() !== facts.baseline_version) {
    throw gateError('ERR_BASELINE_CHANGED', 'repo moved off the approved baseline');
  }
  let currentArtifactText = '';
  try {
    currentArtifactText = repo.readArtifactText();
  } catch (error) {
    if (error && typeof error.code === 'string' && error.code.startsWith('ERR_')) {
      throw error;
    }
    // 固定路径上的制品读不出来（被 reparse point 劫持/文件缺失）→ 路径已不可信
    throw gateError('ERR_ARTIFACT_PATH_UNSAFE', 'artifact not readable at the fixed repo path');
  }
  if (sha256Hex(Buffer.from(currentArtifactText, 'utf8')) !== facts.baseline_artifact_sha256) {
    throw gateError('ERR_BASELINE_CHANGED', 'artifact drifted without a commit');
  }
  const candidateBytes = fs.readFileSync(options.candidatePath);
  const candidateSha256 = sha256Hex(candidateBytes);
  if (candidateSha256 !== facts.candidate_sha256) {
    throw gateError('ERR_CANDIDATE_CHANGED', 'candidate bytes changed after review');
  }
  const rediff = lineDiffSummary(currentArtifactText, candidateBytes.toString('utf8'), facts.artifact_path);
  if (sha256Hex(canonicalJson(rediff)) !== facts.diff_digest) {
    throw gateError('ERR_DIFF_DRIFT', 'diff summary drifted from the approved review');
  }
  const report = facts.report;
  const selfCompare = compareReports(report, report);
  if (!selfCompare.comparable) {
    throw gateError('ERR_REPORT_INVALID', 'eval report identity invalid: ' + selfCompare.code);
  }
  if (report.candidate_artifact_sha256 !== candidateSha256) {
    throw gateError('ERR_REPORT_INVALID', 'report does not bind the candidate bytes being merged');
  }
  if (report.verdict !== 'eligible_for_candidate_review') {
    throw gateError('ERR_REVIEW_NOT_ELIGIBLE', 'verdict ' + report.verdict + ' cannot be merged');
  }
  if (IN_FLIGHT_MERGES.has(facts.repo_fingerprint)) {
    throw gateError('ERR_MERGE_IN_PROGRESS', 'another merge is in flight for this repo');
  }
  IN_FLIGHT_MERGES.add(facts.repo_fingerprint);
  let afterVersion = '';
  // 写入阶段标记：进入真实写盘之前的任何失败（守卫/工作树/基线复核）都不
  // 触发恢复流程——仓库尚未被本流程触碰，尤其不得把并发推进后的当前版本
  // 回退（「批准后、写入前基线推进」必须保住当前版本）。
  let enteredWritePhase = false;
  try {
    // 真实并发交叠点：两个同基线合入同时进入正式入口时，后到者在此被互斥拒绝。
    await new Promise((resolve) => setImmediate(resolve));
    // 宿主合入门守卫（M6D 正片收口）：批准之后、任何落盘之前，宿主在合入锁内
    // 无条件逐个调用该审查登记的全部守卫（进化编排据此按账本复核规律/证据
    // 仍有效）。守卫错误原样穿透——批准未消费、仓库零变化。
    const mergeGuards = MERGE_GUARDS.get(facts.review_id);
    if (Array.isArray(mergeGuards)) {
      for (const guard of mergeGuards) {
        if (typeof guard === 'function') guard();
      }
    }
    // 写入前最后一次宿主复核窗口（兼容钩子）：批准之后、任何落盘之前，
    // 调用方（进化编排）在此复核规律/证据是否仍有效——撤销发生在
    // 「批准后、写入前」窗口时，合入在此被拒且仓库零变化。
    if (typeof options.beforeArtifactWrite === 'function') {
      options.beforeArtifactWrite();
    }
    // 最后一次等待之后：再次复核退役状态、HEAD 与制品摘要——工作树干净
    // 不能证明 HEAD 仍是批准时的版本；「批准后、写入前」的基线推进或审查
    // 退役在此被拦，仓库保持当前版本（尚未写入，不走恢复流程）。
    if (RETIRED_REVIEWS.has(facts.review_id)) {
      throw gateError('ERR_REVIEW_RETIRED', 'review was retired by the host gate before the merge was written');
    }
    if (repo.headVersion() !== facts.baseline_version) {
      throw gateError('ERR_BASELINE_CHANGED', 'repo HEAD moved after approval, before the final wait');
    }
    let lateArtifactText = '';
    try {
      lateArtifactText = repo.readArtifactText();
    } catch (lateReadError) {
      if (lateReadError && typeof lateReadError.code === 'string' && lateReadError.code.startsWith('ERR_')) {
        throw lateReadError;
      }
      throw gateError('ERR_ARTIFACT_PATH_UNSAFE', 'artifact not readable at the fixed repo path');
    }
    if (sha256Hex(Buffer.from(lateArtifactText, 'utf8')) !== facts.baseline_artifact_sha256) {
      throw gateError('ERR_BASELINE_CHANGED', 'artifact drifted after approval, before the final wait');
    }
    assertCleanWorktree(repo.root, 'ERR_REPO_WORKTREE_DIRTY');
    const artifactAbs = assertArtifactWriteTarget(repo);
    // ── 生效 → 提交 → 提交后核验，全部纳入同一恢复路径 ──
    try {
      enteredWritePhase = true;
      writeMergedArtifact(artifactAbs, candidateBytes);
      if (injectFailureAt === 'after_write' || injectFailureAt === 'recovery') {
        // 'recovery'：先制造一次真实失败，再让下面的恢复流程本身失败（K7）。
        throw gateError('ERR_MERGE_INTERRUPTED', 'injected failure after write');
      }
      git(repo.root, ['add', facts.artifact_path]);
      if (injectFailureAt === 'before_commit') {
        throw gateError('ERR_MERGE_INTERRUPTED', 'injected failure before commit');
      }
      git(repo.root, ['commit', '-m', 'merge: skill candidate ' + candidateSha256.slice(0, 12) + ' | approval ' + facts.approval_id + ' | report ' + report.report_id + ' | review ' + facts.review_id]);
      if (injectFailureAt === 'after_commit') {
        // 注入「提交成功、核验读取失败」：提交对象已落库，但工作树制品消失，
        // 读回核验必须失败并触发同一恢复流程。
        fs.rmSync(artifactAbs);
      }
      // 提交后核验：实际变更只有 Canvas 文件，提交对象与工作树读回字节都等于评测制品。
      try {
        const changedFiles = git(repo.root, ['diff', '--name-only', 'HEAD^', 'HEAD']).trim().split('\n');
        const committedText = git(repo.root, ['show', 'HEAD:' + facts.artifact_path]);
        const committedSha256 = sha256Hex(Buffer.from(committedText, 'utf8'));
        const worktreeText = fs.readFileSync(artifactAbs, 'utf8');
        const worktreeSha256 = sha256Hex(Buffer.from(worktreeText, 'utf8'));
        if (changedFiles.length !== 1 || changedFiles[0] !== facts.artifact_path || committedSha256 !== candidateSha256 || worktreeSha256 !== candidateSha256) {
          throw gateError('ERR_MERGE_VERIFY_FAILED', 'committed change set or bytes do not match the evaluated artifact');
        }
      } catch (verifyError) {
        if (verifyError && typeof verifyError.code === 'string' && verifyError.code.startsWith('ERR_')) {
          throw verifyError;
        }
        throw gateError('ERR_MERGE_VERIFY_FAILED', 'post-commit verification could not read back the merge: ' + (verifyError && verifyError.message ? verifyError.message : String(verifyError)));
      }
      // 最终版本读取与成功判定也在同一恢复块内：这次读取失败同样恢复旧版本，
      // 不会出现「版本已推进、批准未消费、回执缺失」的中间态。
      if (injectFailureAt === 'final_read') {
        throw gateError('ERR_MERGE_VERIFY_FAILED', 'injected failure while reading the final version');
      }
      afterVersion = repo.headVersion();
    } catch (error) {
      // 写入前的失败（守卫/工作树/基线复核）：仓库尚未被本流程触碰，不执行
      // 恢复流程——尤其不得把并发推进后的当前版本回退。
      if (!enteredWritePhase) {
        throw error;
      }
      // 恢复：工作树 + 索引 + 未跟踪残留全部复位到基线，并读回确认旧版本完整。
      let recovered = false;
      let recoveryDetail = '';
      if (injectFailureAt === 'recovery') {
        recoveryDetail = 'injected recovery failure';
      } else {
        try {
          git(repo.root, ['reset', '--hard', facts.baseline_version]);
          git(repo.root, ['clean', '-fd']);
          const headNow = repo.headVersion();
          const artifactNowSha = sha256Hex(Buffer.from(fs.readFileSync(repo.artifactAbsPath(), 'utf8'), 'utf8'));
          if (headNow === facts.baseline_version && artifactNowSha === facts.baseline_artifact_sha256) {
            recovered = true;
          } else {
            recoveryDetail = 'read-back mismatch after recovery (head=' + headNow + ')';
          }
        } catch (recoverError) {
          recoveryDetail = 'recovery commands failed: ' + (recoverError && recoverError.message ? recoverError.message : String(recoverError));
        }
      }
      if (!recovered) {
        // 恢复失败/无法确认旧版本完整：明确上报，调用方不得盲目重试。
        throw gateError('ERR_MERGE_RECOVERY_FAILED', 'merge failed and the pre-merge baseline could not be confirmed: ' + recoveryDetail);
      }
      if (error && typeof error.code === 'string' && error.code.startsWith('ERR_')) {
        throw error;
      }
      throw gateError('ERR_MERGE_INTERRUPTED', 'git operation failed during merge: ' + (error && error.message ? error.message : String(error)));
    }
    issuedApproval.consumed = true;
    const receipt = Object.freeze({
      receipt_id: 'rcp-' + sha256Hex(canonicalJson({
        version: GATE_VERSION,
        approval_id: facts.approval_id,
        review_id: facts.review_id,
        report_id: report.report_id,
        before_version: facts.baseline_version,
        after_version: afterVersion,
        artifact_sha256_before: facts.baseline_artifact_sha256,
        artifact_sha256_after: candidateSha256,
      })).slice(0, 32),
      approval_id: facts.approval_id,
      review_id: facts.review_id,
      report_id: report.report_id,
      verdict: report.verdict,
      decision: 'approved',
      artifact_path: facts.artifact_path,
      before_version: facts.baseline_version,
      after_version: afterVersion,
      artifact_sha256_before: facts.baseline_artifact_sha256,
      artifact_sha256_after: candidateSha256,
      applied: true,
    });
    MERGE_RECEIPTS.set(receipt.receipt_id, { repoFingerprint: facts.repo_fingerprint, receipt });
    return receipt;
  } finally {
    IN_FLIGHT_MERGES.delete(facts.repo_fingerprint);
  }
}

/**
 * 第四步：指定版本回滚。只接受同仓宿主签发的真实合入回执；
 * 以「当前版本 == 合入后版本且工作树干净」为前置条件，
 * 恢复到回执记录的上一版，读回校验字节摘要与版本身份后再报告成功。
 */
function rollbackMerge(options) {
  // 读写一律以宿主登记记录为准：调用方句柄上的方法即使被替换也不改变执行目标。
  const repo = trustedRepoHandle(options.repo);
  const receipt = options.mergeReceipt;
  if (!isPlainObject(receipt) || receipt.applied !== true || typeof receipt.receipt_id !== 'string' || !/^rcp-[0-9a-f]{32}$/.test(receipt.receipt_id) || typeof receipt.after_version !== 'string' || typeof receipt.before_version !== 'string' || typeof receipt.artifact_sha256_before !== 'string' || typeof receipt.artifact_sha256_after !== 'string') {
    throw gateError('ERR_ROLLBACK_PRECONDITION', 'merge receipt required');
  }
  const issuedReceipt = MERGE_RECEIPTS.get(receipt.receipt_id);
  if (!issuedReceipt) {
    throw gateError('ERR_RECEIPT_NOT_ISSUED', 'merge receipt was not issued by the host gate: ' + receipt.receipt_id);
  }
  if (canonicalJson(issuedReceipt.receipt) !== canonicalJson(receipt)) {
    throw gateError('ERR_RECEIPT_NOT_ISSUED', 'merge receipt does not match the host-issued record');
  }
  if (issuedReceipt.repoFingerprint !== repo.fingerprint()) {
    throw gateError('ERR_REPO_IDENTITY', 'merge receipt belongs to a different isolated repo');
  }
  if (IN_FLIGHT_MERGES.has(issuedReceipt.repoFingerprint)) {
    throw gateError('ERR_MERGE_IN_PROGRESS', 'a merge is in flight for this repo');
  }
  if (repo.headVersion() !== receipt.after_version) {
    throw gateError('ERR_ROLLBACK_PRECONDITION', 'repo is not at the merged version: ' + repo.headVersion());
  }
  let artifactShaNow = '';
  try {
    artifactShaNow = sha256Hex(fs.readFileSync(repo.artifactAbsPath()));
  } catch (error) {
    if (error && typeof error.code === 'string' && error.code.startsWith('ERR_')) {
      throw error;
    }
    throw gateError('ERR_ROLLBACK_PRECONDITION', 'artifact not readable at the fixed repo path');
  }
  if (artifactShaNow !== receipt.artifact_sha256_after) {
    throw gateError('ERR_ROLLBACK_PRECONDITION', 'artifact drifted from the merged version');
  }
  assertCleanWorktree(repo.root, 'ERR_ROLLBACK_WORKTREE_DIRTY');
  git(repo.root, ['reset', '--hard', receipt.before_version]);
  const restoredHead = repo.headVersion();
  let restoredSha = '';
  try {
    restoredSha = sha256Hex(fs.readFileSync(repo.artifactAbsPath()));
  } catch (error) {
    if (error && typeof error.code === 'string' && error.code.startsWith('ERR_')) {
      throw error;
    }
    throw gateError('ERR_ROLLBACK_VERIFY_FAILED', 'artifact not readable after rollback');
  }
  if (restoredHead !== receipt.before_version || restoredSha !== receipt.artifact_sha256_before) {
    throw gateError('ERR_ROLLBACK_VERIFY_FAILED', 'rollback read-back mismatch: ' + restoredHead);
  }
  return Object.freeze({
    rollback_id: 'rbl-' + sha256Hex(canonicalJson({
      version: GATE_VERSION,
      merge_receipt_id: receipt.receipt_id,
      from_version: receipt.after_version,
      to_version: receipt.before_version,
      artifact_sha256: restoredSha,
    })).slice(0, 32),
    merge_receipt_id: receipt.receipt_id,
    from_version: receipt.after_version,
    to_version: receipt.before_version,
    artifact_sha256: restoredSha,
    rolled_back: true,
    verified: true,
  });
}

/**
 * 真实本地交互（收口卡 1）：把审查材料完整展示给人——目标仓身份、当前版本、
 * 变更摘要、候选摘要、评测裁决——然后等待人明确输入 approve / reject。
 * options.decide 可注入（自动化用）；缺省走 stdin 真人输入。
 */
function formatReviewForHuman(review) {
  return [
    '── M6D 技能合入审查 ──────────────────────────────',
    '目标仓身份   : ' + review.repo.fingerprint,
    '目标仓根     : ' + review.repo.root,
    '当前版本     : ' + review.baseline.version,
    '变更摘要     : ' + review.diff.artifact_path + '（+' + review.diff.added_lines + ' / -' + review.diff.removed_lines + ' 行，' + review.diff.hunks + ' 个 hunk）',
    '候选摘要     : ' + review.candidate.sha256 + '（' + review.candidate.bytes + ' 字节）',
    '评测裁决     : ' + review.report.verdict + '（报告 ' + review.report.report_id + '）',
    '审查标识     : ' + review.review_id,
    '──────────────────────────────────────────────────',
  ].join('\n');
}

async function presentReviewForHuman(review, options) {
  const presentation = formatReviewForHuman(review);
  const decide = options && typeof options.decide === 'function' ? options.decide : null;
  let decision = '';
  if (decide) {
    decision = String(await decide(presentation)).trim().toLowerCase();
  } else {
    const readline = require('node:readline/promises');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log(presentation);
      for (let attempt = 0; attempt < 3 && decision !== 'approve' && decision !== 'reject'; attempt += 1) {
        const answer = await rl.question('请审阅以上变更并明确选择（输入 approve 批准 / reject 拒绝）后回车：');
        decision = String(answer).trim().toLowerCase();
        if (decision !== 'approve' && decision !== 'reject') {
          console.log('输入无效，请输入 approve 或 reject。');
        }
      }
    } finally {
      rl.close();
    }
  }
  if (decision !== 'approve' && decision !== 'reject') {
    throw gateError('ERR_APPROVAL_DECISION_INVALID', 'human decision not received: ' + decision);
  }
  return { presentation, decision };
}

/**
 * 真人批准全流程：审查 → 展示并等待人的明确选择 → 宿主登记决定 →
 * 批准则合入（返回 receipt），拒绝则返回 rejection（仓库零变化）。
 * options: { repo, candidatePath, decide?, now? }
 */
async function runHumanApprovalFlow(options) {
  const review = await prepareSkillMergeReview({ repo: options.repo, candidatePath: options.candidatePath, now: options.now });
  const { presentation, decision } = await presentReviewForHuman(review, { decide: options.decide });
  const outcome = decideReview(review, decision, { now: options.now });
  if (outcome.decision === 'approve') {
    const receipt = await applyApprovedMerge({ repo: options.repo, approval: outcome, candidatePath: options.candidatePath });
    return { review, presentation, decision, approval: outcome, receipt };
  }
  return { review, presentation, decision, rejection: outcome };
}

/**
 * 观测用：宿主已签发的审查 id 列表（只读）。用于验证「不可准入的候选
 * 从未产生已签发的审查」——准入检查失败时 ISSUED_REVIEWS 不新增记录。
 */
function listIssuedReviewIds() {
  return Array.from(ISSUED_REVIEWS.keys());
}

module.exports = {
  GATE_VERSION,
  ARTIFACT_REPO_PATH,
  DEFAULT_SEED_ARTIFACT,
  GIT_ENV,
  createIsolatedSkillRepo,
  captureRepoSnapshot,
  prepareSkillMergeReview,
  decideReview,
  applyApprovedMerge,
  retireReview,
  attachMergeGuard,
  listIssuedReviewIds,
  rollbackMerge,
  formatReviewForHuman,
  presentReviewForHuman,
  runHumanApprovalFlow,
  lineDiffSummary,
  canonicalJson,
  sha256Hex,
};
