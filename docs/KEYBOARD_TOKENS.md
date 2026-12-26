# 键盘交互令牌（Keyboard Tokens）

> 全项目快捷键与按键模式的唯一事实来源。
> 代码定义：`apps/web/src/lib/keyboard.ts`
> 更新快捷键时：改 `keyboard.ts` 中的常量 → 组件引用自动生效 → 同步更新本文档的「当前绑定」表。

---

## 一、设计原则

### 1.1 三层按键体系

| 层级 | 作用域 | 特征 | 示例 |
|---|---|---|---|
| **全局层** | 任何页面、任何焦点 | `mod + 字母`，不干扰输入 | `Ctrl+K` 快速记录 |
| **弹窗层** | 模态框/抽屉打开时 | 单键或 `Esc`，优先关闭和提交 | `Esc` 关闭、`Enter` 接受 |
| **表单层** | 输入框聚焦时 | `Enter` 提交 / `Shift+Enter` 换行 / `mod+Enter` 多行提交 | 对话输入框 |

### 1.2 修饰键规则

- **mod** = `Ctrl`（Windows/Linux）或 `Cmd`（Mac），代码用 `isMod(e)` 判断
- 全局快捷键**必须带 mod**，避免与输入冲突
- 弹窗内的单键快捷键（如 `Esc`、`R` 拒绝）**仅在弹窗打开且焦点不在输入框时生效**
- 多行文本框中提交用 `mod+Enter`，`Enter` 保留为换行
- 单行输入框中 `Enter` 直接提交

### 1.3 可发现性

- 全局快捷键在 UI 上有提示（按钮 title、占位符文字）
- 弹窗打开时，可用按键在按钮文字中用括号标注，如「接受（Enter）」
- 不设隐藏快捷键——所有快捷键都应在界面上可发现

### 1.4 可访问性

- `:focus-visible` 有 2px accent 描边（已在 global.css 实现）
- 所有快捷键操作都有对应的鼠标/触摸路径，键盘不是唯一方式
- 不依赖长按、双击等难以发现的手势
- 按键交互遵循 `prefers-reduced-motion`（动效部分，D-007）

---

## 二、当前绑定

### 2.1 全局快捷键

| 令牌 | 按键 | 动作 | 实现位置 | 状态 |
|---|---|---|---|---|
| `KEYS.global.quickRecord` | `Ctrl/Cmd + K` | 打开快速记录弹窗 | App.tsx | ✅ 已实现 |
| `KEYS.global.chat` | `Ctrl/Cmd + J` | 打开对话面板 | App.tsx | ✅ 已实现 |

### 2.2 弹窗/面板通用

| 令牌 | 按键 | 动作 | 实现位置 | 状态 |
|---|---|---|---|---|
| `KEYS.dialog.close` | `Esc` | 关闭当前弹窗/面板 | App.tsx | ✅ 已实现 |

### 2.3 对话面板

| 令牌 | 按键 | 动作 | 实现位置 | 状态 |
|---|---|---|---|---|
| `KEYS.chat.send` | `Enter` | 发送消息（输入框单行） | ChatPanel.tsx | ✅ 已实现 |
| — | `Shift + Enter` | 换行 | ChatPanel.tsx | ✅ 已实现 |
| `KEYS.chat.submitDraft` | `Ctrl/Cmd + Enter` | 提交草稿卡片提案 | ChatPanel.tsx (SedimentCard) | ✅ 已实现 |

### 2.4 快速记录

| 令牌 | 按键 | 动作 | 实现位置 | 状态 |
|---|---|---|---|---|
| `KEYS.form.submit` | `Ctrl/Cmd + Enter` | 保存记录 | QuickRecord.tsx | ✅ 已实现 |
| `KEYS.quickRecord.typeNote` | `1` | 选择「笔记」类型 | QuickRecord.tsx | ✅ 已实现 |
| `KEYS.quickRecord.typeAction` | `2` | 选择「行动」类型 | QuickRecord.tsx | ✅ 已实现 |
| `KEYS.quickRecord.typeGoal` | `3` | 选择「目标」类型 | QuickRecord.tsx | ✅ 已实现 |
| `KEYS.quickRecord.typeQuestion` | `4` | 选择「问题」类型 | QuickRecord.tsx | ✅ 已实现 |
| `KEYS.quickRecord.typeReflection` | `5` | 选择「反思」类型 | QuickRecord.tsx | ✅ 已实现 |

### 2.5 此刻页

| 令牌 | 按键 | 动作 | 实现位置 | 状态 |
|---|---|---|---|---|
| `KEYS.now.completeAction` | `Ctrl/Cmd + Enter` | 确认行动完成（结果弹窗） | NowPage.tsx | ✅ 已实现 |

