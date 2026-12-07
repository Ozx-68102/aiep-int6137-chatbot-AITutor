import type {Locale} from './locale.ts';

/** 回复评价状态：good 表示点赞，bad 表示点踩，null 表示未评价或已取消评价。 */
export type FeedbackValue = 'good' | 'bad' | null;

export type Message = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  locale?: Locale;
  waiting?: boolean;
  /** 当前轮次回复生成失败，气泡下方脚注展示「消息生成失败」及重试按钮。 */
  failed?: boolean;
  /** 当前轮次被用户主动停止，气泡下方脚注展示「对话已停止」及重试按钮。 */
  aborted?: boolean;
  /** 对话轮次唯一标识，同一轮次的用户提问与助手回复共用同一 turnId。 */
  turnId?: string | undefined;
  /** 当前轮次助手回复的点赞或点踩反馈状态。 */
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
