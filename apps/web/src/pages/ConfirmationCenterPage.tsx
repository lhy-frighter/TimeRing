/**
 * ConfirmationCenterPage — 待确认中心（S2）
 *
 * 解决的问题：待确认的东西散在八个地方（底部药丸 / 此刻页 / 对话 / 机会候选 /
 * 工作台 / 场景 / 知识 / 课程大纲），用户要「一次看完所有等我点头的事」得走五个页面。
 *
 * 边界（设计文档 §5.3）：
 * - **只读聚合**。这里不产生新的持久化状态，只是一个读模型。
 * - 决策一律走**既有通道**：kernel 提案 → `GatePanel`；知识候选 → `ConfirmKnowledgeUnit`；
 *   课程大纲 → 既有的 `SyllabusCandidates` 面板。这里不新建任何决策协议。
 * - 「暂缓」语义原样透传：暂缓中的不出现，绝不催促。
 * - 高影响项拒绝必须填理由 —— 由 `validateGateDecision` 在 GatePanel 里把关。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Proposal } from '@growth-partner/kernel';
import { GatePanel } from '../components/ConfirmationGate';
import { useKernel } from '../lib/kernel-context';
import {
  confirmKnowledgeUnit,
  getKnowledgeWorkbenchSnapshot,
  rejectKnowledgeUnit,
  sceneStatus,
  type KnowledgeWorkbenchSnapshot,
} from '../lib/data-command';
import { listSceneRunSummaries } from '../lib/scene-instances';
import { TYPE_LABELS, confidenceLabel, timeAgo } from '../lib/format';
import type { PageKey } from '../components/Sidebar';

/* ── 卡片模型 ─────────────────────────────────────────── */

type Source = 'ai' | 'system' | 'file';

interface PendingItem {
  /** 全局唯一键（前缀区分来源，避免不同来源 id 撞车） */
  key: string;
  source: Source;
  /** 类型文案，如「行动」「知识」「文件安排」 */
  kindLabel: string;
  /** 一句话标题 */
  title: string;
  /** 一句话理由（可为空） */
  rationale: string;
  /** 置信度文字（四档，不显示百分比） */
  confidence: string | null;
  createdAt: string | null;
  impact: 'low' | 'medium' | 'high' | null;
  /** 暂缓到期重新回到视野 */
  dueDeferred: boolean;
  /** kernel 提案：点开走 GatePanel */
  proposal?: Proposal;
  /** 知识候选：原地确认/不采纳 */
  knowledgeProposalId?: string;
  /** 课程大纲候选：点开既有大纲面板 */
  syllabus?: boolean;
  /** 场景动作草稿：跳到场景实例 */
  sceneInstanceId?: string;
}

const SOURCE_LABEL: Record<Source, string> = {
  ai: 'AI 提案',
  system: '系统生成',
  file: '文件提取',
};

const SOURCE_ORDER: Source[] = ['ai', 'system', 'file'];

const KIND_LABEL: Record<string, string> = {
  fact: '事实',
  concept: '概念',
  method: '方法',
  viewpoint: '观点',
  question: '疑问',
  term: '术语',
};

/* ── 样式 ─────────────────────────────────────────────── */

const pageStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-section)',
  // 列表页不是阅读页：宽度按「一行能读完标题+来源+动作」定，居中，宽屏两侧留白。
  maxWidth: '720px',
  width: '100%',
  marginInline: 'auto',
};

/** 一次最多摆多少条；其余给一行「还有 N 项」，处理完自动补上。 */
const PAGE_SIZE = 40;

const introStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-sm)',
};

const titleStyle: React.CSSProperties = {
  margin: 0,
  fontFamily: 'var(--font-family-display)',
  fontSize: 'var(--font-size-page-title)',
  fontWeight: 500,
  lineHeight: 1.25,
  color: 'var(--color-ink)',
};

const bodyStyle: React.CSSProperties = {
  margin: 0,
  color: 'var(--color-text-muted)',
  fontSize: 'var(--font-size-body)',
  lineHeight: 1.8,
};

const chipStyle: React.CSSProperties = {
  minHeight: 32,
  padding: '4px 12px',
  border: '1px solid var(--color-divider)',
  borderRadius: 'var(--radius-pill)',
  background: 'transparent',
  color: 'var(--color-text-muted)',
  font: 'inherit',
  fontSize: 'var(--font-size-caption)',
  cursor: 'pointer',
};

const activeChipStyle: React.CSSProperties = {
  ...chipStyle,
  borderColor: 'var(--color-accent)',
  background: 'color-mix(in srgb, var(--color-accent) 8%, transparent)',
  color: 'var(--color-ink)',
};

const cardStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--space-xs)',
  padding: 'var(--space-md)',
  border: '1px solid var(--color-divider)',
  borderRadius: 'var(--radius-card)',
  background: 'var(--color-paper)',
};

const metaRowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--space-xs)',
  flexWrap: 'wrap',
  fontSize: 'var(--font-size-micro)',
  color: 'var(--color-text-muted)',
};

const itemTitleStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 'var(--font-size-body)',
  lineHeight: 1.6,
  color: 'var(--color-ink)',
};

const itemBodyStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 'var(--font-size-aux)',
  lineHeight: 1.6,
  color: 'var(--color-text-muted)',
};

/* ── 页面 ─────────────────────────────────────────────── */

export interface ConfirmationCenterPageProps {
  onNavigate: (page: PageKey) => void;
  /** 打开既有的课程大纲面板 */
  onOpenSyllabus: () => void;
  /** 跳到某个场景实例（草稿在那里确认） */
  onOpenScene: (instanceId: string) => void;
}

export function ConfirmationCenterPage({ onNavigate, onOpenSyllabus, onOpenScene }: ConfirmationCenterPageProps) {
  const { kernel, commit, version } = useKernel();

  const [snap, setSnap] = useState<KnowledgeWorkbenchSnapshot | null>(null);
  const [syllabusCount, setSyllabusCount] = useState(0);
  const [sceneItems, setSceneItems] = useState<PendingItem[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [gateProposal, setGateProposal] = useState<Proposal | null>(null);
  const [sourceFilter, setSourceFilter] = useState<Source | 'all'>('all');
  const [highOnly, setHighOnly] = useState(false);

  /* kernel 提案：pending + 暂缓到期（暂缓中的不出现，绝不催促） */
  const kernelItems = useMemo<PendingItem[]>(() => {
    const pending = [...kernel.getPendingProposals(), ...kernel.getDueDeferredProposals()];
    return pending.map((p) => {
      const proposed = p.proposed_object as Record<string, unknown>;
      const title = typeof proposed.title === 'string'
        ? proposed.title
        : typeof proposed.content === 'string'
          ? (proposed.content as string).slice(0, 90)
          : TYPE_LABELS[p.object_type] ?? p.object_type;
      const conf = confidenceLabel(proposed.confidence as number | undefined);
      return {
        key: `kernel:${p.id}`,
        source: p.model_used ? 'ai' : 'system',
        kindLabel: TYPE_LABELS[p.object_type] ?? p.object_type,
        title,
        rationale: p.rationale ?? '',
        confidence: conf || null,
        createdAt: p.created_at ?? null,
        impact: p.impact,
        dueDeferred: p.proposal_status === 'deferred',
        proposal: p,
      };
    });
    // version 参与依赖：提交后提案状态变了，列表要跟着变
  }, [kernel, version]);

  /* 知识候选（ProposalRecord，model_used 以 knowledge- 开头） */
  const knowledgeItems = useMemo<PendingItem[]>(() => {
    const proposals = snap?.proposals ?? [];
    return proposals
      .filter((p) => String(p.proposal_status) === 'pending')
      .map((p) => {
        const po = (p.proposed_object ?? {}) as Record<string, unknown>;
        const pid = String(p.id);
        return {
          key: `knowledge:${pid}`,
          source: 'ai' as Source,
          kindLabel: `知识 · ${KIND_LABEL[String(po.knowledge_kind)] ?? '要点'}`,
          title: String(po.content ?? '').slice(0, 120) || '(知识候选)',
          rationale: '从资料里挑出来的一条要点，确认后才会收进你的知识库。',
          confidence: null,
          createdAt: typeof p.created_at === 'string' ? p.created_at : null,
          impact: 'low' as const,
          dueDeferred: false,
          knowledgeProposalId: pid,
        };
      });
  }, [snap]);

  const refreshKnowledge = useCallback(async () => {
    try {
      const res = await getKnowledgeWorkbenchSnapshot();
      setSnap(res);
    } catch {
      /* 非文件模式或读取失败：知识候选区留空，不阻断其他来源 */
      setSnap(null);
    }
  }, []);

  const refreshSyllabus = useCallback(async () => {
    const w = window as unknown as {
      electronAPI?: { gpData?: { syllabusCandidates?: () => Promise<{ ok: boolean; candidates?: unknown[] }> } };
    };
    const fn = w.electronAPI?.gpData?.syllabusCandidates;
    if (typeof fn !== 'function') { setSyllabusCount(0); return; }
    try {
      const res = await fn();
      const list = Array.isArray(res?.candidates) ? res.candidates : [];
      setSyllabusCount(list.filter((c) => {
        const rec = c as { confirmed?: boolean; status?: string; sourceActive?: boolean };
        return !rec.confirmed && rec.sourceActive && rec.status === 'pending';
      }).length);
    } catch {
      setSyllabusCount(0);
    }
  }, []);

  const refreshScenes = useCallback(async () => {
    try {
      const summaries = await listSceneRunSummaries({ limit: 20 });
      const running = summaries.filter((s) => s.status === 'running').slice(0, 3);
      const collected: PendingItem[] = [];
      for (const run of running) {
        try {
          const view = await sceneStatus({ run_id: run.run_id });
          const draft = view.scene_draft;
          if (!draft || draft.confirmed) continue;
          collected.push({
            key: `scene:${draft.draft_id}`,
            source: 'system',
            kindLabel: '场景动作草稿',
            title: draft.action?.title || draft.citation_title || '(场景动作草稿)',
            rationale: '场景跑出了一条动作，确认后才会变成你的行动。',
            confidence: null,
            createdAt: draft.created_at ?? null,
            impact: 'medium',
            dueDeferred: false,
            sceneInstanceId: run.instance_id,
          });
        } catch {
          /* 单次读取失败不影响其他运行 */
        }
      }
      setSceneItems(collected);
    } catch {
      setSceneItems([]);
    }
  }, []);

  useEffect(() => {
    void refreshKnowledge();
    void refreshSyllabus();
    void refreshScenes();
  }, [refreshKnowledge, refreshSyllabus, refreshScenes, version]);

  const allItems = useMemo(() => {
    const list: PendingItem[] = [...kernelItems, ...knowledgeItems, ...sceneItems];
    if (syllabusCount > 0) {
      list.push({
        key: 'syllabus',
        source: 'file',
        kindLabel: '文件安排',
        title: `${syllabusCount} 条文件安排等你确认`,
        rationale: '逐条确认后加入行动，时间由你安排。',
        confidence: null,
        createdAt: null,
        impact: 'low',
        dueDeferred: false,
        syllabus: true,
      });
    }
    return list;
  }, [kernelItems, knowledgeItems, sceneItems, syllabusCount]);

  const visible = useMemo(() => {
    let list = allItems;
    if (sourceFilter !== 'all') list = list.filter((i) => i.source === sourceFilter);
    if (highOnly) list = list.filter((i) => i.impact === 'high');
    return list.slice().sort((a, b) => {
      // 高影响先来；同影响按时间新到旧
      const rank = (x: PendingItem) => (x.impact === 'high' ? 0 : x.impact === 'medium' ? 1 : 2);
      const d = rank(a) - rank(b);
      if (d !== 0) return d;
      return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
    });
  }, [allItems, sourceFilter, highOnly]);

  const sourceCounts = useMemo(() => {
    const counts: Record<Source, number> = { ai: 0, system: 0, file: 0 };
    for (const i of allItems) counts[i.source] += 1;
    return counts;
  }, [allItems]);

  async function handleKnowledge(pid: string, action: 'confirm' | 'reject') {
    setBusyKey(`knowledge:${pid}`);
    setError('');
    try {
      if (action === 'confirm') {
        await confirmKnowledgeUnit({ proposal_id: pid }, { idempotencyKey: `knowledge-confirm:${pid}` });
      } else {
        await rejectKnowledgeUnit(
          { proposal_id: pid, reason: '用户选择不采纳该知识候选' },
          { idempotencyKey: `knowledge-reject:${pid}` },
        );
      }
      await refreshKnowledge();
      commit();
    } catch (err) {
      const code = (err as { code?: string }).code;
      setError(code === 'ERR_NOT_MIGRATED'
        ? '你现在的记录还放在浏览器里，把档案存到本机之后就能确认这条候选。'
        : '这次没有成功，可以再试一次。');
    } finally {
      setBusyKey(null);
    }
  }

  const total = allItems.length;

  return (
    <div id="gp-confirmations" data-testid="gp-confirmation-center" className="gp-page-enter" style={pageStyle}>
      <header style={introStyle}>
        <h1 style={titleStyle}>待确认</h1>
        <p style={bodyStyle}>
          {total === 0
            ? '现在没有等你点头的事。'
            : `当前 ${visible.length} 项，共 ${total} 项。确认之前，它们都不会生效。`}
        </p>
      </header>

      {total > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-xs)' }} role="group" aria-label="筛选">
          <button type="button" style={sourceFilter === 'all' ? activeChipStyle : chipStyle} onClick={() => setSourceFilter('all')}>
            全部 {total}
          </button>
          {SOURCE_ORDER.map((s) => (sourceCounts[s] > 0 ? (
            <button
              key={s}
              type="button"
              style={sourceFilter === s ? activeChipStyle : chipStyle}
              onClick={() => setSourceFilter(s)}
            >
              {SOURCE_LABEL[s]} {sourceCounts[s]}
            </button>
          ) : null))}
          <button type="button" style={highOnly ? activeChipStyle : chipStyle} onClick={() => setHighOnly((v) => !v)}>
            只看高影响
          </button>
        </div>
      )}

      {error && (
        <p role="alert" style={{ ...bodyStyle, color: 'var(--color-accent)' }}>{error}</p>
      )}

      {visible.length === 0 ? (
        <section style={{ ...cardStyle, alignItems: 'flex-start' }}>
          {total > 0 && <p style={itemTitleStyle}>这个筛选下没有内容</p>}
          <p style={itemBodyStyle}>
            {total === 0
              ? '新建议会在这里等你确认。'
              : '试试其他筛选条件。'}
          </p>
          {total === 0 && (
            <div style={{ display: 'flex', gap: 'var(--space-xs)', flexWrap: 'wrap' }}>
              <button type="button" className="gp-btn-primary" onClick={() => onNavigate('now')}>回此刻</button>
              <button type="button" className="gp-btn-secondary" onClick={() => onNavigate('knowledge')}>去知识</button>
            </div>
          )}
        </section>
      ) : (
        <div
          className="gp-confirm-list-surface"
          style={{
            // 列表是「要读要判断」的内容：给它实底，别让背景沙粒从卡片缝隙里透出来。
            background: 'var(--reading-surface)',
            border: '1px solid var(--color-divider)',
            borderRadius: 'var(--radius-card)',
            padding: 'var(--spacing-md)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-sm)',
          }}
        >
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 'var(--space-sm)' }}>
          {visible.slice(0, PAGE_SIZE).map((item) => (
            <li key={item.key}>
              <article style={cardStyle} data-confirmation-key={item.key}>
                <div style={metaRowStyle}>
                  <span style={{
                    padding: '1px 8px',
                    borderRadius: 'var(--radius-tag)',
                    border: '1px solid var(--color-divider)',
                    color: item.impact === 'high' ? 'var(--color-accent)' : 'var(--color-text-muted)',
                    borderColor: item.impact === 'high' ? 'var(--color-accent)' : 'var(--color-divider)',
                  }}>
                    {item.kindLabel}
                  </span>
                  <span>{SOURCE_LABEL[item.source]}</span>
                  {item.dueDeferred && <span>· 暂缓到期</span>}
                  {item.impact === 'high' && <span>· 高影响</span>}
                  {item.confidence && <span>· {item.confidence}</span>}
                  {item.createdAt && <span>· {timeAgo(item.createdAt)}</span>}
                </div>

                <p style={itemTitleStyle}>{item.title}</p>
                {item.rationale && <p style={itemBodyStyle}>{item.rationale}</p>}

                <div style={{ display: 'flex', gap: 'var(--space-xs)', flexWrap: 'wrap', marginTop: 4 }}>
                  {item.proposal && (
                    <button
                      type="button"
                      className="gp-btn-secondary"
                      onClick={() => setGateProposal(item.proposal ?? null)}
                      style={{ minHeight: 36 }}
                    >
                      看看
                    </button>
                  )}
                  {item.knowledgeProposalId && (
                    <>
                      <button
                        type="button"
                        className="gp-btn-primary"
                        disabled={busyKey === item.key}
                        onClick={() => { void handleKnowledge(item.knowledgeProposalId!, 'confirm'); }}
                        style={{ minHeight: 36 }}
                      >
                        收进知识库
                      </button>
                      <button
                        type="button"
                        className="gp-btn-ghost"
                        disabled={busyKey === item.key}
                        onClick={() => { void handleKnowledge(item.knowledgeProposalId!, 'reject'); }}
                        style={{ minHeight: 36 }}
                      >
                        不采纳
                      </button>
                    </>
                  )}
                  {item.syllabus && (
                    <button type="button" className="gp-btn-secondary" onClick={onOpenSyllabus} style={{ minHeight: 36 }}>
                      打开安排表
                    </button>
                  )}
                  {item.sceneInstanceId && (
                    <button
                      type="button"
                      className="gp-btn-secondary"
                      onClick={() => onOpenScene(item.sceneInstanceId!)}
                      style={{ minHeight: 36 }}
                    >
                      去场景确认
                    </button>
                  )}
                </div>
              </article>
            </li>
          ))}
        </ul>
        </div>
      )}

      {visible.length > PAGE_SIZE && (
        <p data-testid="gp-confirm-more" style={{ ...bodyStyle, color: 'var(--color-text-muted)' }}>
          还有 {visible.length - PAGE_SIZE} 项，处理完自动显示。
        </p>
      )}

      {gateProposal && (
        <GatePanel
          proposal={gateProposal}
          onClose={() => setGateProposal(null)}
          onDecide={() => { commit(); setGateProposal(null); }}
        />
      )}
    </div>
  );
}
