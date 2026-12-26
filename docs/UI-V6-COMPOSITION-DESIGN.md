# UI V6 · 内容锚定的局部沙画

> 状态：`IMPLEMENTED / VISUAL & PRODUCT REVIEW REQUIRED`。
> 基线：`milestone/m3 @ 277d0b4`；工作分支沿用 `milestone/ui-redesign-v4`。V5 的指定回复、计划编辑、失败重试、对象 ID、重启续做与数据/授权契约全部保留。
> 设计依据：用户提供的《V5 视觉复验与 V6 落地卡》和《知识 / 工作空间 · 构图样张》。本轮不再让粒子相对整个视口自由摆放，而是让它解释当前内容。
> 本轮（2026-12-08 复验后）：用户实点指出「背景没有动效、图案与文字各有中心」，因此把示意纸页从知识空态移除，把粒子改成有方向、有呼吸的四种动作（沉积 / 起势 / 收拢 / 抵达），并把数量从「稀疏点缀」提到能读出形状的密度。

## 1. 视觉判断

- **知识**是一页摊开的资料：左边只说“留下第一份资料”，粒子在下方形成一条宽而不规则的墨沙沉积带，带四座小沙丘和暖色示踪；**不再画示意纸页**——空态没有真实资料，画出来的纸页是假的。
- **工作空间**以真实任务为主角：空态先给“今天想推进什么？”和“和合伙人聊聊”；有任务时，最近任务名、摘要、阶段和“继续这件事”占首层，其他任务排在下方。粒子是一条自左下起势、横贯中下部、向右侧散开的流线；点“继续这件事”先朝标题收拢，460ms 后才导航。
- **工作台**只在计划到达标题时短暂出现沙迹，手动输入与编辑时不让背景争夺注意力。
- **汇总**只有真实形成两列结果时才出现证据流；无实例、有实例无结果、已有结果分别给出对应下一步。
- **助手**保留双眼，但眼球移动范围必须小于眼球到轮廓的安全距离。

## 2. 共用位置依据

实现保留现有 React Three Fiber / Three.js 和同一 `HourglassHero`，没有新增第二套动画引擎。

```text
真实 DOM [data-sand-anchor="<form>"][data-sand-active="true"]
  → getBoundingClientRect()
  → 当前 Canvas rect + PerspectiveCamera fov / aspect
  → z=0 平面的世界坐标
  → localSandPose() 写入既有 position buffer
  → resize / scroll / MutationObserver 重新读取锚点
```

- 每帧读取当前真实内容矩形；换窗口、页面滚动、资料切换和折叠后都使用新位置。
- `geometry.setDrawRange()` 控制局部粒子数量（`HourglassCanvas.tsx:95-100`）：知识 1600、工作空间 1700、工作台 360、汇总 800；成长仍使用完整 2400 粒与 14 秒聚散周期。
- 局部页隐藏轨道球与旧 tracer，重置沙漏倾斜、翻转和组旋转，避免 DOM 对齐后又被全局变换带走。
- `canvas.dataset.sandAnchor` 暴露当前已生效的形态，供真实 Electron 验收读取，不替代视觉判断。
- `prefers-reduced-motion` 和应用内“减少动态”都保留静态锚点；Canvas 身份不因开关变化。MutationObserver 只观察真实内容的 `data-sand-active` / `data-sand-kind` / `open`，明确排除 Canvas 回写的 `data-sand-anchor`，避免 `invalidate → mutation → invalidate` 把静态模式变成持续动画。

### 2.1 形态语义

`LocalSandKind = 'sediment' | 'lift' | 'gather' | 'excerpt' | 'arrive'`（`HourglassCanvas.tsx:76`）。

| 形态 | 语义 | 动作 |
| --- | --- | --- |
| `sediment` | 沉积 | 三层：核心带（厚度沿横向起伏）+ 裙边（上下稀疏扩散）+ 四座沙堆；进入时自上方落定，之后只剩极慢呼吸漂移 |
| `lift` | 起势 | 一条宽窄与速度都在变的流线，自左下起势、横贯中下部，末段向右侧散开 |
| `gather` | 收拢 | 同一位置改由朝任务标题聚起接管，460ms 后导航 |
| `excerpt` | 出处聚起 | 有真实出处摘录时，沙从摘录行聚起 |
| `arrive` | 抵达标题 | 聊天来源的计划抵达标题时出现，2600ms 后或 focus/input 时退场 |

## 3. 页面构图

### 3.1 知识

- 空态：同一左起点的 `h1`、说明、44px 墨色“选择文件”；格式说明使用原生 `details` 按需展开。
- 沙画：`.gp-v6-knowledge-sediment` 向两侧出血到视口边缘，承接 `data-sand-kind="sediment"`；文案区留白。
- 有资料：显示真实文档数、搜索、导入和文档列表；选中文档后，真实出处摘录 `<mark>` 携带 `data-sand-kind="excerpt"`。
- 小窗：知识双列改单列，先保留主操作；390×844 无横向溢出。

