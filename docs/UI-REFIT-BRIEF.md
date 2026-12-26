# 成长合伙人 · UI 整改任务书

> **给接手 UI 整改的 Agent**：本文档是你进行 UI 优化的唯一入口。读完本文档再动手，不要猜测。
> 项目是一个已完成 MVP 的大学生个人成长工具（React + TypeScript + Vite + Tailwind + Electron 桌面端）。
> 当前 UI 功能完整但视觉不够精美，需要你参考以下资料进行整改。

---

## 0. 项目背景

- **产品名**：成长合伙人（Growth Partner）
- **定位**：大学生个人自用的成长工具，核心是「个人成长内核」（十二类对象 + 事件账本 + 确认门）
- **技术栈**：React 18 + TypeScript + Vite + Tailwind CSS + Electron 38
- **内核包**：`packages/kernel`（纯 TS，零框架依赖，不要改）
- **模型网关**：`packages/model-gateway`（不要改 UI 以外的逻辑）
- **前端代码**：`apps/web/src/`
- **启动方式**：`npm run dev`（浏览器开发）或双击 `启动成长合伙人.vbs`（Electron 桌面窗口）

---

## 1. 设计参考资料（按重要性排序）

### 1.1 原始 UI 设计稿（9 张手绘图，最重要）

以下是项目发起人绘制的线稿漫画风 UI 设计稿，**这是视觉方向的根本依据**。请逐张查看，理解布局、组件形态、漫画语汇：

1. https://aka.doubaocdn.com/s/CWGIn06N4u
2. https://aka.doubaocdn.com/s/9JmDsAIq8R
3. https://aka.doubaocdn.com/s/PU9DpYvbNs
4. https://aka.doubaocdn.com/s/2vl0DIJyHL
5. https://aka.doubaocdn.com/s/KIEOErRWoO
6. https://aka.doubaocdn.com/s/Rg6qVFZSb2
7. https://aka.doubaocdn.com/s/thsNdziS4V
8. https://aka.doubaocdn.com/s/RwlXZqLTTd
9. https://aka.doubaocdn.com/s/znMXS9C7qk

**从这些图中学习**：
- 手绘速写本质感：墨线描边、纸白底色、偶尔一枚朱红点缀
- 漫画分格：内容以卡片分格呈现，有编号①②③
- 对白气泡：tooltip 和提示用对白气泡形
- 胶带、回形针、便利贴等手账元素
- 吉祥物「小灵」：右下角线稿小人/圆球
- 拟声词爆炸框（「叮！」「唰——」）仅用于情感区域
- 侧栏 kraft 牛皮纸底色、顶部栏无底色
- 卡片结构：线稿缩略图 → 标题 → 描述 → 来源标签

### 1.2 参考网站

#### threeui.com/browse（重点学习 Kage 和 Sketchbook）

- **Sketchbook**：编辑型衬线字体（Instrument Serif / Newsreader）、暖棕墨色 `#2B2721`、手账/期刊排版、留白即节奏、视图切换模式
- **Kage / Koi Studies**：日式水墨（sumi-e）的克制、和纸质感、半调网点（halftone）、朱印点缀、深色氛围中的 serif 引语
- **学习重点**：视图/模式切换的结构、界面设置面板、审美质感、信息密度控制

#### bloub.vercel.app

- **学习重点**：右下角圆球吉祥物——眼睛是两条竖线（不是圆点！），会跟随鼠标移动，随机眨眼；外观选择器（形状/颜色切换）；浮动工具条；大量留白
- **注意**：圆球的眼睛是拉长的竖线/椭圆，随鼠标摆动角度加大，不要做成小圆点

### 1.3 SEQUENCE OS 交互视频

抖音 @SEQUENCE OS¹ 的 40 分钟演示。核心交互原则（已沉淀在 `docs/INTERACTION_INSIGHTS.md`）：

1. **输出即组件，不是对话**：AI 输出是可编辑的卡片/文档，不是文字气泡
2. **过程即界面，不是加载动画**：思考过程结构化成步骤列表，不用转圈
3. **AI 出草稿，人直接编辑产物**：减少「文字→按钮→表单→确认」的跳转
4. **任务分解空间化**：复杂任务用卡片+清单，有状态和进度
5. **语音球全局常驻**：从任何位置都能发起意图（我们用右下角圆球实现）

