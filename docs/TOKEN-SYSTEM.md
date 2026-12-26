# 设计令牌系统 v5「墨与液态玻璃」· 使用指南

> 面向后续开发：新增界面、按钮、卡片、弹窗等 UI 时，照本文件取用令牌，不要发明新的视觉值。
> 唯一事实来源：`apps/web/src/styles/tokens.css`。本文件只讲「怎么用」，视觉值的定义一律以代码为准。
> 方向契约（理念/访谈定案/技术路由）见 `docs/DESIGN.md`（D-01~D-25）。

---

## 1. 三层结构：你只能用第 2、3 层

```
LAYER 1 · 基础层   --palette-vermilion-500 / --step-body / --space-md / --z-modal
                   原料。只在 tokens.css 内部被语义层引用，组件里禁止直接使用。

LAYER 2 · 语义层   --color-paper / --color-ink / --color-accent / --glass-fill / --hourglass-sand
                   深浅映射。.dark 只覆盖色彩类（含玻璃组/沙漏签名色）；版式/动效/层级全主题共享。

LAYER 3 · 组件层   --btn-* / --card-* / --input-* / --orb-* / --glass-* / --hourglass-*（时长）/ --focus-ring
                   现成配方。做按钮就取 --btn-*，做浮层卡就取 --glass-*。
```

判断用哪层：写的是「这个元件是什么角色」→ 第 3 层；「这个角色的颜色/字号」→ 第 2 层。
如果你发现自己在组件里写 `#C84B2B` 或 `11px`，停下来，回 tokens.css 加令牌。

## 2. 主题规则（只需记住四条）

1. **单一主题，浅色默认**：语义层写在 `:root`，深色只写 `.dark { }` 覆盖色彩。旧「可插拔主题架构」
   与墨纸/星渊两套主题已删；`data-theme` 属性不再有样式消费者（存量写入无害，S2/S3 已清理 UI 项）。
2. **点缀色只有一个入口**：一切强调色引用 `var(--color-accent)`（浅=朱 #C84B2B，深=#E0603A）。
   运行时外观设置会整体覆盖它；派生量 `--color-accent-strong/-soft/-wash` 由 color-mix 自动跟随。
3. **状态色**：成功 `--color-success`（苔绿），危险=`--color-danger`（与朱同源），信息 `--color-info`。
   朱是全站最重的颜色，用量克制。
4. **对比度红线**：muted `#6F6A62`（浅）/`#A8A294`（深）是 D-14 修复值，不得改回浅灰。

## 3. 新增界面配方（直接照抄）

### 3.1 页面骨架

```tsx
<main style={{
  padding: 'var(--spacing-md) var(--spacing-xl) 120px',
  maxWidth: 'var(--layout-content-max)',
  margin: '0 auto',
}}>
  {/* 区块间距 var(--spacing-lg)；大段落之间 var(--spacing-section) */}
</main>
```

### 3.2 分区（v5 编辑部式，替代旧卡片盒）

```tsx
<section className="gp-section">          {/* 发丝顶线 + 内部纵向呼吸 */}
  <SectionHeader label="区块名" />         {/* 字距 caps 标签；编号徽章可选（传 n 才显示） */}
  ...
</section>
```

- 高亮/待确认分区 → `className="gp-section gp-section-accent"`（顶线转朱）
- 统计行 → `.gp-stats` + `.gp-stat`（大数字）+ `.gp-stat-sep`（发丝竖线），无盒
- 玻璃主角卡（一页至多一个，浮在沙漏背景上）→ `<Card className="gp-card-featured">`
- 空态占位 → `<Card dashed>`；情感倾斜卡 `.gp-card-emotional` 保留但 v5 默认不用

### 3.3 列表行（编辑型目录）

```tsx
<div className="gp-row">
  <span className="gp-row-index">01</span>
  <span className="gp-row-title">条目标题（Fraunces）</span>
  <span className="gp-row-meta">元信息（右侧、字距 caps）</span>
</div>
```

### 3.4 按钮

```tsx
<button className="gp-btn-primary">主操作（每屏最多一个）</button>
<button className="gp-btn-secondary">次操作</button>
<button className="gp-btn-ghost">弱操作 / 行内操作</button>
```

v5 主按钮 = **墨底纸字**（编辑感；深色自动反转为米底墨字），hover 走 `--btn-bg-primary-hover`
（向朱微暖）。确认门四等权按钮是例外——全部同权，不得给"接受"加高亮。

### 3.5 弹窗

