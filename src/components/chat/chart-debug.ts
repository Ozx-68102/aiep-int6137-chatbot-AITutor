/**
 * 图表渲染的排查输出。
 *
 * 开关只由这里的常量决定，构建时写进 dist，浏览器里改不了：为真时问题用
 * console.error 输出，为假用 console.warn。要切换就改这一行再重新构建。
 *
 * TODO: 现在只往浏览器控制台输出。前端没有往 logs/ 写文件的通道，要做就得新增
 * 后端接口，期末前先不做；正式上线前再决定要不要接服务端日志。
 */
export const CHART_DEBUG = false;

/** 同一条消息、同一个原因只输出一次：组件每次重渲染都会再走一遍，不去重会刷屏。 */
const reported = new Set<string>();

/**
 * 记一条图表问题。reason 只写原因和大小，不带配置原文（里面可能是学生的题目）。
 * 前缀 [frontend] 标明这是前端的问题，和后端日志分开认。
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
