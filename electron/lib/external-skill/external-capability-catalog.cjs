'use strict';
/**
 * P11：把**已安装且可用**的外部 Skill 投影成能力目录条目。
 *
 * 为什么单独成模块：
 *  - W4 推荐池（`ScenarioRecommend`）与 P2-2 场景能力目录（`SceneCapabilityCatalog`）
 *    必须看到**同一份**外部能力清单，否则「工作台能勾、场景绑不上」；
 *  - 两处都必须只读**主进程单写者**维护的存储（`external-skills.json`），
 *    渲染端不得自行拼装 Manifest——否则界面可以伪造一个未安装的版本。
 *
 * 口径（与 docs/EXTERNAL-SKILL-CONTRACT.md §5/§9 一致）：
 *  - `phase==='installed'` 且 `corrupt_reason===null` 的行产出 `status:'active'` 的能力；
 *  - `phase==='disabled'` 的行**仍产出**能力，但 `status:'disabled'`——停用与「没装过」
 *    是两个不同事实，合成一个会让启动被拒时的原因变成
 *    `ERR_SCENE_CAPABILITY_UNAVAILABLE`（「未登记」），用户看到的下一步完全不同
 *    （前者去恢复启用，后者去重新安装）。契约 §8 明确要求停用给 `DISABLED`；
 *  - 损坏、已移除的行一律不产出（字节都不在了，没有可恢复的东西）。
 *  - `read_scopes:['knowledge']` + `write_scopes:['candidates']` 是
 *    `canParticipateInWorkbenchRun` 的硬约束，写死不让调用方覆盖；
 *  - `network_access.enabled=false`——取回发生在安装前的主进程链里，
 *    运行期能力本身不联网；
 *  - `version` 直接取 `String(skill_version)`：场景实例绑定存的就是这个字符串，
 *    版本推进即漂移，`precheckSceneInstanceScope` 会报 `ERR_SCENE_CAPABILITY_VERSION_DRIFT`。
 *
 * 本模块**不写盘**（纯读投影），因此无需登记写点豁免。
 */
const K = require('../../vendor/kernel-main.cjs');
const STORE = require('./external-skill-store.cjs');

/** 外部 Skill 的能力 ID 前缀（与 kernel 内置能力 `builtin.` 明确区分）。 */
const EXTERNAL_CAPABILITY_PREFIX = 'external.';

/** 上游项目卡 ID：一条外部来源一张卡，`source_projects` 只能引用已登记卡。 */
const EXTERNAL_PROJECT_ID = 'stopwords-zh';

/** 评测器版本必须与 `external-skill-eval.cjs` 的 SCORER_VERSION 对齐。 */
const EXPECTED_SCORER_VERSION = 'p11-zh-filter-v1';

/**
 * 从一条安装记录投影出能力 Manifest。
 *
 * 未通过评测（`eval_verdict!=='eligible_for_candidate_review'`）的行**不会**到这里——
 * 安装状态机本身已保证 `phase==='installed'` 必有 eligible 裁决；这里再核一次
 * `eval_report_id` 形状，是为了防止手改存储文件伪造安装。
 *
 * @param {object} record ExternalSkillInstall
 * @returns {object|null} CapabilityManifest 输入（未经 Schema 校验，交给注册中心）
 */
