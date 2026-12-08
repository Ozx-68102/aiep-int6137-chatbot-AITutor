import {useState} from 'react';
import {CloseButton} from '../close-button/CloseButton.tsx';
import {Modal} from '../shell/Modal.tsx';

export type PreviewTarget = {
  url: string;
  name: string;
};

/**
 * 聊天图片大图预览弹窗：复用全局 Modal 外壳（支持 Esc 关闭、遮罩点击关闭与进出过渡动画）。
 * 保留最近一次打开的图片快照，确保 150ms 关闭动画期间面板内容不闪烁清空。
 */
export function ImagePreviewModal({
  target,
  closeLabel,
  unavailableLabel,
  onClose,
}: {
  target: PreviewTarget | null;
  closeLabel: string;
  unavailableLabel: string;
  onClose: () => void;
}) {
  const [lastTarget, setLastTarget] = useState<PreviewTarget | null>(target);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  if (target !== null && target !== lastTarget) {
    setLastTarget(target);
  }

  const shown = target ?? lastTarget;
  const isLoaded = shown !== null && loadedUrl === shown.url;
  const isFailed = shown !== null && failedUrl === shown.url;

  return (
    <Modal
      open={target !== null}
      titleId="chat-image-preview-title"
      panelClass="w-full max-w-4xl p-6"
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <CloseButton label={closeLabel} onClick={onClose} />
        <h2
          id="chat-image-preview-title"
          className="m-0 truncate pr-10 text-base font-medium"
          title={shown?.name ?? ''}
        >
          {shown?.name ?? ''}
        </h2>
        <div className="flex min-h-48 max-h-[78vh] items-center justify-center overflow-auto rounded-lg bg-base-200 p-2">
          {shown === null ? null : isFailed ? (
            <span className="text-sm text-base-content/60">{unavailableLabel}</span>
          ) : (
            <>
              {!isLoaded ? (
                <span className="loading loading-spinner loading-md" aria-hidden="true" />
              ) : null}
              <img
                src={shown.url}
                alt={shown.name}
                className={isLoaded ? 'max-h-[74vh] max-w-full rounded object-contain' : 'sr-only'}
                onLoad={() => {
                  setLoadedUrl(shown.url);
                }}
                onError={() => {
                  setFailedUrl(shown.url);
                }}
              />
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
