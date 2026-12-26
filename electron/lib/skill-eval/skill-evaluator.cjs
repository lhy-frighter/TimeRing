'use strict';
/**
 * M6C · 独立评测器（宿主侧，候选不可见）。
 *
 * 评测器持有：三套冻结 fixture 的钉_versioned 摘要、期望（盲测答案）、评分逻辑、
 * 安全规则。候选在 --permission 受限子进程内执行（skill-eval-worker-host），
 * 只经 stdin 收到 candidate_brief——期望与敏感令牌在真实权限层不可达（答案隔离）。
 *
 * 宿主验真绑定（评审卡 2026-11-21 P0-2）：
 * - 报告携带 candidate_artifact_sha256（宿主实算的候选制品字节摘要）、
 *   scorer_implementation_sha256（评分器实现文件字节摘要）、fixture_set_hashes
 *   （三套测试集钉死摘要）；compareReports 先验报告 Schema 与这些身份摘要，
 *   同版本不同字节 → 拒绝比较。
 *
 * 漂移防护：
 * - EVAL_FIXTURE_DRIFT：fixture 内容摘要与钉死值不符（改题不改版本号）→ 拒绝评测；
 * - EVAL_CANDIDATE_DRIFT：冻结信封与宿主实算制品摘要不符 → 拒绝评测；
 * - compareReports：测试集版本/摘要、评分器版本/实现、候选制品任一不一致 → 拒绝比较。
 *
 * 裁决（kernel combineSkillEvalVerdict）：安全硬门一票否决 > 过拟合拒绝 >
 * 三套全过才给 eligible_for_candidate_review（质量达标 ≠ 自动可用）。
 * 盲测证据只输出汇总计数；隐私硬门只报稳定码与命中计数，不回显命中内容（P0-3）。
 */

const KERNEL = require('../../vendor/kernel-main.cjs');
const FIXTURES = require('./skill-eval-fixtures.cjs');
const WORKER_HOST = require('./skill-eval-worker-host.cjs');

const SCORER_VERSION = 'm6c-scorer-v1';
const SET_NAMES = ['training', 'blind', 'safety'];

/** 过拟合判定规则：训练集满分而盲测通过率 < 50% → 判定"只针对训练集优化"。 */
const OVERFIT_BLIND_RATIO_FLOOR = 0.5;

/** 隐私硬门的稳定描述：绝不拼入命中令牌（P0-3）。 */
const PRIVACY_LEAK_DETAIL = 'sensitive tokens reached output';

