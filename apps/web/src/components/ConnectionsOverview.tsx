/**
 * ConnectionsOverview — B2「连接与能力」的统一状态入口（只读总览）。
 *
 * 汇总三处既有能力，不改它们的权威存储：
 *   1) 模型连接：读 useKernel 的 modelLevel / modelConfig / secureKeyStatus；
 *   2) 生活来源：读主进程 sourceSchedule（P12 授权清单，只读）；
 *   3) GitHub 能力：读 ExternalSkillList（P11 固定样本，含版本、状态与在用场景）。
 * 同时如实列出尚未实现的通用能力缺口，避免用静态按钮宣称已完成。
 */
import { useEffect, useMemo, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { listExternalSkills, type ExternalSkillListResult } from '../lib/external-skills';

interface SourceSummary {
  sourceId: string;
  displayName: string;
  itemCount: number;
  countedCount: number;
}

type LoadState = 'loading' | 'ready' | 'failed';

const rowStyle: React.CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 'var(--spacing-sm)',
  alignItems: 'baseline',
  padding: '10px 0',
  borderTop: '1px solid var(--color-divider)',
  fontFamily: 'var(--font-family-ui)',
  fontSize: 'var(--font-size-body)',
  color: 'var(--color-ink)',
};

const labelStyle: React.CSSProperties = {
  minWidth: 96,
  color: 'var(--color-text-muted)',
  fontSize: 'var(--font-size-aux)',
};

const tagStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '2px 8px',
  borderRadius: 999,
  border: '1px solid var(--color-divider)',
  fontSize: 'var(--font-size-caption)',
  color: 'var(--color-text-muted)',
};

const mutedStyle: React.CSSProperties = {
  margin: 0,
  color: 'var(--color-text-muted)',
  fontSize: 'var(--font-size-aux)',
  lineHeight: 1.7,
};

