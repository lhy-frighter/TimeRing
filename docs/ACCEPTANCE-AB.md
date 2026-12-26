# A/B 包一次性验收表（2026-12-15）

口径：先做真事再记录结果。每行给出「实际操作 → 业务结果 → 对应测试与证据 → 未完成边界」。
所有断言都跑真实 Electron（`--gp-storage-mode=file`、真实主进程命令、真实界面点击），不用测试手工 `setItem` 代替产品写回。

| # | 实际操作 | 业务结果 | 对应测试与证据 | 未完成边界 |
|---|---|---|---|---|
| 1 | 备份 A → 改 A 加 C 并加一笔本机排期 → 首次预检后退出并冷重启 → 再预检确认并重启 | 预检全程零写入（无 pending、档案与排期不变）；确认后正式档案与本机覆盖层一起回到备份时状态，C 与备份后新增排期不残留；覆盖层写失败与目录交换失败都整体回退并留下可见原因 | `node scripts/verify-b-backup-electron.cjs` → `VERIFY_B_BACKUP_PASS (30 assertions)`；`05e03dd` | 备份是明文 JSON；不含 API 密钥；ICS 原文件不在范围 |
| 2 | 先起一条运行，再连点两次启动；取消排队项；停止运行中项 | 同一窗口只有一条在跑，其余进串行队列并显示「排队 / 运行 / 已请求停止 / 终态」与真实归属；取消排队项不碰当前运行 | `node scripts/verify-a234-queue-cross-scene-electron.cjs` → 30 断言（`48b4365`） | 队列只活在本机；重启不复用票据，不自动外发 |
| 3 | 从较早对话回复发起跨场景总览，同名场景 A/B 各输入独有标记；重启后核对分工；确认后观察一跑一排；取消 B、单项重试 B | 用户编辑的分工与指定回复、材料、能力、画像、接收方、预期产出一起持久化；重启后按 id 读回；每场景只收自己确认的任务；B 取消不影响 A，重试 B 不重跑 A；汇总落可编辑草稿，冲突与改期可见 | 同上 30 断言 + `df3392e`（结果回看、共识/分歧、草稿采纳） | 不扩外部 A2A；模型调用仍受本机模型配置约束 |
| 4 | 把提醒周期改成每月 / 每 N 天，制造多次错过，再跳过、暂停、关闭 | 月与自定义间隔按时区本地周期计算；错过多期只汇总次数；跳过与暂停不误报；提醒全程不触发模型调用 | `node scripts/verify-t2-scene-reminders-electron.cjs` → `VERIFY_T2_SCENE_REMINDERS_PASS (26 assertions)`；`1940890` | 只在应用打开（或下次打开）时提醒，无系统级后台调度 |
| 5 | 播种资料 → 知识单元 → 问题 → 实践 → 行动与复盘 → 个人认识；调层筛选、主题、时间轴、等价列表；打开原文；擦除一条知识 | 五类一跳关系都来自真实档案（来源资料 3 条、同组 1 条、同源 3 条、问题引用 1 条、实践证据 1 条、行动 1 条、复盘 1 条、个人认识 2 条）；时间轴按真实时间排；等价列表与图同源；擦除后节点、边、详情、历史都不带回旧正文 | `node scripts/verify-b-knowledge-map-electron.cjs` → `VERIFY_B_KNOWLEDGE_MAP_PASS (28 assertions)`；`ec4388d` | 无依据不推断；被擦除行动产出的复盘本身仍是独立对象，需按知识单元擦除才净化 |
| 6 | 我的页看画像与能力；播种一条周复盘认识后重看；点修订与场景授权 | 每条认识显示第 N 版、依据条数、反证条数、适用范围，旧版本被取代后不进画像；能力按绑定场景数展示，未绑定如实标注；修订入口去周末复盘，场景授权入口真的到达场景页；GitHub 能力按 P11 自助装配口径说明（仓库 + 40 位提交 + 词表制品），不再写「只能装固定样本」 | `node scripts/verify-b-profile-electron.cjs` → `VERIFY_B_PROFILE_PASS (18 assertions)`；`9683517` | 通用 GitHub 项目执行、MCP 执行、跨主机委托不在本版本 |
| 7 | 空档案跑一遍空态；真实数据下切桌面 1440 / 小窗 1024 / 窄屏 820 / 减少动效；打开长文知识详情；用损坏备份触发错误；记录一段真实连续操作 | 11 份证据落盘：6 份不同视口与动效偏好截图、空态 3 张、长文详情 1 张、错误恢复 1 张、8.8 MB 真实操作录屏 1 段 | `node scripts/capture-b-evidence.cjs` → `VERIFY_B_EVIDENCE_PASS (10 assertions)`；证据目录 `%TEMP%\gp-b-evidence-<ts>\evidence` | 窄屏证据用 820px 视口（Electron 无真机手机端） |
| 8 | 打包目录版并用同一制品启动 | `release/win-unpacked/成长合伙人.exe` 与 `release/成长合伙人-1.0.0-win-x64-dir.zip` 已生成，asar 内含最新界面 | `npx electron-builder --win --dir`；`docs/DELIVERY.md` | **发布待验证**：本机 Application Control 策略拦截该 exe，需在允许的 Windows 环境按 `docs/DELIVERY.md` 验证同一制品并记录 SHA256 |

