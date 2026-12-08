import {ArrowDown, CircleStop, PanelLeftOpen, Paperclip, Send} from 'lucide-react';
import {type ClipboardEvent, type SubmitEvent, useEffect, useRef, useState} from 'react';
import type {FeedbackValue} from '../../api/feedback.ts';
import {translations} from '../../i18n/index.ts';
import {
  ATTACHMENT_ACCEPT,
  displayFromDraft,
  displayFromSaved,
  filesFromClipboard,
  MAX_TURN_ATTACHMENTS,
  revokeDraftAttachments,
} from '../../session/attachment-rules.ts';
import {sessionTitle} from '../../session/empty.ts';
import {visibleText, waitingForText} from '../../session/text.ts';
import type {ChatAttachment, DraftAttachment, Session} from '../../type/chat.ts';
import {htmlLang, type Locale} from '../../type/locale.ts';
import {AttachmentStrip} from './AttachmentStrip.tsx';
import {BubbleBoundary} from './BubbleBoundary.tsx';
import {ImagePreviewModal, type PreviewTarget} from './ImagePreviewModal.tsx';
import {degradedText} from './message-body.ts';
import {bubbleClass} from './message-class.ts';
import {MessageActions} from './MessageActions.tsx';
import {ThinkingBubble} from './ThinkingBubble.tsx';
import {TypewriterText} from './TypewriterText.tsx';
import {WarningBox, type WarningItem} from './WarningBox.tsx';
import {WELCOME_TEXT} from './welcome-text.ts';

/** 当前处于编辑状态的用户消息：包含文本、保留的原附件列表、新增的本地暂存附件及提交加载态。 */
type EditingState = {
  messageId: string;
  turnId: string;
  text: string;
  keptAttachments: ChatAttachment[];
  newFiles: DraftAttachment[];
  submitting: boolean;
};