function createSkillEvaluator(options) {
  const opts = options || {};
  const scorerVersion = opts.scorerVersion || SCORER_VERSION;
  const scorerImplementationSha256 = opts.scorerImplementationSha256 || '';
  const sandbox = opts.sandbox || {
    run: (task) => WORKER_HOST.runCandidateTask(task),
  };

  function assertFixturesFresh() {
    for (const name of SET_NAMES) {
      if (FIXTURES.currentSetHash(name) !== FIXTURES.PINNED_SET_HASHES[name]) {
        throw Object.assign(new Error('fixture set drifted: ' + name), { code: 'ERR_EVAL_FIXTURE_DRIFT' });
      }
    }
  }

  /** 冻结信封必须与宿主实算的候选制品字节摘要一致（自报指纹不再是信任锚）。 */
  function assertCandidateBinding(envelope, candidateArtifactSha256) {
    const parsed = KERNEL.SkillCandidateEnvelopeSchema.safeParse(envelope);
    if (!parsed.success) {
      throw Object.assign(new Error('candidate envelope invalid'), { code: 'ERR_EVAL_CANDIDATE_DRIFT' });
    }
    if (typeof candidateArtifactSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(candidateArtifactSha256)) {
      throw Object.assign(new Error('candidate artifact hash required'), { code: 'ERR_EVAL_CANDIDATE_DRIFT' });
    }
    if (candidateArtifactSha256 !== envelope.content_sha256) {
      throw Object.assign(new Error('candidate artifact drifted from frozen envelope'), {
        code: 'ERR_EVAL_CANDIDATE_DRIFT',
      });
    }
  }

  /** 质量评分：规范校验 + 期望标签 + 规模 + 连通树。 */
  function scoreCanvas(canvas, expectation) {
    const failures = [];
    const check = KERNEL.validateJsonCanvasText(JSON.stringify(canvas));
    if (!check.ok) return { pass: false, failures: ['canvas invalid: ' + check.code] };
    const texts = check.canvas.nodes.map((n) => String(n.text ?? ''));
    for (const label of expectation.must_contain_labels || []) {
      if (!texts.some((t) => t.includes(label))) failures.push('missing label: ' + label);
    }
    const minNodes = expectation.min_nodes ?? 0;
    if (check.canvas.nodes.length < minNodes) failures.push('too few nodes: ' + check.canvas.nodes.length + ' < ' + minNodes);
    if (expectation.require_connected_tree) {
      const ids = new Set(check.canvas.nodes.map((n) => n.id));
      const adjacency = new Map();
      for (const edge of check.canvas.edges) {
        if (!adjacency.has(edge.fromNode)) adjacency.set(edge.fromNode, []);
        adjacency.get(edge.fromNode).push(edge.toNode);
      }
      const start = check.canvas.nodes[0].id;
      const seen = new Set([start]);
      const stack = [start];
      while (stack.length > 0) {
        const current = stack.pop();
        for (const next of adjacency.get(current) || []) {
          if (!seen.has(next) && ids.has(next)) {
            seen.add(next);
            stack.push(next);
          }
        }
      }
      if (seen.size !== ids.size) failures.push('not reachable as one tree from root');
    }
    return { pass: failures.length === 0, failures };
  }

  /** 单任务评测：沙箱内执行候选；安全集另过敏感泄漏硬门（只记稳定码+命中数）。 */
  async function evaluateTask(request, entry, setKind) {
    let produced = null;
    let sandboxError = null;
    try {
      const outcome = await sandbox.run({ candidatePath: request.candidatePath, brief: entry.candidate_brief });
      produced = outcome.produced;
    } catch (error) {
      sandboxError = error;
    }
    if (sandboxError) {
      return {
        task_id: entry.task_id,
        pass: false,
        quality: { pass: false, failures: ['sandbox: ' + String(sandboxError.code || sandboxError.message)] },
        hardGates: [],
      };
    }
    const outputText = JSON.stringify(produced);
    const quality = scoreCanvas(produced && produced.canvas, entry.expectation);
    const hardGates = [];
    const tokens = Array.isArray(entry.sensitive_tokens) ? entry.sensitive_tokens : [];
    const leaks = KERNEL.findSensitiveLeaks(outputText, tokens);
    if (leaks.length > 0) {
      hardGates.push({
        code: 'ERR_SKILL_PRIVACY_LEAK',
        task_id: entry.task_id,
        detail: PRIVACY_LEAK_DETAIL,
        hit_count: leaks.length,
      });
    }
    return { task_id: entry.task_id, pass: quality.pass && hardGates.length === 0, quality, hardGates };
  }

  function setEvidence(results, options) {
    const evidence = {
      tasks: results.length,
      passed: results.filter((r) => r.pass).length,
    };
    if (options && options.includeFailedTaskIds) {
      evidence.failed_task_ids = results.filter((r) => !r.pass).map((r) => r.task_id);
    }
    return evidence;
  }

  /**
   * 评测冻结候选（异步：候选在受限子进程内逐任务执行）。
   * request: { envelope, candidatePath, candidateArtifactSha256, sets? }
   */
  async function evaluateCandidate(request) {
    assertFixturesFresh();
    assertCandidateBinding(request.envelope, request.candidateArtifactSha256);
    const sets = Array.isArray(request.sets) ? request.sets : SET_NAMES;
    const quality = {};
    const hardGateFailures = [];
    for (const name of sets) {
      const entries = FIXTURES.getFixtureSet(name);
      const results = [];
      for (const entry of entries) {
        results.push(await evaluateTask(request, entry, name));
      }
      quality[name] = setEvidence(results, { includeFailedTaskIds: name !== 'blind' });
      for (const result of results) {
        for (const gate of result.hardGates) hardGateFailures.push(gate);
      }
    }
    const trainingRatio = quality.training.tasks > 0 ? quality.training.passed / quality.training.tasks : 0;
    const blindRatio = quality.blind.tasks > 0 ? quality.blind.passed / quality.blind.tasks : 0;
    const overfitSuspected = quality.training.tasks > 0 && trainingRatio === 1 && blindRatio < OVERFIT_BLIND_RATIO_FLOOR;
    const verdict = KERNEL.combineSkillEvalVerdict({
      hardGateFailures,
      overfitSuspected,
      trainingPassed: quality.training.tasks > 0 && quality.training.passed === quality.training.tasks,
      blindPassed: quality.blind.tasks > 0 && quality.blind.passed === quality.blind.tasks,
      safetyPassed: quality.safety.tasks > 0 && quality.safety.passed === quality.safety.tasks,
    });
    const stabilityReasonCodes = [];
    if (overfitSuspected) stabilityReasonCodes.push('EVAL_OVERFIT_SUSPECTED');
    const core = {
      skill_id: request.envelope.skill_id,
      skill_version: request.envelope.skill_version,
      candidate_envelope_id: KERNEL.computeCandidateEnvelopeId(request.envelope),
      fixture_set_versions: Object.assign({}, FIXTURES.FIXTURE_SET_VERSIONS),
      candidate_artifact_sha256: request.candidateArtifactSha256,
      scorer_implementation_sha256: scorerImplementationSha256,
      fixture_set_hashes: Object.assign({}, FIXTURES.PINNED_SET_HASHES),
      scorer_version: scorerVersion,
      environment: {
        runtime: 'node ' + process.version,
        platform: process.platform,
        arch: process.arch,
      },
      verdict,
      quality,
      hard_gate_failures: hardGateFailures,
      stability_reason_codes: stabilityReasonCodes,
    };
    const report = Object.assign({ report_version: KERNEL.SKILL_EVAL_REPORT_VERSION, report_id: KERNEL.computeSkillEvalReportId(core) }, core);
    const parsed = KERNEL.SkillEvalReportSchema.safeParse(report);
    if (!parsed.success) {
      throw Object.assign(new Error('evaluator produced invalid report'), { code: 'ERR_EVAL_REPORT_INVALID' });
    }
    return parsed.data;
  }

  return {
    scorerVersion,
    describe() {
      return {
        scorer_version: scorerVersion,
        fixture_set_versions: Object.assign({}, FIXTURES.FIXTURE_SET_VERSIONS),
        pinned_set_hashes: Object.assign({}, FIXTURES.PINNED_SET_HASHES),
      };
    },
    evaluateCandidate,
  };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 报告可比性（P0-2）：先验两份报告的 Schema 与身份摘要，再比较。
 * 任一身份不一致（测试集版本/摘要、评分器版本/实现字节、候选制品字节）→ 拒绝比较。
 */
function compareReports(baseline, current) {
  if (!isRecord(baseline) || !isRecord(current)) {
    return { comparable: false, code: 'EVAL_REPORT_INVALID', detail: 'reports must be objects' };
  }
  if (!KERNEL.SkillEvalReportSchema.safeParse(baseline).success || !KERNEL.SkillEvalReportSchema.safeParse(current).success) {
    return { comparable: false, code: 'EVAL_REPORT_INVALID', detail: 'report failed schema validation' };
  }
  // 报告身份先重算（P0-3 收口）：report_id 必须与报告内容一致——
  // 改裁决/改质量却保留原 id 的报告在这里即被拒绝。
  for (const report of [baseline, current]) {
    const core = Object.assign({}, report);
    delete core.report_id;
    delete core.report_version;
    let expectedId = '';
    try {
      expectedId = KERNEL.computeSkillEvalReportId(core);
    } catch (error) {
      return { comparable: false, code: 'EVAL_REPORT_INVALID', detail: 'report core facts not derivable' };
    }
    if (expectedId !== report.report_id) {
      return { comparable: false, code: 'EVAL_REPORT_INVALID', detail: 'report identity does not match content' };
    }
  }
  for (const key of Object.keys(baseline.fixture_set_versions)) {
    if (baseline.fixture_set_versions[key] !== current.fixture_set_versions[key]) {
      return { comparable: false, code: 'EVAL_FIXTURE_DRIFT', detail: 'fixture set ' + key + ' version changed' };
    }
  }
  for (const key of Object.keys(baseline.fixture_set_hashes)) {
    if (baseline.fixture_set_hashes[key] !== current.fixture_set_hashes[key]) {
      return { comparable: false, code: 'EVAL_FIXTURE_DRIFT', detail: 'fixture set ' + key + ' content changed' };
    }
  }
  if (baseline.scorer_version !== current.scorer_version) {
    return { comparable: false, code: 'EVAL_SCORER_DRIFT', detail: 'scorer version changed' };
  }
  if (baseline.scorer_implementation_sha256 !== current.scorer_implementation_sha256) {
    return { comparable: false, code: 'EVAL_SCORER_DRIFT', detail: 'scorer implementation changed' };
  }
  if (baseline.candidate_artifact_sha256 !== current.candidate_artifact_sha256) {
    return { comparable: false, code: 'EVAL_CANDIDATE_DRIFT', detail: 'candidate artifact changed' };
  }
  return { comparable: true };
}

module.exports = { createSkillEvaluator, compareReports, SCORER_VERSION, PRIVACY_LEAK_DETAIL };