## 回归（本轮实际跑过）

- `npm run build --workspace=@growth-partner/web` → EXIT 0（含 `tsc -b`）
- `node scripts/verify-b-backup-electron.cjs` → 30
- `node scripts/verify-a234-queue-cross-scene-electron.cjs` → 30
- `node scripts/verify-t2-scene-reminders-electron.cjs` → 26
- `node scripts/verify-b-knowledge-map-electron.cjs` → 28
- `node scripts/verify-b-profile-electron.cjs` → 18
- `node scripts/capture-b-evidence.cjs` → 10（证据 11 份）
## 第三轮补交边界（2026-12-16，REVIEW REQUIRED）

- 过期/撤权拦截：`authorizeCrossSceneRow` 已成为总启动、单项重跑与队列派发的共同判定；过期后点「只重跑这一行」不建队列项、不产生运行（A4-20b）。重新预览确认只更新用户看过的范围，单行确认窗口 24 小时，计划整体有效期不因单行确认而顺延（A4-20d）。
- 统一入口：知识思辨、临时工作台、直接场景运行已改走 `agent-run-queue`；工作台确认票据不落盘，轮到它时停在「需重新确认」（A4-8 已改为核对取消等待项前后同一真实 `run_id`）。
- 已补：从「较早的对话回复」到对话框的入口已单独成脚本（`verify-u-reply-cross-scene-electron.cjs`，7 断言，见第四轮第 13 行）；对话框往后的连续体验由第 12 行覆盖。
- 仍未闭环：一条**真实模型回复**（需要 API 密钥）连到采纳草稿 → 此刻确认 → ICS 撞课改期 → 重启读回的整链，目前以「真实回复正文 + 真实按钮」的等价链路验证，不宣称已跑通真实模型回复。
- 发行：目录版/ZIP 已按 `c2f6c5a` 重建并核对 asar（见 `docs/DELIVERY.md` 7.1）；启动验证受本机 Application Control 限制，明确标注「发布待验证」。
## 第四轮体验精修：主要资料保真与确认范围冻结（2026-12-16）

| # | 实际操作 | 业务结果 | 对应测试与提交 | 未完成边界 |
| --- | --- | --- | --- | --- |
| 9 | 两份资料播种 3 条知识单元；场景里把**第二份**选成「本次运行的锚点」；查看实际范围 → 确认启动 | 排队项冻结 `anchor_id`=所选资料；真实运行的 `AgentRunStatus.anchor.id`、`delivered_ids`、`selection_commitment`、`generation` 全等于确认时的值——不会再回落成第一份 | `node scripts/verify-u-scope-freeze-electron.cjs` → U1-1…U1-6（`5e99695`、`8c4fc5c`） | 主要资料只能从已授权资料里选；撤销授权后该单元不再出现在候选 |
| 10 | 确认启动后撤掉该资料的授权；再造一条「确认时的锚点已不存在」的排队行 | 派发前重算范围，停在执行前：`ERR_SCOPE_ANCHOR_CHANGED`/`ERR_SCENE_PHASE_LOCKED`，`run_id` 为空，页面写明为什么没跑；撤销后重新进入场景仍可继续 | 同上 U2-1…U2-9 | 拦截只保证不外发；要真正跑起来仍需用户回场景重新确认 |
| 11 | 普通知识思辨入队（冻结锚点+两份承诺+代次+送达集），以及一条范围被改过的思辨排队项 | 按冻结范围真的跑起来（`gen=10`，锚点=选中知识）；范围对不上的一条停在 `needs_confirm`（`ERR_SCOPE_COMMITMENT_CHANGED`），零运行 | 同上 U3-1…U3-4 | 思辨仍受本机模型配置约束；无密钥时为规则模式 |
| 12 | 较早对话回复 → 跨场景任务（两行分工）→ 两行各自运行 → 采纳进草稿 → 「此刻」确认草稿 → 排期 10:00/30 分钟 → 导入只读 ICS 撞课 → 改到 14:00 → 冷重启 | 两行两次真实 `run_id`、分工文案就是用户写的那两句；草稿确认后只多建一条正式行动；排期真的落盘并按当地时区显示；冲突标记随改期出现与消失；冷重启后行动、排期、跨场景分工都在 | `node scripts/verify-u-continuous-electron.cjs` → `VERIFY_U_CONTINUOUS_PASS (19 assertions)` | ICS 是**会话级只读**来源，重启后按设计需重新选文件（重新导入后撞课判定仍有效，已写成 15/15b/15c） |

