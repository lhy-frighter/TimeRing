/**
 * 场景运行准备（跨场景队列与场景页共用同一套口径）。
 *
 * 为什么集中在这里：启动一次场景运行需要「实例授权 → 可用锚点 → 主进程预览 →
 * 四个 CAS 承诺 → 预览依据」整条链，任何一环换口径都会让「看到的范围」与
 * 「真正送达的范围」分叉。跨场景的逐场景执行必须和场景页点「开始做」走完全
 * 相同的校验，否则队列会在用户不知情的情况下送出没被授权的资料。
 *
 * 这里只做「准备 + 预览」，不启动运行：启动仍由调用方（队列或页面）完成，
 * 便于把「复核 → 确认 → 启动」的时序留在界面上。
 */
import type { ContextPackagePurpose } from '@growth-partner/kernel';
import { getKnowledgeContextPackagePreview, getKnowledgeWorkbenchSnapshot } from './data-command';
import { getSceneInstance, type SceneInstance, type SceneInstancePurpose } from './scene-instances';

export type SceneRunPurpose = ContextPackagePurpose;

export interface SceneRunUnitRow {
  id: string;
  title: string;
  sourceIds: string[];
}

export interface SceneRunPreparation {
  instance: SceneInstance;
  purpose: SceneRunPurpose;
  anchor: { type: 'knowledge_unit'; id: string };
  anchorTitle: string;
  selectedIds: string[];
  effectiveSelectedIds: string[];
  capabilityIds: string[];
  selectionCommitment: string;
  projectionCommitment: string;
  generation: number;
  expectedDeliveredIds: string[];
  previewId: string;
  previewExpiresAt: string | null;
  filteredOutCount: number;
  deliveredCount: number;
  preparedAt: string;
}

export class SceneRunPrepareError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SceneRunPrepareError';
    this.code = code;
  }
}

/** 用途 → AgentRunStart 可用的 context package 用途（world_exploration 等不走 Agent 运行）。 */
export function runnablePurpose(purpose: SceneInstancePurpose): SceneRunPurpose | null {
  // 与场景页保持同一口径：只有 knowledge_review 这一种用途走 Agent 运行。
  if (purpose === 'knowledge_review') return 'knowledge_review';
  return null;
}

function readString(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  return typeof value === 'string' ? value : '';
}

/** 知识单元行（只取锚点/范围需要的最小字段，不复制知识正文到运行准备结果里）。 */
export function sceneRunUnits(units: Record<string, unknown>[]): SceneRunUnitRow[] {
  return units
    .map((row) => {
      const id = readString(row, 'id');
      const rawSources = row.source_document_ids;
      const sourceIds = Array.isArray(rawSources)
        ? (rawSources as unknown[]).filter((x): x is string => typeof x === 'string')
        : [];
      const content = readString(row, 'content');
      return { id, title: content.slice(0, 40) || id.slice(0, 8), sourceIds };
    })
    .filter((u) => Boolean(u.id));
}

/** 实例授权资料派生的可用锚点：知识单元的来源资料命中实例已授权文档。 */
export function anchorCandidatesOf(instance: SceneInstance, units: SceneRunUnitRow[]): SceneRunUnitRow[] {
  const authorized = new Set(instance.material_authorizations.map((m) => m.document_id));
  return units.filter((u) => u.sourceIds.some((s) => authorized.has(s)));
}

/**
 * 准备一次场景运行：读实例 → 派生锚点 → 主进程预览 → 校验四类承诺与预览依据。
 * 失败一律抛 SceneRunPrepareError（稳定码），调用方不得在失败后启动运行。
 */
