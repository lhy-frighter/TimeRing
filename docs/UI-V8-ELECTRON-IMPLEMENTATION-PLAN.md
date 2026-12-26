# UI V8 · Electron 实施计划

- 分支：`codex/ui-v8-electron`，基线 `milestone/m3 @ 277d0b4`。
- 设计依据：最终《时之环 · 产品与设计整合总纲》、`docs/UI-V8-DESIGN.md`、动态视觉母版。
- 工程前提：保留当前未提交的 V5/V6 业务接线；不从旧 `ui-redesign-v3` 合并代码，不清理既有改动，不提交或 push。
- 核心判断：先把“真实下一步”做对，再让同一批时间粒子围绕内容发生；Canvas 母版只作为材质参考，生产继续使用 R3F/WebGL 与单一连续时间源。

## 执行步骤与验收

1. **实点当前版本并冻结契约**
   - 重建 Web/Electron，运行 V5 产品流程与 V6 构图基线；记录已有结果而非把历史通过当作本次通过。
   - 验收：构建完成；V5/V6 结果与 rendererErrors 写入 `artifacts/ui-v8/baseline/`；保留原 test-id、指定回复幂等工作台、失败保留编辑、擦除与确认门。

2. **扩展同一粒子场，而非增加第二套背景**
   - 在 `HourglassCanvas` 内增加全幅时间场形态与权重：此刻=纵向沙漏，工作空间=横向汇流，知识=层理，成长=横向 ∞；既有局部 sediment/lift/gather/excerpt/arrive 继续共用 particle buffer 与 clock。
   - 新档案即显示落沙/沉积/形态，但只凭真实 `why_ref_ids` 点亮经历联系。
   - 验收：每页可见有方向的运动；切页连续；减少动效/暂停/无 WebGL 均有可用对照；桌面与 390px 不盖字。

3. **工作空间先回答“上次做到哪里”**
   - 最近真实工作台/场景实例以任务名、摘要、真实状态和更新时间为第一主角；点击按 ID 续做；空态只突出“和合伙人聊聊”。
   - 移走与首任务竞争的辅助说明，折叠进入时的过场；局部抵达仅在真实对象锚点短暂发生。
   - 验收：1440×900 与 390×844 首屏能找到最近任务；同名对象按 ID 打开；无种子时出现假任务/假状态即失败。

4. **知识页以摘录和出处组织内容**
   - 背景层理位于内容之后；选中摘录仍可回原文，导入/搜索/条目读写沿用现有命令。
   - `参考这条` 文案与状态统一为“只生成带出处的草稿”；不自动表示已采纳、已获益或已创建行动。
   - 验收：长列表底部触发后编辑框与主动作进入当前视口；查看来源仍定位原条目。

5. **就地草稿编辑与真实行动关联**
   - `ActionDraftBanner` 增加就地变体，保留 `gp-draft-title-input / gp-draft-retry / gp-draft-discard` 等契约；支持 Esc、取消、关闭回焦和焦点圈。
   - `ExperienceRecall` 保存后保留当前卡片，展示“已加入草稿”，就地挂载对应 draft；只有用户确认才走 `runCreateActionFlow`。
   - 正式行动复用现有 `Action.why_ref_ids`：主进程从按幂等键反查且已核验的 `source_action_ref` 写入，renderer 不能自报权威关联；擦除闭包继续处理该既有字段。
   - 验收：参考时行动数不变，确认后恰增一条；失败保留标题与来源；新行动能按真实 `why_ref_ids` 回到来源经验；忽略/取消/暂停均零业务写入。

6. **成长页统一档案与日常行动**
   - 每段日常行动与档案对象使用同一实体视觉语法；无动作时仍呈现个人时间形态，不伪造层线、复盘或“产生联系”。
   - 在有真实来源的新行动上提供“查看参考经验”；无来源时不显示该关系。
   - 验收：E1 的行动与来源双向可追；E2 的忽略经验不产生草稿、行动、采纳或联系。

