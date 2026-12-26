'use strict';
/**
 * P11 外部 Skill 接入的主进程编排层（取回 → 评测 → 批准 → 安装 → 版本治理）。
 *
 * 分层与职责：
 *  - `external-skill-fetch.cjs`  只负责「按白名单取字节并对账」，不落盘；
 *  - `external-skill-intake.cjs` 只负责「取回件在内存里的台账 + 候选物化」；
 *  - `external-skill-store.cjs`  只负责「记录文件 + 制品目录 + 批准令牌 + 一次事务」；
 *  - `external-skill-eval.cjs`   只负责「宿主权威评测」；
 *  - **本模块**把它们串成可验收的业务动作，并负责：固定规格、审批面数据、版本差异、
 *    在用时拒绝卸载、启动恢复。
 *
 * 三条不可让步的口径（写在这里，供复核对照）：
 *  1. renderer 永远拿不到制品字节，也永远不能自带评测结论——安装时用的是**台账里的字节**
 *     与**宿主跑出的报告**，两者在 `install` 内重新对账（摘要必须一致）。
 *  2. 批准令牌绑定 `{skill_id, skill_version, artifact_sha256, eval_report_id}`，一次性、10 分钟。
 *  3. 安装是**一次事务**（先目录后记录，记录前读回复核）；失败不留半份。
 */

const fs = require('node:fs');
const path = require('node:path');
const K = require('../../vendor/kernel-main.cjs');
const FETCH = require('./external-skill-fetch.cjs');
const INTAKE = require('./external-skill-intake.cjs');
const STORE = require('./external-skill-store.cjs');
const RULES = require('./external-skill-rules.cjs');
const CATALOG = require('./external-capability-catalog.cjs');

const SKILL_ID = 'external.zh-stopword-filter';
const REPO = 'stopwords-iso/stopwords-zh';
const LICENSE_NAME = 'MIT';
const ACCESSED_ON = '2026-11-27';

/**
 * 固定取回规格（契约 §1 钉死的字面量）。
 *
 * 只在这里出现字节摘要，**不接受调用方传入**——否则「固定版本」这句话就没有意义。
 * 加新样本必须改这份表并同步契约，不走运行期参数。
 */
