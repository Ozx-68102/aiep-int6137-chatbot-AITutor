/**
 * ECharts 图表解析与渲染异常的前端控制台诊断输出。
 *
 * 输出级别由编译期常量 CHART_DEBUG 控制：设为 true 时使用 console.error 输出，
 * 设为 false 时使用 console.warn 输出。
 *
 * TODO: 当前仅输出至浏览器控制台；后续如需持久化收集前端图表渲染异常，需配合新增服务端日志上报接口。
 */
export const CHART_DEBUG = false;

/** 已上报异常键集合：同一消息内相同原因的异常仅打印一次，避免组件重渲染时重复输出。 */
const reported = new Set<string>();

/**
 * 在控制台记录单条图表异常。reason 仅包含失败原因与尺寸信息，不携带配置原文；
 * 统一附带 [frontend] 前缀以便与服务端日志区分。
 */
export function reportChartIssue(key: string, reason: string, error?: unknown): void {
  const id = `${key}\u0000${reason}`;
  if (reported.has(id)) {
    return;
  }
  reported.add(id);
  const line = `[frontend] ECharts 图表渲染失败：${reason}`;
  const print = CHART_DEBUG ? console.error : console.warn;
  if (error === undefined) {
    print(line);
  } else {
    print(line, error);
  }
}
