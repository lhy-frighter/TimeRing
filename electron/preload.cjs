/**
 * Preload — 在 renderer 加载前执行，通过 contextBridge 暴露安全 API（白名单，M0.5）。
 *
 * 暴露面：
 *   - isElectron / platform          环境标志
 *   - gpSecure.setKey(plain)         一次性写入密钥（主进程 safeStorage 加密）
 *   - gpSecure.keyStatus()           密钥状态——永不返回明文
 *   - gpSecure.deleteKey()           删除密钥
 *   - gpSecure.registerEndpoints()   登记 OpenAI 兼容端点（https 白名单，非密文）
 *   - gpSecure.openaiProxy(url,body) 网络代理（主进程注入鉴权；仅白名单端点）
 *
 * 铁律：不暴露任何"读取密钥"“执行任意命令”“任意 IPC"通道。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  platform: process.platform,
  gpSecure: {
    setKey: (plain) => ipcRenderer.invoke('gp:keys:set', plain),
    keyStatus: () => ipcRenderer.invoke('gp:keys:status'),
    deleteKey: () => ipcRenderer.invoke('gp:keys:delete'),
    registerEndpoints: (urls) => ipcRenderer.invoke('gp:endpoints:set', urls),
    openaiProxy: (url, body) => ipcRenderer.invoke('gp:net:openai', { url, body }),
  },
  // D2·M0/M1 档案迁移：renderer 只传 localStorage 的键与字节（无值）与分块快照；
  // 主进程判定阶段/凭证/目标是否为空，并独占台账、token、备份密钥与文件路径。
  // 八个动作语义见 docs/ROUND-1-EXPERIENCE-CLOSURE-DESIGN.md §1.2 M1。
  gpMigration: {
    state: (legacyKeys) => ipcRenderer.invoke('gp:migration:state', legacyKeys),
    status: () => ipcRenderer.invoke('gp:migration:status'),
    preview: (payload) => ipcRenderer.invoke('gp:migration:preview', payload),
    accept: (acceptedIds) => ipcRenderer.invoke('gp:migration:accept', acceptedIds),
    begin: (payload) => ipcRenderer.invoke('gp:migration:begin', payload),
    stage: (chunk) => ipcRenderer.invoke('gp:migration:stage', chunk),
    backup: () => ipcRenderer.invoke('gp:migration:backup'),
    verify: () => ipcRenderer.invoke('gp:migration:verify'),
    commit: () => ipcRenderer.invoke('gp:migration:commit'),
    abort: () => ipcRenderer.invoke('gp:migration:abort'),
  },
  // M3·D1 数据命令通道（只暴露白名单命令，不暴露任意 IPC；不提供 setStorageMode——
  // 存储模式由主进程决定，renderer 只能经 session 读取）
  gpData: {
    command: (cmd) => ipcRenderer.invoke('gp:data:command', cmd),
    state: () => ipcRenderer.invoke('gp:data:state'),
    session: (legacyKeys) => ipcRenderer.invoke('gp:data:session', legacyKeys),
    // D3a-3-2 hardening-2 P0-1：只读按对象历史投影（主进程限域、reason 限长；不接受 body_id）
    objectHistory: (objectId) => ipcRenderer.invoke('gp:data:object-history', objectId),
    // hardening-3 P0-1：便携导出只读桥（主进程权威生成 portable 包，renderer 只负责落盘）
    exportPortable: () => ipcRenderer.invoke('gp:data:export-portable'),
    // D4-1：导入预览桥（主进程原生对话框选文件 + 只读校验 + 临时预览记录）。
    // renderer 不提交路径、不接触文件原文，只拿摘要投影与不透明 preview_id。
    importPreview: () => ipcRenderer.invoke('gp:data:import-preview'),
    // D4-2：确认导入。只提交 previewId（不透明句柄），主进程重新读取同一份字节、
    // 重新校验并走既有原子事务；renderer 拿不到路径、原文或内部存储对象。
    importCommit: (previewId) => ipcRenderer.invoke('gp:data:import-commit', { previewId }),
    // D4-4：Markdown 导出（主进程弹目录对话框、序列化、临时目录校验、原子发布）。
    // renderer 不提交路径，只拿结果统计；目标已存在会被拒绝（不覆盖用户文件）。
    exportMarkdown: () => ipcRenderer.invoke('gp:data:export-markdown'),
    // D4-5：Markdown 文件集导入（选目录 → 读回包 → 只读预览 / 确认导入）。
    // 与 JSON 导入共享预览记录与安全门，差异只在读取来源是目录而非单文件。
    importMarkdownPreview: () => ipcRenderer.invoke('gp:data:import-markdown-preview'),
    importMarkdownCommit: (previewId) => ipcRenderer.invoke('gp:data:import-markdown-commit', { previewId }),
    saveDraft: (draft) => ipcRenderer.invoke('gp:drafts:save', draft),
    deleteDraft: (key) => ipcRenderer.invoke('gp:drafts:delete', key),
    // D3b-5 擦除 UI 桥（只读投影 + 执行端口；不暴露 plan/DEK/票据原语）
    erasureRequests: () => ipcRenderer.invoke('gp:data:erasure-requests'),
    erasureStatus: (requestId) => ipcRenderer.invoke('gp:data:erasure-status', requestId),
    erasurePreview: (requestId) => ipcRenderer.invoke('gp:data:erasure-preview', requestId),
    executeErasure: (arg) => ipcRenderer.invoke('gp:data:execute-erasure', arg),
    erasureAbort: (arg) => ipcRenderer.invoke('gp:data:erasure-abort', arg),
    // M4 首片 hardening：课程大纲 → 行动候选。
    // 三阶段：选择预览（只读零写入）→ 明确保存来源并生成候选（落盘）→ 确认行动。
    // 选文件只授权主进程读取这一份来源；确认前不生成 Action/不写日历/不触发提醒。
    syllabusPreview: () => ipcRenderer.invoke('gp:data:syllabus-preview'),
    // S3：renderer 已解析版入口。只传 {fileName, format, text}，不传路径——
    // docx/pdf/xlsx 的解码器在 renderer，大纲提取与落盘仍留在主进程。
    syllabusPreviewFromText: (arg) => ipcRenderer.invoke('gp:data:syllabus-preview-from-text', arg),
    syllabusPersist: (arg) => ipcRenderer.invoke('gp:data:syllabus-persist', arg),
    syllabusCandidates: () => ipcRenderer.invoke('gp:data:syllabus-candidates'),
    syllabusConfirm: (candidateId) => ipcRenderer.invoke('gp:data:syllabus-confirm', { candidateId }),
    // M4 学习闭环：本地 ICS 只读导入（会话级）。用户主动选文件；只读，不落库、不写日志。
    icsRead: () => ipcRenderer.invoke('gp:data:ics-read'),
    // M4 步 2：会话级来源的撤销与只读清单。撤销只清内存态并作废游标。
    sourceRevoke: (sourceId) => ipcRenderer.invoke('gp:data:source-revoke', { sourceId }),
    sourceList: () => ipcRenderer.invoke('gp:data:source-list'),
    // P12 / 2A：连接停用/启用（与授权/擦除正交的可逆开关）。
    sourceDisable: (sourceId) => ipcRenderer.invoke('gp:data:source-disable', { sourceId }),
    sourceEnable: (sourceId) => ipcRenderer.invoke('gp:data:source-enable', { sourceId }),
    // M4 收口 §1：日程视图专用授权读取（冷重启读回）。主进程核对有效授权后
    // 只返回规范化最小条目；未授权/已撤销来源不出现在返回里。
    sourceSchedule: () => ipcRenderer.invoke('gp:data:source-schedule'),
    // B 包：备份与恢复。选文件只读预检（不写 pending）→ 明确确认才暂存 → 下次启动
    // 由 renderer 第一段脚本与正式档案一起落地；任一侧失败两侧回原状。
    backupExport: (arg) => ipcRenderer.invoke('gp:data:backup-export', arg),
    backupInspect: () => ipcRenderer.invoke('gp:data:backup-inspect'),
    backupCommit: (arg) => ipcRenderer.invoke('gp:data:backup-commit', arg),
    backupCancel: (arg) => ipcRenderer.invoke('gp:data:backup-cancel', arg),
    backupRestoreResult: () => ipcRenderer.invoke('gp:data:backup-restore-result'),
    restoreBootPlan: () => ipcRenderer.invoke('gp:data:restore-boot-plan'),
    restoreBootCommit: (arg) => ipcRenderer.invoke('gp:data:restore-boot-commit', arg),
    // TimeRing MCP：只读 timering_today。令牌只在 enable/rotate 的返回里出现一次，
    // status 永不返回明文；publish 只推已授权条目的排期字段。
    mcpStatus: () => ipcRenderer.invoke('gp:mcp:status'),
    mcpEnable: () => ipcRenderer.invoke('gp:mcp:enable'),
    mcpDisable: () => ipcRenderer.invoke('gp:mcp:disable'),
    mcpRotate: () => ipcRenderer.invoke('gp:mcp:rotate'),
    mcpRevoke: () => ipcRenderer.invoke('gp:mcp:revoke'),
    mcpPublish: (arg) => ipcRenderer.invoke('gp:mcp:publish', arg),
    mcpUnpublish: () => ipcRenderer.invoke('gp:mcp:unpublish'),
    // 撤回授权的瞬间打掉旧快照（fail-closed）：在重新发布新范围前客户端只会得到不可用。
    mcpInvalidate: () => ipcRenderer.invoke('gp:mcp:invalidate'),
    // 写盘失败降级：授权范围不可靠时让主进程停在「共享已停止」，不返回旧范围。
    mcpMarkUnsafe: (arg) => ipcRenderer.invoke('gp:mcp:mark-unsafe', arg),
    // 多客户端连接管理（A1）：每条连接独立凭据 / 工具授权 / 对象范围 / 期限 / 最近访问。
    mcpClients: () => ipcRenderer.invoke('gp:mcp:clients'),
    mcpClientAdd: (arg) => ipcRenderer.invoke('gp:mcp:client-add', arg),
    mcpClientUpdate: (arg) => ipcRenderer.invoke('gp:mcp:client-update', arg),
    mcpClientPause: (arg) => ipcRenderer.invoke('gp:mcp:client-pause', arg),
    mcpClientResume: (arg) => ipcRenderer.invoke('gp:mcp:client-resume', arg),
    mcpClientRotate: (arg) => ipcRenderer.invoke('gp:mcp:client-rotate', arg),
    mcpClientRemove: (arg) => ipcRenderer.invoke('gp:mcp:client-remove', arg),
    mcpClientPublish: (arg) => ipcRenderer.invoke('gp:mcp:client-publish', arg),
    mcpStopAll: () => ipcRenderer.invoke('gp:mcp:stop-all'),
    // 待确认草稿提案（A2 · timering_propose_action）：客户端只能提交提案，
    // 正式行动仍由用户在桌面走既有提交门禁创建。
    mcpProposals: () => ipcRenderer.invoke('gp:mcp:proposals'),
    mcpProposalDecide: (arg) => ipcRenderer.invoke('gp:mcp:proposal-decide', arg),
    // M4 来源闭环步 1.2：来源原文 → 带出处的原子知识点（只读投影，零写入）。
    sourceKnowledge: () => ipcRenderer.invoke('gp:data:source-knowledge'),
    // M4 步 4A：知识候选预览（只读，零写入）。从已导入来源文档确定性提取原子知识候选。
    knowledgePreview: (arg) => ipcRenderer.invoke('gp:data:knowledge-preview', arg),
    // M5B：互动学习室（OpenMAIC 真实引擎 PoC）。只暴露场景编排命令；
    // 票据/会话/Worker 句柄/vendor 路径都是主进程私有，不经此桥下发。
    scenePreview: (arg) => ipcRenderer.invoke('gp:data:command', { command: 'ScenePreview', scope: 'local', input: arg }),
    sceneDescribe: () => ipcRenderer.invoke('gp:data:command', { command: 'SceneDescribe', scope: 'local', input: {} }),
    sceneStart: (arg) => ipcRenderer.invoke('gp:data:command', { command: 'SceneStart', scope: 'local', input: arg }),
    sceneStatus: (arg) => ipcRenderer.invoke('gp:data:command', { command: 'SceneStatus', scope: 'local', input: arg }),
    sceneDecide: (arg) => ipcRenderer.invoke('gp:data:command', { command: 'SceneDecide', scope: 'local', input: arg }),
    sceneCancel: (arg) => ipcRenderer.invoke('gp:data:command', { command: 'SceneCancel', scope: 'local', input: arg }),
    sceneExit: (arg) => ipcRenderer.invoke('gp:data:command', { command: 'SceneExit', scope: 'local', input: arg }),
    // M5D：世界舱选中信号 → 一次性跨场景交接票据（renderer 只拿 ticket_id + 安全预览）。
    sceneHandoffRequest: (arg) => ipcRenderer.invoke('gp:data:command', { command: 'SceneHandoffRequest', scope: 'local', input: arg }),
    // S4：对话附件落库。renderer 只传已解码的纯文本 + 文件名 + 归属 scope；
    // 路径、内容摘要、幂等键都在主进程内生成，不回传明文摘要。
    attachPersist: (arg) => ipcRenderer.invoke('gp:data:attach-persist', arg),
  },
  // M3·D1·9A-2b 主进程对话轮次桥：renderer 只提交用户输入，AI 回复由主进程可信提交。
  // subscribe 订阅流式/生命周期只读投影并返回 unsubscribe；token 不是权威消息，
  // 收到 turn_committed 后用正式 Message 替换临时投影。
  gpConversation: {
    runTurn: (arg) => ipcRenderer.invoke('gp:conversation:run-turn', arg),
    abort: (turnId, attempt) => ipcRenderer.invoke('gp:conversation:abort', turnId, attempt),
    subscribe: (handler) => {
      const listener = (_event, evt) => { try { handler(evt); } catch { /* 回调异常不影响 IPC */ } };
      ipcRenderer.on('gp:conversation:event', listener);
      return () => ipcRenderer.removeListener('gp:conversation:event', listener);
    },
  },
});
