/** Format an ISO date string to a relative Chinese label */
export function timeAgo(iso: string): string {
  const now = Date.now();
  const then = new Date(iso).getTime();
  const diff = now - then;
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day} 天前`;
  if (day < 30) return `${Math.floor(day / 7)} 周前`;
  return new Date(iso).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

/** Resolve a public asset path (works in both dev server and Electron file:// protocol) */
export function asset(path: string): string {
  const base = import.meta.env.BASE_URL || './';
  return `${base}${path.startsWith('/') ? path.slice(1) : path}`;
}

/** Format an ISO date to a short date label */
export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

/** Get a display title from an object (varies by type) */
export function objectTitle(obj: Record<string, unknown>): string {
  if (typeof obj.title === 'string') return obj.title;
  if (typeof obj.content === 'string') return obj.content.slice(0, 80);
  if (typeof obj.name === 'string') return obj.name;
  if (typeof obj.text === 'string') return obj.text.slice(0, 80);
  return '(未命名)';
}

/** Type label mapping for display */
export const TYPE_LABELS: Record<string, string> = {
  note: '笔记',
  question: '问题',
  document: '文档',
  event: '经历',
  action: '行动',
  commitment: '承诺',
  goal: '目标',
  reflection: '反思',
  insight: '洞察',
  value: '价值',
  model: '模型',
  derived_artifact: '派生',
};

/**
 * Map a 0–1 confidence number to the four-tier textual label.
 * 规范 §7.2：证据充分 / 有一定依据 / 暂时推测 / 存在多个解释。
 * 不显示未经校准的百分比。
 */
export function confidenceLabel(confidence: number | undefined | null): string | null {
  if (typeof confidence !== 'number' || Number.isNaN(confidence)) return null;
  if (confidence >= 0.8) return '证据充分';
  if (confidence >= 0.55) return '有一定依据';
  if (confidence >= 0.3) return '暂时推测';
  return '存在多个解释';
}

/** Five semantic types (规范 §2.4) */
export const SEMANTIC_LABELS: Record<string, string> = {
  fact: '事实',
  observation: '观察',
  inference: '推断',
  proposal: '提案',
  confirmation: '确认',
};
