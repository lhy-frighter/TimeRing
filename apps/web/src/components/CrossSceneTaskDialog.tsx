import { useCallback, useEffect, useMemo, useState } from 'react';
import { createSynthesis } from '../lib/scene-synthesis';
import { getSceneInstance, listSceneInstances } from '../lib/scene-instances';
import {
  buildCrossScenePlan,
  saveCrossScenePlan,
  startCrossScenePlan,
  type CrossScenePlanSource,
} from '../lib/cross-scene-plan';
import { pumpQueue } from '../lib/agent-run-queue';
import { prepareSceneRun } from '../lib/scene-run';

interface PlanRow {
  instance_id: string;
  title: string;
  responsibility: string;
  materials: number;
  capabilities: number;
  revision: number;
  materialIds: string[];
  materialTitles: string[];
  capabilityIds: string[];
  modelIds: string[];
}

interface ReviewIssue {
  instance_id: string;
  title: string;
  kind: 'phase' | 'revision' | 'materials' | 'capabilities';
  message: string;
}

/**
 * A3 从一句回复发起跨场景任务。
 *
 * 只做「可编辑方案 + 执行前逐项复核 + 生成汇总」：
 * - 每个场景写清职责、会用到的资料/能力、成果接收方；
 * - 复核按实例的真实 revision 比对，过期/停用/授权变化必须重新确认；
 * - 生成的是 P8 汇总对象，后续逐场景运行、部分完成、按项重试与采纳仍在汇总页完成；
 * - 不在这一步偷偷外发，也不自动创建行动。
 */
