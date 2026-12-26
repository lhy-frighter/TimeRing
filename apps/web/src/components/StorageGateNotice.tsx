/**
 * 「这项功能要等档案存到本机」的统一展示块。
 *
 * 五个页面共用同一道存储模式门，但以前只有知识地图说人话，另四页仍写
 * 「当前档案还没迁移到文件后端」——用户读完不知道下一步做什么。这里把标题、
 * 原因、一个动作和可展开的技术细节固定成一处，各页只传功能名。
 *
 * 规则：
 * - 正文绝不出现错误码；错误码只在用户主动展开「技术细节」时才出现。
 * - 只给一个动作（把档案存到本机）。不给第二个「稍后再说」，那只会让人卡在原地。
 * - 数据不好看（不是空）时也照常显示这块，因为空态文案会让人以为「本来就没有」。
 */
import { storageGateCopy, STORAGE_GATE_TECH } from '../lib/storage-gate-copy';
import { openArchiveSettings } from '../lib/open-archive';

export interface StorageGateNoticeProps {
  /** 页面自己的说法：知识地图 / 长期场景 / 跨场景汇总 / 能力证据 / 外部 Skill */
  what: string;
  /** 自定义 testid 前缀，默认 gp-storage-gate */
  testId?: string;
  /** 由 App 直接给的动作；不给则走全局入口 */
  onOpenArchive?: () => void;
}

export function StorageGateNotice({ what, testId = 'gp-storage-gate', onOpenArchive }: StorageGateNoticeProps) {
  const copy = storageGateCopy(what);
  return (
    <section
      data-testid={testId}
      data-gate-for={what}
      aria-label={copy.title}
      style={{
        marginTop: 'var(--spacing-md)',
        padding: 'var(--spacing-md)',
        border: 'var(--stroke-thin) dashed var(--color-accent)',
        borderRadius: 'var(--radius-card)',
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--spacing-sm)',
        alignItems: 'flex-start',
      }}
    >
      <h2 style={{ margin: 0, fontSize: 'var(--font-size-section-title)' }}>{copy.title}</h2>
      <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: 'var(--font-size-body)', lineHeight: 1.7 }}>
        {copy.body}
      </p>
      <button
        type="button"
        className="gp-btn-primary"
        data-testid={`${testId}-open-archive`}
        onClick={onOpenArchive ?? openArchiveSettings}
      >
        {copy.action}
      </button>
      <details>
        <summary style={{ cursor: 'pointer', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
          技术细节
        </summary>
        <p style={{ margin: '4px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
          {STORAGE_GATE_TECH}
        </p>
      </details>
    </section>
  );
}
