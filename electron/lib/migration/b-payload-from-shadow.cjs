'use strict';
/**
 * D3a-3-4 B 路由只读适配器（设计 v0.2.2 §2，route='b_shadow_promotion'）：
 *
 * 消费 D3a-3-3B 已完成的离线 staging（inspectStaging complete、归属同一 activation_id），
 * 把「冻结的在线内联账本 + 既有三层影子 + backfill staging」归一为 ActivationPayload。
 *
 * 信任边界：
 *  - 不通过正常业务 StorageAdapter（它对缺失影子 fail-closed），而是复用 offline-shadow-reader
 *    的只读冻结读取与 planShadowPromotion 规划；
 *  - 重跑规划（内含 TOCTOU 前后快照），并与 3-3B 落盘的 staging 计划清单/计数交叉核对，
 *    只信任 inspectStaging complete 且 gate_ok 的可消费 staging；
 *  - 身份零改动对账由 kernel buildActivationPayload→assertBIdentityUnchanged 完成：
 *    promoted/carried_stub 必须与 live 逐字节相等，backfilled 不得已存在于 live；
 *  - 纯只读：不写源目录、不改 staging、不创建 journal、不激活。
 *
 * 前置条件（协调器保证）：B 六源中除 stubs 外必须齐备；无导入存根时
 * event-alignment-stubs.json 允许缺失（规划/当前快照均记 hash=null），空包装只作为
 * 激活事务的目标产物生成，绝不在事务前预写源目录（hardening P0-1）。
 */
const fs = require('fs');
const path = require('path');
const B = require('../../vendor/kernel-main.cjs');
const O = require('./offline-shadow-reader.cjs');
const {
  activationError,
  captureRouteSnapshot,
} = require('./activation-receipt.cjs');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATA_FILE_VERSION = 2;

function readStagingManifest(stagingDir) {
  const file = path.join(stagingDir, O.PLAN_FILE);
  let wrap;
  try {
    wrap = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw activationError('ERR_ACTIVATION_STAGING_UNREADABLE', `staging 计划清单无法解析: ${e.message}`);
  }
  if (!wrap || typeof wrap !== 'object' || wrap.version !== DATA_FILE_VERSION
    || !wrap.data || typeof wrap.data !== 'object') {
    throw activationError('ERR_ACTIVATION_STAGING_UNREADABLE', 'staging 计划清单不是 {version:2,data} 包装');
  }
  return wrap.data;
}

/**
 * @param {object} input
 * @param {string} input.dataDir      在线数据目录（inline_with_validated_shadow）
 * @param {string} input.stagingDir   3-3B 离线 staging 目录（与 dataDir realpath 隔离）
 * @param {string} input.activationId 已持久化 prepared journal 的激活 UUID
 */