const PINNED_SOURCES = Object.freeze({
  A: Object.freeze({
    label: 'A · 2016 基线（788 词）',
    repo: REPO,
    commit_sha: '5e0b3d2572e98302ebb9ddca90563ce555fa7cbd',
    branch: 'master',
    artifact_path: 'stopwords-zh.json',
    files: Object.freeze([
      Object.freeze({ path: 'stopwords-zh.json', sha256: '91eaabdca9a1a779732c4d886627dda2499952a42a03888b749a81adf4f27405' }),
      Object.freeze({ path: 'LICENSE', sha256: '27403c9741017239dc227eab9d6118c7c0569b199b42a853bd4ffbca898b1007' }),
    ]),
    license: LICENSE_NAME,
    accessed_on: ACCESSED_ON,
  }),
  B: Object.freeze({
    label: 'B · 2020 更新（794 词）',
    repo: REPO,
    commit_sha: 'd5592b8689055ee2e5a21bf74961e94e4d87e891',
    branch: 'master',
    artifact_path: 'stopwords-zh.json',
    files: Object.freeze([
      Object.freeze({ path: 'stopwords-zh.json', sha256: 'f3eef20521975385e7739020b71c3de6c28ea91e6750c4f7cd35ea2c24c4cac3' }),
      Object.freeze({ path: 'LICENSE', sha256: '27403c9741017239dc227eab9d6118c7c0569b199b42a853bd4ffbca898b1007' }),
    ]),
    license: LICENSE_NAME,
    accessed_on: ACCESSED_ON,
  }),
  /**
   * C 是**拒绝反例**：773 词，缺 `请`/`说`/`分`/`时`，在 training 与 blind 上必失败。
   *
   * 它存在的意义是让「评测门真的会拦」有机械证据，而不是只有叙述。A 与 B 都能过门
   * （794 是 788 的超集，只多剔不多留），所以更新/回滚必须用 A→B；C 只用于证明拒绝。
   */
  C: Object.freeze({
    label: 'C · 2015 更早版本（773 词，拒绝反例）',
    repo: REPO,
    commit_sha: 'e144fe79429cf14aa25b27fac0ba717bcb22c361',
    branch: 'master',
    artifact_path: 'stopwords-zh.json',
    files: Object.freeze([
      Object.freeze({ path: 'stopwords-zh.json', sha256: '9c8932ccdd0790382ef9c511071c92154e6dfcd3a55e355b78dfdecc2aaf20f1' }),
      Object.freeze({ path: 'LICENSE', sha256: '27403c9741017239dc227eab9d6118c7c0569b199b42a853bd4ffbca898b1007' }),
    ]),
    license: LICENSE_NAME,
    accessed_on: ACCESSED_ON,
  }),
});

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function pinnedSource(variant) {
  const key = String(variant || '').trim().toUpperCase();
  const spec = PINNED_SOURCES[key];
  if (!spec) {
    fail('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '只支持契约里固定的版本：' + Object.keys(PINNED_SOURCES).join(' / '));
  }
  return { key, spec };
}

/** 可读范围映射（批准面第 5 项要人类可读，不能直接甩 scope 名）。 */
const SCOPE_LABELS = Object.freeze({
  knowledge: '本次外发的知识',
  candidates: '候选草稿（不写正式对象）',
  documents: '导入的文档',
  actions: '行动记录',
  weekly: '本周闭环',
  scene_workspace: '场景工作区',
  export_target: '导出目标',
  external_public_signals: '外部公开信号',
});

function describeScopes(scopes) {
  return (Array.isArray(scopes) ? scopes : []).map((scope) => ({
    scope,
    label: SCOPE_LABELS[scope] || scope,
  }));
}

/**
 * 版本差异（批准面第 7 项）：新取回件 vs 当前已安装版本的词集合差异。
 * 只回计数与前 10 个词，全量由界面展开区再取——批准面不该因为词表大就变慢。
 */
function diffAgainstInstalled(growthDataDir, tokens) {
  const next = new Set(tokens);
  let current = null;
  try {
    const artifact = CATALOG.readCapabilityArtifact(growthDataDir, SKILL_ID);
    if (artifact) current = new Set(artifact.tokens);
  } catch (err) {
    current = null;
  }
  if (!current) {
    return {
      installed_version: null,
      only_next: next.size,
      only_current: 0,
      only_next_sample: tokens.slice(0, 10),
      only_current_sample: [],
    };
  }
  const onlyNext = [];
  const onlyCurrent = [];
  for (const token of next) if (!current.has(token)) onlyNext.push(token);
  for (const token of current) if (!next.has(token)) onlyCurrent.push(token);
  return {
    installed_version: Number(CATALOG.readCapabilityArtifact(growthDataDir, SKILL_ID).record.skill_version),
    only_next: onlyNext.length,
    only_current: onlyCurrent.length,
    only_next_sample: onlyNext.slice(0, 10),
    only_current_sample: onlyCurrent.slice(0, 10),
  };
}

/** 取回件视图（回给 renderer：不含字节，只含身份与统计）。 */
function intakeView(entry) {
  return {
    fetch_id: entry.fetch_id,
    skill_id: SKILL_ID,
    source_record: entry.source_record,
    artifact_sha256: entry.artifact_sha256,
    artifact_bytes: entry.artifact_bytes,
    artifact_token_count: entry.artifact_token_count,
    license: entry.source_record.license,
    expires_at: entry.expires_at,
    evaluated: entry.evaluated,
  };
}

/** 一条安装记录的对外视图（不含报告正文，只留裁决与身份）。 */
function installView(row) {
  return {
    skill_id: row.skill_id,
    skill_version: row.skill_version,
    phase: row.phase,
    usable: K.isExternalSkillUsable(row),
    artifact_sha256: row.artifact_sha256,
    artifact_bytes: row.artifact_bytes,
    artifact_token_count: row.artifact_token_count,
    eval_report_id: row.eval_report_id,
    eval_verdict: row.eval_verdict,
    source_record: row.source_record,
    approved_at: row.approved_at,
    approved_by: row.approved_by,
    installed_at: row.installed_at,
    disabled_at: row.disabled_at,
    previous_version: row.previous_version,
    rollback_to_version: row.rollback_to_version,
    corrupt_reason: row.corrupt_reason,
    change_log: row.change_log,
  };
}

/** 该能力是否被某个场景实例绑定（卸载前的在用判定）。 */
function capabilityInUse(growthDataDir, capabilityId) {  const dir = path.join(growthDataDir, 'scene-instances.json');
  if (!fs.existsSync(dir)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(dir, 'utf8'));
  } catch (err) {
    return [];
  }
  const instances = Array.isArray(parsed && parsed.instances) ? parsed.instances : [];
  const hits = [];
  for (const instance of instances) {
    const bindings = Array.isArray(instance && instance.capability_bindings) ? instance.capability_bindings : [];
    if (bindings.some((b) => b && String(b.capability_id) === capabilityId)) {
      hits.push({ instance_id: instance.instance_id, title: instance.title, phase: instance.phase });
    }
  }
  return hits;
}

