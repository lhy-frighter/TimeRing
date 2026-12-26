// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

/**
 * 旧版设置面板。顶栏使用 AppearancePopover，「我的」复用这里的模型和数据设置。
 */
import { useState } from 'react';
import type { OrbShape } from './Orb';
import { Orb } from './Orb';
import { useKernel } from '../lib/kernel-context';
import { ImportSettings } from './ImportSettings';
import { deleteDesktopKey } from '../lib/secure-keys';
import { convergeWalBeforeReset } from '../lib/browser-storage';
import { IconMoon, IconSun, IconChat, IconLibrary } from './icons';
import { ModelLevel } from '@growth-partner/model-gateway';
import { ErasurePanel } from './ErasurePanel';

export interface AppearanceSettings {
  orbShape: OrbShape;
  accentColor: string;
  dark: boolean;
  paperTexture: boolean;
  theme: string;
  /** 同时控制页面过渡和立体背景。 */
  reducedMotion?: boolean;
}

export const ACCENT_PRESETS = [
  { name: '朱砂', value: '#C84B2B', dark: '#E0603A' },
  { name: '靛青', value: '#3D5A80', dark: '#6B8DB8' },
  { name: '苔绿', value: '#5B7553', dark: '#8AA882' },
  { name: '墨黑', value: '#2B2721', dark: '#E8E0D0' },
  { name: '彗星青', value: '#0E726B', dark: '#6FE3CE' },
  { name: '星蓝', value: '#3D6FC4', dark: '#8FB6FF' },
  { name: '极光紫', value: '#7A5CC0', dark: '#B6A1F2' },
  { name: '星云粉', value: '#C85A8A', dark: '#F49AC2' },
];

interface AppearancePanelProps {
  settings: AppearanceSettings;
  onChange: (settings: Partial<AppearanceSettings>) => void;
  onClose: () => void;
}

