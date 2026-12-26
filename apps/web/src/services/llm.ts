/**
 * LLM JSON 解析 — 一切模型 JSON 输出必须过 zod 才能变成提案/产物。
 * 解析失败返回 null，由调用方降级（如只入库不提案），绝不静默塞进内核。
 */
export function parseLlmJson<T>(
  text: string,
  schema: { safeParse(data: unknown): { success: true; data: T } | { success: false; error: unknown } },
): T | null {
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/) || text.match(/\{[\s\S]*\}/);
  const jsonStr = match ? (match[1] ?? match[0]) : text;
  try {
    const parsed = JSON.parse(jsonStr.trim());
    const result = schema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
