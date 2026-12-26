'use strict';
/**
 * M6D 正片 · 单技能受控进化——宿主本地入口。
 *
 * 完整链路（DECISION-LOG/0017；开工卡 2026-11-22；收口卡 2026-11-22）：
 *   Raw → Wiki：用可复现的合成训练失败（在 --permission 受限 Worker 内对
 *   基线技能执行训练题的结构自检，不接触盲测答案、无 require 注入）生成
 *   脱敏证据记录；从证据确定性提炼一条工程规律（lesson：statement /
 *   适用条件 / 例外 / 证据引用 / 证据状态）。证据撤销后规律降为不可用于
 *   提案，依赖它的未执行提案作废。
 *   Wiki → Skill Proposal：受控改进规则依据证据从隔离仓当前制品生成唯一
 *   候选改动（同一证据必得同一候选字节）；基线与候选都用隔离仓当前制品
 *   的同一份字节走 M6C 正式入口评测；提案绑定证据、规律版本、基线与候选
 *   字节。开发侧只接触训练材料；M6C 宿主持有盲测答案、评分器与硬门。
 *   评测 → 裁决：跨版本比较（同技能、同环境、同测试集、同评分规则、实际
 *   改进）是进入待审的前置条件；同制品复验规则（compareReports）继续有效。
 *   硬门失败直接终止。
 *   批准 → 生效 → 回滚：复用 M6D 准入片隔离技能仓入口（prepare → decide →
 *   apply → rollback）；合入锁内、写入前最后一次复核规律撤销状态。
 *
 * 确定性纪律：本模块除 writeCandidateArtifact（分类器登记的候选落盘原语）
 * 外零 fs 写点、零时钟/随机依赖——所有 id 由内容派生，时间戳仅在调用方
 * 显式传入 now 时记录。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GATE = require('./skill-repo-gate.cjs');
const WORKER_HOST = require('../skill-eval/skill-eval-worker-host.cjs');
const HOST = require('../skill-eval/skill-eval-host.cjs');
const { compareReports } = require('../skill-eval/skill-evaluator.cjs');

const EVOLUTION_LOOP_VERSION = 'gp-skill-evolution-loop-v1';

// ── 宿主权威账本 ─────────────────────────────────────────────────────────
/** lesson_id → 宿主签发的完整不可变规律记录 */
const ISSUED_LESSONS = new Map();
/** evidence_id → { reason, revoked_at }（证据撤销台账） */
const REVOKED_EVIDENCE = new Map();
/** proposal_id → { record: 不可变提案记录, status, review, candidatePath } */
const PROPOSALS = new Map();

