/**
 * 领域命令默认幂等指纹（D3a-2-hardening P0-6）。
 *
 * 问题背景：此前 commitDomain 的"查询时指纹"按 {objects,events} 原始入参计算，
 * "存储时指纹"按 receiptPayload（含 updatedObjects、已分配 seq 的事件）计算，
 * 同一命令未显式传 fingerprint 时，重放会被误判为 IDEMPOTENCY_CONFLICT。
 *
 * 冻结口径：三后端（memory/browser/file）的 lookup 与 idemStore 必须复用**同一个**
 * 纯函数结果。指纹只覆盖"会改变事务结果的内容"，排除：
 *   - baseGeneration（乐观并发基线，每次调用可能不同）
 *   - 运行时间、回执字段、分配到的 ledger_seq
 *   - 随机事件 UUID / ProposalRecord UUID（同一命令重放会重新生成，见下）
 * 事件侧采用与 appendEvent.projectedFingerprint 同源的三层投影：只认关联结构与
 * 内容体 payload，不认随机 event_id；候选记录只认可晋升内容，不认随机 record id
 * 与易变时间戳。
 */
import type { DomainCommitRequest } from './adapter';
import { checksumOf } from './receipt';
import { projectLegacyEvent } from '../schema/event-registry';
import type { ProposalRecord } from '../schema/proposal-record';

function stableSortById<T>(arr: T[] | undefined, idOf: (x: T) => string): T[] {
  return [...(arr ?? [])].sort((a, b) => {
  const ka = idOf(a);
  const kb = idOf(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

/** 单个事件的内容指纹：三层投影（关联 + 内容体），剔除随机 event_id 与易变擦除位 */
function eventFingerprint(evt: Parameters<typeof projectLegacyEvent>[0]): unknown {
  const triple = projectLegacyEvent(evt, { ledgerSeq: 0 });
  return {
    event_type: evt.event_type,
    object_id: evt.object_id,
    object_type: evt.object_type,
    link: triple.link
      ? { ...triple.link, event_id: null, redacted_at: null, link_status: null }
      : null,
    body: triple.body?.payload ?? null,
  };
}

/** 候选记录内容指纹：剔除随机 id 与易变时间戳，只认可晋升内容与裁决语义 */
function proposalFingerprint(rec: ProposalRecord): unknown {
  return {
    object_type: rec.object_type,
    proposed_object: rec.proposed_object,
    rationale: rec.rationale,
    impact: rec.impact,
    proposal_status: rec.proposal_status,
    triggered_by: rec.triggered_by ?? null,
    model_used: rec.model_used ?? null,
    review_after: rec.review_after ?? null,
    defer_reason: rec.defer_reason ?? null,
  };
}

/**
 * 计算领域命令的 canonical SHA-256 指纹。
 * 纯函数、无副作用、确定性：同内容入参永远得到同一指纹，与后端、运行时间无关。
 */
export function fingerprintDomainRequest(req: DomainCommitRequest): string {
  return checksumOf({
    upsert: stableSortById(req.upsertObjects, (o) => o.id),
    update: stableSortById(req.updateObjects, (o) => o.id),
    // 事件顺序在同一命令内是确定的，不做重排（顺序本身承载语义）
    events: (req.appendEvents ?? []).map(eventFingerprint),
    proposals: stableSortById(req.proposalRecords, (r) => r.id).map(proposalFingerprint),
  });
}
