# Phase 6 实现计划：文档导入（v1.3 口径）

> 依据：开工文档 v1.3 §5 Phase 6 + §10.13 与 Phase 6 的衔接
> 目标：外部信息进入内核的完整受控链路，同时为 v2 知识库工作台留好数据地基

## 范围（冻结）

### 必须实现
1. **导入 .md / .txt / .pdf**
   - .md/.txt 直读（前端 FileReader）
   - .pdf 用 pdf-parse 提取文本层；失败降级为粘贴纯文本
   - 文件大小限制：单文件 ≤ 10MB（MVP）

2. **原始资料入库（SourceDocument 落原始资料库）**
   - 字段：id、文件名、来源类型（upload/paste）、导入时间、隐私级别、文件大小、内容哈希
   - **v2 预留①**：保留可解析结构——标题层级（#/##/###）、段落位置映射、页码（PDF），为 M1「点击定位原文」留数据
   - 存入 kernel 的 document 对象（已有 schema），source 字段标记 'tool-return'

3. **提取链路：候选理解 → 提案 → 确认门**
   - 模型提取：事实/推断/建议分开，八字段齐全（来源、发生时间、适用情境、对象类型、可信度、备选解释、有效期、确认状态）
   - Level 0：不自动提取，用户手动粘贴内容后可手动创建目标/行动
   - Level 1/2：模型生成摘要 + 候选目标/行动提案
   - **v2 预留②**：摘要/知识点按 DerivedArtifact 建模，带来源链（sourceDocumentId + 段落位置）与版本字段（version、generatedAt、modelUsed），为版本管理留数据

4. **DerivedArtifact 管理**
   - 摘要等派生物记录：来源文档 ID、生成方式（模型/规则）、模型名、时间、版本号
   - 不覆盖原文，与原文并存

5. **派生删除**
   - 删除原始文档时同步删除关联的 DerivedArtifact
   - 视图重算无残留
   - **v2 预留③**：事件账本记录导入-确认-删除全链路事件（document.imported / document.confirmed / document.deleted / artifact.generated / artifact.deleted），为 KB 审计留数据

### 不做（v2/backlog）
- 三栏工作台界面、五视图（原稿/摘要/思维图/知识点/关联）
- 目录树、集合、标签分类
- 思维图可视化
- KnowledgeUnit 逐条确认
- 推荐候选（RecommendationCandidate）
- 语义搜索、跨文档综述
- 全局知识图
- 回收站 7 天恢复（MVP 直接删除）

## 实现步骤

### 6.1 内核层
- [ ] 扩展 document schema：增加 structure 字段（headings 数组、paragraphs 数组带位置索引、pageCount）
- [ ] 扩展 derived_artifact schema：增加 sourceDocumentId、sourceLocation（段落/页码）、version、modelUsed
- [ ] 新增事件类型：DOCUMENT_IMPORTED、ARTIFACT_GENERATED、DOCUMENT_DELETED（含派生删除）
- [ ] 新增 kernel 方法：importDocument(content, metadata)、getDocument(id)、listDocuments()、deleteDocumentWithArtifacts(id)
- [ ] 文档导入提案生成：extractFromDocument(docId) → 返回结构化提案（目标/行动候选）

### 6.2 模型网关
- [ ] 新增 extract 能力实现：从文档提取事实/推断/建议，八字段齐全
- [ ] Level 0 返回明确「不可用」，不阻塞手动操作

### 6.3 UI 层
- [ ] 侧栏「导入文档」入口已有，接入真实文件选择
- [ ] 导入流程：选择文件 → 显示文件名/大小/来源 → 确认导入 → 入库
- [ ] 导入后：自动生成摘要（有模型时）+ 提案卡片（目标/行动候选）→ 确认门
- [ ] 文档列表：在成长页或独立区域显示已导入文档（文件名、时间、状态）
- [ ] 删除文档：二次确认 + 提示「将同时删除关联的摘要和提案」

### 6.4 测试
- [ ] 内核单测：导入→提取→确认→删除全链路
- [ ] 派生删除验证：删文档后 artifact 同步删除，视图无残留
- [ ] Level 0 降级：无模型时可导入、查看、手动创建、删除

## 验收标准（v1.3 §5 Phase 6）

导入一份真实文档（如竞赛通知/培养方案片段）→ 产生带来源的提案 → 确认后成为目标关联或行动（UC-1 缩影）；删除后无残留（UC-3 缩影）。

## v2 衔接检查（§10.13）

- [ ] SourceDocument 保留了标题层级/页码/段落位置
- [ ] DerivedArtifact 带来源链与版本字段
- [ ] 事件账本记录导入-确认-删除全链路
- [ ] 没有以「为 v2 预留」为由扩大 MVP 范围
