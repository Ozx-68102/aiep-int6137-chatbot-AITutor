import {Component, type ErrorInfo, type ReactNode} from 'react';

type BubbleBoundaryState = {failed: boolean};

/**
 * 消息气泡级错误边界（Error Boundary）：当单条消息的 Markdown 渲染抛出异常时将其降级为纯文本展示，
 * 避免单条消息的渲染异常中断整个聊天视图。
 *
 * 同一组件实例捕获错误后会保持 failed 状态。调用方（见 ChatMain）传入随轮次结束状态变化的 key，
 * 使流式传输期间若发生瞬时解析错误，在收到完整文本重新挂载时可重试一次富文本渲染；若最终文本依然抛错则维持纯文本降级。
 */
export class BubbleBoundary extends Component<
  {
    /** 纯文本降级时展示的回退文本；传入函数时仅在捕获异常后惰性求值，避免正常渲染路径承担额外的解析开销。 */
    fallbackText: string | (() => string);
    children: ReactNode;
  },
  BubbleBoundaryState
> {
  state: BubbleBoundaryState = {failed: false};

  static getDerivedStateFromError(): BubbleBoundaryState {
    return {failed: true};
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error('[frontend] 消息气泡渲染异常：', error, errorInfo);
  }

  render(): ReactNode {
    if (this.state.failed) {
      const {fallbackText} = this.props;
      const text = typeof fallbackText === 'function' ? fallbackText() : fallbackText;
      return <p className="chat-bubble whitespace-pre-wrap">{text}</p>;
    }
    return this.props.children;
  }
}
