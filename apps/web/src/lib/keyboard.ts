/**
 * 键盘交互令牌（Keyboard Tokens）
 *
 * 全项目唯一的快捷键与按键模式定义。
 * 更新快捷键时只需改此文件，所有组件引用这里的常量。
 *
 * 命名规范：
 *   KEYS.global.*    — 全局快捷键（任何页面可用）
 *   KEYS.dialog.*    — 弹窗/面板内通用按键
 *   KEYS.form.*      — 表单/输入框通用按键
 *   KEYS.scope.*     — 特定作用域按键
 *
 * 平台差异：
 *   mod = Ctrl（Windows/Linux）或 Cmd（Mac），运行时用 isMod() 判断
 */

/** 判断事件是否按下了修饰键（Ctrl 或 Cmd） */
export function isMod(e: KeyboardEvent | React.KeyboardEvent): boolean {
  return e.ctrlKey || e.metaKey;
}

/** 判断事件是否来自可输入元素（input/textarea/contenteditable） */
export function isTypingTarget(e: KeyboardEvent | React.KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  const tag = t.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || t.isContentEditable;
}

// ─── 按键令牌 ─────────────────────────────────────────────

export const KEYS = {
  /** 全局快捷键 — 任何页面、任何焦点位置可用 */
  global: {
    /** 唤起快速记录 */
    quickRecord: { mod: true, key: 'k', label: 'Ctrl/Cmd + K', desc: '快速记录' },
    /**
     * 唤起全局搜索。
     *
     * 为什么不是 Ctrl/Cmd + K：那个键已被「快速记录」占用，并且此刻页的空态文案
     * 长期在教用户「用 Ctrl+K 记一件」——快捷键的既有教学不能被新功能抢走。
     * 这里取同一键位加 Shift（大写 K 是浏览器带 Shift 时 e.key 的实际取值）。
     */
    search: { mod: true, shift: true, key: 'K', label: 'Ctrl/Cmd + Shift + K', desc: '搜索全部内容' },
    /** 唤起对话面板 */
    chat: { mod: true, key: 'j', label: 'Ctrl/Cmd + J', desc: '对话与思考' },
  },

  /** 弹窗/抽屉/模态框通用 */
  dialog: {
    /** 关闭当前弹窗/面板 */
    close: { key: 'Escape', label: 'Esc', desc: '关闭弹窗' },
  },

  /** 表单与输入框通用 */
  form: {
    /** 提交（多行输入框中需要 mod 组合，避免与换行冲突） */
    submit: { mod: true, key: 'Enter', label: 'Ctrl/Cmd + Enter', desc: '提交' },
    /** 单行输入框直接提交 */
    submitInline: { key: 'Enter', label: 'Enter', desc: '提交' },
    /** 多行输入框换行 */
    newline: { shift: true, key: 'Enter', label: 'Shift + Enter', desc: '换行' },
  },

  /** 快速记录弹窗内 */
  quickRecord: {
    /** 数字键 1-5 选择记录类型 */
    typeNote: { key: '1', label: '1', desc: '笔记' },
    typeAction: { key: '2', label: '2', desc: '行动' },
    typeGoal: { key: '3', label: '3', desc: '目标' },
    typeQuestion: { key: '4', label: '4', desc: '问题' },
    typeReflection: { key: '5', label: '5', desc: '反思' },
  },

  /** 对话面板内 */
  chat: {
    /** 输入框发送（单行 Enter，Shift+Enter 换行） */
    send: { key: 'Enter', label: 'Enter', desc: '发送消息' },
    /** 草稿卡片提交 */
    submitDraft: { mod: true, key: 'Enter', label: 'Ctrl/Cmd + Enter', desc: '提交提案' },
  },

  /** 此刻页 */
  now: {
    /** 行动完成弹窗提交结果 */
    completeAction: { mod: true, key: 'Enter', label: 'Ctrl/Cmd + Enter', desc: '确认完成' },
  },

  /** 确认门 */
  confirmation: {
    /** 接受当前提案 */
    accept: { key: 'Enter', label: 'Enter', desc: '接受' },
    /** 拒绝当前提案 */
    reject: { key: 'r', label: 'R', desc: '拒绝' },
    /** 暂缓当前提案 */
    defer: { key: 'd', label: 'D', desc: '暂缓' },
  },
} as const;

/** 按键令牌类型 */
export type KeyToken = { mod?: boolean; shift?: boolean; key: string; label: string; desc: string };

/**
 * 判断键盘事件是否匹配某个按键令牌。
 *
 * @example
 * if (matchKey(e, KEYS.form.submit)) { e.preventDefault(); submit(); }
 */
export function matchKey(e: KeyboardEvent | React.KeyboardEvent, token: KeyToken): boolean {
  if (e.key !== token.key) return false;
  if (token.mod && !isMod(e)) return false;
  if (!token.mod && isMod(e)) return false;
  if (token.shift && !e.shiftKey) return false;
  if (!token.shift && e.shiftKey && token.key === 'Enter') return false; // Enter 不带 shift 才算 submitInline
  return true;
}

/** 获取当前平台的修饰键符号（用于 UI 提示） */
export function modLabel(): string {
  // 简单平台判断：Mac 显示 ⌘，其他显示 Ctrl
  if (typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)) {
    return '⌘';
  }
  return 'Ctrl';
}
