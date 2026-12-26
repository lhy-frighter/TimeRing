import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { createAction } from '../lib/data-command';

/**
 * 外部 AI 客户端提交的待确认行动草稿（A2 · timering_propose_action）。
 *
 * 服务端只把提案放进主进程待确认队列：不改排期、不建正式行动、不代替本人确认。
 * 用户在桌面点「确认创建」时才走既有提交门禁（CreateAction + 幂等键 + 回执），
 * 行动数从 0 增到 1；点「拒绝」只关掉这条提案，不产生任何写入。
 */
interface McpProposalRow {
  id: string;
  connection_id: string;
  connection_name: string;
  title: string;
  due_date: string | null;
  rationale: string;
  request_key: string;
  status: 'pending' | 'accepted' | 'rejected' | string;
  created_at: string;
  decided_at: string | null;
  action_id: string | null;
}

interface ProposalBridge {
  mcpProposals?: () => Promise<{ ok?: boolean; proposals?: McpProposalRow[]; code?: string }>;
  mcpProposalDecide?: (arg: unknown) => Promise<{ ok?: boolean; proposal?: McpProposalRow; code?: string }>;
}

function bridge(): ProposalBridge | null {
  const gp = (window as unknown as { electronAPI?: { gpData?: ProposalBridge } }).electronAPI?.gpData;
  return gp || null;
}

const cardStyle: React.CSSProperties = {
  display: 'grid',
  gap: '6px',
  padding: '10px',
  border: 'var(--stroke-thin) dashed var(--color-divider)',
  borderRadius: 'var(--radius-card)',
};

const buttonStyle: React.CSSProperties = {
  padding: '4px 10px',
  borderRadius: 'var(--radius-pill)',
  border: 'var(--stroke-thin) solid var(--color-divider)',
  background: 'var(--color-paper)',
  color: 'var(--color-ink)',
  cursor: 'pointer',
};

const mutedStyle: React.CSSProperties = { color: 'var(--color-ink-soft)', fontSize: '0.84rem', lineHeight: 1.6 };

function shortTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function McpProposalInbox() {
  const { applyRemoteCommit } = useKernel();
  const [rows, setRows] = useState<McpProposalRow[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    const api = bridge();
    if (!api?.mcpProposals) return;
    try {
      const res = await api.mcpProposals();
      if (!alive.current) return;
      if (Array.isArray(res?.proposals)) setRows(res.proposals);
    } catch {
      /* 读不到就不显示，不阻塞面板其它功能 */
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

  const pending = useMemo(() => rows.filter((r) => r.status === 'pending'), [rows]);

  const accept = async (row: McpProposalRow) => {
    const api = bridge();
    if (!api?.mcpProposalDecide) return;
    setBusy(row.id);
    setError('');
    setNotice('');
    try {
      // 幂等键用「连接 + 请求键」：客户端同一请求重试时不会因为用户多点一次而多建一条行动。
      const idempotencyKey = `mcp:${row.connection_id}:${row.request_key}`.slice(0, 128);
      const created = await createAction(
        { title: row.title.slice(0, 500), due_date: row.due_date ?? null },
        { idempotencyKey },
      );
      applyRemoteCommit({
        receipt: created.receipt,
        objects: [created.object],
        events: [created.event],
      });
      const decided = await api.mcpProposalDecide({
        id: row.id,
        decision: 'accepted',
        action_id: String(created.object.id || ''),
      });
      if (decided?.ok === false) {
        setError(`行动已创建，但提案状态没记上：${decided.code || '未知原因'}`);
      } else {
        setNotice('已创建一条正式行动（排期与状态都不变，需要的话再去「此刻」给它排时间）。');
      }
      await refresh();
    } catch (err) {
      const code = (err as { code?: string }).code;
      setError(
        code === 'ERR_NOT_MIGRATED'
          ? '这一步要等档案存到本机之后才能做。'
          : `创建失败：${code || (err as Error).message}`,
      );
    } finally {
      if (alive.current) setBusy('');
    }
  };

  const reject = async (row: McpProposalRow) => {
    const api = bridge();
    if (!api?.mcpProposalDecide) return;
    setBusy(row.id);
    setError('');
    setNotice('');
    try {
      const res = await api.mcpProposalDecide({ id: row.id, decision: 'rejected' });
      if (res?.ok === false) setError(`拒绝失败：${res.code || '未知原因'}`);
      else setNotice('已拒绝这条提案，没有创建任何行动。');
      await refresh();
    } finally {
      if (alive.current) setBusy('');
    }
  };

  if (pending.length === 0) return null;

  return (
    <div data-testid="gp-mcp-proposals" style={{ display: 'grid', gap: '8px' }}>
      <strong style={{ fontSize: '0.92rem' }}>待确认的行动草稿（{pending.length} 条）</strong>
      <span style={{ ...mutedStyle, fontSize: '0.8rem' }}>
        外部客户端只能提交提案；只有你在这里点「确认创建」才会出现正式行动。拒绝不会写任何东西。
      </span>
      {error ? (
        <p data-testid="gp-mcp-proposal-error" role="alert" style={{ ...mutedStyle, color: '#a33', margin: 0 }}>
          {error}
        </p>
      ) : null}
      {notice ? (
        <p data-testid="gp-mcp-proposal-notice" style={{ ...mutedStyle, margin: 0 }}>
          {notice}
        </p>
      ) : null}
      {pending.map((row) => (
        <div key={row.id} data-testid={`gp-mcp-proposal-${row.id}`} style={cardStyle}>
          <div style={{ fontSize: '0.9rem' }}>{row.title}</div>
          <div style={mutedStyle}>
            来自「{row.connection_name}」 · {shortTime(row.created_at)}
            {row.due_date ? ` · 期望截止 ${row.due_date}` : ''}
          </div>
          {row.rationale ? <div style={{ ...mutedStyle, fontSize: '0.82rem' }}>理由：{row.rationale}</div> : null}
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              data-testid={`gp-mcp-proposal-accept-${row.id}`}
              onClick={() => void accept(row)}
              disabled={busy === row.id}
              style={buttonStyle}
            >
              确认创建
            </button>
            <button
              type="button"
              data-testid={`gp-mcp-proposal-reject-${row.id}`}
              onClick={() => void reject(row)}
              disabled={busy === row.id}
              style={buttonStyle}
            >
              拒绝
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
