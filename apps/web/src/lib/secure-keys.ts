// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

/**
 * 安全密钥处理（M0.5）——渲染进程零明文。
 *
 * 桌面形态：API Key 只存在主进程 safeStorage 加密文件（gp-keys.bin），
 *   渲染进程经白名单 IPC 写入/查询状态/代理调用，永远读不到明文。
 * Web 调试形态：按计划放弃云模型（Level 2），不再保存任何密钥。
 *
 * 迁移事务（约束：失败不得静默删除）：
 *   读旧明文 → 主进程加密保存 → 写后验证 → 才删 localStorage 旧明文；
 *   任一步失败 → 保留旧明文并显式报告，绝不双丢。
 */

export interface SecureKeyStatus {
  hasKey: boolean;
  encryptionAvailable: boolean;
}

interface ElectronAPI {
  gpSecure?: {
    setKey(plain: string): Promise<{ ok: boolean; hasKey?: boolean; error?: string }>;
    keyStatus(): Promise<SecureKeyStatus & { trusted?: boolean }>;
    deleteKey(): Promise<{ ok: boolean; error?: string }>;
    registerEndpoints(urls: string[]): Promise<{ ok: boolean; error?: string }>;
    openaiProxy(url: string, body: string): Promise<{ ok: boolean; status: number; text: string }>;
  };
}

export function isDesktop(): boolean {
  return typeof window !== 'undefined' && Boolean((window as unknown as { electronAPI?: ElectronAPI }).electronAPI?.gpSecure);
}

function electronAPI(): ElectronAPI['gpSecure'] | undefined {
  return (window as unknown as { electronAPI?: ElectronAPI }).electronAPI?.gpSecure;
}

const MODEL_CONFIG_KEY = 'gp:model-config';

interface LegacyModelConfig {
  deepseekApiKey?: string;
  deepseekBaseUrl?: string;
  deepseekModel?: string;
  ollamaBaseUrl?: string;
  ollamaModel?: string;
}

function readLegacyConfig(): LegacyModelConfig | null {
  try {
    const raw = localStorage.getItem(MODEL_CONFIG_KEY);
    return raw ? (JSON.parse(raw) as LegacyModelConfig) : null;
  } catch {
    return null;
  }
}

/**
 * 启动时迁移旧明文密钥。返回：
 *   'migrated'   已安全迁移并清除明文
 *   'clean'      无需迁移（无旧明文，或 web 形态已清除）
 *   'kept'       迁移失败——旧明文保留（不静默删除），等待用户重试
 */
export async function migrateLegacyKey(): Promise<'migrated' | 'clean' | 'kept'> {
  const cfg = readLegacyConfig();
  const legacyKey = cfg?.deepseekApiKey?.trim();

  if (!isDesktop()) {
    if (cfg?.deepseekApiKey?.trim()) {
      const { deepseekApiKey: _dropped, ...rest } = cfg;
      void _dropped;
      localStorage.setItem(MODEL_CONFIG_KEY, JSON.stringify(rest));
      console.info('[secure-keys] Web 形态不支持云模型：已清除浏览器明文密钥');
    }
    return 'clean';
  }

  if (!cfg || !legacyKey) return 'clean';

  const gp = electronAPI()!;
  // 1. 写入主进程（内部含写后验证）
  const setRes = await gp.setKey(legacyKey);
  if (!setRes.ok) {
    console.error('[secure-keys] 密钥迁移失败（保留明文，未删除）:', setRes.error);
    return 'kept';
  }
  // 2. 独立复核：主进程确已持有密钥
  const status = await gp.keyStatus();
  if (!status.hasKey) {
    console.error('[secure-keys] 写后验证失败（保留明文，未删除）');
    return 'kept';
  }
  // 3. 全部成功——才允许删除旧明文
  const { deepseekApiKey: _dropped, ...rest } = cfg;
  void _dropped;
  localStorage.setItem(MODEL_CONFIG_KEY, JSON.stringify(rest));
  console.info('[secure-keys] 旧明文密钥已迁移至主进程 safeStorage 并从渲染进程清除');
  return 'migrated';
}

/** 查询桌面密钥状态（非桌面返回 null） */
export async function desktopKeyStatus(): Promise<SecureKeyStatus | null> {
  if (!isDesktop()) return null;
  try {
    const s = await electronAPI()!.keyStatus();
    return { hasKey: s.hasKey, encryptionAvailable: s.encryptionAvailable };
  } catch {
    return null;
  }
}

/** 保存新密钥到主进程（仅桌面） */
export async function saveDesktopKey(plain: string): Promise<{ ok: boolean; error?: string }> {
  if (!isDesktop()) return { ok: false, error: 'not-desktop' };
  return electronAPI()!.setKey(plain);
}

/**
 * 桌面网络代理 fetch：请求转主进程（主进程注入 Authorization），响应包装成 Response。
 * 渲染进程全程不接触密钥。调用前应先 registerDesktopEndpoints(baseUrl)。
 */
export function desktopProxyFetch(): ((url: string, init?: RequestInit) => Promise<Response>) | null {
  if (!isDesktop()) return null;
  const gp = electronAPI()!;
  return async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    const res = await gp.openaiProxy(url, body);
    return new Response(res.text, { status: res.status });
  };
}

/** 登记允许代理的 OpenAI 兼容端点（非密文；仅 https，主进程再校验一次） */
export async function registerDesktopEndpoints(baseUrls: string[]): Promise<boolean> {
  if (!isDesktop()) return false;
  const res = await electronAPI()!.registerEndpoints(baseUrls.filter(Boolean));
  return res.ok;
}

/** 删除主进程密钥（四范围清除"AI 凭证"用） */
export async function deleteDesktopKey(): Promise<boolean> {
  if (!isDesktop()) return false;
  const res = await electronAPI()!.deleteKey();
  return res.ok;
}