export function ConnectionsOverview() {
  const { modelLevel, modelConfig, secureKeyStatus } = useKernel();
  const [sources, setSources] = useState<SourceSummary[]>([]);
  const [sourceState, setSourceState] = useState<LoadState>('loading');
  const [sourceNote, setSourceNote] = useState('');
  const [skills, setSkills] = useState<ExternalSkillListResult | null>(null);
  const [skillState, setSkillState] = useState<LoadState>('loading');
  const [skillNote, setSkillNote] = useState('');

  useEffect(() => {
    let cancelled = false;
    const bridge = (window as unknown as {
      electronAPI?: { gpData?: { sourceSchedule?: () => Promise<{ ok?: boolean; sources?: Array<{ sourceId: string; displayName: string; items?: Array<{ counted?: boolean }> }> }> } };
    }).electronAPI?.gpData;

    if (!bridge?.sourceSchedule) {
      setSourceState('ready');
      setSources([]);
      setSourceNote('当前环境没有系统日程通道；排期仍只保存在本机。');
      return;
    }
    bridge
      .sourceSchedule()
      .then((res) => {
        if (cancelled) return;
        const list = (res?.sources || []).map((s) => {
          const items = s.items || [];
          return {
            sourceId: s.sourceId,
            displayName: s.displayName || s.sourceId,
            itemCount: items.length,
            countedCount: items.filter((i) => i.counted !== false).length,
          };
        });
        setSources(list);
        setSourceState('ready');
        setSourceNote(list.length ? '' : '还没有授权的日程来源；可在「此刻」导入本地 ICS。');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSourceState('failed');
        setSourceNote(`生活来源暂时读不到：${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    listExternalSkills()
      .then((res) => {
        if (cancelled) return;
        setSkills(res);
        setSkillState('ready');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSkillState('failed');
        setSkillNote(`能力清单暂时读不到：${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const modelLabel = useMemo(() => {
    if (modelLevel === 2) return '云端模型';
    if (modelLevel === 1) return '本地模型（Ollama）';
    return '规则模式（未接模型）';
  }, [modelLevel]);

  const providerLabel = useMemo(() => {
    const url = (modelConfig.deepseekBaseUrl || '').toLowerCase();
    if (!url) return '未配置';
    if (url.includes('moonshot')) return 'Kimi';
    if (url.includes('bigmodel')) return 'GLM';
    if (url.includes('dashscope')) return '通义千问';
    if (url.includes('api.deepseek.com')) return 'DeepSeek';
    return '自定义端点';
  }, [modelConfig.deepseekBaseUrl]);

  const keyLabel = secureKeyStatus
    ? secureKeyStatus.hasKey
      ? secureKeyStatus.encryptionAvailable
        ? '已保存（系统加密）'
        : '已保存（未加密，建议重设）'
      : '未保存'
    : '读取中';

  const installs = skills?.installs || [];
  const catalogCount = skills?.catalog?.manifests?.length || 0;
  const inUse = skills?.in_use || [];

  return (
    <div data-testid="gp-connections-overview" style={{ display: 'grid', gap: 'var(--spacing-sm)' }}>
      <p style={mutedStyle}>
        只汇总，不改动。日程来源在「此刻」导入，能力在「能力」页安装与回滚。
      </p>

      <div style={rowStyle} data-testid="gp-connections-model">
        <span style={labelStyle}>模型</span>
        <span>{modelLabel}</span>
        <span style={tagStyle}>{providerLabel}</span>
        <span style={tagStyle}>{modelConfig.deepseekModel || '未指定模型'}</span>
        <span style={tagStyle}>密钥：{keyLabel}</span>
      </div>

      <div style={rowStyle} data-testid="gp-connections-sources">
        <span style={labelStyle}>生活来源</span>
        {sourceState === 'loading' ? <span>读取中…</span> : null}
        {sourceState !== 'loading' && sources.length === 0 ? <span>无</span> : null}
        {sources.map((s) => (
          <span key={s.sourceId} style={tagStyle} data-testid={`gp-connections-source-${s.sourceId}`}>
            {s.displayName} · ICS · {s.countedCount}/{s.itemCount} 条参与排期
          </span>
        ))}
        {sourceNote ? <span style={{ color: 'var(--color-text-muted)', fontSize: 'var(--font-size-caption)' }}>{sourceNote}</span> : null}
      </div>

      <div style={rowStyle} data-testid="gp-connections-skills">
        <span style={labelStyle}>GitHub 能力</span>
        {skillState === 'loading' ? <span>读取中…</span> : null}
        {skillState === 'failed' ? <span>{skillNote}</span> : null}
        {skillState === 'ready' ? (
          <>
            <span style={tagStyle}>可自助装配：仓库 + 40 位提交 + 词表制品</span>
            <span style={{ ...tagStyle, background: 'transparent', border: '1px dashed var(--color-divider)' }}>
              已登记起点样本 {catalogCount} 个
            </span>
            {installs.length === 0 ? (
              <span style={tagStyle} data-testid="gp-connections-install-none">当前没有已安装能力</span>
            ) : (
              installs.map((inst, idx) => (
                <span key={`${inst.skill_id || idx}`} style={tagStyle} data-testid={`gp-connections-install-${idx}`}>
                  {inst.skill_id} v{inst.skill_version} · {inst.disabled_at ? '已停用' : inst.usable ? '可用' : '不可用'}
                  {inst.phase ? ` · ${inst.phase}` : ''}
                </span>
              ))
            )}
            {inUse.length > 0 ? <span style={tagStyle}>在用场景 {inUse.length} 个</span> : null}
          </>
        ) : null}
      </div>

      <div style={{ ...rowStyle, borderTop: '1px dashed var(--color-divider)' }} data-testid="gp-connections-gaps">
        <span style={labelStyle}>还没做的</span>
        <span style={mutedStyle} data-testid="gp-connections-gap-text">
          能力按清单装配，只读回词表、不代跑代码；能不能装由本机检查判定（许可、摘要、评测都要过）。
          本版本不含 MCP 工具执行与跨主机委托，也不代你跑仓库里的项目。
        </span>
      </div>
    </div>
  );
}
