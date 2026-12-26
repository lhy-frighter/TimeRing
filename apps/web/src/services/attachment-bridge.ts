/**
 * attachment-bridge — S4 对话附件桥。
 *
 * 桌面 file 权威模式下，附件不能走 `kernel.importDocument`（renderer 侧适配器只读，
 * 写会抛 ERR_NOT_MIGRATED），必须交给主进程：renderer 只上交**已解码的纯文本 + 文件名 +
 * 归属 scope**，document 对象、context_input 对象、事件、幂等键全部由主进程生成。
 *
 * 契约（与 electron/main.cjs `gp:data:attach-persist` 对齐）：
 * - 同一份文件内容 → 同一个 document（内容寻址，重复附加不重复入库）。
 * - context_input 正文只放「文件名 + 前 200 字」，全文留在 document.content。
 * - 附件 context 的 `is_current` 恒为 false：它只在用户显式携带时进入当轮，不参与 current 互斥。
 * - 主进程不回传内容摘要，renderer 拿到的只有 id 与短摘录。
 */

export interface AttachmentPersistResult {
  ok: boolean;
  code?: string;
  message?: string;
  /** 复用了已存在的同内容附件（未新增任何对象） */
  reused?: boolean;
  documentId?: string;
  /** 携带进当轮要用的 context_input id */
  contextId?: string;
  fileName?: string;
  chars?: number;
  excerpt?: string;
}

interface ElectronShape {
  electronAPI?: {
    gpData?: {
      attachPersist?: (arg: {
        fileName: string;
        format: string;
        text: string;
        scopeRef: string;
        /** 数据空间：主进程 checkScopePermission 是 fail-closed，必须显式传 'local' */
        scope: 'local';
      }) => Promise<AttachmentPersistResult>;
    };
  };
}

function gp() {
  return typeof window !== 'undefined' ? (window as unknown as ElectronShape).electronAPI?.gpData : undefined;
}

/** 桌面是否具备附件落库通道（web / 旧链路没有，UI 据此隐藏入口） */
export function hasAttachmentBridge(): boolean {
  return typeof gp()?.attachPersist === 'function';
}

/**
 * 附件归属 scope。
 * 已有线程 → 线程 scope（该附件只属于这段对话）；
 * 还没有线程（新对话）→ global_workspace，主进程 resolveSelectedContexts 对任意线程都放行全局 scope。
 */
export function attachmentScope(threadId: string | null | undefined): string {
  return threadId ? `conversation_thread:${threadId}` : 'global_workspace';
}

/** 落库一个附件；失败返回带 code/message 的结构，不抛（调用方做行内提示） */
export async function persistAttachment(args: {
  fileName: string;
  format: string;
  text: string;
  threadId: string | null | undefined;
}): Promise<AttachmentPersistResult> {
  const api = gp();
  if (typeof api?.attachPersist !== 'function') {
    return { ok: false, code: 'ERR_NO_BRIDGE', message: '当前环境不支持附件落库' };
  }
  try {
    return await api.attachPersist({
      fileName: args.fileName,
      format: args.format,
      text: args.text,
      scopeRef: attachmentScope(args.threadId),
      scope: 'local',
    });
  } catch (e) {
    return {
      ok: false,
      code: 'ERR_ATTACH_FAILED',
      message: e instanceof Error ? e.message : '附件没有存进资料库，请重试',
    };
  }
}