/* ------------------------------ 业务动作 ------------------------------ */

/**
 * 取回：按固定规格取字节 → 格式校验 → 进台账。
 * **不落盘**：未安装的东西不进 growth-data。
 */
async function fetchVariant({ intake, variant, now, fixtureDir }) {
  const { key, spec } = pinnedSource(variant);
  // fixtureDir 由主进程从受控环境读取后传入；renderer 永远不能自带字节路径。
  const result = await FETCH.fetchExternalSkillSource(spec, fixtureDir ? { fixtureDir } : undefined);
  const licenseFile = (result.files || []).find((f) => f.path === 'LICENSE');
  const entry = intake.record({
    source_record: result.source_record,
    artifact_text: Buffer.from(result.artifact_bytes).toString('utf8'),
    artifact_sha256: result.artifact_sha256,
    tokens: result.tokens,
    license_text: licenseFile ? Buffer.from(licenseFile.bytes).toString('utf8') : '',
    files: (result.files || []).map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })),
    feed: result.feed,
    now: now instanceof Date ? now : new Date(),
  });
  return { variant: key, label: spec.label, ...intakeView(entry) };
}

/**
 * 自助装配取回（P11 v4）：仓库 + 提交 + 制品路径由用户指定，仍进同一份台账。
 *
 * 与 `fetchVariant` 的关系：**下游完全共用**（评测、批准、安装、版本治理一模一样），
 * 差别只在「规格从哪来」——固定样本从 `PINNED_SOURCES` 读字面量，自助装配从用户输入读。
 *
 * 三条不放宽的口径：
 *  1. 仍然只走白名单端点（raw/atom/codeload），仍然逐文件 sha256 对账；
 *  2. 制品摘要由**宿主实算**后回给界面展示，界面看到的摘要就是真字节的摘要；
 *  3. 许可证必须存在——没有许可的制品不允许进入批准面。
 *
 * `fixtureDir` 存在时走离线夹具通道（桌面连续点击验收用），与固定样本同一条夹具纪律。
 */
async function fetchSelfService({ intake, spec, now, fixtureDir }) {
  const requested = spec && typeof spec === 'object' ? spec : {};
  const repo = FETCH.assertSupportedRepo(requested.repo);
  const commitSha = requested.commit_sha;
  const artifactPath = requested.artifact_path;
  const format = FETCH.assertSupportedArtifactPath(artifactPath);
  // 自助装配**没有**调用方声明的摘要可对账——摘要只能由宿主取回后实算。
  // 所以这里一律走 `fetchSelfServiceSource`：它在联网与夹具两条路径上都「取字节 → 实算摘要」，
  // 不走 `fetchExternalSkillSource`（那条要求 spec.files 里带声明摘要，属于固定样本的纪律）。
  const result = await FETCH.fetchSelfServiceSource(
    {
      repo,
      commit_sha: commitSha,
      branch: requested.branch || 'master',
      artifact_path: artifactPath,
      license: requested.license,
      license_path: requested.license_path,
      accessed_on: requested.accessed_on,
    },
    { fixtureDir },
  );
  const licenseFile = (result.files || []).find((f) => f.path === result.source_record.license_path);
  const entry = intake.record({
    source_record: result.source_record,
    artifact_text: Buffer.from(result.artifact_bytes).toString('utf8'),
    artifact_sha256: result.artifact_sha256,
    tokens: result.tokens,
    license_text: licenseFile ? Buffer.from(licenseFile.bytes).toString('utf8') : '',
    files: (result.files || []).map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })),
    feed: result.feed,
    now: now instanceof Date ? now : new Date(),
  });
  return {
    variant: 'SELF',
    label: '自助装配 · ' + repo + ' @ ' + String(commitSha).slice(0, 12),
    artifact_format: result.artifact_format || format,
    ...intakeView(entry),
  };
}

