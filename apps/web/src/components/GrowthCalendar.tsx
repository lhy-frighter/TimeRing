/**
 * GrowthCalendar：成长页「日历」视图（M2B·B1 收尾，Level 0 只读）。
 * 月历上有记录的日期点亮并显示条数；点日期在下方展开当天的完成行动 / 反思 / 笔记 / 确认洞察。
 * 纯派生视图：只读取对象的 created_at / completed_at，不写任何数据，可随时由原始记录重建。
 */
import { useMemo, useState } from 'react';
import type { Kernel, AnyObject } from '@growth-partner/kernel';

interface DayItem {
  obj: AnyObject;
  kind: string;
  at: string; // ISO
}

function localDayKey(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function todayKey(): string {
  return localDayKey(new Date().toISOString())!;
}

function titleOf(o: Record<string, unknown>): string {
  return String(o.title ?? o.content ?? o.result_note ?? '（未命名记录）');
}

const WEEK = ['一', '二', '三', '四', '五', '六', '日'];

export function GrowthCalendar({ kernel }: { kernel: Kernel }) {
  const [cursor, setCursor] = useState(() => {
    const d = new Date();
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  const [selected, setSelected] = useState<string>(todayKey());

  // 聚合成长事件（与成长时间线同源：完成行动 + 反思 + 笔记 + 确认洞察）
  const byDay = useMemo(() => {
    const map = new Map<string, DayItem[]>();
    const push = (o: AnyObject, atIso: string | null | undefined, kind: string) => {
      const key = localDayKey(atIso);
      if (!key) return;
      const arr = map.get(key) ?? [];
      arr.push({ obj: o, kind, at: atIso as string });
      map.set(key, arr);
    };
    kernel.queryContext({ type: 'action', status: 'active' })
      .filter((a) => (a as Record<string, unknown>).action_status === 'done')
      .forEach((a) => push(a, ((a as Record<string, unknown>).completed_at as string) ?? a.created_at, '完成'));
    kernel.queryContext({ type: 'reflection', status: 'active' })
      .forEach((r) => push(r, r.created_at, '反思'));
    kernel.queryContext({ type: 'note', status: 'active' })
      .forEach((n) => push(n, n.created_at, '笔记'));
    kernel.queryContext({ type: 'insight', status: 'active' })
      .filter((i) => (i as Record<string, unknown>).insight_status === 'confirmed')
      .forEach((i) => push(i, i.created_at, '洞察'));
    // 每天内按时间正序
    map.forEach((arr) => arr.sort((a, b) => a.at.localeCompare(b.at)));
    return map;
  }, [kernel]);

  // 月历格子（周一起始；上月尾/下月头也给出真实日期，可点并自动跳到所在月）
  const cells = useMemo(() => {
    type Cell = { key: string; day: number; y: number; m: number; inMonth: boolean };
    const first = new Date(cursor.y, cursor.m, 1);
    const lead = (first.getDay() + 6) % 7; // 周一=0
    const daysInMonth = new Date(cursor.y, cursor.m + 1, 0).getDate();
    const prevDays = new Date(cursor.y, cursor.m, 0).getDate();
    const keyOf = (y: number, m0: number, d: number) =>
      `${y}-${String(m0 + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const out: Cell[] = [];
    for (let i = 0; i < lead; i++) {
      const d = prevDays - lead + 1 + i;
      out.push({ key: keyOf(cursor.y, cursor.m - 1, d), day: d, y: cursor.y, m: cursor.m - 1, inMonth: false });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      out.push({ key: keyOf(cursor.y, cursor.m, d), day: d, y: cursor.y, m: cursor.m, inMonth: true });
    }
    let nd = 1;
    while (out.length % 7 !== 0) {
      out.push({ key: keyOf(cursor.y, cursor.m + 1, nd), day: nd, y: cursor.y, m: cursor.m + 1, inMonth: false });
      nd++;
    }
    return out;
  }, [cursor]);

  // 点格子：若属于相邻月，先把月份跳过去，再选中该日
  function selectCell(c: { y: number; m: number; key: string }) {
    const d = new Date(c.y, c.m, 1);
    setCursor({ y: d.getFullYear(), m: d.getMonth() });
    setSelected(c.key);
  }
  function backToToday() {
    const d = new Date();
    setCursor({ y: d.getFullYear(), m: d.getMonth() });
    setSelected(todayKey());
  }

  const selectedItems = (byDay.get(selected) ?? [])
    .slice()
    .sort((a, b) => a.at.localeCompare(b.at));
  const tKey = todayKey();

  function shiftMonth(delta: number) {
    setCursor((c) => {
      const d = new Date(c.y, c.m + delta, 1);
      return { y: d.getFullYear(), m: d.getMonth() };
    });
  }

  const cellBtnBase: React.CSSProperties = {
    aspectRatio: '1 / 1',
    border: '1px solid var(--color-divider)',
    borderRadius: 'var(--radius-tag)',
    background: 'var(--surface-card)',
    cursor: 'pointer',
    display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
    gap: '2px',
    fontFamily: 'inherit',
    position: 'relative',
    padding: 0,
    transition: 'background-color 160ms ease-out, border-color 160ms ease-out',
  };

  return (
    <div>
      {/* 月份导航 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--spacing-md)', gap: 'var(--spacing-sm)' }}>
        <button className="gp-btn-ghost" onClick={() => shiftMonth(-1)} style={{ minHeight: '36px', minWidth: '36px', fontSize: '18px', lineHeight: 1 }} aria-label="上一月">‹</button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
          <span style={{ fontFamily: 'var(--font-family-display)', fontSize: 'var(--font-size-section-title)' }}>
            {cursor.y} 年 {cursor.m + 1} 月
          </span>
          <button className="gp-btn-ghost" onClick={backToToday} style={{ minHeight: '28px', padding: '0 10px', fontSize: 'var(--font-size-caption)' }}>
            回到今天
          </button>
        </div>
        <button className="gp-btn-ghost" onClick={() => shiftMonth(1)} style={{ minHeight: '36px', minWidth: '36px', fontSize: '18px', lineHeight: 1 }} aria-label="下一月">›</button>
      </div>

      {/* 星期表头 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: '4px', marginBottom: '4px' }}>
        {WEEK.map((w) => (
          <div key={w} style={{ textAlign: 'center', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', paddingBottom: '2px' }}>{w}</div>
        ))}
      </div>

      {/* 日期格子 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: '4px' }}>
        {cells.map((c) => {
          const items = byDay.get(c.key);
          const n = items?.length ?? 0;
          const isSel = c.key === selected;
          const isToday = c.key === tKey;
          return (
            <button
              key={c.key}
              onClick={() => selectCell(c)}
              style={{
                ...cellBtnBase,
                borderColor: isSel ? 'var(--color-ink)' : isToday ? 'var(--color-accent-strong)' : 'var(--color-divider)',
                background: isSel ? 'var(--color-accent-soft)' : n > 0 ? 'color-mix(in srgb, var(--color-accent) 8%, transparent)' : 'transparent',
                fontWeight: isToday ? 600 : 400,
                opacity: c.inMonth ? 1 : 0.45,
              }}
              title={n > 0 ? `${n} 条记录` : c.inMonth ? '无记录' : '相邻月份，点击跳转'}
            >
              <span style={{ fontSize: 'var(--font-size-aux)', lineHeight: 1, color: n > 0 || isSel ? 'var(--color-ink)' : 'var(--color-text-muted)' }}>{c.day}</span>
              {n > 0 && (
                <span style={{
                  fontSize: 'var(--font-size-caption)', lineHeight: 1,
                  color: 'var(--color-accent-strong)', fontFamily: 'var(--font-family-mono)',
                  fontVariantNumeric: 'tabular-nums',
                }}>
                  {n}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* 选中日明细 */}
      <div style={{ marginTop: 'var(--spacing-md)', borderTop: '1px solid var(--color-divider)', paddingTop: 'var(--spacing-md)' }}>
        <div style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', marginBottom: 'var(--spacing-sm)' }}>
          {selected} · {selectedItems.length > 0 ? `${selectedItems.length} 条记录` : '这一天没有记录'}
        </div>
        {selectedItems.length === 0 ? (
          <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
            选一个有数字的日期，可以回看那天做了什么、想了什么。
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {selectedItems.map((it) => {
              const time = new Date(it.at);
              const hm = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
              return (
                <div key={it.obj.id} style={{ display: 'flex', alignItems: 'baseline', gap: 'var(--spacing-sm)', fontSize: 'var(--font-size-aux)' }}>
                  <span style={{ fontFamily: 'var(--font-family-mono)', color: 'var(--color-text-muted)', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{hm}</span>
                  <span className="gp-sticker" style={{ transform: 'none', flexShrink: 0 }}>{it.kind}</span>
                  <span style={{ lineHeight: 1.5 }}>{titleOf(it.obj as Record<string, unknown>)}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