7. **E1/E2 与边界实测**
   - 新建独立 Electron 验收脚本，使用隔离 user-data、file 权威存储、正式 IPC 和真实 UI；覆盖冷重启、参考/编辑/确认、结果、同名 ID、失败重试、Esc/Tab、窄屏就地编辑、深浅色、暂停与减少动效。
   - 验收：1440×900、960×640、390×844 截图；E1/E2 原速无剪辑视频；报告断言全过且 rendererErrors 为空。

8. **回归、维护与交接**
   - 运行根构建、根 Vitest、持久化清单及 V5/V6/W4/P8/P12/P13/P22 相关回归；记录新增失败的原始输出，不改动既有业务测试迁就 UI。
   - 受管理对象稳定后按 AOCI 合同收尾一次；更新 HANDOVER 与剩余缺口。生产视觉签认仍由用户依据实际点击和原速录屏裁决。

## 计划自审与修正

- **风险：把反向关联做成 renderer 装饰。** 修正为可信主进程从草稿身份写入既有 `why_ref_ids`，并让 UI 只读真实对象。
- **风险：就地编辑只是另一个右侧抽屉。** 验收强制在长列表底部检查编辑框与主动作视口矩形，Esc 后回焦原“参考这条”。
- **风险：背景另起引擎导致双时间源。** 所有形态进入现有 R3F particle buffer；不直接搬运母版的第二块 Canvas。
- **风险：为完成视觉改动破坏既有契约。** 先跑基线，保留 test-id 和确认/擦除边界；既有失败与新失败分开报告。

## 2026-12-09 · 视觉复验续作

1. **修正验链的真实选择器并补齐原速记录**
   - 此刻用 `gp-now-primary-action`；工作空间定位当前对象内“继续这件事”；成长定位“本周复盘”，不新增或改写冻结 test-id。
   - 视觉脚本加入 1440×900、960×640、390×844、reduced-motion 截图与 WebM 原速记录。
   - 验收：`node --check scripts/verify-timering-v8-visual.cjs` 通过；真实页面选择器均可执行 trial click。
2. **重建并运行四页视觉验链**
   - 验收：`npm.cmd run build --workspace=@growth-partner/web` 后运行 `node scripts/verify-timering-v8-visual.cjs`；报告 `failure=null`，四页均无横向溢出、单 Canvas、无 renderer 错误，reduced-motion 为稳定终态。
3. **按真实截图集中微调，不重开方向**
   - 验收：逐张查看桌面/窄屏/减少动效图；只修内容层级、遮挡、溢出或连续性缺陷，同状态重拍。
4. **重跑业务与全量回归**
   - 验收：E1/E2 最新代码通过；来源字段针对性测试、根 `npx.cmd vitest run`、根构建与既有 UI/业务脚本结果有原始日志，失败按既有/新增分类。
5. **证据与交接**
   - 更新 V8 设计文档中的历史停点、HANDOVER、证据索引；受管理对象稳定后按当前 AOCI 可用性完成一次维护。视觉签认与 commit/push 仍由用户决定。

### 本轮执行记录

