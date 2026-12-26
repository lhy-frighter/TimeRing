/**
 * 液态图标集 v5（FX-03，方向契约 docs/DESIGN.md）— 替换旧 lucide 风线稿。
 * 统一语言：24px 网格、1.7px 圆头描边（--icon-stroke 令牌）、开放端点，
 * 每个图标带一笔"液态"曲线性格；导航主图标即小沙漏（D-05 记忆点）。
 * props/用法签名与旧 icons.tsx 完全一致（组件层零改动原则）；
 * 不硬编码颜色，继承 currentColor 与令牌，随主题自动适配。
 */
import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Base({ size = 20, children, style, ...props }: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ strokeWidth: 'var(--icon-stroke, 1.7px)', ...style }}
      {...props}
    >
      {children}
    </svg>
  );
}

/* 小沙漏（此刻）——demo 已签认的液态双锥：直线盘口 + 两笔曲线在细腰交汇 */
export function IconNow(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M6.5 3.5h11M6.5 20.5h11M8 3.5c0 4.6 3.3 5.2 4 8.5-.7 3.3-4 3.9-4 8.5M16 3.5c0 4.6-3.3 5.2-4 8.5.7 3.3 4 3.9 4 8.5" />
    </Base>
  );
}

/* 探索——开放式罗盘：一笔液态圆 + 液滴指针悬在心位 */
export function IconExplore(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="m15.5 8.5-2 5-5 2 2-5z" />
    </Base>
  );
}

/* 行动——液态旗：旗面用一笔弧线收进旗杆，杆底微曲立足 */
export function IconAction(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M6 21V4.5" />
      <path d="M6 4c3-1.2 5.5 1.4 10 .4-.4 2.2-.4 3.6 0 5.6-4.5 1-7-1.6-10-.4" />
    </Base>
  );
}

/* 成长——液态幼苗：两片对生叶各自一笔弧线长向光（demo 已签认） */
export function IconGrowth(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M12 20.5v-7.5M12 13C12 9.5 9.5 7 6 7c0 3.5 2.5 6 6 6zM12 13c0-3.5 2.5-6 6-6 0 3.5-2.5 6-6 6z" />
    </Base>
  );
}

/* 我的——液态侧影：头是一滴悬珠，肩线一笔挑起不闭合 */
export function IconMe(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M12 4.5a3.4 3.4 0 1 1-.01 0" />
      <path d="M5.5 19.5c.4-3.2 3-5 6.5-5s6.1 1.8 6.5 5" />
    </Base>
  );
}

/* 搜索——液态放大镜：柄一笔拖出（demo 已签认） */
export function IconSearch(props: IconProps) {
  return (
    <Base {...props}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M20 20l-3.4-3.4" />
    </Base>
  );
}

/* 加号——两笔微弯液条 */
export function IconPlus(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M12 5v14M5 12h14" />
    </Base>
  );
}

/* 对话——液态气泡：圆角膨胀 + 一笔回勾的尾巴 */
export function IconChat(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M20 12.5c0 3.6-3.6 6.5-8 6.5-1 0-2-.15-2.9-.42L4.5 20l1.1-3.4C4.6 15.3 4 14 4 12.5 4 8.9 7.6 6 12 6s8 2.9 8 6.5z" />
      <path d="M8.5 11.5h7M8.5 14.5h4.5" />
    </Base>
  );
}

/* 确认——一笔液态勾：起笔重、收笔扬 */
export function IconCheck(props: IconProps) {
  return (
    <Base {...props}>
      <path d="m5 12.5 4.5 4.5c3-3.8 6-7.5 9.5-10" />
    </Base>
  );
}

/* 洞察——液态灯泡：泪滴泡 + 底座两笔 */
export function IconBulb(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M12 3a6 6 0 0 0-3.4 10.9c.8.6 1.4 1.5 1.4 2.6v.5h4v-.5c0-1.1.6-2 1.4-2.6A6 6 0 0 0 12 3z" />
      <path d="M9.5 20.5h5" />
    </Base>
  );
}