export async function prepareSceneRun(
  instanceId: string,
  options?: { anchorId?: string | null },
): Promise<SceneRunPreparation> {
  const { instance } = await getSceneInstance(instanceId);
  if (!instance) throw new SceneRunPrepareError('ERR_SCENE_INSTANCE_NOT_FOUND', '这个场景已经不存在了。');
  if (instance.phase !== 'active') {
    throw new SceneRunPrepareError('ERR_SCENE_PHASE_LOCKED', `这个场景当前是「${instance.phase}」，不能发起运行。`);
  }
  const purpose = runnablePurpose(instance.purpose);
  if (!purpose) {
    throw new SceneRunPrepareError('ERR_SCENE_PURPOSE_UNSUPPORTED', '这个场景的用途不走 Agent 运行。');
  }
  const snapshot = await getKnowledgeWorkbenchSnapshot();
  const units = sceneRunUnits(Array.isArray(snapshot.units) ? snapshot.units : []);
  const candidates = anchorCandidatesOf(instance, units);
  if (candidates.length === 0) {
    throw new SceneRunPrepareError('ERR_SCENE_ANCHOR_UNAVAILABLE', '这个场景授权资料下还没有已确认的知识单元。');
  }
  // 用户在页面上选了哪份作为主要资料，就送哪份。只有「没选」或「选的那份已经不在候选里」
  // 才退回第一份——绝不把用户的选择静默换成 candidates[0]。
  const wanted = typeof options?.anchorId === 'string' ? options.anchorId : null;
  const anchorUnit = (wanted && candidates.find((u) => u.id === wanted)) || candidates[0];
  const anchorId = anchorUnit.id;
  const selectedIds = candidates.map((u) => u.id);
  const capabilityIds = instance.capability_bindings.map((b) => b.capability_id).slice(0, 10);
  const preview = await getKnowledgeContextPackagePreview({
    purpose,
    anchor: { type: 'knowledge_unit', id: anchorId },
    selected_ids: selectedIds,
    scene_instance_id: instance.instance_id,
    capability_ids: capabilityIds,
  });
  const projection = preview.agent_projection;
  if (!projection) {
    throw new SceneRunPrepareError('ERR_AGENT_PROJECTION_UNAVAILABLE', '预览没有返回可核验的投影承诺，本次未调用模型。');
  }
  if (projection.blocked_count > 0) {
    throw new SceneRunPrepareError(
      'ERR_AGENT_PROJECTION_BLOCKED',
      `有 ${projection.blocked_count} 项资料被阻断（来源失效/超预算），本次未调用模型。`,
    );
  }
  const sceneScope = preview.scene_scope ?? null;
  const scenePreview = preview.scene_preview ?? null;
  if (!scenePreview) {
    throw new SceneRunPrepareError('ERR_SCENE_PREVIEW_REQUIRED', '主进程没有签发场景预览依据（这张预览不能授权启动）。');
  }
  const effectiveSelectedIds = sceneScope && sceneScope.effective_selected_ids.length > 0
    ? sceneScope.effective_selected_ids
    : selectedIds;
  return {
    instance,
    purpose,
    anchor: { type: 'knowledge_unit', id: anchorId },
    anchorTitle: anchorUnit.title,
    selectedIds,
    effectiveSelectedIds,
    capabilityIds,
    selectionCommitment: preview.context_package?.selection_commitment ?? '',
    projectionCommitment: projection.projection_commitment,
    generation: preview.generation,
    expectedDeliveredIds: Array.isArray(projection.requested_ids) ? projection.requested_ids : selectedIds,
    previewId: scenePreview.preview_id,
    previewExpiresAt: typeof scenePreview.expires_at === 'string' ? scenePreview.expires_at : null,
    filteredOutCount: sceneScope ? sceneScope.filtered_out.length : 0,
    deliveredCount: Array.isArray(projection.delivered_ids) ? projection.delivered_ids.length : 0,
    preparedAt: new Date().toISOString(),
  };
}

/** 预览是否仍然对得上（用于「顺延确认」判定：实例版本/锚点/承诺任何一项变化都要重确认）。 */
export function sameSceneRunPreparation(
  a: Pick<SceneRunPreparation, 'instance' | 'anchor' | 'selectionCommitment' | 'projectionCommitment' | 'generation'>,
  b: Pick<SceneRunPreparation, 'instance' | 'anchor' | 'selectionCommitment' | 'projectionCommitment' | 'generation'>,
): boolean {
  return a.instance.instance_id === b.instance.instance_id
    && a.instance.revision === b.instance.revision
    && a.anchor.id === b.anchor.id
    && a.selectionCommitment === b.selectionCommitment
    && a.projectionCommitment === b.projectionCommitment
    && a.generation === b.generation;
}