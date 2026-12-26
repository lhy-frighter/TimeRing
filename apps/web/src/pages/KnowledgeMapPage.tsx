/**
 * KnowledgeMapPage — T5 知识可视化（B 包）。
 *
 * 只读：读权威知识库快照 → 画节点与真实关系。
 * 关系只来自档案里已有的字段（来源、同组、同源、问题引用、实践、复盘、个人认识依据），
 * 不做力导向动画、不按词面相似度猜关系；筛选与搜索只改变「看见哪些」。
 * 擦除后的对象不进图，详情也不留旧正文。
 */
import { useEffect, useMemo, useState } from 'react';
import {
  getKnowledgeWorkbenchSnapshot,
  DataCommandError,
  type KnowledgeWorkbenchSnapshot,
} from '../lib/data-command';
import {
  buildKnowledgeGraph,
  excerptWindow,
  layoutKnowledgeGraph,
  KNOWLEDGE_KIND_LABEL,
  KNOWLEDGE_LAYER_LABEL,
  KNOWLEDGE_RELATION_LABEL,
  KNOWLEDGE_STATUS_LABEL,
  type KnowledgeGraphNode,
  type KnowledgeLayer,
} from '../lib/knowledge-graph';
import { useKernel } from '../lib/kernel-context';
import { isStorageGate, storageGateCopy, STORAGE_GATE_TECH } from '../lib/storage-gate-copy';

const VIEW_WIDTH = 760;
const VIEW_HEIGHT = 520;

const LAYER_ORDER: KnowledgeLayer[] = ['knowledge', 'document', 'question', 'practice', 'reflection', 'understanding', 'action'];

function layerOfKind(kind: string): KnowledgeLayer {
  return kind === 'document' ? 'document' : 'knowledge';
}