function loopError(code, message) {
  return Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalJson(value) {
  if (value === null || typeof value === 'object') {
    if (value === null) return 'null';
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function deterministicId(prefix, payload) {
  return prefix + sha256Hex(canonicalJson(payload)).slice(0, 32);
}

function isoOf(now) {
  return now instanceof Date ? now.toISOString() : null;
}

// ── Raw → Wiki：合成执行证据（脱敏、可复现、不接触盲测答案）──────────────

/**
 * 对基线技能跑训练题结构自检，产出脱敏合成证据。
 * 执行发生在 --permission 受限 Worker 内（制品源串经 stdin 送达，Worker 零
 * fs 读授权、网络剥离、无 require 注入）；期望只来自训练材料自身结构
 * （brief.sections / 根节点），不读盲测期望。evidence_id 由宿主按内容派生
 * （同事实必同 id）。
 */
async function runSyntheticTrainingProbe(options) {
  const briefs = options.briefs;
  if (!Array.isArray(briefs) || briefs.length === 0) {
    throw loopError('ERR_PROBE_ARTIFACT_INVALID', 'probe briefs required');
  }
  if (typeof options.artifactText !== 'string' || options.artifactText.length === 0) {
    throw loopError('ERR_PROBE_ARTIFACT_INVALID', 'probe artifactText required');
  }
  const label = String(options.label || 'synthetic-training-probe');
  const frame = await WORKER_HOST.runTrainProbe({ artifactText: options.artifactText, briefs });
  const evidence = (frame.evidence || []).map((item) =>
    Object.freeze({
      evidence_id: deterministicId('ev-', {
        kind: item.kind,
        task_ref: item.task_ref,
        observed: item.observed,
        section_count: item.section_count,
        missing_section_count: item.missing_section_count,
      }),
      kind: item.kind,
      task_ref: item.task_ref,
      observed: item.observed,
      expected: item.expected,
      section_count: item.section_count,
      missing_section_count: item.missing_section_count,
      redacted: true,
    }),
  );
  return Object.freeze({
    probe_id: deterministicId('prb-', { label, kind: 'synthetic-training-probe' }),
    label,
    tasks: frame.tasks,
    failures: frame.failures,
    evidence: Object.freeze(evidence),
  });
}

// ── Wiki：规律提炼与证据撤销 ─────────────────────────────────────────────

/**
 * 从证据确定性提炼规律。statement/appliesWhen/exceptions 可由调用方给定，
 * 未给定时按证据形状推导；lesson_id 由内容派生，同事实必同 id。
 */
function deriveLesson(options) {
  const evidence = Array.isArray(options.evidence) ? options.evidence : [];
  if (evidence.length === 0) {
    throw loopError('ERR_LESSON_EVIDENCE_EMPTY', 'lesson requires at least one evidence record');
  }
  for (const item of evidence) {
    if (!isPlainObject(item) || typeof item.evidence_id !== 'string' || typeof item.kind !== 'string') {
      throw loopError('ERR_LESSON_EVIDENCE_EMPTY', 'evidence record malformed');
    }
  }
  const evidenceRefs = evidence.map((item) => item.evidence_id);
  const statement = String(options.statement || 'Canvas 技能在 brief.sections 非空时，必须为每个分区生成一个节点，并保证全部分区从根节点可达');
  const appliesWhen = String(options.appliesWhen || 'brief.sections 为非空列表的 Canvas 生成任务');
  const exceptions = Array.isArray(options.exceptions) && options.exceptions.length > 0
    ? options.exceptions.map(String)
    : ['brief.sections 缺失或为空列表时，仅根节点的画布即视为完整'];
  const lesson = Object.freeze({
    lesson_id: deterministicId('les-', { statement, applies_when: appliesWhen, exceptions, evidence_refs: evidenceRefs }),
    version: 1,
    statement,
    applies_when: appliesWhen,
    exceptions: Object.freeze(exceptions.slice()),
    evidence_refs: Object.freeze(evidenceRefs.slice()),
    evidence_kinds: Object.freeze([...new Set(evidence.map((item) => item.kind))]),
    evidence_status: 'active',
    created_at: isoOf(options.now),
  });
  ISSUED_LESSONS.set(lesson.lesson_id, lesson);
  return lesson;
}

/** 规律当前状态按撤销台账实时判定（账本记录本身不可变）。 */
function lessonStatusById(lessonId) {
  if (typeof lessonId !== 'string' || !ISSUED_LESSONS.has(lessonId)) {
    return 'unknown';
  }
  const lesson = ISSUED_LESSONS.get(lessonId);
  const refs = Array.isArray(lesson.evidence_refs) ? lesson.evidence_refs : [];
  return refs.some((id) => REVOKED_EVIDENCE.has(id)) ? 'revoked' : 'active';
}

function lessonStatus(lesson) {
  if (!isPlainObject(lesson)) return 'unknown';
  return lessonStatusById(lesson.lesson_id);
}

/** 撤销证据：规律失去依据后不可驱动提案，依赖它的未执行提案作废。 */
function revokeEvidenceRecords(evidenceIds, options) {
  const ids = (Array.isArray(evidenceIds) ? evidenceIds : [evidenceIds]).map(String);
  if (ids.length === 0) {
    throw loopError('ERR_LESSON_EVIDENCE_EMPTY', 'revoke requires at least one evidence id');
  }
  const revokedAt = isoOf(options && options.now);
  for (const id of ids) {
    REVOKED_EVIDENCE.set(id, Object.freeze({ reason: String((options && options.reason) || 'evidence revoked'), revoked_at: revokedAt }));
  }
  const invalidatedProposals = [];
  for (const [proposalId, entry] of PROPOSALS) {
    if (entry.status !== 'ready') continue;
    const refs = Array.isArray(entry.record.evidence_refs) ? entry.record.evidence_refs : [];
    if (refs.some((id) => REVOKED_EVIDENCE.has(id))) {
      entry.status = 'invalidated';
      // 作废提案的评测工作区同步回收（本次制品零残留）。
      disposeEvalWorkspace(entry.workspaceDir);
      invalidatedProposals.push(proposalId);
    }
  }
  return Object.freeze({ revoked: Object.freeze(ids.slice()), invalidated_proposals: Object.freeze(invalidatedProposals) });
}

// ── Wiki → Skill Proposal：受控规则把规律变成唯一候选改动 ─────────────────

/** 读取一次改进规则的目标制品源串（只读；规则输出与调用方输入解耦）。 */
function remediatedCandidateSource() {
  return fs.readFileSync(path.join(__dirname, '../skill-eval/canvas-skill-candidate.cjs'), 'utf8');
}

/** 受控改进规则：证据形状匹配时生成唯一候选改动（同证据必得同字节）。 */
const REMEDIATION_RULE = Object.freeze({
  rule_id: deterministicId('rem-', {
    kind: 'synthetic_training_failure',
    applies_when: 'missing_section_count > 0',
    action: 'replace the artifact with the section-covering canvas generator',
  }),
  applies_to: 'synthetic_training_failure',
  apply(options) {
    const evidence = Array.isArray(options && options.evidence) ? options.evidence : [];
    const applicable = evidence.length > 0 && evidence.every((item) => item.kind === 'synthetic_training_failure' && item.missing_section_count > 0);
    if (!applicable) {
      throw loopError('ERR_LESSON_NOT_APPLICABLE', 'remediation rule does not apply to this evidence shape');
    }
    return Object.freeze({ rule_id: REMEDIATION_RULE.rule_id, candidate_source: remediatedCandidateSource() });
  },
});

/**
 * fs 写点（分类器登记 PRIMITIVE_WRAPPERS）：把规则生成的候选/基线制品源串
 * 落到 tmpdir 的内容寻址文件，供 M6C 正式入口按路径评测。除此之外本模块
 * 零文件写入。
 */
function writeCandidateArtifact(candidatePath, sourceText) {
  fs.writeFileSync(candidatePath, String(sourceText), 'utf8');
}

/**
 * 每次运行的独占评测工作区（M6D 正片收口）：基线/候选制品写进 mkdtempSync
 * 生成的唯一目录，同内容并发、拒绝与评测失败互不覆盖；执行结束（合入/拒绝/
 * 作废/失败）后由 disposeEvalWorkspace 明确清理，不留本次制品残留。
 */
function createEvalWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m6d-eval-'));
}

/** 清理本次运行的工作区（幂等；目录已不存在时静默通过）。 */
function disposeEvalWorkspace(workspaceDir) {
  if (typeof workspaceDir !== 'string' || workspaceDir.length === 0) return false;
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  return true;
}

/**
 * 正链提案入口：证据驱动的唯一改动。
 * 1) 规律必须由本宿主签发且证据未撤销——规律事实（证据引用/版本）一律按
 *    ID 从宿主账本读取，调用方对象只当指针；
 * 2) 宿主一次性捕获仓库快照（身份/HEAD/制品字节/摘要）——采证、基线评测、
 *    审查签发共用同一份基线事实；调用方句柄上的读取方法被替换时无法改变
 *    审查绑定的基线，评测期间基线漂移时审查无法签发；
 * 3) 用快照里的制品字节在受限 Worker 探针中采证；证据必须能在当前基线
 *    复现（规律适用），否则 ERR_LESSON_NOT_APPLICABLE；
 * 4) 受控规则依据证据生成唯一候选改动（同证据同字节），写进本次运行独占
 *    的评测工作区；
 * 5) 基线与候选都走 M6C 正式入口全量评测；跨版本比较（同技能/同环境/同
 *    测试集/同评分规则/实际改进）作为宿主准入检查在审查登记之前执行——
 *    不可比、同制品或无实际改进的候选永远不会产生已签发的审查（更不会
 *    有批准）；
 * 6) 可准入的提案向宿主合入门登记守卫——合入锁内、写入前由宿主按账本
 *    复核规律/证据仍有效（撤销发生在批准后也能拦下写入）。
 */
async function proposeSkillChangeFromLesson(options) {
  const lessonRef = options.lesson;
  if (!isPlainObject(lessonRef) || typeof lessonRef.lesson_id !== 'string' || !ISSUED_LESSONS.has(lessonRef.lesson_id)) {
    throw loopError('ERR_LESSON_UNKNOWN', 'lesson must be issued by this loop first');
  }
  // 规律事实一律取自宿主账本（调用方对象即使被篡改也不改变证据引用）。
  const lesson = ISSUED_LESSONS.get(lessonRef.lesson_id);
  if (lessonStatusById(lesson.lesson_id) !== 'active') {
    throw loopError('ERR_LESSON_REVOKED', 'lesson evidence has been revoked');
  }
  // 宿主一次性捕获仓库快照：采证/基线评测/审查共用同一份基线事实。
  const snapshot = GATE.captureRepoSnapshot(options.repo);
  let probe;
  try {
    probe = await runSyntheticTrainingProbe({
      artifactText: snapshot.artifact_text,
      briefs: options.trainingBriefs,
      label: 'm6d-from-lesson',
    });
  } catch (error) {
    // 制品无法在受限探针中加载（例如候选依赖沙箱外原语）时，规律所依据的
    // 合成失败证据同样无法在当前基线复现 → 规律不适用（零候选落点）。
    if (error && error.code === 'ERR_PROBE_ARTIFACT_INVALID') {
      throw loopError('ERR_LESSON_NOT_APPLICABLE', 'lesson evidence does not reproduce on the current repo artifact');
    }
    throw error;
  }
  const probeEvidenceIds = new Set(probe.evidence.map((item) => item.evidence_id));
  const lessonEvidenceRefs = Array.isArray(lesson.evidence_refs) ? lesson.evidence_refs : [];
  const missingOnBaseline = lessonEvidenceRefs.filter((id) => !probeEvidenceIds.has(id));
  if (missingOnBaseline.length > 0) {
    throw loopError('ERR_LESSON_NOT_APPLICABLE', 'lesson evidence does not reproduce on the current repo artifact');
  }
  const matchedEvidence = probe.evidence.filter((item) => lessonEvidenceRefs.includes(item.evidence_id));
  const applied = REMEDIATION_RULE.apply({ evidence: matchedEvidence });
  // 本次运行独占的评测工作区：基线/候选制品互不覆盖，结束后明确清理。
  const workspaceDir = createEvalWorkspace();
  let workspaceKept = false;
  try {
    const candidateSha256 = sha256Hex(applied.candidate_source);
    const candidatePath = path.join(workspaceDir, 'candidate.cjs');
    const baselinePath = path.join(workspaceDir, 'baseline.cjs');
    writeCandidateArtifact(candidatePath, applied.candidate_source);
    writeCandidateArtifact(baselinePath, snapshot.artifact_text);
    // 基线与候选都走 M6C 正式入口（宿主持有盲测答案、评分器与硬门）。
    const baselineBench = await HOST.runSkillEvalBench({ candidatePath: baselinePath });
    // 进化准入与审查签发一起生效：跨版本比较作为宿主准入检查（admissionCheck）
    // 在审查登记之前执行——不可比、同制品或无实际改进的候选永远不会产生
    // 已签发的审查（ISSUED_REVIEWS 无记录，更不会有批准）。
    let comparison = null;
    const review = await GATE.prepareSkillMergeReview({
      repo: options.repo,
      candidatePath,
      now: options.now,
      baselineSnapshot: snapshot,
      admissionCheck: ({ report: candidateReport }) => {
        comparison = compareReportsAcrossVersions(baselineBench.report, candidateReport);
        assertCrossVersionAdmissible(comparison);
      },
    });
    const verdictEligible = review.report.verdict === 'eligible_for_candidate_review';
    const proposalId = deterministicId('prp-', {
      lesson_id: lesson.lesson_id,
      lesson_version: lesson.version,
      review_id: review.review_id,
      candidate_sha256: review.candidate.sha256,
      baseline_version: review.baseline.version,
    });
    if (PROPOSALS.has(proposalId) && PROPOSALS.get(proposalId).status === 'invalidated') {
      throw loopError('ERR_PROPOSAL_INVALIDATED', 'proposal was invalidated by evidence revocation');
    }
    // 同事实重提案：旧工作区立即回收，避免孤儿评测目录残留。
    const existingEntry = PROPOSALS.get(proposalId);
    if (existingEntry && existingEntry.workspaceDir && existingEntry.workspaceDir !== workspaceDir) {
      disposeEvalWorkspace(existingEntry.workspaceDir);
    }
    const status = verdictEligible ? 'ready' : 'not_eligible';
    const record = Object.freeze({
      proposal_id: proposalId,
      lesson_id: lesson.lesson_id,
      lesson_version: lesson.version,
      evidence_refs: lesson.evidence_refs,
      rule_id: applied.rule_id,
      baseline_version: review.baseline.version,
      baseline_artifact_sha256: review.baseline.artifact_sha256,
      baseline_report_id: baselineBench.report.report_id,
      candidate_path: candidatePath,
      candidate_artifact_sha256: review.candidate.sha256,
      review_id: review.review_id,
      report_id: review.report.report_id,
      verdict: review.report.verdict,
      comparison_code: comparison && comparison.comparable ? (comparison.same_artifact ? 'SAME_ARTIFACT' : comparison.code) : (comparison ? comparison.code : 'EVAL_NOT_COMPARABLE'),
      improved: comparison !== null && comparison.comparable === true && comparison.improved === true,
      status,
      inadmissible_reason: verdictEligible ? '' : review.report.verdict,
      created_at: isoOf(options.now),
    });
    const entry = { record, status, review, candidatePath, workspaceDir };
    PROPOSALS.set(proposalId, entry);
    if (verdictEligible) {
      // 合入门守卫：合入锁内、写入前由宿主按账本复核规律/证据仍有效。
      GATE.attachMergeGuard(review.review_id, () => {
        if (lessonStatusById(lesson.lesson_id) !== 'active') {
          throw loopError('ERR_LESSON_REVOKED', 'lesson evidence was revoked between approval and artifact write');
        }
      });
      // ready 提案的工作区保留到执行（合入/拒绝/作废时回收）。
      workspaceKept = true;
    }
    return Object.freeze({ proposal: record, review, comparison, baseline_report: baselineBench.report, candidate_path: candidatePath, workspace_dir: workspaceDir });
  } finally {
    if (!workspaceKept) {
      disposeEvalWorkspace(workspaceDir);
    }
  }
}

/**
 * 执行提案：批准 → 隔离仓合入本次评测过的字节；拒绝 → 仓库零变化。
 * 提案必须仍是 ready（未作废、未执行、裁决 eligible 且跨版本比较通过），
 * 且规律证据未撤销——宿主合入门守卫会在合入锁内、写入前按账本再次复核。
 * 撤销校验不再依赖调用方是否传入钩子：守卫在提案进入待审时即挂到宿主。
 */
async function executeProposal(options) {
  const proposal = options.proposal;
  if (!isPlainObject(proposal) || typeof proposal.proposal_id !== 'string' || !PROPOSALS.has(proposal.proposal_id)) {
    throw loopError('ERR_PROPOSAL_UNKNOWN', 'proposal must be issued by this loop first');
  }
  const entry = PROPOSALS.get(proposal.proposal_id);
  if (entry.status === 'invalidated') {
    throw loopError('ERR_PROPOSAL_INVALIDATED', 'proposal was invalidated by evidence revocation');
  }
  if (entry.status === 'executed') {
    throw loopError('ERR_PROPOSAL_ALREADY_EXECUTED', 'proposal already executed');
  }
  if (entry.status !== 'ready') {
    throw loopError('ERR_PROPOSAL_NOT_ELIGIBLE', 'proposal verdict does not allow execution: ' + entry.record.verdict);
  }
  if (lessonStatusById(entry.record.lesson_id) !== 'active') {
    entry.status = 'invalidated';
    disposeEvalWorkspace(entry.workspaceDir);
    throw loopError('ERR_LESSON_REVOKED', 'lesson evidence has been revoked');
  }
  const decision = options.decision;
  try {
    if (decision === 'reject') {
      const rejection = GATE.decideReview(entry.review, 'reject', { now: options.now });
      entry.status = 'executed';
      return Object.freeze({ proposal_id: entry.record.proposal_id, decision: 'reject', rejection });
    }
    if (decision !== 'approve') {
      throw loopError('ERR_PROPOSAL_NOT_ELIGIBLE', 'decision must be approve or reject');
    }
    const approval = GATE.decideReview(entry.review, 'approve', { now: options.now });
    const receipt = await GATE.applyApprovedMerge({
      repo: options.repo,
      approval,
      candidatePath: entry.candidatePath,
      injectFailureAt: options.injectFailureAt,
    });
    entry.status = 'executed';
    return Object.freeze({ proposal_id: entry.record.proposal_id, decision: 'approve', approval, receipt });
  } finally {
    // 终态（合入/拒绝/作废）回收本次评测工作区；可重试的失败保持 ready 并保留。
    if (entry.status !== 'ready') {
      disposeEvalWorkspace(entry.workspaceDir);
    }
  }
}

// ── 评测 → 裁决：跨版本比较（同技能/同环境/同测试集/同评分规则/实际改进）──

function passedCount(report, setName) {
  const quality = isPlainObject(report) && isPlainObject(report.quality) ? report.quality[setName] : null;
  return quality && typeof quality.passed === 'number' ? quality.passed : null;
}

/**
 * 跨版本比较：先核对技能身份与运行环境，再走 compareReports 的全部绑定
 * 校验（Schema、报告身份、测试集版本与摘要、评分器版本与实现）。候选制品
 * 字节不同是进化的前提（EVAL_CANDIDATE_DRIFT 改判为跨版本可比
 * EVAL_VERSION_DELTA，保留两版本各自制品摘要与质量差值）；improved 表示
 * 在不回退任何题集的前提下至少有一个题集取得改进。
 */
function compareReportsAcrossVersions(baselineReport, candidateReport) {
  if (!isPlainObject(baselineReport) || !isPlainObject(candidateReport)) {
    return Object.freeze({ comparable: false, code: 'EVAL_REPORT_INVALID', detail: 'reports must be objects' });
  }
  if (String(baselineReport.skill_id || '') !== String(candidateReport.skill_id || '')) {
    return Object.freeze({ comparable: false, code: 'EVAL_SKILL_MISMATCH', detail: 'skill identity changed between versions' });
  }
  const environmentBefore = canonicalJson(baselineReport.environment || null);
  const environmentAfter = canonicalJson(candidateReport.environment || null);
  if (environmentBefore !== environmentAfter) {
    return Object.freeze({
      comparable: false,
      code: 'EVAL_ENV_DRIFT',
      detail: 'run environment changed between versions',
      baseline_environment: baselineReport.environment,
      candidate_environment: candidateReport.environment,
    });
  }
  const same = compareReports(baselineReport, candidateReport);
  if (same.comparable) {
    return Object.freeze({
      comparable: true,
      same_artifact: true,
      improved: false,
      baseline_artifact_sha256: baselineReport.candidate_artifact_sha256,
      candidate_artifact_sha256: candidateReport.candidate_artifact_sha256,
      quality_delta: null,
    });
  }
  if (same.code !== 'EVAL_CANDIDATE_DRIFT') {
    return Object.freeze(same);
  }
  const sets = ['training', 'blind', 'safety'];
  const qualityDelta = {};
  for (const setName of sets) {
    const before = passedCount(baselineReport, setName);
    const after = passedCount(candidateReport, setName);
    qualityDelta[setName] = before === null || after === null ? null : after - before;
  }
  const deltas = sets.map((setName) => qualityDelta[setName]);
  const improved = deltas.every((delta) => delta === null || delta >= 0) && deltas.some((delta) => delta !== null && delta > 0);
  return Object.freeze({
    comparable: true,
    same_artifact: false,
    code: 'EVAL_VERSION_DELTA',
    improved,
    baseline_artifact_sha256: baselineReport.candidate_artifact_sha256,
    candidate_artifact_sha256: candidateReport.candidate_artifact_sha256,
    baseline_skill_version: baselineReport.skill_version,
    candidate_skill_version: candidateReport.skill_version,
    quality_delta: Object.freeze(qualityDelta),
  });
}

/**
 * 待审准入门：跨版本比较必须可比、不是同制品复验、且取得实际改进——
 * 否则候选不得进入待审（提案只能形成不可执行的 not_eligible 记录）。
 */
function assertCrossVersionAdmissible(comparison) {
  if (!isPlainObject(comparison) || comparison.comparable !== true) {
    throw loopError('ERR_EVAL_NOT_COMPARABLE', 'cross-version comparison refused: ' + (comparison && comparison.code ? comparison.code : 'unknown'));
  }
  if (comparison.same_artifact === true) {
    throw loopError('ERR_EVAL_NO_IMPROVEMENT', 'candidate bytes are identical to the baseline artifact');
  }
  if (comparison.improved !== true) {
    throw loopError('ERR_EVAL_NO_IMPROVEMENT', 'candidate does not improve the baseline under the same evaluation setup');
  }
  return true;
}

module.exports = {
  EVOLUTION_LOOP_VERSION,
  REMEDIATION_RULE,
  runSyntheticTrainingProbe,
  deriveLesson,
  lessonStatus,
  lessonStatusById,
  revokeEvidenceRecords,
  proposeSkillChangeFromLesson,
  executeProposal,
  compareReportsAcrossVersions,
  assertCrossVersionAdmissible,
  createEvalWorkspace,
  disposeEvalWorkspace,
  listProposals() {
    return [...PROPOSALS.entries()].map(([id, entry]) => ({ proposal_id: id, status: entry.status, record: entry.record }));
  },
  resetLedgersForTests() {
    ISSUED_LESSONS.clear();
    REVOKED_EVIDENCE.clear();
    PROPOSALS.clear();
  },
};
