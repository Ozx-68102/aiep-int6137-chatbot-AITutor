// 按会话分别在 sessionStorage 中暂存输入框草稿，键名前缀与 h2bot-unsent（src/session/unsent.ts）保持一致，
// 刷新页面或切换会话时保留各会话未提交的输入内容。
//
// drafts 与 unsent 职责不同：unsent 保存已点击发送但因会话失效未能送达的提问（重新登录后优先恢复），
// drafts 保存用户在输入框中尚未提交的编辑内容。
const prefix = 'h2bot-draft:';

/** 生成指定会话对应的草稿存储键名；尚未创建会话的「新对话」使用固定后缀 new。 */
export function draftKey(sessionId: string | null): string {
  return prefix + (sessionId ?? 'new');
}

export function readDraft(sessionId: string | null): string {
  try {
    return sessionStorage.getItem(draftKey(sessionId)) ?? '';
  } catch {
    return '';
  }
}

export function saveDraft(sessionId: string | null, text: string): void {
  try {
    if (text.trim() === '') {
      sessionStorage.removeItem(draftKey(sessionId));
    } else {
      sessionStorage.setItem(draftKey(sessionId), text);
    }
  } catch {
    // sessionStorage 不可用或超出配额时静默忽略，避免阻塞用户输入。
    return;
  }
}

export function clearDraft(sessionId: string | null): void {
  try {
    sessionStorage.removeItem(draftKey(sessionId));
  } catch {
    return;
  }
}

/** 清空所有会话的本地草稿：用户主动退出登录时调用，避免在公共设备上残留未提交的输入内容；会话被动过期时不清除。 */
export function clearAllDrafts(): void {
  try {
    const doomed: string[] = [];
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      if (key !== null && key.startsWith(prefix)) {
        doomed.push(key);
      }
    }
    for (const key of doomed) {
      sessionStorage.removeItem(key);
    }
  } catch {
    return;
  }
}
