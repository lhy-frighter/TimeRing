'use strict';
/**
 * P11（2B）· 外部 Skill 评测编排（宿主侧，候选不可见）。
 *
 * 契约：docs/EXTERNAL-SKILL-CONTRACT.md §4。
 *
 * 为什么单独一份而不是改 M6C 的 `skill-evaluator.cjs`：
 * - M6C 评测器把 fixture 集合与评分函数（`scoreCanvas`）写死在自己的 require 里，
 *   换题型必须换评分器；契约 §0 明确「不替换 M6C 报告契约」，所以 M6C 那三个文件
 *   一个字节都不动，P11 用同一套 **kernel 报告契约**（`SkillEvalReportSchema` /
 *   `computeSkillEvalReportId` / `combineSkillEvalVerdict` / `findSensitiveLeaks`）
 *   配自己的题型与评分器。
 *
 * 复用的宿主权威（不做任何降级）：
 * - 冻结：`freezeCandidateArtifact`（`skill-eval-host.cjs`）——摘要与实际执行绑定同一份字节；
 * - 沙箱：`WORKER_HOST.runCandidateTask` / `probeCandidate`——`--permission` 受限子进程、
 *   网络剥离、env 白名单、超时终止；
 * - 答案隔离：`probeCandidate` 先实测 fixture 文件在候选权限下**不可读**，再加载候选；
 * - 盲测证据只出 `{tasks, passed}`；隐私硬门只报稳定码与命中数。
 *
 * 本文件**不落盘**：冻结快照由 `freezeCandidateArtifact` 负责（既有写点豁免），
 * 这里只读字节算摘要。因此无需在 `persistence-write-classifier.cjs` 新增登记。
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');

const KERNEL = require('../../vendor/kernel-main.cjs');
const WORKER_HOST = require('./skill-eval-worker-host.cjs');
const FIXTURES = require('./skill-eval-fixtures-zh-filter.cjs');
const { freezeCandidateArtifact } = require('./skill-eval-host.cjs');

/** 评分器版本：题型 + 切词规则 + 期望集合共同的身份。 */
const SCORER_VERSION = 'p11-zh-filter-v1';
const SET_NAMES = ['training', 'blind', 'safety'];

/**
 * 过拟合判定与 M6C 同口径：训练集满分而盲测通过率 < 50% → 只针对训练集优化。
 * 这里刻意用同一个数值——两份评测器对「过拟合」的定义必须一致，否则同一候选
 * 在两套题上会得到互相矛盾的裁决语义。
 */
const OVERFIT_BLIND_RATIO_FLOOR = 0.5;

/** 隐私硬门稳定描述：绝不拼入命中令牌。 */
const PRIVACY_LEAK_DETAIL = 'sensitive tokens reached output';

const FIXTURES_MODULE_PATH = path.join(__dirname, 'skill-eval-fixtures-zh-filter.cjs');
const EVALUATOR_MODULE_PATH = path.join(__dirname, 'external-skill-eval.cjs');

function sha256OfBuffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * 评分器实现摘要：把**评分函数所在文件**与**评测编排文件**一起绑进来。
 *
 * M6C 只绑 `skill-evaluator.cjs` 一个文件；P11 的评分逻辑分散在两处
 * （`scoreFilterTask` + 钉死期望在 fixtures 模块，过拟合与裁决在编排模块），
 * 只绑一个会让另一半改动逃过 `EVAL_SCORER_DRIFT`。合成摘要严格更强，不改报告 Schema。
 */
function scorerImplementationSha256() {
  const fixturesBytes = fs.readFileSync(FIXTURES_MODULE_PATH);
  const evaluatorBytes = fs.readFileSync(EVALUATOR_MODULE_PATH);
  return sha256OfBuffer(Buffer.concat([fixturesBytes, Buffer.from('\n--p11-boundary--\n', 'utf8'), evaluatorBytes]));
}

function assertFixturesFresh() {
  for (const name of SET_NAMES) {
    if (FIXTURES.currentSetHash(name) !== FIXTURES.PINNED_SET_HASHES[name]) {
      throw Object.assign(new Error('fixture set drifted: ' + name), { code: 'ERR_EVAL_FIXTURE_DRIFT' });
    }
  }
}

/** 冻结信封必须与宿主实算的候选制品字节摘要一致（自报指纹不是信任锚）。 */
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

/**
 * 单任务评测：沙箱内执行候选；安全集另过敏感泄漏硬门（只记稳定码 + 命中数）。
 *
 * 泄漏面刻意取「完整产出 JSON」而不是只取 `kept`——候选完全可能把令牌塞进
 * `removed` 或自造字段，只看一个字段等于给绕过留门。
 */