```tsx
<div style={{ position: 'fixed', inset: 0, zIndex: 'var(--z-modal)',
              backgroundColor: 'color-mix(in srgb, var(--color-ink) 25%, transparent)' }}
     onClick={onClose}>
  <div className="gp-panel-frosted gp-panel-enter" onClick={(e) => e.stopPropagation()}>
    {/* 标题、内容、按钮 */}
  </div>
</div>
```

层级只从令牌取（`--z-nav … --z-settings`）；确认门在 `--z-gate`。浮层卡 = 玻璃层配方
（填充+高光边+落影，`--glass-underlay` 护浅色可读性）；**玻璃层禁 backdrop-blur**（材质三分区纪律）。

### 3.6 输入框

- 表单输入 → `className="gp-input"`（kraft 底 + 底部虚线，focus 转实线 accent）
- 顶栏搜索/对话 composer → 白底（`--surface-raised`）+ 发丝实线边 + 圆角 `--glass-radius`，
  focus 边框转 accent（见 TopBar.tsx / ChatPanel.tsx）

### 3.7 快捷键提示

```tsx
<span className="gp-kbd">{modLabel()}+K</span>
```

键位定义一律来自 `lib/keyboard.ts` 的 KEYS 令牌，显示用 `modLabel()`。

### 3.8 气泡（对话/提示）

```tsx
<div className="gp-bubble">AI 侧（玻璃填充+米垫底）</div>
<div className="gp-bubble gp-bubble--right gp-bubble--kraft" style={朱砂软底覆盖}>用户侧</div>
```

v5 气泡圆角 = `--glass-radius`，漫画尾巴已删；见 ChatPanel.tsx 的角色化覆盖写法。

### 3.9 字号对照

| 场景 | 令牌 |
|---|---|
| 页面主标题 / 大数字 | `--font-size-display` |
| 统计数字 / 重点语句 | `--font-size-stat` |
| 弹窗标题 | `--font-size-section-title` |
| 卡片标题 / 列表主标题 | `--font-size-card-title` |
| 正文 | `--font-size-body` |
| 辅助说明 | `--font-size-aux` |
| 提示行 / 次级注释 | `--font-size-caption` |
| 徽章 / 角标 / 时间戳 | `--font-size-micro` |

字族：展示/大数字 `--font-family-display`（Fraunces），正文 `--font-family-body`（Inter），
交互控件 `--font-family-ui`，数字与代码 `--font-family-mono`（JetBrains Mono）。
字体为 fontsource 本地 woff2（global.css @import），**禁止回加 CDN**。

## 4. 动效规则

- 时长：hover `--time-hover`，弹层 `--time-panel`；缓动 `--ease-standard/-decelerate/-out-expo/-spring`。
- 全部动效自动服从 `prefers-reduced-motion` 与 `.reduce-motion`（global.css 全局降级）；
  沙漏画布由组件内 frameloop='demand' 单帧静态（见 HourglassCanvas/Hero）。
- 铁律：**玻璃层禁 backdrop-blur**；纸墨层零阴影零模糊；沙漏/星系动效参数读
  `--hourglass-*` 令牌（时长）与 FX-01 契约常量（形制），改视觉先改令牌。

## 5. 检查清单（提交前过一遍）

- [ ] 没有硬编码颜色 / 字号 / 圆角 / 时长 / z-index
- [ ] 玻璃层没有 backdrop-filter；纸墨层没有 box-shadow
- [ ] accent 只通过 `--color-accent(-strong/-soft/-wash)` 引用
- [ ] 层级用了 z 令牌；确认门语义未被破坏
- [ ] 键盘焦点可见（`:focus-visible` 全局提供；搜索/composer 类白底输入以边框转朱为指示，勿再覆盖 outline）
- [ ] 深色模式下检查一遍（语义层换色应自动生效，若无，说明你在组件里写死了颜色）
- [ ] 沙漏背景相关的布局盒链 pointer-events 分层未被破坏（见 global.css `.gp-content-scroll` 注释）

## 6. 沙漏/星系背景层（3D，FX-01/D-15~D-25）

- 组件：`components/hourglass/HourglassHero.tsx`（懒加载+守卫+降级）与 `HourglassCanvas.tsx`（场景）。
- 挂载在 App 主内容区 `.gp-hero-backdrop`（此刻页 480px 标题带；成长页 720px 页面正中，见
  `[data-gp-page='growth']` 覆盖）。内容浮于其上；扰动依赖 `.gp-content-scroll` 的
  pointer-events 分层——**改版面层级必须同步该选择器组**。
- 颜色/时长读 `--hourglass-*`；morph 目标=双臂螺旋星系（D-20），环心经 stretchX 补偿居中。
- 降级链：双初始化守卫→第二实例静态海报；WebGL 失败→静态海报；reduced-motion→单帧。