/**
 * 评测：把台账里的词表包成自包含候选模块 → 交宿主权威评测 → 记结论。
 *
 * 候选模块由**宿主**生成（`RULES.wrapAsCandidateModule`），不是取回件里带的可执行代码——
 * 上游只提供词表（数据），规则在宿主这边（代码）。这样「不执行上游脚本」才是真的。
 */
async function evaluateIntake({ intake, fetchId, now }) {
  const entry = intake.get(fetchId);
  const source = RULES.wrapAsCandidateModule({
    skill_id: SKILL_ID,
    skill_version: '1.0.0',
    tokens: entry.tokens,
  });
  const materialized = INTAKE.materializeCandidate(source);
  try {
    const EVAL = require('../skill-eval/external-skill-eval.cjs');
    const { report } = await EVAL.runExternalSkillEval({
      candidatePath: materialized.path,
      now: () => (now instanceof Date ? now : new Date()).toISOString(),
    });
    intake.attachReport(fetchId, report);
    return {
      fetch_id: fetchId,
      artifact_sha256: entry.artifact_sha256,
      report,
      quality: report.quality,
      hard_gate_failures: report.hard_gate_failures,
      stability_reason_codes: report.stability_reason_codes,
    };
  } finally {
    materialized.dispose();
  }
}

/**
 * 下一个版本号 = **已落盘最大版本**与当前记录版本里的较大者 + 1。
 *
 * 只用 `existing.skill_version + 1` 是错的：回滚会把记录版本降回旧版，之后再安装
 * 就又算出那个已经被用过的编号，于是 `writeVersionDir` 覆盖历史目录——用户隔离
 * 档案实测过这条路径。版本号是历史身份，只增不复用。
 *
 * 批准面与安装必须用**同一个**算法：批准令牌里钉的版本号若与落盘时算出的不同，
 * 令牌核验会拒（这是对的），但界面就会看到一个「点了批准却装不上」的假失败。
 */
function nextInstallVersion(growthDataDir, existing) {
  const onDiskVersions = STORE.listVersionDirs(growthDataDir, SKILL_ID);
  const highestOnDisk = onDiskVersions.length ? Math.max(...onDiskVersions) : 0;
  const highestRecorded = existing ? Number(existing.skill_version) : 0;
  return Math.max(highestOnDisk, highestRecorded) + 1;
}

/**
 * 签发批准令牌：把「现在看到的这一版字节 + 这一份评测报告」钉成一张一次性凭证。
 * 七项同屏数据也在这里一起回给界面，避免界面自己拼（拼错了批准的就是别的东西）。
 */
