/**
 * ProfileInsightsPanel — B 包「个人画像增强 + 能力管理」的只读总览。
 *
 * 个人画像：取活跃 model 对象按 dimension 归并，显示当前接受的认识与待验证/有反证数量，
 *          不新建第二条写入路径（修改仍走周复盘候选链）。
 * 能力管理：读能力目录与场景实例的绑定关系，说明「哪些能力在用、被哪些场景用」，
 *          只读；真正的授权/移除仍在场景页完成。
 */
import { useEffect, useMemo, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { listSceneCapabilities, listSceneInstances, type SceneCapabilityCatalogEntry } from '../lib/scene-instances';

type Rec = Record<string, unknown>;
const asStr = (v: unknown) => (typeof v === 'string' ? v : '');

const categoryNames: Record<string, string> = {
  retrieval: '资料检索', generation: '内容生成', transform: '内容处理',
  connect: '连接服务', analysis: '分析', render: '展示与导出', execute: '执行',
};

interface CapabilityRow extends SceneCapabilityCatalogEntry {
  boundScenes: number;
}

export interface ProfileInsightsPanelProps {
  /** 修订个人认识的入口：认识的版本更替仍走周复盘候选链。 */
  onOpenWeekly?: () => void;
  /** 场景授权入口：能力绑定与许可在场景页管理。 */
  onOpenScenes?: () => void;
}

export function ProfileInsightsPanel({ onOpenWeekly, onOpenScenes }: ProfileInsightsPanelProps = {}) {
  const { kernel, version } = useKernel();
  const models = kernel.queryContext({ type: 'model', status: 'active' }) as unknown as Rec[];
  const units = kernel.queryContext({ type: 'knowledge_unit', status: 'active' }) as unknown as Rec[];
  const practices = kernel.queryContext({ type: 'knowledge_practice', status: 'active' }) as unknown as Rec[];

  const [capabilities, setCapabilities] = useState<CapabilityRow[] | null>(null);
  const [capError, setCapError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([listSceneCapabilities(), listSceneInstances()])
      .then(([catalog, instances]) => {
        if (cancelled) return;
        const counts = new Map<string, number>();
        for (const instance of instances) {
          for (const binding of instance.capability_bindings ?? []) {
            const id = asStr((binding as unknown as Rec).capability_id);
            if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
          }
        }
        setCapabilities(catalog.map((entry) => ({ ...entry, boundScenes: counts.get(entry.capability_id) ?? 0 })));
        setCapError(null);
      })
      .catch((e) => {
        if (cancelled) return;
        setCapabilities([]);
        setCapError('能力目录暂时读不到：' + (e instanceof Error ? e.message : String(e)));
      });
    return () => { cancelled = true; };
  }, [version]);

  const portrait = useMemo(() => {
    const byDimension = new Map<string, { current: Rec[]; accepted: number; hypothesis: number; challenged: number }>();
    for (const model of models) {
      // 版本取代只留当前版本；被取代的旧版本不进画像，但历史仍在档案里
      if (asStr(model.model_status) === 'superseded') continue;
      const dimension = asStr(model.dimension) || '未分类';
      const bucket = byDimension.get(dimension) ?? { current: [], accepted: 0, hypothesis: 0, challenged: 0 };
      const status = asStr(model.model_status) || 'hypothesis';
      bucket.current.push(model);
      if (status === 'accepted') bucket.accepted += 1;
      else if (status === 'challenged') bucket.challenged += 1;
      else if (status === 'hypothesis') bucket.hypothesis += 1;
      byDimension.set(dimension, bucket);
    }
    return Array.from(byDimension.entries()).map(([dimension, bucket]) => {
      const latest = bucket.current.slice().sort((a, b) => Number(b.version ?? 0) - Number(a.version ?? 0))[0] ?? null;
      return {
        dimension,
        content: latest ? asStr(latest.content) : '',
        scope: latest ? asStr(latest.scope) : '',
        accepted: bucket.accepted,
        hypothesis: bucket.hypothesis,
        challenged: bucket.challenged,
        evidence: latest && Array.isArray(latest.supporting_evidence_ids) ? latest.supporting_evidence_ids.length : 0,
        counter: latest && Array.isArray(latest.counter_evidence_ids) ? latest.counter_evidence_ids.length : 0,
        version: latest ? Number(latest.version ?? 1) : 0,
      };
    }).sort((a, b) => a.dimension.localeCompare(b.dimension, 'zh-CN'));
  }, [models]);

  const capabilityGroups = useMemo(() => {
    const groups = new Map<string, CapabilityRow[]>();
    for (const entry of capabilities ?? []) {
      const key = entry.category || '其他';
      const list = groups.get(key) ?? [];
      list.push(entry);
      groups.set(key, list);
    }
    return Array.from(groups.entries());
  }, [capabilities]);

  return (
    <div data-testid="gp-profile-insights" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
      <section aria-labelledby="gp-portrait-title" data-testid="gp-profile-portrait">
        <h3 id="gp-portrait-title" style={{ margin: '0 0 6px', fontSize: 'var(--font-size-body)' }}>个人画像</h3>
        <p style={{ margin: '0 0 8px', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
          在周复盘里更新认识，旧版本仍可回看。
        </p>
        {onOpenWeekly && (
          <button type="button" className="gp-btn-secondary" data-testid="gp-profile-model-revise" onClick={onOpenWeekly}>
            打开周复盘
          </button>
        )}
        {portrait.length === 0 && (
          <p data-testid="gp-profile-portrait-empty" style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
            还没有个人认识。
          </p>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 8 }}>
          {portrait.map((item, index) => (
            <article key={item.dimension} data-testid={`gp-profile-model-dim-${index}`} style={{ padding: 10, border: 'var(--stroke-thin) solid var(--color-rule)', borderRadius: 'var(--radius-card)' }}>
              <p style={{ margin: 0, fontWeight: 600 }}>{item.dimension}</p>
              <p style={{ margin: '4px 0', fontSize: 'var(--font-size-aux)' }}>
                {item.content || `暂未确认（待验证 ${item.hypothesis} 条）`}
              </p>
              {item.scope && <p style={{ margin: 0, fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>适用范围：{item.scope}</p>}
              <p style={{ margin: '4px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }} data-testid={`gp-profile-model-evidence-${index}`}>
                第 {item.version || 1} 版 · 依据 {item.evidence} 条 · 反证 {item.counter} 条
              </p>
              <p style={{ margin: '2px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                已确认 {item.accepted} · 待验证 {item.hypothesis} · 有反证 {item.challenged}
              </p>
            </article>
          ))}
        </div>
      </section>

      <section aria-labelledby="gp-capability-title" data-testid="gp-profile-capabilities">
        <h3 id="gp-capability-title" style={{ margin: '0 0 6px', fontSize: 'var(--font-size-body)' }}>能力清单</h3>
        <p style={{ margin: '0 0 8px', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
          查看哪些场景正在使用这些工具。
        </p>
        {onOpenScenes && (
          <button type="button" className="gp-btn-secondary" data-testid="gp-profile-scene-auth" onClick={onOpenScenes}>
            打开场景授权
          </button>
        )}
        {capError && <p role="alert" style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-accent)' }}>{capError}</p>}
        {capabilities === null && <p style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>正在读能力目录…</p>}
        {capabilities !== null && capabilities.length === 0 && !capError && (
          <p data-testid="gp-profile-capabilities-empty" style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>还没有可用的工具。</p>
        )}
        {capabilityGroups.map(([category, rows]) => (
          <div key={category} style={{ marginBottom: 8 }}>
            <p style={{ margin: '0 0 4px', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>{categoryNames[category] ?? category}</p>
            <ul data-testid="gp-profile-capability-list" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {rows.map((row) => (
                <li key={row.capability_id} data-testid={`gp-cap-row-${row.capability_id}`} data-bound-scenes={row.boundScenes} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '6px 8px', border: 'var(--stroke-thin) solid var(--color-rule)', borderRadius: 8 }}>
                  <span>{row.name || row.capability_id}</span>
                  <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                    v{row.version} · {row.status === 'active' ? '已启用' : row.status === 'disabled' ? '已停用' : row.status} · {row.boundScenes > 0 ? `${row.boundScenes} 个场景在用` : '未绑定'}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>

      <section aria-labelledby="gp-knowledge-stats-title" data-testid="gp-profile-knowledge-stats">
        <h3 id="gp-knowledge-stats-title" style={{ margin: '0 0 6px', fontSize: 'var(--font-size-body)' }}>知识积累</h3>
        <p style={{ margin: 0, fontSize: 'var(--font-size-aux)' }}>
          {units.length} 条已确认知识 · {practices.length} 条实践记录
        </p>
      </section>
    </div>
  );
}