---

## 2. 当前设计系统（已实现，在此基础上整改）

### 2.1 设计令牌（唯一事实来源：`apps/web/src/styles/tokens.css`）

**色彩（浅色模式）**：
| 令牌 | 值 | 用途 |
|---|---|---|
| `--color-paper` | `#F7F2E8` | 页面底色（暖纸白） |
| `--color-ink` | `#2B2721` | 主文字、描边（暖棕墨，非纯黑） |
| `--color-accent` | `#C9633F` | 点缀色（陶土橘），编号/进度/强调 |
| `--color-kraft` | `#E8DCC8` | 侧栏、高亮卡片底（牛皮纸） |
| `--color-washi` | `#F0E9DA` | 和纸色，次级背景 |
| `--color-text-muted` | `#7A7168` | 辅助文字 |
| `--color-text-disabled` | `#B5ADA2` | 禁用文字 |
| `--color-divider` | `#D5CBB8` | 分割线、虚线 |

**深色模式**：paper `#1F1D1A`、ink `#E8E0D0`、accent `#E0845E`、kraft `#2A2622`

**字体**：
- 展示/标题：Instrument Serif + Noto Serif SC（编辑型衬线）
- 正文：Newsreader + Noto Serif SC
- UI/数字：系统无衬线 + JetBrains Mono

**圆角**：卡片 3px、按钮 3px、标签 2px（**最大 4px，不要大圆角**）

**圆球吉祥物**：56px，颜色 `--color-ink`，眼睛是竖线随鼠标跟随

### 2.2 已有组件（`apps/web/src/components/`）

| 组件 | 文件 | 说明 |
|---|---|---|
| 侧栏 | Sidebar.tsx | 240px/72px，kraft 底，三入口+工具区+用户区 |
| 顶栏 | TopBar.tsx | 标题+搜索框+记录按钮+主题切换+设置 |
| 卡片 | Card.tsx | 墨线描边+纸白底，SourceLabel 来源标注 |
| 对话面板 | ChatPanel.tsx | 五模式（梳理/决策/行动/复盘/思辨），草稿卡片沉淀 |
| 确认门 | ConfirmationGate.tsx | 四等权按钮（接受/修改后接受/拒绝/暂缓） |
| 圆球 | Orb.tsx + Mascot.tsx | 右下角，眼睛跟随鼠标 |
| 文档导入 | DocumentImport.tsx | 拖拽/粘贴导入 |
| 资料库 | DocumentLibrary.tsx | 文档列表+详情+删除 |
| 快速记录 | QuickRecord.tsx | Ctrl+K 唤起 |
| 设置面板 | AppearancePanel.tsx | 外观/模型/数据三个 tab |
| 每周复盘 | WeeklyReview.tsx | 结构化复盘 |
| 对象历史 | ObjectHistory.tsx | 来源链追溯 |

### 2.3 页面（`apps/web/src/pages/`）

- **NowPage.tsx**（此刻）：六段式——阶段/最重要的事/最小一步/未想清楚的问题/成长证据/外部线索
- **GrowthPage.tsx**（成长）：价值方向/目标/能力变化/成长事件/待确认候选

---

## 3. 不可违背的铁律

1. **组件零硬编码视觉值**：颜色、字号、圆角、时长只引用 CSS 变量（`var(--color-xxx)`），不要写死 `#xxxxxx` 或 `12px`
2. **视觉禁令**：不要投影（box-shadow）、渐变（gradient）、玻璃拟态（当前有少量 backdrop-blur 可保留但不新增）、大圆角（>4px）、纯黑 `#000000`、emoji 充当图标
3. **确认门、来源标注、危险操作二次确认**是体验语义层硬约束，任何整改不得取消
4. **可访问性**：正文对比度 ≥ 4.5:1；键盘焦点可见；`prefers-reduced-motion` 必须尊重
5. **Level 0 可用**：无模型时所有核心功能不报错、不显示空白
6. **不新增功能**：本次只改 UI 视觉和交互质感，不新增页面或功能逻辑
7. **内核代码不动**：`packages/kernel` 和 `packages/model-gateway` 不要改

---

## 4. 整改方向（发起人明确要求）

### 4.1 核心问题