function prepareApproval({ growthDataDir, intake, fetchId, now }) {
  const entry = intake.get(fetchId);
  if (!entry.evaluated) {
    fail('ERR_EXTERNAL_SKILL_NOT_ELIGIBLE', '这个取回件还没有评测结论，不能进入批准（请先评测）');
  }
  if (entry.evaluated.verdict !== 'eligible_for_candidate_review') {
    fail(
      'ERR_EXTERNAL_SKILL_NOT_ELIGIBLE',
      '评测裁决是 ' + entry.evaluated.verdict + '，不能安装（' + (entry.evaluated.report_id || '') + '）',
    );
  }
  const row = STORE.findInstall(growthDataDir, SKILL_ID);
  // 版本号必须与 installFromIntake 算出的一致，否则批准令牌里钉的版本号
  // 和真正落盘的版本号会对不上（consumeApproval 会拒）。
  // 取 max(已落盘最大版本, 记录版本) + 1：回滚会把记录版本降回旧版，
  // 只用记录版本就会算出已经用过的编号。
  const nextVersion = nextInstallVersion(growthDataDir, row);
  const issued = STORE.issueApproval({
    skill_id: SKILL_ID,
    skill_version: nextVersion,
    artifact_sha256: entry.artifact_sha256,
    eval_report_id: entry.evaluated.report_id,
    now: now instanceof Date ? now : new Date(),
  });
  return {
    approval_id: issued.approval_id,
    expires_at: issued.expires_at,
    facts: issued.facts,
    panel: {
      source: {
        canonical_repository_url: entry.source_record.canonical_repository_url,
        commit_sha: entry.source_record.commit_sha,
        repo: entry.source_record.repo,
        file_paths: entry.source_record.file_paths,
      },
      version: { next_version: nextVersion, installed_version: row ? row.skill_version : null, accessed_on: entry.source_record.accessed_on },
      license: {
        // 许可名 = 这份字节的正文识别结果；路径与摘要都指向同一份取回物。
        // `declared` 是用户手填的声明（可为 null），界面要把它单独标明是「声明」。
        license: entry.source_record.license,
        license_path: entry.source_record.license_path ?? null,
        license_declared: entry.source_record.license_declared ?? null,
        license_sha256: entry.source_record.license_sha256,
      },
      verdict: {
        verdict: entry.evaluated.verdict,
        report_id: entry.evaluated.report_id,
        quality: entry.evaluated.quality ?? null,
      },
      scopes: {
        read: describeScopes(['knowledge']),
        write: describeScopes(['candidates']),
        network: { enabled: false, allowlist: [] },
      },
      output: {
        schema: 'kept: string[] / removed: string[]',
        note: '只回两个数组，不写文件、不发网络、不改正式对象',
      },
      diff: diffAgainstInstalled(growthDataDir, entry.tokens),
    },
  };
}

/**
 * 安装 / 更新（一次事务）。
 *
 * 首次安装：记录从 `available` 一路推进到 `installed`（fetch→evaluate→install），
 *            每一跳都用 kernel 纯函数，非法迁移会自己抛稳定码。
 * 版本更新：`installed → installed`，字节身份由候选携带（`applyExternalSkillInstalled({candidate})`）。
 *
 * 批准令牌在这里消费——**消费失败即不落任何字节**（顺序：先核令牌，再落目录）。
 */
function installFromIntake({ growthDataDir, intake, fetchId, approvalToken, now }) {
  // 已消费的取回件仍然要能被「看见」——否则重放同一张批准令牌会先撞到
  // 「取回件不存在」，掩盖了真正该报的 `ERR_EXTERNAL_SKILL_APPROVAL_CONSUMED`。
  // 所以这里放宽 consumed，**先核令牌**（令牌会给出准确的 CONSUMED / MISMATCH），
  // 再判取回件本身是否已被用掉，最后才落字节。
  const entry = intake.get(fetchId, undefined, { allowConsumed: true });
  if (!entry.evaluated) {
    fail('ERR_EXTERNAL_SKILL_NOT_ELIGIBLE', '这个取回件还没有评测结论，不能安装');
  }
  const nowIso = (now instanceof Date ? now : new Date()).toISOString();
  const existing = STORE.findInstall(growthDataDir, SKILL_ID);
  const nextVersion = nextInstallVersion(growthDataDir, existing);

  // 令牌核验在**任何写盘之前**：令牌不对就一个字节都不落。
  STORE.consumeApproval(
    approvalToken,
    {
      skill_id: SKILL_ID,
      skill_version: nextVersion,
      artifact_sha256: entry.artifact_sha256,
      eval_report_id: entry.evaluated.report_id,
    },
    { now: now instanceof Date ? now : new Date() },
  );

  // 令牌有效但取回件已被用掉 = 界面在拿旧字节装新版本（或换了新令牌重放旧字节）。
  if (entry.consumed === true) {
    fail('ERR_EXTERNAL_FETCH_NOT_FOUND', '这次取回已经用掉了（字节已清），请重新取回');
  }

  let record;
  try {
    if (!existing) {
      record = K.buildExternalSkillRecord({ skill_id: SKILL_ID, now: nowIso });
      record = K.applyExternalSkillFetched(record, {
        source_record: entry.source_record,
        artifact_sha256: entry.artifact_sha256,
        artifact_bytes: entry.artifact_bytes,
        artifact_token_count: entry.artifact_token_count,
        now: nowIso,
      });
      record = K.applyExternalSkillEvaluated(record, {
        eval_report_id: entry.evaluated.report_id,
        verdict: entry.evaluated.verdict,
        now: nowIso,
      });
      record = K.applyExternalSkillInstalled(record, { approved_at: nowIso, now: nowIso });
    } else {
      record = K.applyExternalSkillInstalled(existing, {
        approved_at: nowIso,
        now: nowIso,
        next_version: nextVersion,
        candidate: {
          source_record: entry.source_record,
          artifact_sha256: entry.artifact_sha256,
          artifact_bytes: entry.artifact_bytes,
          artifact_token_count: entry.artifact_token_count,
          eval_report_id: entry.evaluated.report_id,
          eval_verdict: entry.evaluated.verdict,
        },
      });
    }
  } catch (err) {
    if (err && err.code) throw err;
    fail('ERR_EXTERNAL_SKILL_PHASE', (err && err.message) || '安装状态推进失败');
  }

  STORE.commitInstall({
    growthDataDir,
    record,
    artifact_text: entry.artifact_text,
    license_text: entry.license_text,
    now: nowIso,
  });
  // 清字节留墓碑：既不在内存里驻留制品，也让后续重放得到准确拒绝码。
  intake.consume(fetchId);
  return { record: installView(record), updated: Boolean(existing), previous_version: existing ? existing.skill_version : null };
}