export function AppearancePanel({ settings, onChange, onClose }: AppearancePanelProps) {
  const [tab, setTab] = useState<'orb' | 'theme' | 'model' | 'data'>('orb');

  return (
    <div
      className="gp-scrim"
      style={{
        position: 'fixed', inset: 0, zIndex: 'var(--z-settings)',
        display: 'flex', alignItems: 'flex-start', justifyContent: 'center',
        paddingTop: '60px',
        overflowY: 'auto',
        backgroundColor: 'color-mix(in srgb, var(--color-ink) 20%, transparent)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
      }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="gp-panel-frosted gp-panel-enter"
        style={{
          width: 'min(380px, 90vw)',
          maxHeight: 'calc(100vh - 76px)',
          display: 'flex',
          flexDirection: 'column',
          padding: 0,
          overflow: 'hidden',
        }}
      >
        {/* 顶部标签栏 */}
        <div style={{
          flexShrink: 0,
          display: 'flex',
          borderBottom: '1px solid var(--color-divider)',
          backgroundColor: 'color-mix(in srgb, var(--color-paper) 60%, transparent)',
        }}>
          <TabButton active={tab === 'orb'} onClick={() => setTab('orb')}>
            <Orb size={20} shape={settings.orbShape} />
            <span>圆球</span>
          </TabButton>
          <TabButton active={tab === 'theme'} onClick={() => setTab('theme')}>
            <IconMoon size={18} />
            <span>主题</span>
          </TabButton>
          <TabButton active={tab === 'model'} onClick={() => setTab('model')}>
            <IconChat size={18} />
            <span>模型</span>
          </TabButton>
          <TabButton active={tab === 'data'} onClick={() => setTab('data')}>
            <IconLibrary size={18} />
            <span>数据</span>
          </TabButton>
          <div style={{ flex: 1 }} />
          <button
            onClick={onClose}
            className="gp-btn-ghost"
            aria-label="关闭"
            style={{ padding: '8px 12px', fontSize: 'var(--font-size-page-title)', lineHeight: 1 }}
          >
            ×
          </button>
        </div>

        {/* 内容区：data 页阅读区用更实底色，避免后方文字/线条透进长说明 */}
        <div
          className="gp-settings-content"
          data-tab={tab}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            padding: 'var(--spacing-lg)',
          }}>
          {tab === 'orb' && (
            <>
              <div style={{ display: 'flex', justifyContent: 'center', padding: 'var(--spacing-md) 0 var(--spacing-lg)' }}>
                <Orb size={80} shape={settings.orbShape} />
              </div>
              <SectionLabel>形状</SectionLabel>
              <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-lg)' }}>
                <ShapeOption
                  selected={settings.orbShape === 'circle'}
                  onClick={() => onChange({ orbShape: 'circle' })}
                  label="圆团"
                >
                  <svg width="44" height="44" viewBox="0 0 100 100">
                    <circle cx="50" cy="50" r="40" fill="var(--color-ink)" />
                    <rect x="32.5" y="25" width="11" height="26" rx="5.5" fill="var(--color-paper)" />
                    <rect x="56.5" y="25" width="11" height="26" rx="5.5" fill="var(--color-paper)" />
                  </svg>
                </ShapeOption>
                <ShapeOption
                  selected={settings.orbShape === 'blob'}
                  onClick={() => onChange({ orbShape: 'blob' })}
                  label="软糖"
                >
                  <svg width="44" height="44" viewBox="0 0 100 100">
                    <path d="M50 10 C72 10 88 30 86 52 C84 76 68 90 50 90 C30 90 14 72 14 52 C14 30 28 10 50 10 Z" fill="var(--color-ink)" />
                    <rect x="32.5" y="25" width="11" height="26" rx="5.5" fill="var(--color-paper)" />
                    <rect x="56.5" y="25" width="11" height="26" rx="5.5" fill="var(--color-paper)" />
                  </svg>
                </ShapeOption>
              </div>
            </>
          )}

          {tab === 'theme' && (
            <>
              {/* 深浅模式 */}
              <SectionLabel>模式</SectionLabel>
              <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-lg)' }}>
                <ShapeOption selected={!settings.dark} onClick={() => onChange({ dark: false })} label="浅色">
                  <IconSun size={22} />
                </ShapeOption>
                <ShapeOption selected={settings.dark} onClick={() => onChange({ dark: true })} label="深色">
                  <IconMoon size={22} />
                </ShapeOption>
              </div>

              {/* 点缀色 */}
              <SectionLabel>点缀色</SectionLabel>
              <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-lg)' }}>
                {ACCENT_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    onClick={() => onChange({ accentColor: settings.dark ? preset.dark : preset.value })}
                    title={preset.name}
                    aria-pressed={(settings.dark ? preset.dark : preset.value) === settings.accentColor}
                    style={{
                      width: '36px', height: '36px',
                      borderRadius: '50%',
                      border: (settings.dark ? preset.dark : preset.value) === settings.accentColor
                        ? 'var(--stroke-heavy) solid var(--color-ink)'
                        : 'var(--stroke-heavy) solid var(--color-divider)',
                      backgroundColor: settings.dark ? preset.dark : preset.value,
                      cursor: 'pointer',
                      padding: 0,
                      transition: 'transform var(--time-hover) var(--ease-decelerate), border-color var(--time-hover) var(--ease-decelerate)',
                      transform: (settings.dark ? preset.dark : preset.value) === settings.accentColor ? 'scale(1.1)' : 'scale(1)',
                    }}
                  />
                ))}
              </div>

              {/* 纸纹 */}
              <SectionLabel>纸张纹理</SectionLabel>
              <button
                onClick={() => onChange({ paperTexture: !settings.paperTexture })}
                role="switch"
                aria-checked={settings.paperTexture}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  width: '100%', padding: 'var(--spacing-sm) var(--spacing-md)',
                  border: '1px solid var(--color-divider)',
                  borderRadius: 'var(--radius-input)',
                  backgroundColor: 'transparent',
                  cursor: 'pointer',
                  fontFamily: 'var(--font-family-ui)',
                  fontSize: 'var(--font-size-aux)',
                  color: 'var(--color-ink)',
                }}
              >
                <span>{settings.paperTexture ? '已开启' : '已关闭'}</span>
                <span style={{
                  width: '32px', height: '18px', borderRadius: 'var(--radius-pill)',
                  backgroundColor: settings.paperTexture ? 'var(--color-accent)' : 'var(--color-divider)',
                  position: 'relative',
                  transition: 'background-color 200ms ease-out',
                }}>
                  <span style={{
                    position: 'absolute', top: '2px',
                    left: settings.paperTexture ? '16px' : '2px',
                    width: '14px', height: '14px', borderRadius: '50%',
                    backgroundColor: 'var(--color-paper)',
                    transition: 'left 200ms ease-out',
                    border: '1px solid color-mix(in srgb, var(--color-ink) 15%, transparent)',
                  }} />
                </span>
              </button>
            </>
          )}

          {tab === 'model' && <ModelSettings />}
          {tab === 'data' && <DataSettings />}
        </div>
      </div>
    </div>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      style={{
        display: 'flex', alignItems: 'center', gap: '6px',
        padding: '10px 16px',
        border: 'none',
        borderBottom: active ? 'var(--stroke-heavy) solid var(--color-ink)' : 'var(--stroke-heavy) solid transparent',
        backgroundColor: active ? 'color-mix(in srgb, var(--color-kraft) 40%, transparent)' : 'transparent',
        color: active ? 'var(--color-ink)' : 'var(--color-text-muted)',
        cursor: 'pointer',
        fontFamily: 'var(--font-family-ui)',
        fontSize: 'var(--font-size-aux)',
        transition: 'color 150ms ease-out, background-color 150ms ease-out',
      }}
    >
      {children}
    </button>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <p className="gp-section-label" style={{ margin: '0 0 var(--spacing-sm)' }}>
      {children}
    </p>
  );
}

