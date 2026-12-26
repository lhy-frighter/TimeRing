# M1B 协议暂定 · 签认包（七物 = 候选协议 v0.9）

> **✅ 签认结果（2026-08-30）**：用户确认全部七物——无修改、无暂缓、无拒绝、无需原型验证。七物标记为"候选协议 v0.9 已签认"，见 DECISION-LOG/0010。本包归档为签认依据。

> 2026-08-30 产出。对应 MIGRATION-PLAN v2.2 M1B：**暂定"产品具体怎样实现"**。
> **签认方法**：每物五选——**确认 / 修改 / 暂缓 / 拒绝 / 需原型验证**。
> **候选协议规则**：签认后标记"候选协议 v0.9"，**升 v1.0 的条件 = M4 最小纵向样例跑通 + 两轮真实自用反馈**；暂定期允许按自用反馈修订（走 DECISION-LOG，不必重开宪法）。凡标"暂缓/需原型"的物，其依赖的功能不得实施。

---

## 物 1 · 《人的内核领域规范》协议部分

签认内容（详见 HUMAN-KERNEL-SPEC §一–十、§十四）：

- **对象状态机**：goal（exploring/active/completed/released/revised）、commitment（active/fulfilled/paused/withdrawn/revised/expired）、action（pending/in-progress/done/cancelled）、insight（candidate/confirmed/rejected）、value（candidate/confirmed/reconsidering/retired）、model（hypothesis/accepted/challenged/superseded）——完整迁移矩阵以 kernel `state-machine.ts` 及其测试为实现权威；
- **事件双体结构**：不可变元数据（类型/时间/对象ID/来源/操作者）+ 可擦除内容；完整性凭证用**带密钥 HMAC 或随机删除凭证**（二选一在 M3 定稿实装）；
- **四范围清除机制**：成长内容 / AI 凭证 / 界面偏好 / 全部——独立确认，前三项先快照；
- **探索三出口与协作三方式交互语义**：先后出现（写下一件事 → 探索三出口 → 若形成行动 → 协作三方式）、默认均不选中、不得混用替换。

签认（候选 v0.9）：☐ 确认 ☐ 修改 ☐ 暂缓 ☐ 拒绝 ☐ 需原型验证

## 物 2 · 《对象生命周期与新旧迁移对照表》

- 旧枚举归一化（**已实现已测试**）：goal achieved→completed、abandoned→released；commitment broken→paused；读时幂等归一化（`normalizeLegacyObject` + storage-migration 测试 6 条）；
- EVOLVE 字段集：origin / action_kind / goal_origin / certainty / commitment_level / review_at / exit_condition / value_status / model_status / 知行校准四字段（why_ref_ids / commitment_ref_id / gap_reason / next_resolution）——全部可选、向后兼容、数据版本 v2；
- 12 类对象全集与 discriminatedUnion 注册表（kernel schema）。

签认（候选 v0.9）：☐ 确认 ☐ 修改 ☐ 暂缓 ☐ 拒绝 ☐ 需原型验证

## 物 3 · 《方向发现闭环 + 今日页原型》（文案稿级线框）

- **此刻页①区**：当前模式与正在做的事——分领域模式卡（探索/尝试/承诺/行动/复盘/维持/恢复，非等级）+ 每件事挂**探索三出口**（只记录 / 先完成必要任务 / 愿意探索）；
- **QuickRecord**：五类型（正在做/笔记/行动/问题/反思，数字键切换）+ 来源标记（"这件事从哪来？只是标记，不影响任何待遇"）+ "只记录也可以"承诺；
- **今日页**：内部七区块（今天发生/我在意什么/需我亲自判断/可交给 AI/适合一起做/最小现实行动/待确认候选）→ **界面默认折叠三组**（今天发生了什么 / 需要我亲自判断或行动 / 待确认候选）；
- **完成流知行校准**：完成行动弹窗默认只有"一句话结果（可选）"，知行校准为可选折叠区（差距原因选择器 + 回应提示 + 六出口；留空 = 这次不解释）；
- **协作三方式**（形成行动后）：自己完成 / 与 AI 协作 / 委托 AI——已在内核与完成流落地最小版，今日页完整形态随 M2A 实现。

签认（候选 v0.9）：☐ 确认 ☐ 修改 ☐ 暂缓 ☐ 拒绝 ☐ 需原型验证

## 物 4 · 《MEMORY-ARCHITECTURE-SPEC》v0.9

K0–K4 知识塔 / H0–H4 成长塔；逐层溯源、正反并陈、时间与范围、遗忘权、替代而非覆盖、无权威 Persona、跨 Agent 最小切片；§四A 四层推理隔离（事实/观察/解释/主体）+ H2 语义强化八项（候选状态/证据关联/有效期复查/替代反链/冲突组/更正优先/调用记录/披露策略）；K 塔实践状态六态。全文见 docs/MEMORY-ARCHITECTURE-SPEC.md。

签认（候选 v0.9）：☐ 确认 ☐ 修改 ☐ 暂缓 ☐ 拒绝 ☐ 需原型验证

## 物 5 · 《FRICTION-HUMAN-RESERVED-SPEC》v0.9

摩擦三分判断（A 无意义摩擦可自动化 / B 成长性摩擦保留 / C 责任性决定人保留）+ 五种协助模式（代办/脚手架/陪练/共创/人保留）+ 判定辅助问题（"阻力消失后用户失去了什么？"）+ 调用权限与审计。全文见 docs/FRICTION-HUMAN-RESERVED-SPEC.md。

签认（候选 v0.9）：☐ 确认 ☐ 修改 ☐ 暂缓 ☐ 拒绝 ☐ 需原型验证

## 物 6 · 《RESPONSIBILITY-MISSION-SPEC》v0.9

责任形成闭环 + 复盘责任六问（已在 ReviewService 落地）+ 使命假设生命周期（seed→hypothesis→testing→held→released，多假设并存、永不生成定论）。全文见 docs/RESPONSIBILITY-MISSION-SPEC.md。

签认（候选 v0.9）：☐ 确认 ☐ 修改 ☐ 暂缓 ☐ 拒绝 ☐ 需原型验证

## 物 7 · 《SOURCE-AND-SKILL-SPEC》v0.9

Source Gateway 管线与 SourceAdapter 契约（默认只读、撤销触发四范围清除）；Evidence Vault；四层推理隔离管线纪律；Context Compiler 十字段；成长行动 vs Agent 任务二分 + 行动契约/行动回执 + 权限阶梯五级；技能 17 字段清单；今日页与"Home 只是投影"；Builder Studio 管线与六不可改（威胁模型验收表述）；知识底座自研边界；M4 纵向样例四步。全文见 docs/SOURCE-AND-SKILL-SPEC.md。

签认（候选 v0.9）：☐ 确认 ☐ 修改 ☐ 暂缓 ☐ 拒绝 ☐ 需原型验证

---

## 签认结果处理

- **确认** → 该物标记"候选协议 v0.9 已签认"，按 MIGRATION-PLAN 对应阶段实施；
- **修改** → 按改法更新后复签；
- **暂缓 / 需原型验证** → 该物保持候选，依赖它的功能不得实施（记入 M2A/M2B/M4 前置条件）；
- **拒绝** → 先做一致性检查，再决定重写或移除；
- 升 v1.0：M4 纵向样例跑通 + 两轮真实自用后，逐物复审升级（DECISION-LOG 记录）。