### 2.6 确认门

| 令牌 | 按键 | 动作 | 实现位置 | 状态 |
|---|---|---|---|---|
| `KEYS.confirmation.accept` | `Enter` | 接受提案 | — | ⬜ 待实现 |
| `KEYS.confirmation.reject` | `R` | 拒绝提案 | — | ⬜ 待实现 |
| `KEYS.confirmation.defer` | `D` | 暂缓提案 | — | ⬜ 待实现 |

---

## 三、使用方式

### 3.1 在组件中引用

```tsx
import { KEYS, matchKey, isMod, isTypingTarget } from '../lib/keyboard';

// 全局快捷键
useEffect(() => {
  function onKey(e: KeyboardEvent) {
    if (matchKey(e, KEYS.global.quickRecord)) {
      e.preventDefault();
      setOpen(true);
    }
  }
  window.addEventListener('keydown', onKey);
  return () => window.removeEventListener('keydown', onKey);
}, []);

// 表单提交
function onKeyDown(e: React.KeyboardEvent) {
  if (matchKey(e, KEYS.form.submit)) {
    e.preventDefault();
    submit();
  }
}
```

### 3.2 添加新快捷键

1. 在 `keyboard.ts` 的 `KEYS` 对象中添加令牌
2. 选择正确的层级（global / dialog / form / scope）
3. 在组件中用 `matchKey(e, KEYS.xxx)` 判断
4. 在本文档「当前绑定」表中添加一行
5. 检查是否与已有绑定冲突（见第四节冲突表）

### 3.3 弹窗内单键快捷键的防护

弹窗内的单键快捷键（如 `R` 拒绝、`D` 暂缓）必须检查焦点不在输入框：

```tsx
function onKey(e: KeyboardEvent) {
  if (isTypingTarget(e)) return; // 输入框中不触发单键快捷键
  if (matchKey(e, KEYS.confirmation.reject)) { ... }
}
```

---

## 四、按键冲突排查表

新增快捷键前检查：

| 按键 | 已占用 | 说明 |
|---|---|---|
| `Ctrl/Cmd + K` | ✅ 快速记录 | 常见于命令面板，符合用户预期 |
| `Ctrl/Cmd + J` | ✅ 对话面板 | — |
| `Ctrl/Cmd + Enter` | ✅ 表单提交 | 多行文本框通用提交 |
| `Enter` | ✅ 发送/接受 | 上下文相关 |
| `Esc` | ✅ 关闭弹窗 | 浏览器通用约定 |
| `Shift + Enter` | ✅ 换行 | 通用约定 |
| `1–5` | ✅ 快速记录类型选择 | 仅弹窗打开时 |
| `R` / `D` | ✅ 确认门拒绝/暂缓 | 仅弹窗打开且非输入时 |
| `Ctrl/Cmd + N` | ❌ 未占用 | 浏览器新建窗口，**禁止使用** |
| `Ctrl/Cmd + T` | ❌ 未占用 | 浏览器新建标签页，**禁止使用** |
| `Ctrl/Cmd + W` | ❌ 未占用 | 浏览器关闭标签页，**禁止使用** |
| `Ctrl/Cmd + F` | ❌ 未占用 | 浏览器查找，未来搜索功能可用 |
| `Ctrl/Cmd + /` | ❌ 未占用 | 可用于显示快捷键帮助 |
| `Ctrl/Cmd + ,` | ❌ 未占用 | 可用于设置（常见约定） |
| `G` then `G` | ❌ 未占用 | 可用于回到顶部（vim 风格，低优先级） |

---

## 五、规划中（Backlog）

| 按键 | 动作 | 优先级 | 备注 |
|---|---|---|---|
| `Enter` / `R` / `D` | 确认门按键操作 | P1 | 需防输入框冲突 |
| `Ctrl/Cmd + /` | 显示快捷键帮助浮层 | P2 | 可发现性 |
| `Tab` / `Shift+Tab` | 弹窗内焦点陷阱 | P2 | 可访问性 |
| `Ctrl/Cmd + Enter` | 全局快速记录直接保存 | P2 | 弹窗已打开时 |
| 语音输入 | `长按空格` 或 `Ctrl/Cmd + Space` | v2 | Web Speech API |

---

## 六、与 SEQUENCE OS 的差异

SEQUENCE OS 以语音球为核心交互，键盘是辅助。成长合伙人以文本输入为主，键盘快捷键是核心效率手段：

- SEQUENCE OS：语音优先 → 我们：文本优先 + 快捷键加速
- SEQUENCE OS：全局语音球 → 我们：`Ctrl+K` 全局快速记录（同等地位，不同形态）
- 不照搬语音交互，但保留"零摩擦唤起"原则