export function ChatMain({
  locale,
  sidebarOpen,
  onShowSidebar,
  active,
  warnings,
  enteringIds,
  onAnimationEnd,
  pending,
  presentIds,
  onPresentEnd,
  progressText,
  draft,
  draftFiles,
  uploading,
  inputLocked,
  sendLocked,
  onWaitHint,
  onDraft,
  onAddFiles,
  onRemoveDraftFile,
  onValidateEditFiles,
  onSubmit,
  onStop,
  onRetry,
  onEditResend,
  onFeedback,
}: {
  locale: Locale;
  sidebarOpen: boolean;
  onShowSidebar: () => void;
  active: Session | undefined;
  warnings: WarningItem[];
  enteringIds: Set<string>;
  onAnimationEnd: (id: string) => void;
  pending: boolean;
  /** 需要执行打字机渐进播放的消息 id 集合（由轮次引擎登记），仅包含当前轮次刚到达的回答。 */
  presentIds: Set<string>;
  /** 渐进播放结束（播放完毕或中止）时的回调，通知轮次引擎将该消息 id 移出集合。 */
  onPresentEnd: (id: string) => void;
  progressText: string | undefined;
  draft: string;
  draftFiles: readonly DraftAttachment[];
  uploading: boolean;
  inputLocked: boolean;
  sendLocked: boolean;
  /** 回答生成期间尝试发送时的轻提示回调，供触屏点击禁用发送按钮或按回车时触发。 */
  onWaitHint: () => void;
  onDraft: (value: string) => void;
  onAddFiles: (files: readonly File[]) => void;
  onRemoveDraftFile: (localId: string) => void;
  onValidateEditFiles: (files: readonly File[], existingCount: number) => DraftAttachment[];
  onSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
  onStop: () => void;
  onRetry: (turnId: string) => void;
  onEditResend: (
    turnId: string,
    text: string,
    keptAttachments: readonly ChatAttachment[],
    newFiles: readonly DraftAttachment[],
  ) => Promise<boolean>;
  onFeedback: (turnId: string, feedback: FeedbackValue) => Promise<void>;
}) {
  const text = translations[locale];
  // 底部自动滚动跟随：距离滚动容器底部 48px 以内视为处于底部。处于底部时内容高度增加会自动滚至最底；
  // 用户向上滚动离开底部后暂停自动跟随，并展示「回到底部」悬浮按钮。切换会话时上层通过 key 重新挂载本组件，状态自动重置。
  const scrollRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  // 同步保存 atBottom 的最新值，供打字机定时回调 handleReveal 读取，避免闭包读取旧状态。
  const atBottomRef = useRef(true);
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const editFileInputRef = useRef<HTMLInputElement>(null);

  function handleScroll() {
    const el = scrollRef.current;
    if (el === null) {
      return;
    }
    const at = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
    setAtBottom(at);
    atBottomRef.current = at;
  }

  function scrollToBottom() {
    const el = scrollRef.current;
    if (el === null) {
      return;
    }
    // 直接将 scrollTop 设为最大高度而不使用平滑滚动，避免平滑滚动途中的中间位置重新触发非底部状态。
    el.scrollTop = el.scrollHeight;
    setAtBottom(true);
    atBottomRef.current = true;
  }

  /** 打字机渐进渲染引起内容高度增长时，若当前处于底部则保持同步滚动（此时消息数组引用未变，不触发下方的 useEffect）。 */
  function handleReveal() {
    if (!atBottomRef.current) {
      return;
    }
    const el = scrollRef.current;
    if (el !== null) {
      el.scrollTop = el.scrollHeight;
    }
  }
  // 输入框高度自适应：随输入行数增加而扩展，达到 CSS max-h-40 上限后转为内部滚动。
  // 在监听 draft 的 useEffect 中更新高度，使程序清空或恢复草稿时也能同步调整高度。
  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = textareaRef.current;
    if (el === null) {
      return;
    }
    el.style.height = '0px';
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);

  // 消息编辑状态：将最后一轮用户提问原地替换为多行编辑框与附件编辑区（见 docs/MESSAGE_ACTIONS.md）。
  // 切换会话时上层通过 key 重新挂载 ChatMain，未提交的编辑状态随之清空并通过清理函数释放 blob URL。
  const [editing, setEditing] = useState<EditingState | null>(null);
  const editingFilesRef = useRef<readonly DraftAttachment[]>([]);
  useEffect(() => {
    editingFilesRef.current = editing?.newFiles ?? [];
  });
  useEffect(
    () => () => {
      revokeDraftAttachments(editingFilesRef.current);
    },
    [],
  );

  const editAreaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = editAreaRef.current;
    if (el === null) {
      return;
    }
    el.style.height = '0px';
    el.style.height = `${el.scrollHeight}px`;
  }, [editing?.text]);
  const chatMessages = active?.messages ?? [];
  // 处于底部时，随新消息追加、流式内容更新或编辑框高度变化保持滚动到底部。
  useEffect(() => {
    if (!atBottom) {
      return;
    }
    const el = scrollRef.current;
    if (el === null) {
      return;
    }
    el.scrollTop = el.scrollHeight;
  }, [
    atBottom,
    active?.messages,
    editing?.text,
    editing?.keptAttachments.length,
    editing?.newFiles.length,
  ]);

  let lastUserMessageId: string | null = null;
  for (let index = chatMessages.length - 1; index >= 0; index -= 1) {
    const message = chatMessages[index];
    if (message !== undefined && message.role === 'user') {
      lastUserMessageId = message.id;
      break;
    }
  }

  function cancelEditing() {
    if (editing !== null) {
      revokeDraftAttachments(editing.newFiles);
    }
    setEditing(null);
  }

  function addFilesToEditing(files: readonly File[]) {
    if (editing === null || editing.submitting || files.length === 0) {
      return;
    }
    const existingCount = editing.keptAttachments.length + editing.newFiles.length;
    const accepted = onValidateEditFiles(files, existingCount);
    if (accepted.length === 0) {
      return;
    }
    setEditing((current) =>
      current === null ? null : {...current, newFiles: [...current.newFiles, ...accepted]},
    );
  }

  function handleMainPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (inputLocked || uploading) {
      return;
    }
    const pasted = filesFromClipboard(event.clipboardData);
    if (pasted.length === 0) {
      return;
    }
    event.preventDefault();
    onAddFiles(pasted);
  }

  function handleEditPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (editing === null || editing.submitting) {
      return;
    }
    const pasted = filesFromClipboard(event.clipboardData);
    if (pasted.length === 0) {
      return;
    }
    event.preventDefault();
    addFilesToEditing(pasted);
  }

  async function submitEdit() {
    if (editing === null || editing.submitting || pending) {
      return;
    }
    const hasContent =
      editing.text.trim() !== '' ||
      editing.keptAttachments.length > 0 ||
      editing.newFiles.length > 0;
    if (!hasContent) {
      return;
    }
    setEditing((current) => (current === null ? null : {...current, submitting: true}));
    const ok = await onEditResend(
      editing.turnId,
      editing.text,
      editing.keptAttachments,
      editing.newFiles,
    );
    if (ok) {
      // submitEditResend 成功时已释放 newFiles 的预览 URL。
      editingFilesRef.current = [];
      setEditing(null);
      return;
    }
    setEditing((current) => (current === null ? null : {...current, submitting: false}));
  }

  // 欢迎语气泡仅在确认无任何消息的会话视图中展示：!active 对应新建对话初始视图，
  // messagesKnown 为真且消息列表为空对应无历史记录的空会话；历史消息加载期间（messagesKnown 为假）不展示，避免加载完成后闪烁。
  const showWelcome = !active || (active.messagesKnown && active.messages.length === 0);
  const welcomeClass = bubbleClass('assistant', false);
  const hasDraftInput = draft.trim() !== '' || draftFiles.length > 0;
  const submittingUpload =
    uploading ||
    (inputLocked && hasDraftInput && !pending && warnings.every((w) => w.id !== 'session'));

  return (
    <main className="flex min-h-0 min-w-0 flex-col bg-white">
      <header className="flex items-center justify-between gap-2 border-b border-stone-300 px-4 py-3">
        {sidebarOpen ? null : (
          <button
            type="button"
            className="btn btn-ghost btn-square btn-sm shrink-0"
            aria-label={text.showSidebar}
            title={text.showSidebar}
            onClick={onShowSidebar}
          >
            <PanelLeftOpen aria-hidden="true" />
          </button>
        )}
        <h1 className="m-0 min-w-0 flex-1 truncate text-lg">
          {active ? sessionTitle(active, text.newChat) : text.newChat}
        </h1>
      </header>
      {/* 屏幕阅读器状态播报区域：仅在当前会话等待回答时播报「正在思考」，空闲时置空；
          下方消息滚动容器使用 role="log" 而非整块设置 aria-live。 */}
      <span className="sr-only" role="status" aria-live="polite">
        {pending ? text.thinking : ''}
      </span>
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          className="h-full overflow-auto p-4"
          role="log"
          aria-label={active ? sessionTitle(active, text.newChat) : text.newChat}
          onScroll={handleScroll}
          aria-busy={pending}
        >
          {active && active.messages.length > 0
            ? active.messages.map((message) => {
                const entering = enteringIds.has(message.id);
                const textShown = visibleText(message.role, message.text);
                const userAttachments = message.role === 'user' ? (message.attachments ?? []) : [];
                if (textShown === '' && userAttachments.length === 0) {
                  if (waitingForText(message)) {
                    return (
                      <ThinkingBubble
                        key={message.id}
                        entering={entering}
                        label={text.thinking}
                        progress={progressText}
                        onAnimationEnd={() => onAnimationEnd(message.id)}
                      />
                    );
                  }
                  if (
                    message.role === 'assistant' &&
                    (message.failed === true || message.aborted === true)
                  ) {
                    // 无正文输出的失败或已中止轮次：不渲染空消息气泡，仅在用户提问下方渲染状态脚注与重试操作（见 docs/MESSAGE_ACTIONS.md）。
                    const classes = bubbleClass('assistant', false);
                    return (
                      <div key={message.id} className={`${classes.wrap} group`}>
                        <MessageActions
                          message={message}
                          failedText={text.replyInterrupted}
                          stoppedText={text.replyStopped}
                          retryLabel={text.retry}
                          entering={entering}
                          retryBusy={pending}
                          onRetry={onRetry}
                          onAnimationEnd={() => onAnimationEnd(message.id)}
                          copyLabel={text.copy}
                          copiedLabel={text.copied}
                        />
                      </div>
                    );
                  }
                  return null;
                }
                if (message.role === 'assistant') {
                  const classes = bubbleClass(message.role, entering);
                  return (
                    <div key={message.id} className={`${classes.wrap} group`}>
                      <BubbleBoundary
                        key={`${message.id}:${message.waiting === true ? 'waiting' : 'final'}`}
                        fallbackText={() => degradedText(textShown)}
                      >
                        <div
                          lang={message.locale ? htmlLang[message.locale] : undefined}
                          className={classes.bubble}
                          onAnimationEnd={() => onAnimationEnd(message.id)}
                        >
                          <TypewriterText
                            id={message.id}
                            text={textShown}
                            present={presentIds.has(message.id)}
                            onEnd={onPresentEnd}
                            onReveal={handleReveal}
                            copyLabel={text.copy}
                            copiedLabel={text.copied}
                            imageLabel={text.image}
                            imageUnavailableLabel={text.imageUnavailable}
                            chartLabel={text.chart}
                            chartUnavailableLabel={text.chartUnavailable}
                          />
                        </div>
                      </BubbleBoundary>
                      <MessageActions
                        message={message}
                        failedText={text.replyInterrupted}
                        stoppedText={text.replyStopped}
                        retryLabel={text.retry}
                        entering={entering}
                        retryBusy={pending}
                        onRetry={onRetry}
                        onAnimationEnd={() => onAnimationEnd(message.id)}
                        copyLabel={text.copy}
                        copiedLabel={text.copied}
                        canFeedback={!pending}
                        likeLabel={text.like}
                        dislikeLabel={text.dislike}
                        onFeedback={onFeedback}
                      />
                    </div>
                  );
                }
                const classes = bubbleClass(message.role, entering);
                if (editing !== null && editing.messageId === message.id) {
                  const editingItems = [
                    ...editing.keptAttachments.map((item) =>
                      displayFromSaved(item, () => {
                        setEditing((current) =>
                          current === null
                            ? null
                            : {
                                ...current,
                                keptAttachments: current.keptAttachments.filter(
                                  (entry) => entry.id !== item.id,
                                ),
                              },
                        );
                      }),
                    ),
                    ...editing.newFiles.map((item) =>
                      displayFromDraft(item, () => {
                        revokeDraftAttachments([item]);
                        setEditing((current) =>
                          current === null
                            ? null
                            : {
                                ...current,
                                newFiles: current.newFiles.filter(
                                  (entry) => entry.localId !== item.localId,
                                ),
                              },
                        );
                      }),
                    ),
                  ];
                  const canSubmitEdit =
                    (editing.text.trim() !== '' || editingItems.length > 0) &&
                    !pending &&
                    !editing.submitting;
                  // 消息编辑模式：将原气泡替换为一体式 .textarea 容器，框内上方为附件区、中部为无边框自适应编辑框、
                  // 右下角收拢添加文件、取消与发送按钮；支持粘贴截图、Enter 提交、Shift+Enter 换行、Esc 取消编辑（见 docs/MESSAGE_ACTIONS.md）。
                  return (
                    <div key={message.id} className={classes.wrap}>
                      <div
                        className="textarea flex min-h-0 w-full max-w-[600px] flex-col gap-2 px-3 py-2"
                        onClick={(event) => {
                          if (
                            event.target instanceof HTMLElement &&
                            event.target.closest('button, input, textarea, [data-tip]') === null
                          ) {
                            editAreaRef.current?.focus();
                          }
                        }}
                      >
                        {editingItems.length > 0 ? (
                          <div className="pt-0.5">
                            <AttachmentStrip
                              items={editingItems}
                              disabled={editing.submitting}
                              removeLabel={text.removeAttachment}
                              previewLabel={text.previewImage}
                              onPreview={setPreviewTarget}
                            />
                          </div>
                        ) : null}
                        <textarea
                          ref={editAreaRef}
                          autoFocus
                          className="min-h-8 max-h-40 w-full resize-none overflow-y-auto px-0.5 py-1 text-base leading-6"
                          rows={1}
                          maxLength={8000}
                          value={editing.text}
                          disabled={editing.submitting}
                          aria-label={text.edit}
                          onPaste={handleEditPaste}
                          onChange={(event) =>
                            setEditing((current) =>
                              current === null ? null : {...current, text: event.target.value},
                            )
                          }
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                              event.preventDefault();
                              if (!editing.submitting) {
                                cancelEditing();
                              }
                              return;
                            }
                            if (
                              event.key === 'Enter' &&
                              !event.shiftKey &&
                              !event.nativeEvent.isComposing
                            ) {
                              event.preventDefault();
                              void submitEdit();
                            }
                          }}
                        />
                        <div className="flex items-center justify-end gap-1.5">
                          <input
                            ref={editFileInputRef}
                            type="file"
                            multiple
                            accept={ATTACHMENT_ACCEPT}
                            className="hidden"
                            tabIndex={-1}
                            onChange={(event) => {
                              const picked = event.target.files
                                ? Array.from(event.target.files)
                                : [];
                              event.target.value = '';
                              addFilesToEditing(picked);
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-ghost btn-square btn-sm"
                            aria-label={text.attachFile}
                            title={text.attachFile}
                            disabled={
                              editing.submitting || editingItems.length >= MAX_TURN_ATTACHMENTS
                            }
                            onClick={() => {
                              editFileInputRef.current?.click();
                            }}
                          >
                            <Paperclip className="size-4" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={editing.submitting}
                            onClick={cancelEditing}
                          >
                            {text.cancel}
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={!canSubmitEdit}
                            onClick={() => {
                              void submitEdit();
                            }}
                          >
                            {editing.submitting ? (
                              <span
                                className="loading loading-spinner loading-xs"
                                aria-hidden="true"
                              />
                            ) : null}
                            {text.send}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                }
                // 仅最后一轮的用户提问可展示编辑按钮，且在回答生成期间（pending）隐藏。
                const canEdit =
                  !pending && message.id === lastUserMessageId && message.turnId !== undefined;
                return (
                  <div key={message.id} className={`${classes.wrap} group`}>
                    <BubbleBoundary fallbackText={textShown}>
                      <div
                        lang={message.locale ? htmlLang[message.locale] : undefined}
                        className={classes.bubble}
                        onAnimationEnd={() => onAnimationEnd(message.id)}
                      >
                        {userAttachments.length > 0 ? (
                          <AttachmentStrip
                            items={userAttachments.map((item) => displayFromSaved(item))}
                            inBubble
                            removeLabel={text.removeAttachment}
                            previewLabel={text.previewImage}
                            onPreview={setPreviewTarget}
                          />
                        ) : null}
                        {textShown !== '' ? (
                          <div className={userAttachments.length > 0 ? 'mt-2' : undefined}>
                            {textShown}
                          </div>
                        ) : null}
                      </div>
                    </BubbleBoundary>
                    <MessageActions
                      message={message}
                      failedText={text.replyInterrupted}
                      stoppedText={text.replyStopped}
                      retryLabel={text.retry}
                      onRetry={onRetry}
                      copyLabel={text.copy}
                      copiedLabel={text.copied}
                      canEdit={canEdit}
                      editLabel={text.edit}
                      onEdit={
                        canEdit
                          ? () => {
                              if (editing !== null) {
                                revokeDraftAttachments(editing.newFiles);
                              }
                              setEditing({
                                messageId: message.id,
                                turnId: message.turnId ?? '',
                                text: message.text,
                                keptAttachments: [...userAttachments],
                                newFiles: [],
                                submitting: false,
                              });
                            }
                          : undefined
                      }
                    />
                  </div>
                );
              })
            : null}
          {/* 欢迎语为前端合成的静态提示气泡：仅在无消息的空会话视图中渲染，首条消息发出后即隐藏，
              不写入会话消息列表或请求上下文，也不附带底部操作栏；文案固定为繁体中文（来源见 welcome-text.ts）。
              内容为静态纯文本，无需包裹 BubbleBoundary，也不添加新消息进场动画。 */}
          {showWelcome ? (
            <div className={welcomeClass.wrap}>
              <p lang={htmlLang['zh-TW']} className={welcomeClass.bubble}>
                {WELCOME_TEXT}
              </p>
            </div>
          ) : null}
        </div>
        {!atBottom ? (
          <button
            type="button"
            className="btn btn-circle btn-ghost bg-base-100 shadow absolute bottom-4 left-1/2 z-10 -translate-x-1/2"
            aria-label={text.backToBottom}
            title={text.backToBottom}
            onClick={scrollToBottom}
          >
            <ArrowDown aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {/* 会话警示横幅区域：作为滚动区与底部输入区之间的文档流内节点，位于输入区顶部分隔线上方；
          展开时自动缩减上方滚动区高度而不遮挡消息内容，多条横幅按顺序纵向排列。 */}
      {warnings.length > 0 ? (
        <div className="px-4 pt-3">
          {warnings.map((warning) => (
            <WarningBox
              key={warning.id}
              tone={warning.tone}
              text={warning.text}
              dismissLabel={text.close}
              onDismiss={warning.onDismiss}
              action={warning.action}
            />
          ))}
        </div>
      ) : null}
      {/* 底部输入栏：padding-bottom 取 max(1rem, env(safe-area-inset-bottom))，
          适配移动端底部安全区域（依赖 index.html 中 viewport meta 的 viewport-fit=cover）。 */}
      <div className="border-t border-stone-300 px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <form ref={formRef} onSubmit={onSubmit}>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ATTACHMENT_ACCEPT}
            className="hidden"
            tabIndex={-1}
            onChange={(event) => {
              const picked = event.target.files ? Array.from(event.target.files) : [];
              event.target.value = '';
              onAddFiles(picked);
            }}
          />
          <div
            className="textarea grid min-h-0 w-full grid-cols-[minmax(0,1fr)_auto] items-end gap-x-1.5 gap-y-2 px-2.5 py-1.5"
            onClick={(event) => {
              if (
                event.target instanceof HTMLElement &&
                event.target.closest('button, input, textarea, [data-tip]') === null
              ) {
                textareaRef.current?.focus();
              }
            }}
          >
            {draftFiles.length > 0 ? (
              <div className="col-span-2 pt-0.5">
                <AttachmentStrip
                  items={draftFiles.map((item) =>
                    displayFromDraft(item, () => onRemoveDraftFile(item.localId)),
                  )}
                  disabled={inputLocked || uploading}
                  removeLabel={text.removeAttachment}
                  previewLabel={text.previewImage}
                  onPreview={setPreviewTarget}
                />
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              className="min-h-8 max-h-40 min-w-0 w-full resize-none overflow-y-auto px-1 py-1 text-base leading-6"
              rows={1}
              maxLength={8000}
              value={draft}
              placeholder={text.placeholder}
              aria-label={text.placeholder}
              disabled={inputLocked}
              onPaste={handleMainPaste}
              onChange={(event) => onDraft(event.target.value)}
              onKeyDown={(event) => {
                // Enter 触发发送，Shift+Enter 换行；输入法组合输入期间（isComposing）按回车用于确认候选词，不触发发送。
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (pending) {
                    // 回答生成期间按回车不发送，弹出等待当前回答结束的轻提示以明确反馈交互状态。
                    onWaitHint();
                    return;
                  }
                  formRef.current?.requestSubmit();
                }
              }}
            />
            <div className="flex items-center gap-1">
              <button
                type="button"
                className="btn btn-ghost btn-square btn-sm"
                aria-label={text.attachFile}
                title={text.attachFile}
                disabled={inputLocked || uploading || draftFiles.length >= MAX_TURN_ATTACHMENTS}
                onClick={() => {
                  fileInputRef.current?.click();
                }}
              >
                <Paperclip className="size-4" aria-hidden="true" />
              </button>
              {submittingUpload ? (
                <button
                  type="submit"
                  className="btn btn-square btn-sm"
                  aria-label={text.uploadingFiles}
                  title={text.uploadingFiles}
                  disabled
                >
                  <span className="loading loading-spinner loading-xs" aria-hidden="true" />
                </button>
              ) : pending ? (
                !hasDraftInput ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-square btn-sm"
                    aria-label={text.stop}
                    title={text.stop}
                    onClick={onStop}
                  >
                    <CircleStop className="size-4" aria-hidden="true" />
                  </button>
                ) : (
                  // 回答生成期间若输入框内已有草稿文本或待发附件，将停止按钮切换为禁用态发送按钮；清空后恢复为停止按钮。
                  // 原生 disabled 按钮不派发鼠标事件，因此将悬停提示（daisyUI tooltip）与点击事件绑定在外层 span 上，
                  // 并为内部按钮设置 pointer-events-none 以确保事件落到外层容器。
                  <span
                    className="tooltip tooltip-top tooltip-end flex"
                    data-tip={text.waitForReply}
                    onClick={() => {
                      // 触屏设备不支持鼠标悬停显示 tooltip，点击外层容器时通过轻提示展示等待提示；
                      // 支持悬停的桌面设备已展示 tooltip，不再重复弹出。
                      if (window.matchMedia('(hover: none)').matches) {
                        onWaitHint();
                      }
                    }}
                  >
                    <button
                      type="submit"
                      className="btn btn-square btn-sm pointer-events-none"
                      aria-label={text.send}
                      disabled
                    >
                      <Send className="size-4" aria-hidden="true" />
                    </button>
                  </span>
                )
              ) : (
                <button
                  type="submit"
                  className={
                    sendLocked || !hasDraftInput
                      ? 'btn btn-square btn-sm'
                      : 'btn btn-primary btn-square btn-sm'
                  }
                  aria-label={text.send}
                  title={text.send}
                  disabled={sendLocked || !hasDraftInput}
                >
                  <Send className="size-4" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
      <ImagePreviewModal
        target={previewTarget}
        closeLabel={text.close}
        unavailableLabel={text.imageUnavailable}
        onClose={() => {
          setPreviewTarget(null);
        }}
      />
    </main>
  );
}