/* 文档——液态纸：右上角翻折一笔带过 */
export function IconDoc(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M6.5 3.5h7l4.5 4.5v12a.5.5 0 0 1-.5.5h-11a.5.5 0 0 1-.5-.5v-16a.5.5 0 0 1 .5-.5z" />
      <path d="M13.5 3.5V8H18" />
      <path d="M9 13h6M9 16h4" />
    </Base>
  );
}

/* 深色——液态月：一笔外弧 + 一笔内收 */
export function IconMoon(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M19 13.5A7.5 7.5 0 1 1 10.5 5a6 6 0 0 0 8.5 8.5z" />
    </Base>
  );
}

/* 浅色——液态日：圆心 + 八道短液光 */
export function IconSun(props: IconProps) {
  return (
    <Base {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v1.5M12 19.5V21M3 12h1.5M19.5 12H21M5.6 5.6l1 1M17.4 17.4l1 1M18.4 5.6l-1 1M6.6 17.4l-1 1" />
    </Base>
  );
}

/* 种子——液态叶苞：椭苞 + 一笔茎 */
export function IconSeed(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M12 19v-4.5" />
      <path d="M12 14.5c-3.8 0-5.2-3.4-3.8-7 3.4-1.2 6.6.4 6.6 3.6 0 2-1.2 3.4-2.8 3.4z" />
    </Base>
  );
}

/* 折叠——侧栏收合：面板 + 一笔回勾 */
export function IconCollapse(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="4" y="4" width="16" height="16" rx="1.5" />
      <path d="M9 4v16" />
      <path d="m13 9-3 3 3 3" />
    </Base>
  );
}

/* 右箭头——液态箭：杆直、头部一笔扬起 */
export function IconArrowRight(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </Base>
  );
}

/* 导入——液态落盘：纸张 + 一滴向下归入 */
export function IconImport(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M14 2.5H6.5a1 1 0 0 0-1 1v17a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V7z" />
      <path d="M13.5 2.5V7.5h5" />
      <path d="M12 16.5v-6" />
      <path d="m9 13 3-3 3 3" />
    </Base>
  );
}

/* 资料库——液态摊开的书：两页各一笔弧线在书脊汇合 */
export function IconLibrary(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M12 6.8C10.4 5.2 8.3 4.6 4.8 4.6v13.2c3.5 0 5.6.6 7.2 2.2 1.6-1.6 3.7-2.2 7.2-2.2V4.6c-3.5 0-5.6.6-7.2 2.2z" />
      <path d="M12 6.8v13" />
    </Base>
  );
}

/* 设置——液态齿轮：圆心 + 六道圆弧齿 */
export function IconGear(props: IconProps) {
  return (
    <Base {...props}>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.9 1.9M16.6 16.6l1.9 1.9M18.5 5.5l-1.9 1.9M7.4 16.6l-1.9 1.9" />
    </Base>
  );
}

/* 时钟——液态表盘：一笔缺口圆 + 指针 */
export function IconClock(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M12 7.5V12l3 2" />
    </Base>
  );
}

/* 日历——液态日期：挂环 + 一页格 */
export function IconCalendar(props: IconProps) {
  return (
    <Base {...props}>
      <rect x="3.5" y="5" width="17" height="15.5" rx="1.5" />
      <path d="M8 3v4M16 3v4M3.5 10h17" />
    </Base>
  );
}

/* 上传——液态托举：托盘 + 一缕上升 */
export function IconUpload(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M21 15.5v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3" />
      <path d="M17 8 12 3 7 8" />
      <path d="M12 3v12" />
    </Base>
  );
}

/* 定位——液态落点：水滴轮廓 + 心位圆 */
export function IconPin(props: IconProps) {
  return (
    <Base {...props}>
      <path d="M19 10c0 5.2-7 11-7 11S5 15.2 5 10a7 7 0 0 1 14 0z" />
      <circle cx="12" cy="10" r="2.6" />
    </Base>
  );
}
