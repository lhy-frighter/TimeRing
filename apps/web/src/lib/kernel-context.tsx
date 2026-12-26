// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

/**
 * KernelContext — provides Kernel + ModelGateway singletons to React tree.
 * Also exposes a refresh counter so pages re-render after data changes.
 *
 * M3 存储模式（主进程权威，评审 P0-1 修正）：renderer 只能经 StorageSession 读取
 * mode（'file' | 'legacy'），一次会话固定、无任何切换通道；gp:flags 不参与后端选择。
 * - file 模式（实验）：启动水合主进程投影，业务写走 gp:data:command 领域命令，
 *   回执驱动"已保存"；未迁移写入显式 ERR_NOT_MIGRATED；localStorage 业务键冻结。
 * - legacy 模式（默认）：BrowserStorageAdapter 权威路径，行为与历史版本一致。
 * - 密钥（两种模式相同）：主进程 safeStorage；渲染进程零明文（M0.5）。
 */
import { createContext, useContext, useState, useCallback, useRef, useEffect, type ReactNode } from 'react';
import { Kernel } from '@growth-partner/kernel';
import { ModelGateway, ModelLevel } from '@growth-partner/model-gateway';
import { BrowserStorageAdapter } from './browser-storage';
import { MainProcessAdapter, type RemoteCommit, type StorageSession } from './mp-storage';
import {
  isDesktop,
  desktopKeyStatus,
  saveDesktopKey,
  desktopProxyFetch,
  registerDesktopEndpoints,
} from './secure-keys';
import {
  draftsFromSession,
  reconcileDrafts,
  deleteActionDraft,
  type ActionDraft,
} from './action-drafts';

export interface ModelConfigInput {
  deepseekApiKey?: string;
  deepseekBaseUrl?: string;
  deepseekModel?: string;
  ollamaBaseUrl?: string;
  ollamaModel?: string;
}

interface KernelContextValue {
  kernel: Kernel;
  gateway: ModelGateway;
  version: number;
  commit: () => void;
  modelLevel: ModelLevel;
  updateModelConfig: (config: ModelConfigInput) => Promise<void>;
  modelConfig: { deepseekApiKey: string; deepseekBaseUrl: string; deepseekModel: string; ollamaBaseUrl: string; ollamaModel: string };
  desktop: boolean;
  secureKeyStatus: { hasKey: boolean; encryptionAvailable: boolean } | null;
  /** 存储模式（主进程权威，一次会话固定；'pending' = 启动中） */
  storageMode: 'file' | 'legacy' | 'pending';
  /** 实验文件空间（storageMode==='file'）：业务读写只走主进程 */
  experimentalFileStorage: boolean;
  /** 回执驱动读模型更新（收到主进程回执后调用） */
  applyRemoteCommit: (remote: RemoteCommit) => void;
  /** 重水合主进程投影（VERSION_CONFLICT/INVALID_STATE 后；同一意图同一幂等键继续） */
  rehydrateSession: () => Promise<void>;
  /** 未落盘草稿（实验模式；来自主进程草稿区，重启对账后剩余） */
  actionDrafts: ActionDraft[];
  setActionDrafts: (list: ActionDraft[]) => void;
}

const MODEL_CONFIG_KEY = 'gp:model-config';

function loadModelConfig() {
  const defaults = {
    deepseekApiKey: '',
    deepseekBaseUrl: 'https://api.deepseek.com',
    deepseekModel: 'deepseek-chat',
    ollamaBaseUrl: 'http://localhost:11434',
    ollamaModel: 'qwen2.5:7b',
  };
  try {
    const raw = localStorage.getItem(MODEL_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      // 安全铁律：localStorage 里永远没有密钥（M0.5）
      const { deepseekApiKey: _ignored, ...nonSecret } = parsed;
      void _ignored;
      return { ...defaults, ...nonSecret, deepseekApiKey: '' };
    }
  } catch { /* ignore */ }
  return defaults;
}

