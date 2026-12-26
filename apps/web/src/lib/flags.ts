// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

/**
 * gp:flags — 功能开关机制（M2A 建立）。
 *
 * 存储：localStorage `gp:flags`，JSON 对象 { flagName: boolean }。
 * 语义：
 *   - 每个开关有默认值；未设置时读默认值；
 *   - setFlag 后立即持久化，下次启动沿用；
 *   - 损坏数据安全降级为默认值（功能开关非关键数据，不抛错）。
 *
 * 边界（0009 后评审 P0-1）：**存储后端模式不由 flags 决定**——权威模式由主进程
 * 在启动时决定（--gp-storage-mode 参数 / D2 后 MigrationLedger），renderer 只能从
 * StorageSession 读取 mode。本机制只承载纯 UI 呈现类开关。
 */
export interface FlagDefaults {
  /** 此刻页「正在做的事」的分领域模式卡（1=显示，0=隐藏） */
  domainModes: boolean;
  /** M3 双轨文件存储开关（仅定义；权威后端选择在主进程，不走 flags） */
  fileStorage: boolean;
}

const FLAGS_KEY = 'gp:flags';

const DEFAULTS: FlagDefaults = {
  domainModes: true,
  fileStorage: false,
};

export type FlagName = keyof FlagDefaults;

/** 读取原始存储（损坏/缺失一律回退空对象，绝不抛错） */
function readRaw(): Partial<Record<FlagName, boolean>> {
  try {
    const raw = localStorage.getItem(FLAGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<Record<FlagName, boolean>>;
    if (parsed && typeof parsed === 'object') return parsed;
    return {};
  } catch {
    return {};
  }
}

function writeRaw(data: Partial<Record<FlagName, boolean>>): void {
  try {
    localStorage.setItem(FLAGS_KEY, JSON.stringify(data));
  } catch {
    /* 存储不可用时开关仅本次会话生效 */
  }
}

/** 读取开关（未设置或损坏 → 默认值） */
export function getFlag(name: FlagName): boolean {
  const stored = readRaw()[name];
  return typeof stored === 'boolean' ? stored : DEFAULTS[name];
}

/** 设置开关（立即持久化） */
export function setFlag(name: FlagName, value: boolean): void {
  const data = readRaw();
  data[name] = value;
  writeRaw(data);
}
