import type {Message} from '../../type/chat.ts';

/**
 * daisyUI chat 组件采用双层结构：外层包装（.chat 与 .chat-start / .chat-end，负责网格对齐定位）
 * 与内层气泡（.chat-bubble 及语义配色）。进场动画（tw-animate-css）绑定在内层气泡上，与 onAnimationEnd 处于同一节点。
 *
 * 气泡最大宽度：窄屏限制为容器宽度的 85%，留出明确的对侧留白；自 md 断点起限制为 600px 上限。
 */
export type BubbleClass = {
  wrap: string;
  bubble: string;
};

export function bubbleClass(role: Message['role'], entering: boolean): BubbleClass {
  if (role === 'user') {
    return {
      wrap: 'chat chat-end',
      bubble: entering
        ? 'chat-bubble chat-bubble-primary max-w-[85%] md:max-w-[600px] animate-in whitespace-pre-wrap break-words fade-in slide-in-from-bottom-2 duration-200'
        : 'chat-bubble chat-bubble-primary max-w-[85%] md:max-w-[600px] whitespace-pre-wrap break-words',
    };
  }
  return {
    wrap: 'chat chat-start',
    bubble: entering
      ? 'chat-bubble max-w-[85%] md:max-w-[600px] animate-in whitespace-pre-wrap break-words fade-in slide-in-from-bottom-2 duration-200'
      : 'chat-bubble max-w-[85%] md:max-w-[600px] animate-in whitespace-pre-wrap break-words fade-in duration-300 motion-reduce:animate-none',
  };
}