function buildBPayloadFromShadow(input) {
  if (!input || typeof input !== 'object') {
    throw activationError('ERR_ACTIVATION_INPUT_INVALID', '缺少 B 路由输入');
  }
  const { dataDir, stagingDir, activationId } = input;
  if (typeof dataDir !== 'string' || !dataDir) {
    throw activationError('ERR_ACTIVATION_INPUT_INVALID', '缺少 dataDir');
  }
  if (typeof stagingDir !== 'string' || !stagingDir) {
    throw activationError('ERR_ACTIVATION_INPUT_INVALID', '缺少 stagingDir');
  }
  if (typeof activationId !== 'string' || !UUID_RE.test(activationId)) {
    throw activationError('ERR_ACTIVATION_INPUT_INVALID', 'activationId 必须是合法 UUID');
  }

  // 1) staging 必须是 3-3B 完成态且归属本 activation
  const inspected = O.inspectStaging(stagingDir);
  if (!inspected.exists || !inspected.complete) {
    throw activationError('ERR_ACTIVATION_STAGING_NOT_READY',
      `B 类 staging 不可消费（${inspected.reason || 'missing'}），拒绝激活`);
  }
  if (inspected.activationId !== activationId) {
    throw activationError('ERR_ACTIVATION_IDENTITY_CONFLICT',
      `staging 归属 ${inspected.activationId}，与 activation_id=${activationId} 不一致，零修改拒绝`);
  }
  const binding = O.readStagingBinding(stagingDir);
  if (binding.malformed) {
    throw activationError('ERR_ACTIVATION_STAGING_UNREADABLE', 'staging 归属计划清单损坏，零修改拒绝');
  }
  if (binding.conflict || (binding.activationId && binding.activationId !== activationId)) {
    throw activationError('ERR_ACTIVATION_IDENTITY_CONFLICT', 'staging 最终/.prepare 归属冲突，零修改拒绝');
  }
  const manifest = readStagingManifest(stagingDir);
  if (manifest.kind !== 'd3a-3-3b-shadow-promotion-staging' || manifest.activation_id !== activationId) {
    throw activationError('ERR_ACTIVATION_STAGING_UNREADABLE', 'staging 计划清单 kind/activation_id 不符');
  }
  if (manifest.gate_ok !== true) {
    throw activationError('ERR_ACTIVATION_STAGING_NOT_READY', 'staging 计划清单 gate_ok 非 true，拒绝激活');
  }

  // 2) 冻结读取 + 重跑规划（planOfflineShadowDetailed 内含读取窗口 TOCTOU）
  const { inlineEvents, existing } = O.readFrozenShadow(dataDir);
  const { plan, sourceSnapshot: planSnapshot } = O.planOfflineShadowDetailed(dataDir, activationId);
  if (!plan.ok) {
    const codes = Array.from(new Set(plan.blocking.map((x) => x.reason_code))).join(',');
    throw activationError('ERR_ACTIVATION_PLAN_BLOCKED', 'B 类晋升规划存在阻断项，拒绝激活：' + codes);
  }
  if (!plan.gate || plan.gate.ok !== true) {
    throw activationError('ERR_ACTIVATION_PLAN_BLOCKED', 'B 类三计数物化闸门未通过，拒绝激活');
  }

  // 3) 当前六源快照必须与规划窗口快照一致（冻结后任何漂移都阻断）
  const currentSnapshot = captureRouteSnapshot(dataDir, 'b_shadow_promotion');
  const planSnake = {
    route: 'b_shadow_promotion',
    generation: planSnapshot.generation,
    next_event_seq: planSnapshot.nextEventSeq,
    hashes: planSnapshot.hashes,
  };
  const planSnapshotParsed = B.SourceSnapshotSchema.safeParse(planSnake);
  if (!planSnapshotParsed.success) {
    throw activationError('ERR_ACTIVATION_SNAPSHOT_INVALID',
      '规划快照未通过严格 Schema：' + (planSnapshotParsed.error.issues[0]?.message ?? ''));
  }
  if (B.canonicalJson(planSnapshotParsed.data) !== B.canonicalJson(currentSnapshot)) {
    throw activationError('ERR_ACTIVATION_SOURCE_MUTATED',
      '规划窗口后六源发生变化，拒绝激活（请在维护态冻结源后重试）');
  }

  // 4) 计划清单计数/处置必须与重跑规划一致（防止消费旧 staging）
  for (const k of ['expected_envelopes', 'expected_links', 'expected_content_bodies']) {
    if (manifest.counts[k] !== plan.counts[k]) {
      throw activationError('ERR_ACTIVATION_STAGING_DRIFT',
        `staging 计划清单计数 ${k}=${manifest.counts[k]} 与重跑规划 ${plan.counts[k]} 不一致`);
    }
  }
  const manifestItems = manifest.items || [];
  if (manifestItems.length !== plan.items.length) {
    throw activationError('ERR_ACTIVATION_STAGING_DRIFT', 'staging 计划清单 items 数量与重跑规划不一致');
  }
  for (let i = 0; i < plan.items.length; i++) {
    const a = manifestItems[i];
    const b = plan.items[i];
    if (!a || a.disposition !== b.disposition || a.legacy_index !== b.legacy_index
      || a.legacy_event_id !== b.legacy_event_id || a.target_seq !== b.target_seq
      || a.identity.event_id !== b.identity.event_id || a.identity.ledger_seq !== b.identity.ledger_seq) {
      throw activationError('ERR_ACTIVATION_STAGING_DRIFT',
        `staging 计划清单第 ${i} 项与重跑规划不一致，拒绝消费旧 staging`);
    }
  }

  // 5) 归一三层输入：intended 完整目标序 + carried stubs；身份零改动对账交给 kernel
  const triples = plan.intended;
  const stubs = existing.stubs || {};
  const bLive = {
    envelopes: existing.envelopes,
    links: existing.links,
    bodies: existing.bodies,
    stubs,
  };
  const dispositions = {};
  for (const it of plan.items) dispositions[it.triple.envelope.event_id] = it.disposition;

  // 6) 溯源：仅内联派生项（promoted/backfilled，legacy_index>=0）；carried_stub(-1) 排除。
  //    有内容体的事件 source_checksum=该内联事件整份 payload 的 canonical sha（与 A 口径一致），
  //    无正文事件为 null。
  const provenanceEntries = [];
  for (const it of plan.items) {
    if (it.legacy_index < 0) continue; // carried_stub
    const inlineEvt = inlineEvents[it.legacy_index];
    if (!inlineEvt || inlineEvt.id !== it.legacy_event_id) {
      throw activationError('ERR_ACTIVATION_PLAN_BLOCKED',
        `规划项 legacy_index=${it.legacy_index} 与内联账本事件对不上`);
    }
    provenanceEntries.push({
      legacy_event_id: it.legacy_event_id,
      target_event_id: it.identity.event_id,
      legacy_index: it.legacy_index,
      source_checksum: it.triple.body ? B.checksumOf(inlineEvt.payload) : null,
    });
  }

  const payload = B.buildActivationPayload({
    route: 'b_shadow_promotion',
    activation_id: activationId,
    source_snapshot: currentSnapshot,
    ledger_head: {
      generation: currentSnapshot.generation,
      next_event_seq: currentSnapshot.next_event_seq,
    },
    triples,
    stubs,
    counts: {
      expected_envelopes: plan.counts.expected_envelopes,
      expected_links: plan.counts.expected_links,
      expected_content_bodies: plan.counts.expected_content_bodies,
      quarantined: 0,
      blocking: 0,
    },
    provenance_entries: provenanceEntries,
    b_live: bLive,
    b_dispositions: dispositions,
  });

  return {
    payload,
    plan,
    existing,
    inlineEvents,
    manifest,
  };
}

module.exports = {
  buildBPayloadFromShadow,
};
