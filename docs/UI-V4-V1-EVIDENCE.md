# UI Redesign v4 · V1 实现与验证证据

日期：2026-12-06
分支：`milestone/ui-redesign-v4`
基线：`milestone/m3` @ `277d0b4`
状态：V1 已实现，工程验证通过，待产品视觉复验；不改变 P8 `PASSED / FROZEN @ 277d0b4`，也不替代 P3/P6 真实长期场景自用验收。

## 1. 本轮范围

- 视觉：纸面、墨色、朱色、微弱玻璃与「时间场」；补全深色模式，不使用蓝紫渐变。
- 主路径：此刻 / 场景工作台 / 综合 / 场景库 / 成长，以及记录、目标与行动编辑、草稿预览、采纳保存、外观面板。
- 工程：只改渲染层布局、样式、文案和既有组件组织；不改 kernel、主进程、持久化文件、命令白名单或状态机。
- 契约：保留原有 test-id 与 P2-2/P8 状态语义；新增选择器只服务本轮 UI。

## 2. 已落地的关键改造

1. **全局与侧栏**：设计令牌同时覆盖亮/暗主题；侧栏用墨色实底、朱色选中线和纸色文字；矮屏让导航独立滚动，隐藏非关键日期区，不再挤压到底部档案区。
2. **此刻**：保留 R3F 沙漏与 reduced-motion 降级，压缩砂线高度并移除蓝紫 fallback；顶部只保留页面题名、记录和外观；快捷卡改为安静的工作入口。
3. **场景工作台**：空态直接解释「勾选、导入逐字稿或粘贴」；有长期目标时优先建议新目标；已有候选时仍可重新整理；原文、来源与确认边界保持可见。
4. **综合**：区分真实合成来源 `PENDING / PROMOTED / ARCHIVED`；说明「确认后才会」落成成长/行动对象；正文不再展示 Markdown 星号。
5. **场景库**：保留存续实例、pending 与 history 的区别；实例状态、进度和完成信息沿用真实命令结果，不伪造保存或完成。
6. **草稿与弹层**：行动草稿支持右侧抽屉预览、继续编辑和明确确认；弹层 portal 到 body，统一遮罩、焦点入口、Escape 与滚动锁定；顶部采纳/保存区可 sticky。
7. **成长与回忆**：星系仍是主视觉，但降低 chrome 密度；经验召回只在有真实内容时出现。

## 3. 真实页面证据

截图目录：`artifacts/ui-v4/v1/`

- `production-now.png`：1440×900 此刻主路径（production build）。
- `now-960-v2.png`：960×640 小窗，侧栏底部重叠已修复。
- `workbench-1440.png`：场景工作台。
- `growth-1440.png`：成长星系与空态。
- `synthesis-1440.png`、`production-scene-final.png`：综合与场景库。
- `dark-1440-v2.png`：深色模式。
- `appearance.png`：外观面板。
- `record-dialog.png`：新建记录与来源切换。

Production preview：`http://127.0.0.1:4176/`（本轮验证时运行）。Oil UI 对最终主页面、小窗、深色、记录与外观截图的版式检查均清零；唯一重复出现的运行环境信息是本地 Ollama `localhost:11434` 未启动。

## 4. 工程验证

- `npm.cmd run build`：通过。Web `tsc -b && vite build`、kernel/model-gateway/ui TypeScript、kernel-main bundle 全部完成；持久化清单 `MANIFEST_OK files=217 roots=electron,packages commitment=248f5c0094cdb7fe`。
- `npm.cmd test`：通过。Web **30 files / 244 tests**，kernel **72 / 1604**，model-gateway **1 / 17**；UI 包无测试。测试时临时建立 `packages/kernel/electron → electron` junction 以匹配既有测试解析路径，结束后只删除 junction，未删除目标目录。
- 变更文件 scoped ESLint：通过。命令使用 `--no-inline-config --rule "react-hooks/exhaustive-deps: off"`，避开基线缺失插件导致的规则定义错误。
- `git diff --check`：通过。
- 全仓 `npm run lint` 仍报告基线 **32 errors / 119 warnings**，主要为缺失 `react-hooks` 插件、既有 `prefer-const` 与 `no-var-requires`；本轮未把这些无关项混入 UI 改造。

## 5. 复验重点与边界

1. 在桌面 Electron 中分别跑 1440×900、960×640 与深色模式，确认侧栏、记录、工作台和综合保存区。
2. 用真实 P2-2 数据走「原文 → 确认发送范围 → 候选 → 编辑 → 保存」；确认前仍零写入，保存后对象仍进入成长/行动。
3. 用真实 P8 数据走「选场景 → 绑定运行 → 刷新 → 勾选 → 保存采纳」；`no_run / run_unbound / instance_missing / instance_closed` 的文案与可用性不变。
4. Vite 开发模式曾暴露 `fake-harness.cjs` named/default interop 差异；临时兼容改动已全部撤回。Production 构建与页面验证通过，本轮不把开发服务器模块解析问题扩散成业务改动。
5. P3/P6 两个真实长期场景继续等产品自用；本轮 UI 实现不把它们标为通过。
