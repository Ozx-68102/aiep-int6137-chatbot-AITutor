import type {Locale} from './locale.ts';

/** 回复评价状态：good 表示点赞，bad 表示点踩，null 表示未评价或已取消评价。 */
export type FeedbackValue = 'good' | 'bad' | null;

export type AttachmentKind = 'image' | 'document';

/** 已持久化至服务端的对话附件元数据。图片提供缩略图与原图预览地址，文档仅展示文件名胶囊。 */
export type ChatAttachment = {
  id: string;
  name: string;
  kind: AttachmentKind;
  contentType: string;
  sizeBytes: number;
  thumbnailUrl: string | null;
  previewUrl: string | null;
};

/** 发送前仅暂存在当前会话前端内存中的待上传附件。 */
export type DraftAttachment = {
  localId: string;
  file: File;
  name: string;
  kind: AttachmentKind;
  sizeBytes: number;
  /** 图片在浏览器内存中的本地预览地址（URL.createObjectURL），移除或发送完成后需及时释放。 */
  objectUrl: string | null;
};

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
  /** 用户提问附带的图片与文档列表。 */
  attachments?: ChatAttachment[] | undefined;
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
