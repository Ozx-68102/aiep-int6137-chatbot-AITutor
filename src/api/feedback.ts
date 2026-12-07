import type {FeedbackValue} from '../type/chat.ts';
import {requestEmpty} from './http.ts';

export type {FeedbackValue};

/**
 * 提交指定轮次回复的点赞或点踩反馈（POST /api/sessions/:id/feedback），
 * 由后端转发至上游 FastGPT 的 updateUserFeedback 接口（见 docs/FASTGPT_API.md
 * 「点赞与点踩」），其中 turnId 对应上游回复记录的 dataId。
 *
 * 通过 requestEmpty 发送：POST 写请求默认关闭传输层自动重试，失败时交由调用方提示用户。
 */
export async function sendFeedback(
  sessionId: string,
  turnId: string,
  feedback: FeedbackValue,
): Promise<void> {
  await requestEmpty(`/api/sessions/${sessionId}/feedback`, {
    method: 'POST',
    body: JSON.stringify({turnId, feedback}),
  });
}
