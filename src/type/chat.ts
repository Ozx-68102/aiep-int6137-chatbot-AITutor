import type {Locale} from './locale.ts';

/** 一轮的好坏反馈：good=点赞，bad=点踩，null=未评价或取消之前的反馈。 */
export type FeedbackValue = 'good' | 'bad' | null;

export type Message = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  locale?: Locale;
  waiting?: boolean;
  /** 这一轮写到一半断了。气泡下方的脚注显示「消息生成失败」和重试按钮。 */
  failed?: boolean;
  /** 这一轮被用户按了停止。气泡下方的脚注显示「对话已停止」和重试按钮。 */
  aborted?: boolean;
  /** 这一轮的编号。同一轮的提问和回答共用一个。 */
  turnId?: string | undefined;
  /** 这一轮回答的点赞/点踩。 */
  feedback?: FeedbackValue | undefined;
};

export type Session = {
  id: string;
  title: string | null;
  pinned: boolean;
  pinnedAt: string | null;
  createdAt: string;
  lastMessageAt: string | null;
  messages: Message[];
  messagesKnown: boolean;
};
