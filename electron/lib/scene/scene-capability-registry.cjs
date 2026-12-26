'use strict';
/**
 * P2-2：长期场景实例的**能力装配**（运行前复核与能力目录共用同一份装配）。
 *
 * 为什么单独成模块：
 *  - 运行前复核（precheckSceneInstanceScope）与界面看到的能力目录（SceneCapabilityCatalog）
 *    必须是**同一份装配**，否则「界面显示可用、进入时却说不可用」；
 *  - 场景实例绑定的是**参与运行的能力**，运行自身（pi-deliberation）不是可绑定能力，
 *    因此本装配**不登记**它——与 ScenarioRecommend 的推荐池口径一致
 *    （见 scripts/verify-scenario-workbench.cjs A17）。
 *
 * 口径说明：
 *  - 版本以注册中心当前 Manifest 的 version 为权威；实例里保存的是绑定当时的版本引用，
 *    运行前逐条比对，漂移即拒（P11 接缝）。
 *  - 本模块只读（不写盘），注册中心为内存实例，每次调用重新装配。
 *  - P11：外部 Skill 安装后由 `external-capability-catalog` 投影成 Manifest + 项目卡，
 *    在这里与内置能力合并成同一份装配。**不传 growthDataDir 时行为与 P11 之前完全一致**
 *    （只有内置能力），因此既有专项不需要改口径。
 */
const K = require('../../vendor/kernel-main.cjs');

/** 场景可绑定的内置能力清单（含场景引擎能力；不含运行自身）。 */
function sceneCapabilityManifests() {
  return [
    K.OPENMAIC_CAPABILITY_MANIFEST,
    K.WORLD_CABIN_CAPABILITY_MANIFEST,
    ...K.BUILTIN_CAPABILITY_MANIFESTS,
  ].filter(Boolean);
}

/**
 * 合并后的装配输入：内置能力 + （可选）已安装外部能力。
 * 外部目录读失败一律降级为「没有外部能力」，不让一次读盘异常把内置能力也带崩——
 * 场景复核必须仍然能对内置绑定给出确定结论。
 */
function assembleManifests({ bundle = K, growthDataDir = null } = {}) {
  const builtin = sceneCapabilityManifests();
  const cards = [bundle.PI_AGENT_PROJECT_REFERENCE_CARD, bundle.OPENMAIC_PROJECT_REFERENCE_CARD].filter(Boolean);
  if (!growthDataDir) return { manifests: builtin, cards, external: { manifests: [], card: null, skipped: [] } };
  let external = { manifests: [], card: null, skipped: [] };
  try {
    const catalog = require('../external-skill/external-capability-catalog.cjs');
    external = catalog.listForScene(growthDataDir);
  } catch (err) {
    external = { manifests: [], card: null, skipped: [{ skill_id: '*', reason: (err && err.code) || 'ERR_EXTERNAL_SKILL_UNAVAILABLE' }] };
  }
  const extraCards = external.card ? [external.card] : [];
  return { manifests: builtin.concat(external.manifests), cards: cards.concat(extraCards), external };
}

/**
 * 构造场景能力注册中心（与运行前复核、能力目录共用）。
 * @param {object} bundle kernel vendor 包（默认本模块已加载的 vendor）
 * @param {{growthDataDir?:string|null}} [options]
 */
function createSceneCapabilityRegistry(bundle = K, options = {}) {
  const growthDataDir = options && options.growthDataDir ? String(options.growthDataDir) : null;
  const registry = bundle.createCapabilityRegistry({ now: () => new Date() });
  const assembled = assembleManifests({ bundle, growthDataDir });
  for (const card of assembled.cards) {
    if (!card) continue;
    try {
      if (!registry.getReferenceCard(card.project_id)) registry.registerReferenceCard(card);
    } catch (err) {
      /* 单条装配失败不影响其余能力：复核会按缺失如实报 ERR_SCENE_CAPABILITY_UNAVAILABLE */
    }
  }
  for (const manifest of assembled.manifests) {
    if (!manifest || !manifest.capability_id) continue;
    try {
      if (!registry.get(manifest.capability_id)) registry.register(manifest);
    } catch (err) {
      /* 同上：不静默吞掉语义，由复核逐条报实际原因 */
    }
  }
  return registry;
}

/**
 * 能力目录（界面用）：与复核同一份装配，因此界面看到的版本 = 进入时核验的版本。
 * @returns {Array<{capability_id:string,name:string,category:string,version:string,status:string,source_projects:string[]}>}
 */
function listSceneCapabilities(bundle = K, options = {}) {
  return createSceneCapabilityRegistry(bundle, options).list().map((manifest) => ({
    capability_id: manifest.capability_id,
    name: manifest.name,
    category: manifest.category,
    version: String(manifest.version),
    status: manifest.status,
    source_projects: Array.isArray(manifest.source_projects) ? manifest.source_projects.slice() : [],
  }));
}

module.exports = {
  sceneCapabilityManifests,
  assembleManifests,
  createSceneCapabilityRegistry,
  listSceneCapabilities,
};
