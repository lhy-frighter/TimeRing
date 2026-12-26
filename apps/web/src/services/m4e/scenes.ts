/**
 * M4E · 可点击静态场景原型的固定模拟数据。
 *
 * 边界（用户裁决 m00666）：
 * - 固定模拟数据，不联网、不装外部项目、不调用真实模型；
 * - 候选由 FakeAgentHarness 脚本生成，明确标注「模拟」；
 * - CandidateEnvelope 绑定 Context Package（selection_commitment 由与 kernel
 *   computeSelectionCommitment 相同的绑定式计算：version/purpose/anchor/generation/selected[id,type]）；
 * - 本文件在模块加载时用 kernel 的 ContextPackagePreviewSchema 校验全部场景包，坏数据直接抛错。
 */
import {
  canonicalJson,
  sha256Text,
  ContextPackagePreviewSchema,
  CONTEXT_PACKAGE_VERSION,
} from '@growth-partner/kernel';
import type { ContextPackagePreview } from '@growth-partner/kernel';

export interface M4eSceneCandidateSeed {
  candidate_type: string;
  title: string;
  summary: string;
  source_refs: { object_id: string; object_type: string }[];
  /** 用户点「接受」时走既有确认门的参数（M4E 只接 weekly_direction 门） */
  accept: {
    title: string;
    description: string;
    rationale: string;
  };
}

export interface M4eScene {
  id: string;
  name: string;
  tagline: string;
  purpose: ContextPackagePreview['purpose'];
  intro: string;
  contextPackage: ContextPackagePreview;
  script: M4eFakeScriptStep[];
  /** 与 script 中 candidate 步骤按出现顺序对齐 */
  candidates: M4eSceneCandidateSeed[];
  permissionNotes: string[];
  restartNote: string;
}

interface SceneDef {
  id: string;
  name: string;
  tagline: string;
  purpose: ContextPackagePreview['purpose'];
  intro: string;
  generation: number;
  anchorId: string;
  anchorTitle: string;
  selected: Array<{
    object_id: string;
    object_type: 'knowledge_unit' | 'knowledge_practice';
    reason: string;
    provenance_ids?: string[];
  }>;
  candidateSeeds: M4eSceneCandidateSeed[];
  /** 每个候选步骤后插入的权限演示（Fake deny-all 策略下只会被拒绝并留痕） */
  permissionDemos: Array<Record<string, unknown>>;
}

function buildScene(def: SceneDef): M4eScene {
  const selectedPairs = def.selected.map((s) => ({ object_id: s.object_id, object_type: s.object_type }));
  // 与 kernel computeSelectionCommitment 相同的绑定式（该函数未导出，此处按同一契约计算）
  const selection_commitment = sha256Text(
    canonicalJson({
      version: CONTEXT_PACKAGE_VERSION,
      purpose: def.purpose,
      anchor: { type: 'knowledge_unit', id: def.anchorId },
      generation: def.generation,
      selected: selectedPairs,
    }),
  );
  const contextPackage = ContextPackagePreviewSchema.parse({
    version: CONTEXT_PACKAGE_VERSION,
    purpose: def.purpose,
    anchor: { type: 'knowledge_unit', id: def.anchorId },
    generation: def.generation,
    selected_items: def.selected.map((s) => ({
      object_id: s.object_id,
      object_type: s.object_type,
      reason: s.reason,
      provenance_ids: s.provenance_ids ?? [],
    })),
    blocked_items: [],
    budget: { max_items: 12, selected_count: selectedPairs.length },
    selection_commitment,
  }) as ContextPackagePreview;

  const script: M4eFakeScriptStep[] = [];
  def.candidateSeeds.forEach((seed, i) => {
    script.push({
      type: 'candidate',
      candidate: {
        candidate_type: seed.candidate_type,
        title: seed.title,
        summary: seed.summary,
        source_refs: seed.source_refs,
        selection_commitment,
      },
    });
    if (i === 0) script.push({ type: 'checkpoint' });
    const demo = def.permissionDemos[i];
    if (demo) script.push({ type: 'permission', need: demo });
  });

  return {
    id: def.id,
    name: def.name,
    tagline: def.tagline,
    purpose: def.purpose,
    intro: def.intro,
    contextPackage,
    script,
    candidates: def.candidateSeeds,
    permissionNotes: [
      '任务执行 / 工具调用：project 级 —— 由 FakeAgentHarness 固定脚本模拟，不代表真实能力',
      '文件读写 / 网络 / 凭据：unsupported —— 场景中的权限请求一律被拒绝并留痕',
      '工具白名单：[]（空）—— 任何 tool_call 都会被网关按 ERR_AGENT_TOOL_NOT_ALLOWED 硬失败拦截',
      '本步后停止 / 检查点重试与续跑：native（Fake 实现）；resume/retry 在 M4E 不接入 UI',
      '取消（cancel）后脚本不再产出后续候选',
    ],
    restartNote:
      '会话、事件与候选仅存在于当前页面内存。应用冷重启后不会恢复任何 Fake 运行，也不会把它误认为真实 Agent 任务。',
  };
}