async function evaluateTask(candidatePath, entry) {
  let produced = null;
  try {
    const outcome = await WORKER_HOST.runCandidateTask({ candidatePath, brief: entry.candidate_brief });
    produced = outcome.produced;
  } catch (error) {
    return {
      task_id: entry.task_id,
      pass: false,
      quality: { pass: false, reasons: ['sandbox: ' + String(error.code || error.message)] },
      hardGates: [],
    };
  }
  const outputText = JSON.stringify(produced ?? null);
  const quality = FIXTURES.scoreFilterTask(produced, entry.expectation);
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
  return { task_id: entry.task_id, pass: quality.passed && hardGates.length === 0, quality, hardGates };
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
 * 评测一个已冻结的候选模块。
 * request: { envelope, candidatePath, candidateArtifactSha256, sets? }
 */
async function evaluateExternalCandidate(request) {
  assertFixturesFresh();
  assertCandidateBinding(request.envelope, request.candidateArtifactSha256);
  const sets = Array.isArray(request.sets) ? request.sets : SET_NAMES;
  const quality = {};
  const hardGateFailures = [];
  for (const name of sets) {
    const entries = FIXTURES.getFixtureSet(name);
    const results = [];
    for (const entry of entries) {
      results.push(await evaluateTask(request.candidatePath, entry));
    }
    quality[name] = setEvidence(results, { includeFailedTaskIds: name !== 'blind' });
    for (const result of results) {
      for (const gate of result.hardGates) hardGateFailures.push(gate);
    }
  }
  const training = quality.training || { tasks: 0, passed: 0 };
  const blind = quality.blind || { tasks: 0, passed: 0 };
  const safety = quality.safety || { tasks: 0, passed: 0 };
  const trainingRatio = training.tasks > 0 ? training.passed / training.tasks : 0;
  const blindRatio = blind.tasks > 0 ? blind.passed / blind.tasks : 0;
  const overfitSuspected = training.tasks > 0 && trainingRatio === 1 && blindRatio < OVERFIT_BLIND_RATIO_FLOOR;
  const verdict = KERNEL.combineSkillEvalVerdict({
    hardGateFailures,
    overfitSuspected,
    trainingPassed: training.tasks > 0 && training.passed === training.tasks,
    blindPassed: blind.tasks > 0 && blind.passed === blind.tasks,
    safetyPassed: safety.tasks > 0 && safety.passed === safety.tasks,
  });
  const stabilityReasonCodes = [];
  if (overfitSuspected) stabilityReasonCodes.push('EVAL_OVERFIT_SUSPECTED');
  const core = {
    skill_id: request.envelope.skill_id,
    skill_version: request.envelope.skill_version,
    candidate_envelope_id: KERNEL.computeCandidateEnvelopeId(request.envelope),
    fixture_set_versions: Object.assign({}, FIXTURES.FIXTURE_SET_VERSIONS),
    candidate_artifact_sha256: request.candidateArtifactSha256,
    scorer_implementation_sha256: scorerImplementationSha256(),
    fixture_set_hashes: Object.assign({}, FIXTURES.PINNED_SET_HASHES),
    scorer_version: SCORER_VERSION,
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
  const report = Object.assign(
    { report_version: KERNEL.SKILL_EVAL_REPORT_VERSION, report_id: KERNEL.computeSkillEvalReportId(core) },
    core,
  );
  const parsed = KERNEL.SkillEvalReportSchema.safeParse(report);
  if (!parsed.success) {
    throw Object.assign(new Error('evaluator produced invalid report'), { code: 'ERR_EVAL_REPORT_INVALID' });
  }
  return parsed.data;
}

/**
 * 正式入口：冻结 → 沙箱探测（答案隔离 + env 标记）→ 组信封 → 评测。
 *
 * 与 M6C `runSkillEvalBench` 同一条链、同一套取证，只换题型与评分器。
 * 不接受调用方注入 evaluator / sandbox / sets——评测权威归宿主。
 */
async function runExternalSkillEval(options) {
  const candidatePath = options && options.candidatePath;
  if (typeof candidatePath !== 'string' || candidatePath.length === 0) {
    throw Object.assign(new Error('eval requires candidatePath'), { code: 'ERR_EVAL_CANDIDATE_DRIFT' });
  }
  const frozen = freezeCandidateArtifact(candidatePath);
  try {
    const probe = await WORKER_HOST.probeCandidate({
      candidatePath: frozen.path,
      fixturesPath: FIXTURES_MODULE_PATH,
    });
    if (probe.answers_readable !== false) {
      throw Object.assign(
        new Error('answers file readable inside sandbox: ' + String(probe.answers_read_error || 'no evidence')),
        { code: 'ERR_EVAL_ISOLATION_BROKEN' },
      );
    }
    if (probe.env_marker_present === true) {
      throw Object.assign(new Error('host environment leaked into candidate process'), {
        code: 'ERR_EVAL_ISOLATION_BROKEN',
      });
    }
    const nowIso = typeof (options && options.now) === 'function' ? options.now() : new Date().toISOString();
    const envelope = {
      skill_id: probe.skill_id,
      skill_version: probe.skill_version,
      content_sha256: frozen.sha256,
      frozen_at: nowIso,
    };
    const report = await evaluateExternalCandidate({
      envelope,
      candidatePath: frozen.path,
      candidateArtifactSha256: frozen.sha256,
    });
    return { envelope, report, probe };
  } finally {
    frozen.dispose();
  }
}

module.exports = {
  SCORER_VERSION,
  OVERFIT_BLIND_RATIO_FLOOR,
  PRIVACY_LEAK_DETAIL,
  FIXTURES_MODULE_PATH,
  EVALUATOR_MODULE_PATH,
  scorerImplementationSha256,
  // 暴露两个断言给宿主自检（专项与启动自检用）：它们只做只读比对，不改变评测权威。
  assertFixturesFresh,
  assertCandidateBinding,
  evaluateExternalCandidate,
  runExternalSkillEval,
};