当前 UI「功能完整但简陋」，需要：
- 更贴近手绘稿的漫画/手账质感
- 更精美的细节（描线质感、纸纹、网点、手账元素）
- 更丰富的交互反馈（hover、过渡、入场动效）
- 按钮和控件不要「平平无奇」
- 圆球吉祥物要像 bloub 那样生动（竖线眼睛跟随鼠标）

### 4.2 具体整改点

1. **卡片质感**：参考手绘稿，卡片可以有手绘抖动描边（SVG filter 或 CSS）、胶带固定、倾斜 ±1°（仅情感区域）；操作区域保持规整
2. **按钮**：主按钮 accent 实底+墨色文字+墨线描边；次按钮纸白底+墨线；hover 有位移和描线变化；不要用纯色块
3. **侧栏**：kraft 底+背滤，选中态左侧 3px accent 竖线，导航项有图标+标题+副标题
4. **顶栏**：搜索框 kraft 底+虚线描边（focus 变实线 accent），唯一主按钮「+ 记录」
5. **圆球**：眼睛是两条竖线/椭圆，随鼠标位置旋转摆动，随机眨眼，hover 放大
6. **漫画语汇**：对白气泡 tooltip、编号①②③、虚线分隔线、网点渐隐、拟声词（仅情感区域）
7. **空状态**：每个空状态有专属线稿插画+手写引导语（已有 4 张插画在 `public/illustrations/`）
8. **动效**：描线入场（仅插画和首次进入）、卡片 hover 微位移、面板弹出用 cubic-bezier(0.22,1,0.36,1)；全部支持 `prefers-reduced-motion` 降级
9. **深色模式**：墨纸质感（不是反色），serif 引语在深色下更有氛围
10. **纸纹**：feTurbulence 噪点透明度 3-5%，设置内可关闭

### 4.3 漫画强度分区（重要）

| 区域 | 允许的漫画效果 |
|---|---|
| **情感区域**（插画、空状态、吉祥物、探索卡片） | ±1° 倾斜、抖动描边、纸纹、描线入场、拟声词爆炸框 |
| **操作区域**（任务列表、表单、时间线、弹窗、设置、数据表格） | 保持规整：不倾斜、不抖动、不用爆炸框；仅保留纸白底与墨线基调 |

---

## 5. 技术约束

- 所有样式用 CSS 变量 + Tailwind utility，不要引入新的 CSS 框架
- 图标用 SVG 手绘风（stroke 1.5-2px，round linecap），不要用图标库
- rough.js 可选（已在依赖中），也可以用 SVG filter（feTurbulence + feDisplacementMap）模拟手绘抖动
- 字体已在 `index.html` 加载（Instrument Serif、Newsreader、JetBrains Mono、Noto Serif SC）
- 图片资源放 `apps/web/public/illustrations/`，引用用 `asset()` 辅助函数（`src/lib/format.ts`）
- 静态资源路径必须用相对路径（Electron file:// 协议兼容）
- 每个组件改完后确保 `npm run build` 通过、67 个单测不受影响

---

## 6. 验收标准

整改完成后需满足：
1. 视觉贴近手绘稿的线稿漫画/手账风格，不是通用 SaaS 后台
2. 九条内核验收不受影响（确认门、来源标注、Level 0 等）
3. `npm run build` 通过，TypeScript 零错误
4. 深色/浅色模式均可用
5. 圆球眼睛跟随鼠标，竖线不是圆点
6. 无投影、无渐变、无大圆角、无纯黑
7. 键盘可完成核心操作，焦点可见
8. Electron 桌面窗口和浏览器中均正常显示

---

## 7. 文件结构速查

```
apps/web/src/
├─ styles/
│  ├─ tokens.css        # 设计令牌（改这里的变量，不要在组件里写死值）
│  └─ global.css        # 全局样式、工具类、动效 keyframes
├─ components/          # 所有 UI 组件（见 2.2 表）
├─ pages/               # NowPage、GrowthPage
├─ lib/
│  ├─ kernel-context.tsx # KernelProvider、useKernel
│  ├─ format.ts         # asset()、timeAgo()、confidenceLabel()
│  └─ keyboard.ts       # 快捷键常量
└─ App.tsx              # 布局骨架
```

**开始前**：先 `npm run dev` 看当前状态，逐张查看 9 张手绘稿，浏览 threeui.com 的 Sketchbook 和 Kage，再动手改。