function rollbackTo({ growthDataDir, targetVersion, now }) {
  const row = STORE.rollbackTo(growthDataDir, {
    skill_id: SKILL_ID,
    target_version: Number(targetVersion),
    now: (now instanceof Date ? now : new Date()).toISOString(),
  });
  return { record: installView(row), rebound_required: capabilityInUse(growthDataDir, SKILL_ID) };
}

function setEnabled({ growthDataDir, enabled, now }) {
  const nowIso = (now instanceof Date ? now : new Date()).toISOString();
  const row = enabled
    ? STORE.enableInstall(growthDataDir, { skill_id: SKILL_ID, now: nowIso })
    : STORE.disableInstall(growthDataDir, { skill_id: SKILL_ID, now: nowIso });
  return { record: installView(row) };
}

function uninstall({ growthDataDir, now }) {
  const inUse = capabilityInUse(growthDataDir, SKILL_ID);
  if (inUse.length > 0) {
    fail(
      'ERR_EXTERNAL_SKILL_IN_USE',
      '这个能力还被 ' + inUse.length + ' 个场景绑定着（' + inUse.map((x) => x.title || x.instance_id).join('、') + '），请先解绑再卸载',
    );
  }
  const row = STORE.uninstall(growthDataDir, {
    skill_id: SKILL_ID,
    now: (now instanceof Date ? now : new Date()).toISOString(),
  });
  return { record: installView(row) };
}

function listAll({ growthDataDir }) {
  const rows = STORE.listInstalls(growthDataDir);
  const versions = rows.length > 0 ? STORE.listVersionDirs(growthDataDir, SKILL_ID) : [];
  return {
    installs: rows.map(installView),
    versions,
    catalog: CATALOG.listForScene(growthDataDir),
    in_use: capabilityInUse(growthDataDir, SKILL_ID),
  };
}

function getOne({ growthDataDir }) {
  const row = STORE.findInstall(growthDataDir, SKILL_ID);
  if (!row) return { record: null, versions: [] };
  return { record: installView(row), versions: STORE.listVersionDirs(growthDataDir, SKILL_ID) };
}

/** 启动恢复：收敛孤儿目录与损坏记录（幂等，无变化不写盘）。 */
function recover({ growthDataDir, now }) {
  return STORE.recoverStore(growthDataDir, { now: now instanceof Date ? now : new Date() });
}

module.exports = {
  SKILL_ID,
  PINNED_SOURCES,
  SCOPE_LABELS,
  describeScopes,
  pinnedSource,
  diffAgainstInstalled,
  intakeView,
  installView,
  capabilityInUse,
  fetchVariant,
  fetchSelfService,
  evaluateIntake,
  prepareApproval,
  installFromIntake,
  rollbackTo,
  setEnabled,
  uninstall,
  listAll,
  getOne,
  recover,
};