export function CrossSceneTaskDialog({
  open,
  seedText,
  source,
  onClose,
  onCreated,
}: {
  open: boolean;
  seedText: string;
  source?: CrossScenePlanSource | null;
  onClose: () => void;
  onCreated: (synthesisId: string) => void;
}) {
  const [question, setQuestion] = useState(seedText);
  const [rows, setRows] = useState<PlanRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [issues, setIssues] = useState<ReviewIssue[]>([]);
  const [reviewedAt, setReviewedAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const instances = await listSceneInstances();
      const active = instances.filter((item) => item.phase === 'active');
      setRows((current) => {
        const kept = new Map(current.map((row) => [row.instance_id, row]));
        return active.map((item) => kept.get(item.instance_id) ?? {
          instance_id: item.instance_id,
          title: item.title,
          responsibility: item.goal_text ? `${item.title}：${item.goal_text}` : `${item.title}：给出这个场景视角下的判断与下一步。`,
          materials: item.material_authorizations.length,
          capabilities: item.capability_bindings.length,
          revision: item.revision,
          materialIds: item.material_authorizations.map((m) => m.document_id),
          materialTitles: item.material_authorizations.map((m) => m.document_id.slice(0, 8)),
          capabilityIds: item.capability_bindings.map((b) => b.capability_id),
          modelIds: item.model_authorizations.map((m) => `${m.model_id}@${m.version}`),
        });
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuestion(seedText);
    setIssues([]);
    setReviewedAt(null);
    setNotice('');
    void load();
  }, [open, seedText, load]);

  const selected = useMemo(() => rows.filter((row) => row.responsibility.trim().length > 0), [rows]);

  if (!open) return null;

  function toggle(row: PlanRow) {
    setRows((current) => current.map((item) => (item.instance_id === row.instance_id
      ? { ...item, responsibility: item.responsibility ? '' : `${item.title}：给出这个场景视角下的判断与下一步。` }
      : item)));
    setReviewedAt(null);
    setIssues([]);
  }

  async function review(): Promise<boolean> {
    const next: ReviewIssue[] = [];
    for (const row of selected) {
      try {
        const read = await getSceneInstance(row.instance_id);
        const fresh = read?.instance ?? null;
        if (!fresh || fresh.phase !== 'active') {
          next.push({ instance_id: row.instance_id, title: row.title, kind: 'phase', message: '这个场景已不在进行中（暂停或关闭），不能再参与。' });
          continue;
        }
        if (fresh.revision !== row.revision) {
          next.push({ instance_id: row.instance_id, title: row.title, kind: 'revision', message: '场景配置在你确认之后被改过，需要按新配置再看一遍。' });
        }
        if (fresh.material_authorizations.length < row.materials) {
          next.push({ instance_id: row.instance_id, title: row.title, kind: 'materials', message: `资料授权从 ${row.materials} 份减到 ${fresh.material_authorizations.length} 份，相关读取会被拒。` });
        }
        if (fresh.capability_bindings.length < row.capabilities) {
          next.push({ instance_id: row.instance_id, title: row.title, kind: 'capabilities', message: `可用能力从 ${row.capabilities} 项减到 ${fresh.capability_bindings.length} 项。` });
        }
        setRows((current) => current.map((item) => (item.instance_id === row.instance_id
          ? { ...item, materials: fresh.material_authorizations.length, capabilities: fresh.capability_bindings.length, revision: fresh.revision }
          : item)));
      } catch (e) {
        next.push({ instance_id: row.instance_id, title: row.title, kind: 'revision', message: '读不到这个场景的最新状态：' + (e instanceof Error ? e.message : String(e)) });
      }
    }
    setIssues(next);
    setReviewedAt(new Date().toISOString());
    return next.length === 0;
  }

  async function handleCreate() {
    if (!question.trim()) {
      setNotice('先写清楚这次要一起回答的问题。');
      return;
    }
    if (selected.length < 2) {
      setNotice('跨场景至少选两个场景，一个场景没有可比的第二方。');
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const clean = await review();
      if (!clean) {
        setNotice('复核发现了变化：确认上面的说明后再点一次「复核并生成方案」。');
        return;
      }
      const result = await createSynthesis({
        questionText: question.trim(),
        instanceIds: selected.map((row) => row.instance_id),
      });
      const synthesisId = result.synthesis.synthesis_id;
      // 确认这一刻就把「实际会送出去的范围」冻下来：谁被选成主要资料、读哪些资料、
      // 送多少条——派发时重算对不上就停下要求重新确认，绝不悄悄扩大。
      const scopes = new Map<string, { anchor_id: string; selection_commitment: string; projection_commitment: string; generation: number; delivered_ids: string[] }>();
      const unprepared: string[] = [];
      for (const row of selected) {
        try {
          const prep = await prepareSceneRun(row.instance_id);
          scopes.set(row.instance_id, {
            anchor_id: prep.anchor.id,
            selection_commitment: prep.selectionCommitment,
            projection_commitment: prep.projectionCommitment,
            generation: prep.generation,
            delivered_ids: prep.expectedDeliveredIds,
          });
        } catch (e) {
          // 现在还不能跑不等于不能建方案：这一项不写冻结范围，轮到它时
          // 队列会停下来请用户回场景重新确认，绝不悄悄换成默认范围。
          unprepared.push('「' + row.title + '」' + (e instanceof Error ? e.message : String(e)));
        }
      }
      // 用户编辑过的分工必须落盘：P8 汇总对象只存问题/视角/采纳，不存「让每个场景做什么」。
      const plan = buildCrossScenePlan({
        synthesisId,
        questionText: question.trim(),
        source: source ?? null,
        rows: selected.map((row) => ({
          instance_id: row.instance_id,
          instance_title: row.title,
          responsibility: row.responsibility,
          expected_output: 'deliberation_note',
          materials: row.materialIds,
          capability_ids: row.capabilityIds,
          model_ids: row.modelIds,
          instance_revision: row.revision,
          instance_phase: 'active',
          confirmed_scope: scopes.get(row.instance_id) ?? null,
        })),
      });
      if (!saveCrossScenePlan(plan)) {
        setNotice('方案已生成，但分工没能写进本机存储（可能是空间已满）——请重新发起这次任务。');
        return;
      }
      // 确认之后才真正开始：逐行进队列，由队列保证「一次只跑一件」。
      const started = await startCrossScenePlan(synthesisId);
      if (!started.ok) {
        setNotice(started.message ?? '分工已保存，但执行没能开始。');
      }
      void pumpQueue();
      onCreated(synthesisId);
    } catch (e) {
      setNotice('生成方案失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gp-modal-layer" role="dialog" aria-modal="true" aria-label="发起跨场景任务" data-testid="gp-cross-scene-dialog">
      <button type="button" className="gp-modal-backdrop" aria-label="关闭" onClick={onClose} tabIndex={-1} />
      <div className="gp-modal gp-cross-scene">
        <header className="gp-cross-scene-head">
          <h3>发起跨场景任务</h3>
          <button type="button" className="gp-btn-ghost" onClick={onClose} data-testid="gp-cross-scene-close">关闭</button>
        </header>
        <p className="gp-cross-scene-note">
          每个场景只看到自己有权读的资料；你写的分工在这里确认，确认后才会开始。确认后逐场景排队执行：一次只跑一件，
          跑完自动接下一行，结果回来会挂到同一次汇总上（可部分完成、按项重试）。过期或场景配置变了要重新确认。
        </p>

        <label className="gp-cross-scene-field">
          <span>要一起回答的问题</span>
          <textarea
            className="gp-input"
            rows={3}
            value={question}
            data-testid="gp-cross-scene-question"
            onChange={(event) => setQuestion(event.target.value)}
          />
        </label>

        {loading && <p>正在读取可用的场景…</p>}
        {error && <p role="alert">{error}</p>}
        {!loading && rows.length === 0 && (
          <p data-testid="gp-cross-scene-empty">还没有进行中的场景。先去「场景」建一个并进入，再回来发起跨场景任务。</p>
        )}

        <ul className="gp-cross-scene-list" data-testid="gp-cross-scene-scenes">
          {rows.map((row) => {
            const on = row.responsibility.trim().length > 0;
            return (
              <li key={row.instance_id} data-instance-id={row.instance_id} data-selected={on ? 'true' : 'false'}>
                <label className="gp-cross-scene-check">
                  <input type="checkbox" checked={on} onChange={() => toggle(row)} data-testid={`gp-cross-scene-pick-${row.instance_id}`} />
                  <strong>{row.title}</strong>
                  <span className="gp-cross-scene-meta">
                    资料 {row.materials} 份 · 能力 {row.capabilities} 项 · 接收方：回到该场景查看成果
                  </span>
                </label>
                {on && (
                  <input
                    className="gp-input"
                    value={row.responsibility}
                    data-testid={`gp-cross-scene-duty-${row.instance_id}`}
                    onChange={(event) => {
                      const value = event.target.value;
                      setRows((current) => current.map((item) => (item.instance_id === row.instance_id ? { ...item, responsibility: value } : item)));
                      setReviewedAt(null);
                    }}
                  />
                )}
              </li>
            );
          })}
        </ul>

        {issues.length > 0 && (
          <ul className="gp-cross-scene-issues" role="alert" data-testid="gp-cross-scene-issues">
            {issues.map((issue) => (
              <li key={issue.instance_id + issue.kind}>{issue.title}：{issue.message}</li>
            ))}
          </ul>
        )}

        {reviewedAt && issues.length === 0 && (
          <p className="gp-cross-scene-ok" data-testid="gp-cross-scene-reviewed">
            已按最新状态复核：{selected.length} 个场景都在进行中，资料与能力没有减少。
          </p>
        )}
        {notice && <p role="status" data-testid="gp-cross-scene-notice">{notice}</p>}

        <footer className="gp-cross-scene-actions">
          <span className="gp-cross-scene-count">已选 {selected.length} 个场景（2–4 个）</span>
          <button type="button" className="gp-btn-secondary" onClick={onClose} disabled={busy}>退出</button>
          <button type="button" className="gp-btn-primary" data-testid="gp-cross-scene-create" onClick={() => void handleCreate()} disabled={busy || selected.length < 2}>
            {busy ? '正在复核…' : reviewedAt && issues.length > 0 ? '复核并生成方案' : '复核并生成方案'}
          </button>
        </footer>
      </div>
    </div>
  );
}