export function KnowledgeMapPage({ onOpenArchive }: { onOpenArchive?: () => void }) {
  const { version } = useKernel();
  const [snap, setSnap] = useState<KnowledgeWorkbenchSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [kind, setKind] = useState<string>('all');
  const [layer, setLayer] = useState<'all' | KnowledgeLayer>('all');
  const [topic, setTopic] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<'graph' | 'list'>('graph');
  const [timeline, setTimeline] = useState(false);
  const [openedSource, setOpenedSource] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getKnowledgeWorkbenchSnapshot()
      .then((res) => {
        if (cancelled) return;
        setSnap(res);
        setError(null);
      })
      .catch((e) => {
        if (cancelled) return;
        const code = e instanceof DataCommandError ? e.code : 'ERR_UNKNOWN';
        setErrorCode(code);
        // 存储模式门是「还没存到本机」，不是「读取坏了」：换成一句人话 + 一个下一步。
        setError(isStorageGate(code) ? null : `读取知识地图失败。（${code}）`);
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [version]);

  const graph = useMemo(() => buildKnowledgeGraph({
    units: snap?.units ?? [],
    collections: snap?.collections ?? [],
    documents: snap?.documents ?? [],
    practices: snap?.practices ?? [],
    questions: snap?.questions ?? [],
    actions: snap?.actions ?? [],
    reflections: snap?.reflections ?? [],
    models: snap?.models ?? [],
  }), [snap]);

  const documentContent = useMemo(() => {
    const map = new Map<string, string>();
    for (const document of snap?.documents ?? []) {
      const id = typeof document.id === 'string' ? document.id : '';
      if (!id) continue;
      map.set(id, typeof document.content === 'string' ? document.content : '');
    }
    return map;
  }, [snap]);

  const visibleNodes = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return graph.nodes.filter((node) => {
      if (layer !== 'all' && node.layer !== layer) return false;
      if (kind !== 'all' && layerOfKind(node.kind) === 'knowledge' && node.kind !== kind) return false;
      if (kind !== 'all' && node.layer === 'knowledge' && node.kind !== kind) return false;
      if (topic !== 'all' && !node.collectionIds.includes(topic)) return false;
      if (q && !node.label.toLocaleLowerCase().includes(q) && !node.excerpt.toLocaleLowerCase().includes(q)) return false;
      return true;
    });
  }, [graph.nodes, layer, kind, topic, query]);

  const visibleIds = useMemo(() => new Set(visibleNodes.map((node) => node.id)), [visibleNodes]);
  const visibleEdges = useMemo(
    () => graph.edges.filter((edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target)),
    [graph.edges, visibleIds],
  );
  const placed = useMemo(() => layoutKnowledgeGraph(visibleNodes, VIEW_WIDTH, VIEW_HEIGHT), [visibleNodes]);
  const placedById = useMemo(() => new Map(placed.map((node) => [node.id, node])), [placed]);
  const selected = selectedId ? graph.nodes.find((node) => node.id === selectedId) ?? null : null;
  const selectedCollections = selected
    ? graph.collections.filter((collection) => selected.collectionIds.includes(collection.id))
    : [];
  const neighbours = useMemo(() => {
    if (!selected) return [];
    const out: Array<{ node: KnowledgeGraphNode; relationLabel: string }> = [];
    for (const edge of graph.edges) {
      const otherId = edge.source === selected.id ? edge.target : edge.target === selected.id ? edge.source : '';
      if (!otherId) continue;
      const other = graph.nodes.find((node) => node.id === otherId);
      if (!other) continue;
      const fromSelected = edge.source === selected.id;
      out.push({
        node: other,
        relationLabel: `${fromSelected ? '→' : '←'} ${KNOWLEDGE_RELATION_LABEL[edge.relation]}`,
      });
    }
    const seenIds = new Set<string>();
    return out.filter((entry) => {
      if (seenIds.has(entry.node.id + entry.relationLabel)) return false;
      seenIds.add(entry.node.id + entry.relationLabel);
      return true;
    }).slice(0, 12);
  }, [graph.edges, graph.nodes, selected]);

  const visibleTimeline = useMemo(
    () => graph.timeline.filter((entry) => visibleIds.has(entry.id)),
    [graph.timeline, visibleIds],
  );

  const knowledgeNodeCount = graph.nodes.filter((node) => node.layer === 'knowledge').length;

  return (
    <div className="gp-page" data-page="knowledge-map">
      <section className="gp-card" data-testid="gp-knowledge-map" aria-label="知识地图">
        <header style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--spacing-md)', flexWrap: 'wrap', alignItems: 'baseline' }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 'var(--font-size-title)' }}>知识地图</h1>
            <p style={{ margin: '4px 0 0', color: 'var(--color-text-muted)', fontSize: 'var(--font-size-aux)' }}>
              只显示已记录的关联。选中一项，查看它们为何相连。
            </p>
          </div>
          <p data-testid="gp-km-stats" style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
            图中有 {graph.nodes.length} 项内容，{graph.edges.length} 条关联
          </p>
        </header>

        <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap', marginTop: 'var(--spacing-md)' }}>
          <input
            type="search"
            data-testid="gp-km-search"
            placeholder="按知识内容搜…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            style={{ minWidth: 200, flex: '1 1 220px' }}
          />
          <div role="tablist" aria-label="按节点类型筛选" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              role="tab"
              aria-selected={layer === 'all'}
              data-testid="gp-km-layer-all"
              className={layer === 'all' ? 'gp-btn-secondary is-active' : 'gp-btn-secondary'}
              onClick={() => setLayer('all')}
            >
              全部 {graph.nodes.length}
            </button>
            {LAYER_ORDER.filter((entry) => graph.layers.some((row) => row.layer === entry)).map((entry) => {
              const count = graph.layers.find((row) => row.layer === entry)?.count ?? 0;
              return (
                <button
                  key={entry}
                  type="button"
                  role="tab"
                  aria-selected={layer === entry}
                  data-testid={`gp-km-layer-${entry}`}
                  className={layer === entry ? 'gp-btn-secondary is-active' : 'gp-btn-secondary'}
                  onClick={() => setLayer(entry)}
                >
                  {KNOWLEDGE_LAYER_LABEL[entry]} {count}
                </button>
              );
            })}
          </div>
          <span
            data-testid="gp-km-type-counts"
            style={{ alignSelf: 'center', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}
          >
            知识要点 {knowledgeNodeCount} · 个人认识 {graph.nodes.filter((node) => node.layer === 'understanding').length} · 分组 {graph.collections.length}
          </span>
        </div>

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'var(--spacing-sm)', alignItems: 'center' }}>
          <div role="tablist" aria-label="按知识类型筛选" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              role="tab"
              aria-selected={kind === 'all'}
              data-testid="gp-km-filter-all"
              className={kind === 'all' ? 'gp-btn-secondary is-active' : 'gp-btn-secondary'}
              onClick={() => setKind('all')}
            >
              全部 {knowledgeNodeCount}
            </button>
            {graph.kinds.map((entry) => (
              <button
                key={entry.kind}
                type="button"
                role="tab"
                aria-selected={kind === entry.kind}
                data-testid={`gp-km-filter-${entry.kind}`}
                className={kind === entry.kind ? 'gp-btn-secondary is-active' : 'gp-btn-secondary'}
                onClick={() => setKind(entry.kind)}
              >
                {KNOWLEDGE_KIND_LABEL[entry.kind] ?? entry.kind} {entry.count}
              </button>
            ))}
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--font-size-aux)', whiteSpace: 'nowrap', flexShrink: 0 }}>
            主题
            <select
              className="gp-input"
              data-testid="gp-km-topic"
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
              style={{ minWidth: 140 }}
            >
              <option value="all">全部主题（{graph.collections.length}）</option>
              {graph.collections.map((collection) => (
                <option key={collection.id} value={collection.id}>
                  {collection.title}（{collection.memberCount}）
                </option>
              ))}
            </select>
          </label>
          <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
            <button
              type="button"
              data-testid="gp-km-view-graph"
              className={view === 'graph' ? 'gp-btn-secondary is-active' : 'gp-btn-ghost'}
              onClick={() => setView('graph')}
            >
              关系图
            </button>
            <button
              type="button"
              data-testid="gp-km-view-list"
              className={view === 'list' ? 'gp-btn-secondary is-active' : 'gp-btn-ghost'}
              onClick={() => setView('list')}
            >
              等价列表
            </button>
            <button
              type="button"
              data-testid="gp-km-timeline-toggle"
              className={timeline ? 'gp-btn-secondary is-active' : 'gp-btn-ghost'}
              onClick={() => setTimeline((value) => !value)}
            >
              按时间看演变
            </button>
          </div>
        </div>

        {error && (
          <p role="alert" data-testid="gp-km-error" style={{ color: 'var(--color-accent)' }}>{error}</p>
        )}
        {!loading && isStorageGate(errorCode) && (
          <section
            data-testid="gp-km-needs-archive"
            aria-label={storageGateCopy('知识地图').title}
            style={{
              marginTop: 'var(--spacing-md)',
              padding: 'var(--spacing-md)',
              border: 'var(--stroke-thin) dashed var(--color-accent)',
              borderRadius: 'var(--radius-card)',
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--spacing-sm)',
              alignItems: 'flex-start',
            }}
          >
            <h2 style={{ margin: 0, fontSize: 'var(--font-size-section-title)' }}>{storageGateCopy('知识地图').title}</h2>
            <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: 'var(--font-size-body)', lineHeight: 1.7 }}>
              {storageGateCopy('知识地图').body}
            </p>
            {onOpenArchive && (
              <button type="button" className="gp-btn-primary" data-testid="gp-km-open-archive" onClick={onOpenArchive}>
                {storageGateCopy('知识地图').action}
              </button>
            )}
            <details>
              <summary style={{ cursor: 'pointer', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>技术细节</summary>
              <p style={{ margin: '4px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>{STORAGE_GATE_TECH}</p>
            </details>
          </section>
        )}
        {loading && <p style={{ color: 'var(--color-text-muted)' }}>正在读知识库…</p>}
        {!loading && !error && !isStorageGate(errorCode) && graph.nodes.length === 0 && (
          <p data-testid="gp-km-empty" style={{ color: 'var(--color-text-muted)' }}>
            知识库还是空的。先在知识工作台确认第一条知识，这里就会长出第一个节点。
          </p>
        )}
        {!loading && graph.nodes.length > 0 && visibleNodes.length === 0 && (
          <p data-testid="gp-km-empty-filter" style={{ color: 'var(--color-text-muted)' }}>
            当前筛选下没有节点。换个类型、主题或清空搜索看看。
          </p>
        )}

        {timeline && visibleTimeline.length > 0 && (
          <ol data-testid="gp-km-timeline" style={{ margin: 'var(--spacing-md) 0 0', paddingLeft: 18, fontSize: 'var(--font-size-aux)' }}>
            {visibleTimeline.map((entry) => (
              <li key={entry.id} data-testid={`gp-km-timeline-item-${entry.id}`} data-layer={entry.layer}>
                <button
                  type="button"
                  className="gp-btn-ghost"
                  style={{ padding: 0, textAlign: 'left' }}
                  onClick={() => setSelectedId(entry.id)}
                >
                  {new Date(entry.at).toLocaleDateString('zh-CN')} · {KNOWLEDGE_LAYER_LABEL[entry.layer]} · {entry.label}
                </button>
              </li>
            ))}
          </ol>
        )}

        {visibleNodes.length > 0 && view === 'list' && (
          <table data-testid="gp-km-list" style={{ width: '100%', marginTop: 'var(--spacing-md)', fontSize: 'var(--font-size-aux)', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th style={{ textAlign: 'left' }}>节点</th>
                <th style={{ textAlign: 'left' }}>层</th>
                <th style={{ textAlign: 'left' }}>状态</th>
                <th style={{ textAlign: 'left' }}>关系</th>
                <th style={{ textAlign: 'left' }}>时间</th>
              </tr>
            </thead>
            <tbody>
              {visibleNodes.map((node) => (
                <tr key={node.id} data-testid={`gp-km-list-row-${node.id}`} onClick={() => setSelectedId(node.id)} style={{ cursor: 'pointer' }}>
                  <td>{node.label}</td>
                  <td>{KNOWLEDGE_LAYER_LABEL[node.layer]}</td>
                  <td>{KNOWLEDGE_STATUS_LABEL[node.status] ?? node.status}</td>
                  <td>{graph.edges.filter((edge) => edge.source === node.id || edge.target === node.id).length}</td>
                  <td>{node.at ? new Date(node.at).toLocaleDateString('zh-CN') : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {visibleNodes.length > 0 && view === 'graph' && (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 300px', gap: 'var(--spacing-md)', marginTop: 'var(--spacing-md)' }} className="gp-km-layout">
            <svg
              viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
              role="img"
              aria-label={`知识关系图，${visibleNodes.length} 个节点，${visibleEdges.length} 条关系`}
              data-testid="gp-km-canvas"
              style={{ width: '100%', height: 'auto', background: 'var(--color-surface-alt, #f7f6f3)', borderRadius: 12 }}
            >
              <g data-testid="gp-km-edges">
                {visibleEdges.map((edge) => {
                  const from = placedById.get(edge.source);
                  const to = placedById.get(edge.target);
                  if (!from || !to) return null;
                  const dashed = edge.relation === 'shared_source' || edge.relation === 'understanding_evidence' || edge.relation === 'question_ref';
                  return (
                    <line
                      key={edge.id}
                      className={`gp-km-edge is-${edge.relation}`}
                      x1={from.x}
                      y1={from.y}
                      x2={to.x}
                      y2={to.y}
                      stroke={edge.relation === 'collection' ? '#b08a5a' : edge.relation === 'practice_evidence' ? '#6f8f6a' : '#9aa7b4'}
                      strokeWidth={edge.relation === 'collection' ? 1.6 : 1}
                      strokeDasharray={dashed ? '4 4' : undefined}
                      opacity={0.55}
                    >
                      <title>{`${KNOWLEDGE_RELATION_LABEL[edge.relation]} · ${edge.label}`}</title>
                    </line>
                  );
                })}
              </g>
              <g>
                {placed.map((node) => (
                  <g
                    key={node.id}
                    data-testid={`gp-km-node-${node.id}`}
                    data-kind={node.kind}
                    data-layer={node.layer}
                    transform={`translate(${node.x} ${node.y})`}
                    onClick={() => setSelectedId(node.id)}
                    style={{ cursor: 'pointer' }}
                  >
                    <circle
                      r={selectedId === node.id ? 11 : node.layer === 'knowledge' ? 8 : 6}
                      fill={node.layer === 'knowledge' ? (node.status === 'confirmed' ? '#8a6b3f' : '#c9c1b6') : '#8fa2b6'}
                      stroke={selectedId === node.id ? '#2f2a24' : 'transparent'}
                      strokeWidth={2}
                    />
                    <text x={12} y={4} fontSize={11} fill="#4b453d">{node.label}</text>
                    <title>{`${KNOWLEDGE_LAYER_LABEL[node.layer]} · ${KNOWLEDGE_STATUS_LABEL[node.status] ?? node.status}`}</title>
                  </g>
                ))}
              </g>
            </svg>

            <aside data-testid="gp-km-detail" aria-live="polite" style={{ fontSize: 'var(--font-size-aux)' }}>
              {!selected && (
                <p style={{ color: 'var(--color-text-muted)' }}>点一个节点，看它是什么、从哪来、连着谁。</p>
              )}
              {selected && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <h2 style={{ margin: 0, fontSize: 'var(--font-size-body)' }}>{selected.label}</h2>
                  <p style={{ margin: 0, color: 'var(--color-text-muted)' }}>
                    {KNOWLEDGE_LAYER_LABEL[selected.layer]}
                    {selected.layer === 'knowledge' ? `（${KNOWLEDGE_KIND_LABEL[selected.kind] ?? selected.kind}）` : ''}
                    {' · '}
                    {KNOWLEDGE_STATUS_LABEL[selected.status] ?? selected.status}
                    {selected.layer === 'knowledge' || selected.layer === 'understanding' ? ` · 第 ${selected.version} 版` : ''}
                    {selected.at ? ` · ${new Date(selected.at).toLocaleDateString('zh-CN')}` : ''}
                  </p>
                  {selected.excerpt && (
                    <p style={{ margin: 0, whiteSpace: 'pre-wrap' }} data-testid="gp-km-detail-excerpt">
                      {selected.excerpt.length > 220 ? selected.excerpt.slice(0, 220) + '…' : selected.excerpt}
                    </p>
                  )}
                  {selected.layer === 'knowledge' && (
                    <>
                      <p style={{ margin: 0 }}>来源资料：{selected.documentIds.length} 份 · 实践记录：{selected.practiceCount} 条</p>
                      <p style={{ margin: 0 }}>
                        所属分组：{selectedCollections.length === 0 ? '还没有分组' : selectedCollections.map((collection) => collection.title).join('、')}
                      </p>
                    </>
                  )}
                  {selected.sources.length > 0 && (
                    <div data-testid="gp-km-sources">
                      {selected.sources.map((source, index) => {
                        const key = `${selected.id}:${index}`;
                        const open = openedSource === key;
                        const original = documentContent.get(source.documentId) ?? '';
                        const window = excerptWindow(original, source, open ? 2000 : 400);
                        return (
                          <div key={key} data-testid={`gp-km-source-${index}`} style={{ marginTop: 6 }}>
                            <p style={{ margin: 0 }}>出处：{source.title}{source.lineNumber ? `（第 ${source.lineNumber} 行）` : ''}</p>
                            {source.excerpt && (
                              <p style={{ margin: 0, color: 'var(--color-text-muted)' }}>摘录：{source.excerpt}</p>
                            )}
                            {window && (
                              <p style={{ margin: 0, whiteSpace: 'pre-wrap', background: 'var(--color-surface-alt, #f7f6f3)', padding: 6, borderRadius: 8 }} data-testid={`gp-km-source-text-${index}`}>
                                {window}
                              </p>
                            )}
                            {original.length > window.length && (
                              <button
                                type="button"
                                className="gp-btn-ghost"
                                data-testid={`gp-km-source-open-${index}`}
                                onClick={() => setOpenedSource(open ? null : key)}
                              >
                                {open ? '收起原文' : '打开原文'}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {neighbours.length > 0 && (
                    <div data-testid="gp-km-neighbours">
                      <p style={{ margin: 0, color: 'var(--color-text-muted)' }}>一跳关系：</p>
                      <ul style={{ margin: 0, paddingLeft: 16 }}>
                        {neighbours.map((entry) => (
                          <li key={`${entry.node.id}:${entry.relationLabel}`}>
                            <button
                              type="button"
                              className="gp-btn-ghost"
                              style={{ padding: 0, textAlign: 'left' }}
                              data-testid={`gp-km-neighbour-${entry.node.id}`}
                              onClick={() => setSelectedId(entry.node.id)}
                            >
                              {entry.node.label}
                            </button>
                            <span style={{ color: 'var(--color-text-muted)' }}> {entry.relationLabel}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </aside>
          </div>
        )}
      </section>
    </div>
  );
}