/**
 * D3b-5 hardening-6：擦除 execute 响应后的 UI 路由决策（纯函数，无 React 依赖，
 * 供 verify 脚本用 TypeScript 转译后真实执行断言——不是源码字符串扫描）。
 *
 * 评审六轮 P0：主进程对 abort_cleanup 返回
 *   { ok:true, action:'abort_cleanup', started:false, request: recorded/withdrawn }
 * 此时协调器已幂等续完 abort（journal/槽已删、维护锁已释放），不存在后续执行阶段；
 * 若 UI 无条件进入 progress，轮询对 recorded/withdrawn 没有终止分支，页面会永久
 * 停在"正在执行"。**只能按 action 判断，不得按 started 判断**——already_running 时
 * started 也可能为 false，但仍应进入 progress 轮询真实阶段。
 */

/** execute 响应后的目标画面：abort_cleanup 回详情（请求已恢复 recorded/withdrawn），其余进执行中。 */
export function routeAfterExecute(action: string): 'detail' | 'progress' {
  if (action === 'abort_cleanup') return 'detail';
  return 'progress';
}

/**
 * 轮询对请求状态的终止分支：
 *  - completed → 回执分流（receipt / receipt_error 失败）；
 *  - failed → 失败视图；
 *  - recorded/withdrawn（执行 runner 停止后请求被 abort 恢复，防御性终止）→ 详情；
 *  - 其余（processing 等）→ 保持轮询。
 */
export function routeAfterPoll(status: string): 'receipt' | 'failed' | 'detail' | 'keep' {
  if (status === 'completed') return 'receipt';
  if (status === 'failed') return 'failed';
  if (status === 'recorded' || status === 'withdrawn') return 'detail';
  return 'keep';
}