function manifestForInstall(record) {
  if (!record) return null;
  // 停用是**可恢复**的既有安装：仍要投影出 Manifest（status='disabled'），
  // 让复核给出 ERR_SCENE_CAPABILITY_DISABLED 而不是「未登记」。
  const disabled = record.phase === 'disabled';
  if (!disabled && !K.isExternalSkillUsable(record)) return null;
  if (record.eval_verdict !== 'eligible_for_candidate_review') return null;
  if (typeof record.eval_report_id !== 'string' || !/^ser-[0-9a-f]{32}$/.test(record.eval_report_id)) {
    return null;
  }
  return {
    capability_id: EXTERNAL_CAPABILITY_PREFIX + String(record.skill_id).replace(/^external\./, ''),
    name: '中文停用词过滤（外部词表）',
    category: 'transform',
    source_projects: [EXTERNAL_PROJECT_ID],
    read_scopes: ['knowledge'],
    write_scopes: ['candidates'],
    network_access: { enabled: false, allowlist: [] },
    account_access: { required: false },
    secret_requirements: [],
    model_requirements: { required: false, mode: 'none' },
    offline_behavior: '完全离线：词表随制品落盘，运行期只做字符级最长匹配，不访问网络也不调用模型。',
    candidate_types: ['knowledge_unit'],
    confirmation_points: ['在工作台勾选后仍需点「装配工作台」与「确认创建行动」', '在场景中需先绑定再预览，预览后才可启动'],
    data_retention: '只读本次外发集合中的知识单元文本，不落盘、不缓存；过滤结果仅随本次运行的回执摘要留存。',
    uninstall_residue: '卸载删除该 Skill 的全部版本目录与记录行；已产生的运行摘要与回执不受影响。',
    license: 'MIT',
    version: String(record.skill_version),
    rollback_strategy: '回滚到更早的已保存版本（字节身份随版本一起恢复），回滚后场景需重新预览才可启动。',
    status: disabled ? 'disabled' : 'active',
  };
}

/**
 * 上游项目卡：`source_projects` 引用的项目必须先登记，否则 `registry.register` 报
 * `ERR_CAPABILITY_PROJECT_NOT_REGISTERED`。卡里的 `commit_sha` 取当前可用版本记录的
 * 上游提交（回滚后随之变化，这是刻意的：卡描述的是「现在这一版从哪来」）。
 *
 * @param {object[]} usableRecords
 * @returns {object|null}
 */
function referenceCardFor(usableRecords) {
  const first = usableRecords.find((r) => r && r.source_record && r.source_record.commit_sha);
  if (!first) return null;
  const source = first.source_record;
  return {
    project_id: EXTERNAL_PROJECT_ID,
    name: 'stopwords-zh（中文停用词表）',
    repository_url: 'https://github.com/stopwords-iso/stopwords-zh',
    canonical_repository_url: source.canonical_repository_url,
    commit_sha: source.commit_sha,
    license: source.license,
    technology_stack: ['JSON', 'Chinese NLP wordlist'],
    capabilities: ['提供中文停用词集合（只取词表文件，不执行上游代码）'],
    external_services: [],
    data_collected: ['中文停用词字符串列表'],
    security_model: '只读取固定提交下的 stopwords-zh.json 与 LICENSE 两个文件的原始字节；按 sha256 逐文件对账；不执行上游任何脚本。',
    maintenance_status: {
      summary: '上游 2020 年后无新提交；词表稳定，本产品只取已核过的固定版本。',
      checked_at: new Date().toISOString(),
    },
    adoptable_parts: ['stopwords-zh.json（词表数据）'],
    forbidden_parts: [
      { part: '仓库内脚本与 CI 配置', reason: '本产品不执行上游代码，只取声明式数据。' },
      { part: 'raw/ 下的派生词表', reason: '来源未逐一核对许可与字节，本片不纳入。' },
    ],
    recommended_integration_mode: 'L3',
    integration_rationale: '取回词表数据 + 宿主确定性规则执行过滤，上游不参与运行期决策。',
    reviewed_at: { reviewed_on: source.accessed_on, reviewer: 'growth-partner-p11' },
  };
}

/**
 * 读存储并投影：返回可参与运行的记录 + Manifest 清单 + 项目卡。
 * @param {string} growthDataDir
 * @returns {{records:object[],manifests:object[],card:object|null,skipped:Array<{skill_id:string,reason:string}>}}
 */
