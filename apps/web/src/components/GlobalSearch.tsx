/**
 * GlobalSearch — 全库检索面板（S1）。
 *
 * 体验语义：
 * - 一个输入框，边打边搜；结果按「知识 / 行动 / 承诺 / 问题 / 记录 / 资料 / 对话」分组。
 * - 空查询不铺全库，只给一句引导（搜索不是浏览，别让人在这里翻家底）。
 * - 搜不到时明确说「没有找到」，并给两条真实出路（换个词 / 去对话里问）。
 * - 键盘：上下选择、Enter 打开、Esc 关闭。
 *
 * 边界：只读。索引在 renderer 内存里，不落盘、不产生任何领域写。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import {
  buildIndex,
  countHits,
  search,
  SEARCH_GROUP_LABELS,
  type SearchDoc,
  type SearchResultGroup,
} from '../lib/global-search';
import { timeAgo } from '../lib/format';
import { IconSearch } from './icons';

export interface GlobalSearchProps {
  open: boolean;
  onClose: () => void;
  /** 打开命中项：由 App 决定落点（页面跳转 / 打开对话线程） */
  onOpenHit: (doc: SearchDoc) => void;
}

const MAX_VISIBLE = 40;

export function GlobalSearch({ open, onClose, onOpenHit }: GlobalSearchProps) {
  const { kernel, version } = useKernel();
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // 索引随 kernel 版本重建：一次提交后立刻可搜到新写入的内容。
  const index = useMemo(() => (open ? buildIndex(kernel) : null), [kernel, version, open]);

  const groups: SearchResultGroup[] = useMemo(() => {
    if (!index) return [];
    return search(index, query, { perGroup: 6, maxTotal: MAX_VISIBLE });
  }, [index, query]);

  const flat: SearchDoc[] = useMemo(
    () => groups.flatMap((g) => g.hits.map((h) => h.doc)),
    [groups],
  );

  // 每次查询变化，游标回到第一条
  useEffect(() => { setCursor(0); }, [query]);

  // 打开时聚焦输入框并清空上次查询
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setCursor(0);
    const t = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => window.clearTimeout(t);
  }, [open]);

  // 键盘：上下 / Enter / Esc
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setCursor((c) => (flat.length === 0 ? 0 : (c + 1) % flat.length));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setCursor((c) => (flat.length === 0 ? 0 : (c - 1 + flat.length) % flat.length));
        return;
      }
      if (e.key === 'Enter') {
        const target = flat[cursor];
        if (target) {
          e.preventDefault();
          onOpenHit(target);
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, flat, cursor, onClose, onOpenHit]);

  // 选中项滚入视野
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-search-idx="${cursor}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  if (!open) return null;

  const total = countHits(groups);
  const trimmed = query.trim();
  let flatIdx = -1;

  return (
    <div className="gp-search-layer" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="gp-search-panel" role="dialog" aria-modal="true" aria-label="搜索全部内容" data-testid="gp-global-search">
        <div className="gp-search-field">
          <IconSearch />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜笔记、行动、知识、对话……"
            aria-label="搜索全部内容"
            autoComplete="off"
            spellCheck={false}
          />
          <button type="button" className="gp-search-close" onClick={onClose} aria-label="关闭搜索">×</button>
        </div>

        <div className="gp-search-body" ref={listRef}>
          {!trimmed && (
            <p className="gp-search-hint">
              输入关键词开始搜索。中英文都行，标题和标签命中优先。
            </p>
          )}

          {trimmed && total === 0 && (
            <div className="gp-search-empty">
              <p>没有找到「{trimmed}」。</p>
              <p className="gp-search-empty-sub">换个词试试，或者去对话里问它。</p>
            </div>
          )}

          {groups.map((group) => (
            <section key={group.group} className="gp-search-group">
              <h3 className="gp-search-group-label">
                {SEARCH_GROUP_LABELS[group.group]}
                <span>{group.total}</span>
              </h3>
              {group.hits.map((hit) => {
                flatIdx += 1;
                const idx = flatIdx;
                const active = idx === cursor;
                return (
                  <button
                    key={hit.doc.id}
                    type="button"
                    data-search-idx={idx}
                    className={`gp-search-row${active ? ' is-active' : ''}`}
                    onMouseEnter={() => setCursor(idx)}
                    onClick={() => onOpenHit(hit.doc)}
                  >
                    <span className="gp-search-row-title">{hit.doc.title}</span>
                    <span className="gp-search-row-meta">
                      <span className="gp-search-row-type">{TYPE_LABEL[hit.doc.type] ?? hit.doc.type}</span>
                      {hit.doc.updated_at && <span>· {timeAgo(hit.doc.updated_at)}</span>}
                    </span>
                  </button>
                );
              })}
            </section>
          ))}
        </div>

        {trimmed && total > 0 && (
          <div className="gp-search-foot">
            <span>{total} 条结果</span>
            <span className="gp-search-foot-keys">↑↓ 选择 · Enter 打开 · Esc 关闭</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** 结果行里的类型标签（覆盖全部可检索类型，与 format.ts 的 TYPE_LABELS 互补） */
const TYPE_LABEL: Record<string, string> = {
  note: '笔记',
  question: '问题',
  document: '文档',
  event: '经历',
  action: '行动',
  commitment: '承诺',
  goal: '目标',
  reflection: '反思',
  insight: '洞察',
  value: '价值',
  model: '模型',
  derived_artifact: '派生',
  conversation_thread: '对话',
  message: '消息',
  context_input: '情境',
  source_evidence: '来源',
  knowledge_unit: '知识',
  knowledge_collection: '集合',
  knowledge_practice: '实践',
};
