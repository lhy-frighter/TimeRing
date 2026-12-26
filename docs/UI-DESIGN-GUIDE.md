# 成长合伙人 · UI 设计指南 v3.0

> **墨与液态玻璃** — 编辑型精准 × 液态玻璃 × 粒子沙漏
>
> 本指南是所有新页面、新组件、模式转换的视觉依据。组件零硬编码视觉值，一切颜色、字号、圆角、时长只引用语义令牌。
> 方向契约与访谈定案（D-01~D-25）见 `docs/DESIGN.md`；令牌用法见 `docs/TOKEN-SYSTEM.md`。

---

## 1. 设计理念

| 参考 | 学到了什么 |
|---|---|
| **Things 3 / Linear** | 现代精准：留白即层级、发丝线即分隔、字重即强调、克制的反馈 |
| **苹果液态玻璃** | 透明渐变填充 + 镜面高光边 + 内高光；**不用 backdrop-blur** |
| **GPT-6 发布螺旋星粒子** | 成长页 morph 视觉：旋臂星系、内密外疏、亮核、差速旋转 |

**一句话**：墨为骨、液态玻璃为魂——平面层用暖纸、墨线与 Fraunces 衬线保持编辑感；
一切"活"的东西（沙漏、浮层卡、气泡、图标）呈现液态玻璃的通透与镜面高光。
沙漏即产品哲学：上面流走的是时间，下面堆起的是积累——**它从不会流空，只会翻转再来**。

**材质三分区（核心纪律）**：
1. **纸墨层**：页面/表单/卡片——暖纸底 + 发丝线 + Fraunces 数字；圆角 3px；零模糊零阴影。
2. **玻璃层**：浮层卡/气泡/弹窗——透明渐变填充 + 镜面高光边 + 内高光；圆角 10px；**禁 backdrop-blur**。
3. **3D 层**：three.js 沙漏/星系独占（`.gp-hero-backdrop`）；浮层 DOM 一律不叠画布可读区。

---

## 2. 色彩令牌（v5 单一主题，浅/深成对）

### 浅色（:root）

| 令牌 | 值 | 用途 |
|---|---|---|
| `--color-paper` | `#FAF9F6` | 页面底色（纸） |
| `--color-ink` | `#1B1916` | 主文字、墨线 |
| `--color-accent` | `#C84B2B` | 朱（唯一强调入口） |
| `--color-text-muted` | `#6F6A62` | 辅助文字（D-14 对比度红线） |
| `--color-kraft` | `#EAE7DF` | 侧栏洗色、高亮底 |
| `--color-divider` | `#DED9CD` | 分割线 |

### 深色（.dark，夜墨不是反色）

| 令牌 | 值 |
|---|---|
| `--color-paper` | `#161513` |
| `--color-ink` | `#EDE9E1` |
| `--color-accent` | `#E0603A` |
| `--color-text-muted` | `#A8A294` |

### 玻璃层（浮层卡专用，深浅反转）

| 令牌 | 浅 | 深 |
|---|---|---|
| `--glass-fill` | 白 .66→.28 渐变 | 白 .09→.03 渐变 |
| `--glass-underlay` | 纸色 52% 垫底（护文字） | transparent（透金辉） |
| `--glass-rim` | 白 .55 | 白 .14 |
| `--glass-shadow` | 墨 10% 落影 | 黑 40% 落影 |

点缀色运行时唯一入口 `--color-accent`（外观预设首位=朱砂；派生量 color-mix 自动跟随）。

---

## 3. 字体（fontsource 本地 woff2，禁 CDN）

| 角色 | 字体族 | 用途 |
|---|---|---|
| **Display** | Fraunces Variable, Noto Serif SC | 标题、大数字、品牌名、引语 |
| **Body** | Inter Variable, Source Han Sans SC | 正文、长文本 |
| **UI** | Inter Variable, Source Han Sans SC | 按钮、输入框、导航、标签 |
| **Mono** | JetBrains Mono Variable | 快捷键、时间戳、数据 |

正文行高 1.7，标题 1.3；衬线只用于阅读与展示，交互控件一律 Inter。

---

## 4. 形状与圆角

| 令牌 | 值 | 说明 |
|---|---|---|
| `--radius-card` | 3px | 纸墨层卡片/按钮/输入 |
| `--glass-radius` | 10px | 玻璃层（主角卡/浮层/气泡） |
| `--radius-tag` | 2px | 标签 |
| `--stroke-main` | 1.5px | 主描边 |

纸墨层圆角克制 2–3px；玻璃层 10px。禁止纯黑 #000。