### 3.2 工作空间

- 空态：不显示“最近在做”或“0 个对象”；主按钮“和合伙人聊聊”，次级“直接建工作台”，长期场景为低权重文字入口。
- 有任务：按 `updated_at` 排序取最近对象；大标题直接使用任务名，不使用品牌口号代替。下方显示真实 `request_text`、用户化阶段和最近打开时间。
- 主对象整卡支持 Enter / Space；“继续这件事”通过真实 `session_id` / `instance_id` 打开；内部按钮阻止冒泡，避免一次点击触发两次导航。
- 其他对象继续使用 V5 的 `gp-workspace-{kind}-{id}`、摘要、阶段和整行导航；同名对象不靠标题猜测。
- 沙画分为空态起势与有任务的同一流线，点击继续时改由收拢接管；粒子只落在右侧视觉区，不横穿标题或对象列表。

### 3.3 工作台与汇总

- 工作台标题优先使用真实 `session.title`；没有会话时只问一次“想做什么？”。
- 从对话进入并恢复同一 `session_id` 后，标题锚点开启 2600ms，随后自动退场；focus / input 立即关闭。
- 手动新建工作台不触发“计划到达”沙迹。
- 汇总零实例主按钮为“创建长期场景”；没有真实双视角结果时，不渲染 `data-sand-anchor="synthesis"` 的活动锚点。

### 3.4 助手与浮层

- Orb 的 100×100 viewBox 使用固定眼中心 `(38,38)` / `(62,38)`，目光偏移最多 3.2 个 viewBox 单位；不再把组件像素尺寸误当 viewBox 坐标。
- 保留外观弹层 Escape / 回焦、计划编辑持久错误、抽屉主操作可见与 V5 焦点语义。

## 4. 验收与证据

### V6 构图实录

运行：`node scripts/verify-ui-v6-composition.cjs`

- **8/8 PASS**，`rendererErrors=[]`。
- 覆盖：工作空间空态、手动工作台、知识空态与格式折叠、汇总空态、工作空间有任务、知识真实文档/出处、助手眼睛、1280×800 与 390×844、应用内 reduced-motion。
- 除页面文案外，逐项断言真实锚点激活、锚点中心位于内容列、标题与主按钮左对齐、Canvas 数量为 1、无横向溢出、真实任务名/摘要/ID、真实资料内容和眼睛安全范围。
- 原速实录：`artifacts/ui-v6/composition/ui-v6-composition.webm`。
- 结构化结果：`artifacts/ui-v6/composition/report.json`。
- 过程截图：`01-workspace-empty.png` 至 `13-reduced-motion.png` 同目录。

### 沉积 / 起势小样

运行：`node scripts/verify-ui-v6-sediment-lift.cjs`

- **7/7 PASS**，`rendererErrors=[]`；产物在 `artifacts/ui-v6/sediment-lift/`。
- 断言的是像素分布而不是“有没有粒子”：沉积要求核心行占比 `coreShare >= 0.65` 且横向覆盖 `usedCols >= 18`；起势要求横向覆盖 `>= 18` 且核心行占比低于沉积（流线比薄层更竖向展开）。

### V5 流程保真

运行：`node scripts/verify-ui-v5-product-flow.cjs`

- **16/16 PASS**，`rendererErrors=[]`；原 15 项业务验收全部保留，新增“聊天进入时沙迹抵达计划标题，随后自动退场”。
- 同名对象断言同时读取主对象摘要与其他对象摘要；这是 V6 构图变化的选择器适配，没有放宽独立 ID、摘要差异或点击目标断言。
- 主实录与独立重启实录仍在 `artifacts/ui-v5/product-flow/`。

### 回归边界

- P8 维持 `PASSED / FROZEN @ 277d0b4`；本轮不改其数据、运行、授权和 30 分位语义。
- 既有回归全部通过：P8 61/61、P12 43/43、P13 38/38、P22 93/93、W4 97/97、V2 Electron 7/7、V3 6/6、V4 动效 5/5；减少动态验收使用 Electron `nativeImage` 解码后的位图像素比较，不把 PNG 元数据差异误报成粒子运动。
- 根 `npm.cmd run build` 通过，持久化清单 commitment=`30d25b0f4cdf5d52`；根 `npx.cmd vitest run` 为 **103 files / 1866 tests PASS**；`scripts/verify-kernel-main.cjs` 重建零 diff；V6 变更组件 scoped ESLint 0 error。
- UI 实录不替代 P3/P6 两个真实长期场景的产品自用。