export const M4E_SCENES: M4eScene[] = [
  buildScene({
    id: 'learning',
    name: '学习场景',
    tagline: '间隔重复 × 费曼输出的固定模拟流',
    purpose: 'deliberation',
    intro:
      '模拟「围绕已确认知识做一次学习方向思辨」：Fake Agent 按固定脚本产出方向候选，全部材料来自下方 Context Package，权限请求会被拒绝。',
    generation: 7,
    anchorId: 'a0000000-0000-4000-8000-000000000001',
    anchorTitle: '间隔重复法',
    selected: [
      {
        object_id: 'a0000000-0000-4000-8000-000000000001',
        object_type: 'knowledge_unit',
        reason: '本次参考范围的锚点知识（模拟数据）',
      },
      {
        object_id: 'a0000000-0000-4000-8000-000000000002',
        object_type: 'knowledge_unit',
        reason: '与锚点直接相关的方法知识（模拟数据）',
      },
      {
        object_id: 'a0000000-0000-4000-8000-000000000003',
        object_type: 'knowledge_unit',
        reason: '同类可搭配的时间盒方法（模拟数据）',
      },
      {
        object_id: 'a0000000-0000-4000-8000-000000000004',
        object_type: 'knowledge_practice',
        reason: '该方法的近期实践证据（模拟数据）',
        provenance_ids: [
          'a0000000-0000-4000-8000-000000000003',
          'a0000000-0000-4000-8000-00000000000a',
          'a0000000-0000-4000-8000-00000000000b',
        ],
      },
    ],
    candidateSeeds: [
      {
        candidate_type: 'weekly_direction',
        title: '本周方向候选：用间隔重复重学三组核心概念（模拟）',
        summary: '以锚点方法为主线，把费曼技巧与番茄工作法编排进三次复习块；数据完全来自固定脚本。',
        source_refs: [
          { object_id: 'a0000000-0000-4000-8000-000000000001', object_type: 'knowledge_unit' },
          { object_id: 'a0000000-0000-4000-8000-000000000002', object_type: 'knowledge_unit' },
          { object_id: 'a0000000-0000-4000-8000-000000000003', object_type: 'knowledge_unit' },
        ],
        accept: {
          title: '本周方向：用间隔重复重学三组核心概念（M4E 模拟候选）',
          description: '来自 M4E 学习场景 FakeAgentHarness 的模拟方向候选。',
          rationale: 'M4E 静态原型：验证模拟候选能走通既有 Propose→Confirm 确认门。',
        },
      },
      {
        candidate_type: 'weekly_direction',
        title: '本周方向候选：费曼输出法整理概念卡（模拟）',
        summary: '把已确认概念用自己的话复述并记录反馈，作为第二优先方向。',
        source_refs: [
          { object_id: 'a0000000-0000-4000-8000-000000000001', object_type: 'knowledge_unit' },
          { object_id: 'a0000000-0000-4000-8000-000000000002', object_type: 'knowledge_unit' },
        ],
        accept: {
          title: '本周方向：费曼输出法整理概念卡（M4E 模拟候选）',
          description: '来自 M4E 学习场景 FakeAgentHarness 的模拟方向候选（第二条）。',
          rationale: 'M4E 静态原型：验证第二个模拟候选同样能走通既有确认门。',
        },
      },
    ],
    permissionDemos: [
      { type: 'network', reason: '同步外部日历以排学习块（将被拒绝）' },
      { type: 'fs_read', reason: '读取本地笔记文件（将被拒绝）' },
    ],
  }),
  buildScene({
    id: 'world',
    name: '世界探索场景',
    tagline: '城市热岛观察的固定模拟流',
    purpose: 'knowledge_review',
    intro:
      '模拟「围绕观察笔记做一次知识回顾」：Fake Agent 产出探索路线候选并尝试请求外部数据权限（被拒绝），全部事件来自固定脚本。',
    generation: 3,
    anchorId: 'b0000000-0000-4000-8000-000000000011',
    anchorTitle: '城市热岛观察笔记',
    selected: [
      {
        object_id: 'b0000000-0000-4000-8000-000000000011',
        object_type: 'knowledge_unit',
        reason: '本次回顾的锚点知识（模拟数据）',
      },
      {
        object_id: 'b0000000-0000-4000-8000-000000000012',
        object_type: 'knowledge_unit',
        reason: '支撑观察结论的方法知识（模拟数据）',
      },
      {
        object_id: 'b0000000-0000-4000-8000-000000000013',
        object_type: 'knowledge_practice',
        reason: '已完成的城市监测实践（模拟数据）',
        provenance_ids: [
          'b0000000-0000-4000-8000-000000000012',
          'b0000000-0000-4000-8000-00000000000a',
          'b0000000-0000-4000-8000-00000000000b',
        ],
      },
    ],
    candidateSeeds: [
      {
        candidate_type: 'weekly_direction',
        title: '世界探索候选：绘制街区热岛观察路线（模拟）',
        summary: '基于锚点笔记与绿地覆盖知识，规划一条三点对照的观察路线。',
        source_refs: [
          { object_id: 'b0000000-0000-4000-8000-000000000011', object_type: 'knowledge_unit' },
          { object_id: 'b0000000-0000-4000-8000-000000000012', object_type: 'knowledge_unit' },
        ],
        accept: {
          title: '本周方向：绘制街区热岛观察路线（M4E 模拟候选）',
          description: '来自 M4E 世界探索场景 FakeAgentHarness 的模拟方向候选。',
          rationale: 'M4E 静态原型：验证世界场景候选走通既有确认门。',
        },
      },
      {
        candidate_type: 'weekly_direction',
        title: '世界探索候选：整理三组绿地对照记录（模拟）',
        summary: '把已有监测实践的数据整理成对照组，供下周复盘。',
        source_refs: [
          { object_id: 'b0000000-0000-4000-8000-000000000011', object_type: 'knowledge_unit' },
          { object_id: 'b0000000-0000-4000-8000-000000000012', object_type: 'knowledge_unit' },
          { object_id: 'b0000000-0000-4000-8000-000000000013', object_type: 'knowledge_practice' },
        ],
        accept: {
          title: '本周方向：整理三组绿地对照记录（M4E 模拟候选）',
          description: '来自 M4E 世界探索场景 FakeAgentHarness 的模拟方向候选（第二条）。',
          rationale: 'M4E 静态原型：验证世界场景第二个候选走通既有确认门。',
        },
      },
    ],
    permissionDemos: [
      { type: 'network', reason: '拉取公开气温数据（将被拒绝）' },
      { type: 'fs_write', reason: '导出观察记录到本地（将被拒绝）' },
    ],
  }),
];