---

## 5. 间距与布局

内容区最大宽 900px 居中；侧栏 240px（**全透明**，与主区共享全窗口氛围层）；
沙漏背景舞台：此刻页 480px 标题带 / 成长页 720px 页面正中（`[data-gp-page]` 驱动）。
触屏命中区 `--layout-min-touch-target: 44px`。

---

## 6. 核心组件

### 6.1 卡片与分区（v5 去盒化）

| 类名 | 用途 | 视觉 |
|---|---|---|
| `.gp-section` | 区块分区（默认） | 发丝顶线 + 纵向呼吸，无盒；`.gp-section-accent` 顶线转朱 |
| `.gp-stats` / `.gp-stat` | 统计行 | 大数字 + 发丝竖线分隔，无盒 |
| `.gp-card-featured` | **玻璃主角卡**（一页至多一个） | 玻璃填充+垫底+高光边+落影，圆角 10px，浮于沙漏背景上 |
| `.gp-card` | 纸墨卡（少用） | 发丝线 + 半透纸底 |
| `.gp-card-ledger` | 台账/流水 | 发丝线 + 凹陷底 |
| `.gp-card-dashed` | 待确认/候选 | 朱虚线描边 |
| `.gp-panel-frosted` | 弹窗/浮层 | 玻璃配方（无 blur） |

### 6.2 按钮

| 类名 | 视觉 |
|---|---|
| `.gp-btn-primary` | **墨底纸字**（深色自动反转）；hover 向朱微暖；按下内缩 0.96 |
| `.gp-btn-secondary` | 半透纸底 + 发丝线 |
| `.gp-btn-ghost` | 无边框，muted 文字，hover 变深 |
| `.gp-icon-btn` | 纯图标按钮，44px 命中区 |

图标微交互：nav/icon-btn 内 svg hover 弹性浮起（spring 1.12）。

### 6.3 图标（FX-03 液态集，23 枚）

`components/icons.tsx`：24px 网格、1.7px 圆头、开放端点、每枚一笔液态曲线；
此刻=小沙漏、成长=幼苗（demo 已签认）。hover 微交互在 gp-nav-item/gp-icon-btn 层。

### 6.4 沙漏/星系背景（FX-01/D-15~D-25）

- 此刻页：直边双锥 ⧗ 沙漏（进动+呼吸+翻转+漩涡悬停+冲击波），深色鎏金
- 成长页：morph 为双臂螺旋星系（D-20/GPT-6 参照）
- 组件 `components/hourglass/`；降级链=静态海报；颜色/时长读 `--hourglass-*` 令牌

### 6.5 吉祥物 Orb（原样保留）

`Orb.tsx` 不改形象；对话全页不渲染（D-18）。

---

## 7. 弹窗与浮层

遮罩 25% 墨色；面板 `.gp-panel-frosted`（玻璃配方，无 blur）；入场 `gp-panel-enter`。
确认门四等权按钮语义不可破坏。

---

## 8. 动效

时长/缓动全令牌化；全局自动服从 reduced-motion（CSS 降级 + 画布 demand 单帧）。
沙漏签名行为（流尽 20s→4.6s 翻转、漩涡悬停、星系差速旋转）参数见 DESIGN.md FX-01/D-14。

---

## 9. 视觉禁令（铁律）

- 玻璃层**禁 backdrop-blur**（通透靠填充与垫底，不靠磨砂）
- 纸墨层零阴影零模糊；玻璃层阴影只允许 `--glass-shadow`
- 禁纯黑 #000（用 `--color-ink`）；禁 emoji 充当图标
- 禁硬编码视觉值；禁 Google Fonts CDN（字体必须本地打包）
- 沙漏叙事禁催促/焦虑形态（"不会流空，只会翻转再来"）

---

## 10. 新页面/模式转换检查清单

- [ ] 颜色/字号/圆角/时长全部引用令牌
- [ ] 展示字用 Fraunces，正文 Inter，控件 UI 字族
- [ ] 纸墨层圆角 3px；玻璃层 10px
- [ ] 分区用 `.gp-section`（编号徽章默认不传）
- [ ] 玻璃主角卡一页至多一个（`gp-card-featured`）
- [ ] AI 输出有 `SourceLabel` 来源标注
- [ ] 危险操作有二次确认
- [ ] 深色模式令牌自动切换
- [ ] 图标从 `icons.tsx` 取（23 枚液态集），不写内联 SVG
- [ ] 背景舞台分层：内容浮于沙漏上、pointer-events 分层未被破坏