const KernelContext = createContext<KernelContextValue | null>(null);

export function KernelProvider({ children }: { children: ReactNode }) {
  const desktop = isDesktop();
  // 存储模式由主进程决定（StorageSession.mode，一次会话固定）；renderer 只读不写（评审 P0-1）
  const [storageMode, setStorageMode] = useState<'file' | 'legacy' | 'pending'>(desktop ? 'pending' : 'legacy');
  const experimental = desktop && storageMode === 'file';

  const kernelRef = useRef<Kernel>();
  const adapterRef = useRef<MainProcessAdapter | null>(null);
  const gatewayRef = useRef<ModelGateway>();
  /** 最近一次见到的主进程权威 generation（擦除/他窗写入会递增） */
  const generationRef = useRef<number | null>(null);
  const refreshInFlightRef = useRef(false);

  const [bootReady, setBootReady] = useState(!desktop);
  const [bootError, setBootError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<ActionDraft[]>([]);

  if (!desktop && !kernelRef.current) {
    const storage = new BrowserStorageAdapter();
    kernelRef.current = new Kernel({ storage });
  }
  if (!gatewayRef.current) {
    const cfg = loadModelConfig();
    gatewayRef.current = new ModelGateway({
      deepseekApiKey: undefined,
      deepseekBaseUrl: cfg.deepseekBaseUrl,
      deepseekModel: cfg.deepseekModel,
      ollamaBaseUrl: cfg.ollamaBaseUrl,
      ollamaModel: cfg.ollamaModel,
    });
  }

  const [version, setVersion] = useState(0);
  const [modelLevel, setModelLevel] = useState<ModelLevel>(ModelLevel.Level0);
  const [modelConfig, setModelConfig] = useState(loadModelConfig);
  const [secureKeyStatus, setSecureKeyStatus] = useState<{ hasKey: boolean; encryptionAvailable: boolean } | null>(null);

  const commit = useCallback(() => {
    kernelRef.current!.flush();
    setVersion((v) => v + 1);
  }, []);

  /** 回执驱动读模型更新（收到主进程回执后调用） */
  const applyRemoteCommit = useCallback((remote: RemoteCommit) => {
    adapterRef.current?.applyRemoteCommit(remote);
    setVersion((v) => v + 1);
  }, []);

  /** 启动：向主进程取 StorageSession（mode/schema_version/generation/投影/草稿）。
   *  file 模式 → 水合只读适配器 + 草稿对账；legacy 模式 → 旧 localStorage 权威路径（行为不变）。 */
  const boot = useCallback(async (isCancelled: () => boolean) => {
    type SessionDraft = { draft_id: string; submission_idempotency_key?: string | null; title: string; due_date?: string | null; created_at: string };
    const api = (window as unknown as { electronAPI?: { gpData?: { session(): Promise<StorageSession & { drafts?: SessionDraft[] }> } } }).electronAPI;
    const session = await api?.gpData?.session();
    if (isCancelled()) return;
    if (!session?.ok) {
      setBootError(session?.code ?? 'session-unavailable');
      return;
    }
    setStorageMode(session.mode);
    // 记录主进程权威 generation，供后续变化检测（擦除收敛 / 他窗写入 → 刷新只读读模型）
    generationRef.current = typeof session.generation === 'number' ? session.generation : null;
    if (session.mode === 'file') {
      const adapter = new MainProcessAdapter(session);
      adapterRef.current = adapter;
      kernelRef.current = new Kernel({ storage: adapter });
      // 草稿对账：幂等键命中 → 已提交，删主进程草稿；其余保留待重试。
      // D3a-3-2：对账键用主进程台账端口（精确含 submission key；事件 link 键带 :i 后缀不作对账依据）。
      const keys = new Set<string>(
        session.idempotency_keys ??
          (typeof adapter.getIdempotencyKeys === 'function' ? adapter.getIdempotencyKeys() : []),
      );
      const { remaining, committed } = reconcileDrafts(draftsFromSession(session.drafts ?? []), keys);
      for (const d of committed) {
        // reconcileDrafts 只把带 submission key 的草稿判为已提交；这里收窄类型后删除
        if (typeof d.submissionIdempotencyKey === 'string') await deleteActionDraft(d.submissionIdempotencyKey);
      }
      setDrafts(remaining);
    } else {
      // legacy：localStorage 权威路径（正式自用数据，行为与迁移前完全一致）
      if (!kernelRef.current) {
        kernelRef.current = new Kernel({ storage: new BrowserStorageAdapter() });
      }
    }
    setBootReady(true);
  }, []);

  /** 重水合主进程投影（ERR_VERSION_CONFLICT / ERR_INVALID_STATE 后）：同一意图、同一幂等键继续 */
  const rehydrateSession = useCallback(async () => {
    await boot(() => false);
  }, [boot]);

  useEffect(() => {
    if (desktop) {
      let cancelled = false;
      boot(() => cancelled).catch((e) => {
        if (!cancelled) setBootError(String(e));
      });
      return () => {
        cancelled = true;
      };
    }
    gatewayRef.current!.detectLevel().then(setModelLevel).catch(() => {});
  }, [desktop, boot]);

  /** 变化时只更新读模型：直接应用本轮已成功取回的快照（不二次取、不重跑草稿对账、不置启动错误）。
   *  适配器内置顺序守卫：旧快照晚到会被跳过（返回 false），此时不通知 React 重渲染，
   *  避免刚保存/刚合入的较新读模型被倒退覆盖。 */
  const applySnapshot = useCallback((s: StorageSession) => {
    const applied = adapterRef.current?.applySessionSnapshot(s);
    if (applied) setVersion((v) => v + 1);
  }, []);

  /** 主进程权威状态变化检测（只读读模型保鲜，仅实验文件空间启用）。
   *  擦除等主进程事务收敛后会递增 store generation，但不会产生 renderer 回执；
   *  这里轮询 generation，发现变化即把**本轮已成功读到的快照**直接合并进只读读模型——
   *  不二次取快照、不重跑启动草稿对账（对账只属于原启动流程）、失败不置 bootError：
   *  页面保持可用，下轮重试；基线未推进，恢复后凭 generation 差自动追上权威状态。 */
  useEffect(() => {
    if (!desktop || !experimental) return; // legacy 权威在 renderer 本地，无需保鲜
    const api = (window as unknown as { electronAPI?: { gpData?: { session(): Promise<StorageSession> } } }).electronAPI;
    if (!api?.gpData) return;
    const timer = setInterval(() => {
      if (refreshInFlightRef.current) return;
      refreshInFlightRef.current = true;
      void (async () => {
        try {
          const s = await api.gpData!.session();
          // 读取失败/非 file 会话：保留当前页面与已有读模型，不重置基线，下轮重试
          if (!s?.ok || s.mode !== 'file' || !s.projection) return;
          const gen = typeof s.generation === 'number' ? s.generation : null;
          if (gen === null) return;
          // 基线尚未建立（首 boot 未完成）：只记录基线，不重建读模型
          if (generationRef.current === null) { generationRef.current = gen; return; }
          // 未变化：无需刷新
          if (gen === generationRef.current) return;
          // 变化：直接应用本轮已成功读到的快照，只更新读模型
          applySnapshot(s);
          generationRef.current = gen;
        } catch { /* 后台读取失败忽略：保留页面，下轮重试 */ } finally {
          refreshInFlightRef.current = false;
        }
      })();
    }, 4000);
    return () => clearInterval(timer);
  }, [desktop, experimental, applySnapshot]);

  const updateModelConfig = useCallback(async (config: ModelConfigInput) => {
    if (desktop && config.deepseekApiKey && config.deepseekApiKey.trim()) {
      const res = await saveDesktopKey(config.deepseekApiKey.trim());
      if (!res.ok) throw new Error(`密钥保存失败: ${res.error ?? 'unknown'}`);
    }
    const nonSecret = {
      deepseekBaseUrl: config.deepseekBaseUrl ?? modelConfig.deepseekBaseUrl,
      deepseekModel: config.deepseekModel ?? modelConfig.deepseekModel,
      ollamaBaseUrl: config.ollamaBaseUrl ?? modelConfig.ollamaBaseUrl,
      ollamaModel: config.ollamaModel ?? modelConfig.ollamaModel,
    };
    const newConfig = { ...modelConfig, ...nonSecret, deepseekApiKey: '' };
    setModelConfig(newConfig);
    try { localStorage.setItem(MODEL_CONFIG_KEY, JSON.stringify(nonSecret)); } catch { /* ignore */ }

    if (desktop) {
      const status = await desktopKeyStatus();
      setSecureKeyStatus(status);
      await registerDesktopEndpoints([newConfig.deepseekBaseUrl]);
      gatewayRef.current!.updateConfig({
        deepseekApiKey: undefined,
        deepseekHasApiKey: status?.hasKey ?? false,
        deepseekFetchImpl: desktopProxyFetch() ?? undefined,
        deepseekBaseUrl: newConfig.deepseekBaseUrl,
        deepseekModel: newConfig.deepseekModel,
        ollamaBaseUrl: newConfig.ollamaBaseUrl,
        ollamaModel: newConfig.ollamaModel,
      });
    } else {
      gatewayRef.current!.updateConfig({
        deepseekApiKey: undefined,
        deepseekHasApiKey: false,
        ollamaBaseUrl: newConfig.ollamaBaseUrl,
        ollamaModel: newConfig.ollamaModel,
      });
    }
    const level = await gatewayRef.current!.detectLevel();
    setModelLevel(level);
  }, [modelConfig, desktop]);

  // 桌面端：注入密钥状态与代理 fetch 后再探测能力等级（仅挂载一次）
  const keyBootRef = useRef(false);
  useEffect(() => {
    if (!desktop || keyBootRef.current) return;
    keyBootRef.current = true;
    (async () => {
      const status = await desktopKeyStatus();
      setSecureKeyStatus(status);
      await registerDesktopEndpoints([modelConfig.deepseekBaseUrl]);
      gatewayRef.current!.updateConfig({
        deepseekHasApiKey: status?.hasKey ?? false,
        deepseekFetchImpl: desktopProxyFetch() ?? undefined,
      });
      setModelLevel(await gatewayRef.current!.detectLevel());
    })().catch(() => {});
  }, [desktop]);

  // 桌面端未就绪/失败：不放行半水合页面（M3 第一原则）
  if (desktop && !bootReady) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'var(--font-family-body)' }}>
        正在连接实验文件空间……
      </div>
    );
  }
  if (desktop && bootError) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'center', justifyContent: 'center', padding: 24, textAlign: 'center' }}>
        <p style={{ margin: 0, fontWeight: 600 }}>实验文件空间启动失败</p>
        <p style={{ margin: 0, fontSize: 13, opacity: 0.75, maxWidth: 420 }}>
          错误：{bootError}。为避免数据分裂，实验模式未放行页面。
        </p>
      </div>
    );
  }

  return (
    <KernelContext.Provider
      value={{
        kernel: kernelRef.current!,
        gateway: gatewayRef.current!,
        version,
        commit,
        modelLevel,
        updateModelConfig,
        modelConfig,
        desktop,
        secureKeyStatus,
        storageMode,
        experimentalFileStorage: experimental,
        applyRemoteCommit,
        rehydrateSession,
        actionDrafts: drafts,
        setActionDrafts: setDrafts,
      }}
    >
      {children}
    </KernelContext.Provider>
  );
}

export function useKernel(): KernelContextValue {
  const ctx = useContext(KernelContext);
  if (!ctx) throw new Error('useKernel must be used within KernelProvider');
  return ctx;
}
