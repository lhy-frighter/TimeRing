# UI V1 实施计划（R2.1）

状态：IMPLEMENTING
基线：`milestone/ui-redesign-v4` @ `277d0b4`
目标：在真实 React/Electron 页面交付共用侧栏与「此刻、成长、工作台、汇总」第一版，复用业务链路，最终停在 `VISUAL REVIEW REQUIRED`。

## 约束

- 不改内核、IPC、数据结构、PageKey 与既有 test-id。
- 保留既有 `docs/BACKLOG.md`、`docs/PHASE-2-PRODUCT-PLAN.md` 未提交改动。
- 沙漏保持 App 级单实例；实际生产继续 R3F，不用小样 Canvas 2D 替换。
- 朱砂只表示用户确认；AI 使用黛青；主操作使用墨色。
- 960×640、常规桌面、深色、减少动效都需实际检查。

## 步骤与验收

1. **收紧应用壳（已完成）**：改 `apps/web/src/components/Sidebar.tsx`、`apps/web/src/components/TopBar.tsx`、`apps/web/src/styles/tokens.css`、`apps/web/src/styles/global.css`，形成紧凑分组、单行导航、朱印账 token 与四页布局。
   验收：`npm.cmd run build --workspace=@growth-partner/web` 通过；2026-12-06，637 modules，built in 6.51s。

2. **实现连续时之环**：改 `apps/web/src/App.tsx`、`apps/web/src/components/hourglass/HourglassHero.tsx`、`apps/web/src/components/hourglass/HourglassCanvas.tsx`，全视口背景持续挂载；此刻沙漏侧倾并扭接为莫比乌斯环，工作台/汇总低对比退场；减少动效直接呈现目标静态帧。
   验收：web build 通过；真实页切换不重建 Canvas，成长目标形态可见。

3. **修复草稿连续性**：改 `apps/web/src/components/ExperienceRecall.tsx`、`apps/web/src/components/ActionDraftBanner.tsx`、`apps/web/src/pages/NowPage.tsx`，采纳后打开窗口级抽屉，标题自动聚焦；Esc/关闭回触发点，保留原滚动位置与业务保存/失效来源逻辑。
   验收：web build 与相关 web 测试通过；实际点击后可立即输入。

4. **汇总就近保存**：改 `apps/web/src/pages/SceneSynthesisPage.tsx` 与样式，将 `gp-syn-note`、`gp-syn-adopt-save` 收进 sticky 操作条；保存反馈保持既有 test-id，运行绑定、失效和 baseRevision 语义不变。
   验收：web build 通过；长页勾选后无需回滚到页尾寻找保存。

5. **工作台收拢**：只调整 `apps/web/src/pages/ScenarioWorkbench.tsx` 的呈现层级，保留生成推荐、范围预览、授权与确认链路。
   验收：web build 通过；发送范围与确认操作仍在首屏工作流中可达。

6. **全量验证与真实交付**：运行 `npm test --workspace=@growth-partner/web`、`npm run build`、`npm run electron:dev`；用真实页面走“此刻采纳 → 编辑关闭 → 成长成环 → 汇总勾选保存”，保存 Oil UI 连续帧、桌面/960×640/深色/减少动效证据。
   验收：命令真实通过，实录与启动入口齐全；最终状态写为 `VISUAL REVIEW REQUIRED`。

##  fresh-pass 批判

- 漏项：仅有构建不足以证明抽屉焦点与连续转场，第 6 步必须真实操作，不能只截静态图。
- 未核实假设：莫比乌斯形态可在现有 HourglassCanvas 粒子/玻璃场景内完成，需先读 morph 实现；若玻璃几何改造成本过高，保留既有玻璃淡出但让沙粒明确完成“侧倾—扭接—环流”。
- 更简路径：不重写四个业务页面；侧栏、背景、抽屉、sticky 保存条四处能覆盖主要手感，页面只做必要收拢。