function projectInstalled(growthDataDir) {
  const records = [];
  const skipped = [];
  let rows = [];
  try {
    rows = STORE.listInstalls(growthDataDir);
  } catch (err) {
    // 存储损坏时目录必须为空而不是抛给调用方——能力目录读失败不该让整个界面白屏，
    // 但也不能静默当作「没有外部能力」：把原因带出去由调用方展示。
    return { records: [], manifests: [], card: null, skipped: [{ skill_id: '*', reason: err && err.code ? err.code : 'ERR_STORAGE_CORRUPT' }] };
  }
  for (const row of rows) {
    if (!row) continue;
    // 停用是可恢复的既有安装：仍投影（status='disabled'），让复核给 DISABLED 而不是「未登记」。
    const disabled = row.phase === 'disabled';
    if (!disabled && !K.isExternalSkillUsable(row)) {
      skipped.push({ skill_id: row.skill_id, reason: row.phase === 'installed' ? 'ERR_EXTERNAL_SKILL_CORRUPT' : 'phase=' + row.phase });
      continue;
    }
    // 记录侧「installed 且未标损坏」不等于**字节还在**——目录必须自己核一次。
    // 否则界面会把一个启动时必然被拒的能力显示成可用，用户点下去才知道坏了。
    // 单次读 ≤256KiB 的 JSON，代价可接受；真正拒绝运行的判据仍在范围执行里。
    try {
      STORE.readVersionArtifact(growthDataDir, row.skill_id, row.skill_version);
    } catch (err) {
      skipped.push({ skill_id: row.skill_id, reason: (err && err.code) || 'ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT' });
      continue;
    }
    const manifest = manifestForInstall(row);
    if (!manifest) {
      skipped.push({ skill_id: row.skill_id, reason: 'ERR_EXTERNAL_SKILL_NOT_ELIGIBLE' });
      continue;
    }
    records.push(row);
  }
  const manifests = records.map((row) => manifestForInstall(row)).filter(Boolean);
  return { records, manifests, card: referenceCardFor(records), skipped };
}

/**
 * W4 推荐池入口：返回可直接参与工作台装配的 Manifest 数组。
 *
 * 形状与 `BUILTIN_CAPABILITY_MANIFESTS` 一致（调用方在 `ScenarioRecommend` 里做
 * `[...BUILTIN, ...external]`），因此 `canParticipateInWorkbenchRun` 无需改动。
 *
 * @param {string} growthDataDir
 * @returns {object[]}
 */
function listForWorkbench(growthDataDir) {
  return projectInstalled(growthDataDir).manifests;
}

/**
 * P2-2 场景能力目录入口：返回 Manifest + 需要一并登记的项目卡。
 *
 * 场景侧要把卡注册进它自己的注册中心（否则 `register` 因项目未登记而拒），
 * 所以卡必须和 Manifest 一起交出去，不能只给 Manifest。
 *
 * @param {string} growthDataDir
 * @returns {{manifests:object[],card:object|null,skipped:Array<{skill_id:string,reason:string}>}}
 */
function listForScene(growthDataDir) {
  const projected = projectInstalled(growthDataDir);
  return { manifests: projected.manifests, card: projected.card, skipped: projected.skipped };
}

/**
 * 运行期取某一版本的真实制品（供场景范围执行用）。
 *
 * 注意：这里**按记录当前版本**读，不按调用方传入的版本——能力版本漂移必须由
 * `precheckSceneInstanceScope` 先拦下，不允许运行期「用旧绑定读新字节」。
 *
 * 字节不可读/摘要不符返回 `null` 而不是抛：调用方（范围执行）要的是
 * 「这个能力此刻不可用」这一个确定性结论，并统一映射成稳定码，不该让底层
 * fs 异常类型漏到运行链上。
 *
 * @param {string} growthDataDir
 * @param {string} capabilityId
 * @returns {{record:object,text:string,tokens:string[],sha256:string}|null}
 */
function readCapabilityArtifact(growthDataDir, capabilityId) {
  const skillId = 'external.' + String(capabilityId || '').replace(/^external\./, '');
  let rows;
  try {
    rows = STORE.listInstalls(growthDataDir);
  } catch (err) {
    return null;
  }
  const row = rows.find((r) => r && r.skill_id === skillId);
  if (!row || !K.isExternalSkillUsable(row)) return null;
  try {
    const artifact = STORE.readVersionArtifact(growthDataDir, row.skill_id, row.skill_version);
    return { record: row, text: artifact.text, tokens: artifact.tokens, sha256: artifact.sha256 };
  } catch (err) {
    return null;
  }
}

module.exports = {
  EXTERNAL_CAPABILITY_PREFIX,
  EXTERNAL_PROJECT_ID,
  EXPECTED_SCORER_VERSION,
  manifestForInstall,
  referenceCardFor,
  projectInstalled,
  listForWorkbench,
  listForScene,
  readCapabilityArtifact,
};