- 步骤 1 已完成：`node --check scripts/verify-timering-v8-visual.cjs` 通过；选择器已按当前源码修正，并已加入三档视口与 WebM 记录。
- 步骤 2 已完成：最新 Web build 与 `scripts/verify-timering-v8-visual.cjs` 全部 PASS；四页覆盖 1440×900、960×640、390×844、reduced-motion，单 Canvas、无横向溢出、无 renderer 错误，且包含真实工作空间继续、工作台聚焦、知识回原文、成长回看。原速视频为 `artifacts/timering-v8/visual/V8-four-page-walkthrough.webm`。
- 步骤 3 已完成一轮集中修正：修复知识紧凑页固定锚点被 `both` 动画 transform 带离视口的问题（改 `backwards`）；修复通用沙漏翻转覆盖成长横向 ∞ 的问题（翻转仅限此刻非局部形态）；补充 reduced-motion 补偿帧稳定等待与真实对象断言。桌面成长环已复核为横向；移动端低对比仍留给用户视觉评审，不据此宣称签认。
- 步骤 4 已完成：E1/E2 在最新构建后重跑并全部 PASS；根构建、根 Vitest 与既有 UI/业务回归均已记录真实退出码。最终 build/vitest 状态为 `artifacts/timering-v8/regression/final/final-build-test-status.json`（均为 0），V4-motion 单独复验 5/5 PASS。
- 步骤 5 已完成交接记录：`docs/HANDOVER.md` 第六十二节已更新；AOCI 工具本轮仍不可用，未伪造认知维护或收据。生产视觉签认、commit/push 与 P3/P6 长期自用仍保留给用户后续决定。
- 计划复核已吸收：夹具现在对实际 session/document/unit ID 绑定，首页/工作台/成长/知识均有对象或导航断言，并记录工作空间继续、工作台聚焦、知识回原文、成长回看四个真实交互状态。

## 2026-12-09 · 回归修复与证据补齐

- 修复成长横向 ∞ 被通用沙漏翻转带走：`HourglassCanvas.tsx` 的翻转仅作用于此刻的非局部形态，成长保持横向双环；视觉脚本增加 `infinityFlip=0` 断言。
- 修复知识紧凑页沉积锚点：`knowledge-v6.css` 的锚点动画改用 `backwards`，避免 `both` 的最终 transform 使固定画布投影偏离内容。
- 空知识页恢复可见的第一片沉积：`sand-v6.css` 仅对 `.gp-v6-knowledge-empty` 提高画布对比，已有资料页仍保持低干扰；桌面/窄屏/reduced-motion 均保留退路。
- 保留课程大纲真实入口：`Sidebar.tsx` 在四个主空间之外提供独立“资料工具 / 课程大纲”次级入口，`App.tsx` 接回 `SyllabusCandidates`，移动窄屏隐藏该桌面工具项；没有改课程候选确认或行动命令。
- 旧验链按现行 UI 迁移而不改业务断言：W2 使用当前工作空间二级入口、此刻详情展开、发送确认与草稿文案；V6 composition 按未选摘录的 `sediment` / 已选摘录的 `excerpt` 检查；V6 sediment 截图合成暖纸底以测量透明画布上的真实颗粒。
- 已实测通过：W2 `35 assertions`、V6 composition `8/8`、V6 sediment-lift `7/7`；最新 E1 `13` 项与 E2 `10` 项全部通过，冷重启与 rendererErrors 均在报告内。
- 最终回归已完成：根 build=0、根 Vitest=0；P8/P12/P13/P22、V5、V6 composition、V6 sediment、V4-V2、V4-V3、W2 均退出 0；V4-motion 最终单独复验 5/5 PASS。原始日志与最终 build/vitest 退出码在 `artifacts/timering-v8/regression/final/`。

## 2026-12-09 · 续作局部微调与复验

- 仅调整 `apps/web/src/styles/sand-v6.css` 的移动成长时间场：≤700px 时使用 300px 高的上方画布、横向渐隐与 `.46` 不透明度，避免全视口低对比背景压在日历上；不重开视觉方向，不改数据与交互契约。
- `scripts/verify-timering-v8-visual.cjs` 的 Ollama 路由改为与 E1 相同的精确本地 `/api/tags` 夹具；这只是隔离环境噪声处理，不断言真实模型可用。
- 最新视觉验链全 PASS，移动/减少动效成长截图已复核；证据为 `artifacts/timering-v8/visual/review-mobile-sheet.png` 与 `visual-report.json`。
- 续作最终检查：根 build=0、根 Vitest **104 files / 1870 tests PASS**；E1/E2、W2、V5、V6 composition、V6 sediment、V4-motion、P8/P12/P13/P22 全为退出码 0，详见 `artifacts/timering-v8/regression/continuation/status.json`。
- 已追加 `docs/HANDOVER.md` 第六十三节；仍未提交、未 push，用户最终视觉签认保留。