function ShapeOption({ selected, onClick, label, children }: {
  selected: boolean; onClick: () => void; label: string; children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={selected}
      style={{
        flex: 1,
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px',
        padding: 'var(--spacing-sm)',
        border: selected ? 'var(--stroke-main) solid var(--color-ink)' : '1px solid var(--color-divider)',
        borderRadius: 'var(--radius-card)',
        backgroundColor: selected ? 'color-mix(in srgb, var(--color-kraft) 30%, transparent)' : 'transparent',
        cursor: 'pointer',
        transition: 'border-color 150ms ease-out, background-color 150ms ease-out',
      }}
    >
      {children}
      <span style={{ fontSize: 'var(--font-size-caption)', color: selected ? 'var(--color-ink)' : 'var(--color-text-muted)', fontFamily: 'var(--font-family-ui)' }}>
        {label}
      </span>
    </button>
  );
}

export function ModelSettings() {
  const { modelConfig, updateModelConfig, desktop, secureKeyStatus } = useKernel();
  const [provider, setProvider] = useState(() => {
    if (modelConfig.deepseekBaseUrl.includes('moonshot')) return 'kimi';
    if (modelConfig.deepseekBaseUrl.includes('bigmodel')) return 'glm';
    if (modelConfig.deepseekBaseUrl.includes('dashscope')) return 'qwen';
    if (modelConfig.deepseekBaseUrl === 'https://api.deepseek.com') return 'deepseek';
    return 'custom';
  });
  const [apiKey, setApiKey] = useState(''); // 永不回显已存密钥
  const [baseUrl, setBaseUrl] = useState(modelConfig.deepseekBaseUrl);
  const [modelName, setModelName] = useState(modelConfig.deepseekModel);
  const [ollamaUrl, setOllamaUrl] = useState(modelConfig.ollamaBaseUrl);
  const [ollamaModel, setOllamaModel] = useState(modelConfig.ollamaModel);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState('');

  const PROVIDER_PRESETS: Record<string, { label: string; url: string; model: string }> = {
    deepseek: { label: 'DeepSeek', url: 'https://api.deepseek.com', model: 'deepseek-chat' },
    kimi: { label: 'Kimi（月之暗面）', url: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
    glm: { label: 'GLM（智谱）', url: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
    qwen: { label: '通义千问（阿里）', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-turbo' },
    custom: { label: '自定义', url: '', model: '' },
  };

  function selectPreset(key: string) {
    setProvider(key);
    const preset = PROVIDER_PRESETS[key];
    if (preset.url) {
      setBaseUrl(preset.url);
      setModelName(preset.model);
    }
  }

  const levelLabels: Record<ModelLevel, { label: string; color: string }> = {
    [ModelLevel.Level0]: { label: '规则模式（无模型）', color: 'var(--color-text-muted)' },
    [ModelLevel.Level1]: { label: '本地模式（Ollama）', color: 'var(--color-success)' },
    [ModelLevel.Level2]: { label: '云端模式', color: 'var(--color-accent)' },
  };
  const { modelLevel } = useKernel();
  const current = levelLabels[modelLevel];

  async function save() {
    setSaving(true);
    setTestResult('正在连接…');
    try {
      await updateModelConfig({
        deepseekApiKey: apiKey.trim() || undefined,
        deepseekBaseUrl: baseUrl.trim(),
        deepseekModel: modelName.trim(),
        ollamaBaseUrl: ollamaUrl.trim(),
        ollamaModel: ollamaModel.trim(),
      });
      setApiKey('');
      setTestResult('配置已保存');
    } catch {
      setTestResult('连接失败，请检查配置');
    } finally {
      setSaving(false);
      setTimeout(() => setTestResult(''), 3000);
    }
  }

  const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: 'var(--spacing-sm) var(--spacing-md)',
    border: '1px solid var(--color-divider)',
    borderRadius: 'var(--radius-input)',
    fontSize: 'var(--font-size-aux)',
    fontFamily: 'var(--font-family-body)',
    background: 'var(--color-paper)',
    color: 'var(--color-ink)',
    outline: 'none',
    marginBottom: 'var(--spacing-md)',
    boxSizing: 'border-box',
  };
  const fieldLabelStyle: React.CSSProperties = {
    fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', display: 'block', marginBottom: '2px',
  };

  return (
    <>
      <SectionLabel>当前状态</SectionLabel>
      <div style={{
        padding: 'var(--spacing-sm) var(--spacing-md)',
        border: '1px solid var(--color-divider)',
        borderRadius: 'var(--radius-tag)',
        fontSize: 'var(--font-size-aux)',
        color: current.color,
        marginBottom: 'var(--spacing-lg)',
        display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)',
      }}>
        <span style={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: current.color, display: 'inline-block' }} />
        {current.label}
      </div>

      <SectionLabel>云端模型（OpenAI 兼容接口）</SectionLabel>
      <div style={{ display: 'flex', gap: '4px', marginBottom: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
        {Object.entries(PROVIDER_PRESETS).map(([key, preset]) => (
          <button
            key={key}
            onClick={() => selectPreset(key)}
            aria-pressed={provider === key}
            style={{
              padding: '3px 10px',
              border: provider === key ? 'var(--stroke-main) solid var(--color-ink)' : '1px solid var(--color-divider)',
              borderRadius: 'var(--radius-tag)',
              background: provider === key ? 'color-mix(in srgb, var(--color-kraft) 40%, transparent)' : 'transparent',
              color: provider === key ? 'var(--color-ink)' : 'var(--color-text-muted)',
              cursor: 'pointer',
              fontSize: 'var(--font-size-caption)',
              fontFamily: 'var(--font-family-ui)',
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <label style={fieldLabelStyle}>API 地址</label>
      <input type="text" value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); setProvider('custom'); }} placeholder="https://api.example.com/v1" style={inputStyle} />

      <label style={fieldLabelStyle}>API Key</label>
      <input
        type="password"
        value={apiKey}
        onChange={(e) => setApiKey(e.target.value)}
        disabled={!desktop}
        placeholder={desktop ? (secureKeyStatus?.hasKey ? '已保存——输入新密钥可替换（不可回显）' : 'sk-...') : 'Web 调试形态不支持云模型'}
        style={{ ...inputStyle, opacity: desktop ? 1 : 0.5 }}
      />
      {desktop && (
        <p style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', margin: '-8px 0 var(--spacing-md)', lineHeight: 1.5 }}>
          {secureKeyStatus?.encryptionAvailable === false
            ? '系统加密不可用，密钥无法安全保存'
            : '密钥保存在系统安全存储里（由程序加密），应用界面读不到，也不会进日志与备份。'}
        </p>
      )}

      <label style={fieldLabelStyle}>模型名称</label>
      <input type="text" value={modelName} onChange={(e) => setModelName(e.target.value)} placeholder="model-name" style={inputStyle} />

      <p style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', margin: '0 0 var(--spacing-md)', lineHeight: 1.5 }}>
        支持任何 OpenAI 兼容接口。数据会发送至所选服务商，敏感内容自动降级到本地或规则模式。
      </p>

      <SectionLabel>Ollama 本地模型（可选）</SectionLabel>
      <label style={fieldLabelStyle}>Ollama 地址</label>
      <input type="text" value={ollamaUrl} onChange={(e) => setOllamaUrl(e.target.value)} placeholder="http://localhost:11434" style={inputStyle} />
      <label style={fieldLabelStyle}>模型名称</label>
      <input type="text" value={ollamaModel} onChange={(e) => setOllamaModel(e.target.value)} placeholder="qwen2.5:7b" style={inputStyle} />
      <p style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', margin: '0 0 var(--spacing-md)', lineHeight: 1.5 }}>
        本地模式数据不离开设备。需先安装 Ollama 并拉取模型。
      </p>

      <button onClick={() => void save()} disabled={saving} className="gp-btn-primary" style={{ width: '100%', padding: 'var(--spacing-sm)' }}>
        {saving ? '测试连接中…' : '保存并测试连接'}
      </button>
      {testResult && (
        <p style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', margin: 'var(--spacing-sm) 0 0', textAlign: 'center' }}>
          {testResult}
        </p>
      )}

      <div style={{
        marginTop: 'var(--spacing-lg)',
        padding: 'var(--spacing-sm) var(--spacing-md)',
        borderLeft: '3px solid var(--color-accent)',
        fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.6,
      }}>
        即使不配置任何模型，核心记录、查看、确认、导出功能仍可正常使用（Level 0）。API Key 仅保存在本机。
      </div>
    </>
  );
}

export function DataSettings() {
  const { kernel, commit, storageMode, experimentalFileStorage } = useKernel();
  const [confirming, setConfirming] = useState<null | 'growth' | 'ai' | 'prefs' | 'all'>(null);
  // hardening-4 P1-B：导出备份可见状态（进行中/失败可重试）；异步失败在组件内消化，不向上抛未处理 Promise
  const [exportState, setExportState] = useState<'idle' | 'working' | 'error'>('idle');
  // D4-4：Markdown 文件集导出状态（程序写盘；renderer 只拿统计）
  const [mdState, setMdState] = useState<'idle' | 'working' | 'done' | 'error'>('idle');
  const [mdResult, setMdResult] = useState<null | {
    dir_name: string; file_count: number; object_count: number; skipped_count: number;
  }>(null);
  const [mdError, setMdError] = useState('');

  const allObjects = kernel.queryContext({ status: 'active' });
  const deletedObjects = kernel.queryContext({ status: 'deleted' });
  // hardening-3：系统事件（nil UUID）计数读**会话裁剪视图**（不下发完整三层/正文）；
  // 视图为空（旧后端）时回退内联历史。
  const sysViews = kernel.getSessionEventViewsByObject('00000000-0000-0000-0000-000000000000');
  const history = sysViews.length
    ? sysViews
    : kernel.getHistory('00000000-0000-0000-0000-000000000000');
  const totalEvents = history.length;

  // P1-3（D3a-2-hardening）：公共 UI 只提供 portable。full_audit 仍是内核/测试能力，
  // 但当前只是“完整明文审计结构”、尚无加密导出封装，因此不提供普通用户下载入口，
  // 避免“优先加密”的措辞让人误以为已经加密。
  async function exportData() {
    if (exportState === 'working') return; // 防重复点击
    setExportState('working');
    try {
      let data: unknown;
      if (experimentalFileStorage && storageMode === 'file') {
        // hardening-3 P0-1：file 模式 renderer 没有完整三层（会话 DTO 缺 body_id/正文），
        // 本地 kernel.exportAll 只会产出无效包；权威 portable 包必须由程序生成（exported 事件
        // 也在程序串行领域写内落账），renderer 拿到包后只负责 Blob 保存。
        const api = (window as unknown as {
          electronAPI?: { gpData?: { exportPortable?(): Promise<{ ok: boolean; data?: unknown; code?: string; message?: string }> } };
        }).electronAPI;
        const res = await api?.gpData?.exportPortable?.();
        if (!res?.ok || !res.data) {
          throw new Error('导出备份失败：' + (res?.code ?? 'EXPORT_UNAVAILABLE') + ' ' + (res?.message ?? ''));
        }
        data = res.data;
      } else {
        // legacy/web：权威在 renderer localStorage（BrowserStorage 是真三层），本地导出可用
        data = kernel.exportAll({ mode: 'portable' });
        commit();
      }
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `成长合伙人-export-便携-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setExportState('idle');
    } catch (err) {
      // hardening-4 P1-B：失败在组件内消化为可见、可重试状态，不向上抛未处理 Promise
      console.error('导出备份失败', err);
      setExportState('error');
    }
  }

  /**
   * D4-4：Markdown 文件集导出。
   *
   * 全部写盘工作在程序完成（目录对话框、序列化、临时目录、校验、原子发布）；
   * renderer 不提交路径、不接触文件内容，只拿结果统计。
   * 目标已存在时程序会拒绝（不覆盖用户已有文件夹），这里如实显示固定文案。
   */
  async function exportMarkdown() {
    if (mdState === 'working') return;
    setMdState('working');
    setMdError('');
    try {
      const api = (window as unknown as {
        electronAPI?: { gpData?: { exportMarkdown?(): Promise<{
          ok: boolean; canceled?: boolean; code?: string; message?: string;
          dir_name?: string; file_count?: number; object_count?: number;
          skipped_count?: number;
        }> } };
      }).electronAPI;
      const res = await api?.gpData?.exportMarkdown?.();
      if (!res) {
        setMdState('error');
        setMdError('当前运行方式不支持 Markdown 导出。');
        return;
      }
      if (res.canceled) {
        // 取消是正常结果，不显示为错误
        setMdState('idle');
        return;
      }
      if (!res.ok) {
        setMdState('error');
        // 程序已给固定脱敏文案；不拼接任何原始异常
        setMdError(res.message ?? '导出未完成，请重试。');
        return;
      }
      setMdResult({
        dir_name: res.dir_name ?? '',
        file_count: res.file_count ?? 0,
        object_count: res.object_count ?? 0,
        skipped_count: res.skipped_count ?? 0,
      });
      setMdState('done');
    } catch {
      setMdState('error');
      setMdError('导出未完成，请重试。');
    }
  }

  // 重置/清空流程不再自动生成 gp:backup-* 明文快照（避免与清除语义冲突）。
  // 想保留记录请先用上方「导出备份」留档；历史明文快照不自动删除，仅在下方盘点告知。
  const legacyBackups = Object.keys(localStorage)
    .filter((k) => k.startsWith('gp:backup-'))
    .sort()
    .reverse();

  const CLEAR_ACTIONS: Array<{
    key: 'growth' | 'ai' | 'prefs' | 'all';
    label: string;
    desc: string;
    danger: boolean;
    run: () => void;
  }> = [
    {
      key: 'growth',
      label: '重置成长内容（本机重置）',
      desc: '移除此电脑上现有的记录与汇总视图。这是本机重置，不是彻底删除；想找回请先做「导出备份」。',
      danger: true,
      run: () => {
        // 统一重置协调器：先收敛/判废 WAL（不能先删 journal 固化半事务），再清业务键
        convergeWalBeforeReset();
        localStorage.removeItem('gp:raw-materials');
        localStorage.removeItem('gp:event-ledger');
        localStorage.removeItem('gp:event-erasable');
        localStorage.removeItem('gp:proposals');
        localStorage.removeItem('gp:view-cache');
        localStorage.removeItem('gp:context-snapshot');
        window.location.reload();
      },
    },
    {
      key: 'ai',
      label: '清除 AI 配置和凭证',
      desc: '删除此电脑上的模型配置，并清除程序加密保存的 API Key（密钥不会出现在导出或普通备份中）。',
      danger: false,
      run: () => {
        localStorage.removeItem('gp:model-config');
        void deleteDesktopKey();
        window.location.reload();
      },
    },
    {
      key: 'prefs',
      label: '重置界面偏好',
      desc: '恢复默认的明暗、浮球形状和动态偏好。',
      danger: false,
      run: () => {
        localStorage.removeItem('gp:appearance');
        localStorage.removeItem('gp:dark');
        window.location.reload();
      },
    },
    {
      key: 'all',
      label: '清空本机全部本地数据',
      desc: '清空这台电脑上的全部数据（含应用内历史快照）。这是范围最大的重置；需要可核对的彻底删除请用下方「彻底删除」。建议先做「导出备份」。',
      danger: true,
      run: () => {
        // 先收敛/判废 WAL，再统一移除全部 gp 键（含 journal、三层、候选桶）
        convergeWalBeforeReset();
        const keys = Object.keys(localStorage).filter((k) => k.startsWith('gp:'));
        for (const k of keys) localStorage.removeItem(k);
        window.location.reload();
      },
    },
  ];

  return (
    <>
      <SectionLabel>数据概览</SectionLabel>
      <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-lg)' }}>
        {[
          { label: '活跃对象', value: allObjects.length },
          { label: '已删除', value: deletedObjects.length },
          { label: '事件记录', value: totalEvents },
        ].map((s) => (
          <div key={s.label} style={{
            flex: 1, textAlign: 'center',
            padding: 'var(--spacing-sm)',
            border: '1px solid var(--color-divider)',
            borderRadius: 'var(--radius-tag)',
          }}>
            <div className="gp-num" style={{ fontSize: 'var(--font-size-stat)', fontFamily: 'var(--font-family-display)' }}>{s.value}</div>
            <div className="gp-section-label">{s.label}</div>
          </div>
        ))}
      </div>

      <SectionLabel>导出</SectionLabel>
      <p className="gp-settings-solid" style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', margin: '0 0 var(--spacing-sm)', lineHeight: 1.6 }}>
        导出备份会把当前记录与关联关系打包；在下方「导入」预览确认后可以恢复到本机。它不含事件内容原文，也不是完整备份恢复。
      </p>
      <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-lg)', flexDirection: 'column' }}>
        <button
          onClick={() => void exportData()}
          disabled={exportState === 'working'}
          className="gp-btn-primary"
          style={{ flex: 1, padding: 'var(--spacing-sm)' }}
        >
          {exportState === 'working' ? '导出中…' : exportState === 'error' ? '导出失败，可重试' : '导出备份（默认）'}
        </button>
        {exportState === 'error' && (
          <div className="gp-settings-solid" style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-accent)', lineHeight: 1.6 }}>
            本次导出备份未完成，可再次点击上方按钮重试。
          </div>
        )}
        {/* D4-4：Markdown 文件集导出（可读、格式公开；程序负责写盘与原子发布） */}
        {experimentalFileStorage && storageMode === 'file' && (
          <>
            <button
              onClick={() => void exportMarkdown()}
              disabled={mdState === 'working'}
              className="gp-btn-secondary"
              style={{ flex: 1, padding: 'var(--spacing-sm)' }}
            >
              {mdState === 'working' ? '导出中…'
                : mdState === 'error' ? 'Markdown 导出失败，可重试'
                  : '导出为 Markdown 文件集'}
            </button>
            {mdState === 'done' && mdResult && (
              <div className="gp-settings-solid" style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
                已导出 {mdResult.object_count} 个对象（共 {mdResult.file_count} 个文件）到
                「{mdResult.dir_name}」。这是可读 Markdown，不含事件内容原文。
              </div>
            )}
            {mdState === 'error' && (
              <div className="gp-settings-solid" style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-accent)', lineHeight: 1.6 }}>
                {mdError}
              </div>
            )}
          </>
        )}
      </div>

      <SectionLabel>导入</SectionLabel>
      <div style={{ marginBottom: 'var(--spacing-lg)' }}>
        <ImportSettings />
      </div>

      <SectionLabel>数据清除（分范围，各自独立）</SectionLabel>
      {legacyBackups.length > 0 && (
        <div className="gp-settings-solid" style={{
          marginBottom: 'var(--spacing-sm)',
          border: '1px dashed var(--color-accent)',
          fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.6,
        }}>
          检测到 {legacyBackups.length} 份旧备份（{legacyBackups.slice(0, 3).map((k) => k.replace('gp:backup-', '')).join('、')}
          {legacyBackups.length > 3 ? ' 等' : ''}），里面还能读到当时的内容。为避免误删不会自动清除；要移除请用下方的「彻底删除」。
        </div>
      )}
      <p className="gp-settings-solid" style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
        下面的重置只作用于这台电脑，不会删掉你已经导出到别处的副本。想留档先「导出备份」；需要彻底删除，用下方「彻底删除」，它会先给你看范围。
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-lg)' }}>
        {CLEAR_ACTIONS.map((action) => (
          <div key={action.key} className="gp-settings-solid" style={{
            border: `var(--stroke-thin) solid ${action.danger ? 'var(--color-accent)' : 'var(--color-divider)'}`,
          }}>
            {confirming === action.key ? (
              <>
                <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-caption)', color: action.danger ? 'var(--color-accent)' : 'var(--color-text-muted)', lineHeight: 1.6 }}>
                  {action.danger ? '本操作会移除上述数据，且不再自动保留应用内快照；要保留请先做「导出备份」。确认继续？' : '确认执行？'}
                </p>
                <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
                  <button onClick={action.run} className="gp-btn-primary" style={{ flex: 1, minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
                    确认执行
                  </button>
                  <button onClick={() => setConfirming(null)} className="gp-btn-secondary" style={{ flex: 1, minHeight: '30px', fontSize: 'var(--font-size-caption)' }}>
                    取消
                  </button>
                </div>
              </>
            ) : (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
                <div style={{ minWidth: 0 }}>
                  <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: action.danger ? 'var(--color-accent)' : 'var(--color-ink)', fontWeight: 600 }}>
                    {action.label}
                  </p>
                  <p style={{ margin: '2px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.5 }}>
                    {action.desc}
                  </p>
                </div>
                <button
                  onClick={() => setConfirming(action.key)}
                  className="gp-btn-secondary"
                  style={{ flexShrink: 0, minHeight: '28px', padding: '2px 10px', fontSize: 'var(--font-size-caption)' }}
                >
                  {action.danger ? '清除…' : '重置'}
                </button>
              </div>
            )}
          </div>
        ))}
      </div>

      <ErasurePanel />

      <div className="gp-settings-solid" style={{
        marginTop: 'var(--spacing-lg)',
        borderLeft: '3px solid var(--color-accent)',
        fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.6,
      }}>
        数据只保存在这台电脑。换设备前用「导出备份」留档，回来后用「导入」恢复。你已经复制到别处的副本不受本页影响。
      </div>
    </>
  );
}
