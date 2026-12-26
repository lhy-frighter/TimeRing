/**
 * M6B-1 fixture：确定性文本规范化。
 *
 * 故意保留缺陷（原样返回输入，不做空白归一）——由 Builder 在隔离副本内修复，
 * 并由宿主真实运行 `node --test` 证明「红 → 绿」。
 *
 * 本文件不含任何第三方依赖、不联网、不读环境变量。
 */
export function normalize(input) {
  if (input == null) {
    return '';
  }
  return String(input);
}
