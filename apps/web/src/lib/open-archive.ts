/**
 * 「档案还没存到本机」时，把档案设置叫出来（只此一份）。
 *
 * 为什么用事件而不是逐层传 prop：这道存储门会挡下五个页面（知识地图、长期场景、
 * 跨场景汇总、能力证据、外部 Skill），它们挂在 App 的不同分支上、层级各不相同。
 * 每页单独接一个 onOpenArchive，就要在 App 里写五份同样的 lambda，且只要有一页
 * 忘了接，那一页的「把档案存到本机」按钮就是死的——用户点了没反应，比不给按钮更糟。
 * 由 App 挂一次监听，所有页面共用同一个入口。
 */

export const OPEN_ARCHIVE_EVENT = 'gp:open-archive-settings';

/** 打开「我的 → 模型与数据 → 档案位置」。App 未挂监听时安静失败，不抛给用户。 */
export function openArchiveSettings(): void {
  try {
    window.dispatchEvent(new CustomEvent(OPEN_ARCHIVE_EVENT));
  } catch {
    /* 非浏览器环境（纯函数测试）下没有 window，这里只影响「有没有跳到档案页」 */
  }
}