| 13 | 从一条**较早的对话回复**点「发起跨场景任务」 | 按钮长在真实的那条回复上；点开的是真对话框（不是跳页占位）；问题框预填的就是那条回复正文；打开这一步没有偷偷建方案或发起运行；关掉无残留；本机没有进行中场景时如实说明、不伪造可选场景 | `node scripts/verify-u-reply-cross-scene-electron.cjs` → `VERIFY_U_REPLY_PASS (7 assertions)` | 正式助手回复由主进程模型链路提交（renderer 不可达），本机无 API 密钥，所以这条链路用产品自身的对话工作数据准备「较早的回复」，之后点的是产品真实按钮与真实对话框；从对话框往后（分工落盘、逐场景执行、采纳草稿到正式行动）由第 12 行覆盖 |

### 本轮回归（实际跑过）

- `node scripts/verify-u-reply-cross-scene-electron.cjs` → 7
- `node scripts/verify-u-scope-freeze-electron.cjs` → 20
- `node scripts/verify-u-continuous-electron.cjs` → 19
- `node scripts/verify-a234-queue-cross-scene-electron.cjs` → 34
- `node scripts/verify-a23-scene-collaboration-electron.cjs` → 20
- `node scripts/verify-p22-scene-instances-electron.cjs` → 93
- `npm run build` → EXIT 0，`MANIFEST_OK files=221 commitment=304be67b7f034ec6`
- `git diff --check` → EXIT 0

### 状态

- 审批方已签认的 T1/T2/T4/T5/画像/备份不回改；本轮只补 T3 的范围一致性与主要资料保真，并把「连续体验」由未完成边界变为已跑通的证据。
- 提交：`5e99695`、`8c4fc5c`、`76612bb`、`7879db0`（及文档提交）；未 push。

## 签认（2026-12-16，PASSED / FROZEN，基线 `7879db0`）

审批方完成最终集中复验并签认，本节是 A/B 开发版体验层的封板记录。

| 复验项 | 结果 |
| --- | --- |
| 全量构建 / 持久化清单 | ✅ / ✅ `221` 文件 |
| 主要资料与确认范围冻结 | ✅ 20/20 |
| 连续业务体验 | ✅ 19/19 |
| 指定历史回复入口 | ✅ 7/7 |
| 审批方独立补验完整连续链 | ✅ 19/19 |
| 已跟踪文件工作区 | ✅ 干净 |

审批方独立补验的做法：隔离档案里准备两条不同的历史助手回复，经**正式迁移流程**进入文件档案，再从较早那条回复开始，走完「预填问题 → 建方案 → 两场景各自执行（两个独立 `run_id`）→ 汇总起草 → 用户编辑确认 → 只新增一条正式行动 → 排期 10:00 → ICS 冲突 → 改期 14:00 → 冲突消失 → 冷重启仍在」。

- 用的是**合成历史回复**；真实大模型在线回复效果未验证（已知边界，不宣称已跑通）。
- 验收中的连接失败日志属本机无模型密钥的既有环境噪声，未阻断业务操作。
- 当前 ZIP（`c1137359…`）不含本轮修复：**最终 UI 精修后统一重新打包**；发行启动验证继续单列，标注「发布待验证」。

### 封板后的边界

- 不再新增功能、不再重复收口；保留现有业务架构；未经指示不 push。
- P3/P6 真实长期场景、最终 UI 精修、正式发行三项仍为 🟡，等真实自用反馈。