/**
 * ESM 解析钩子：让 Node 直接跑前端 .ts 纯函数时，能解析省略扩展名的相对导入
 * （'./plan-parse' → './plan-parse.ts'），与 Vite/tsc 的行为一致。
 *
 * 只影响显式加载它的进程，不参与应用运行。
 */
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (error) {
    const relative = specifier.startsWith('./') || specifier.startsWith('../');
    if (relative && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    throw error;
  }
}
