import {FileText, Image as ImageIcon} from 'lucide-react';
import {useState} from 'react';
import {type AttachmentDisplayItem, formatFileSize} from '../../session/attachment-rules.ts';
import type {PreviewTarget} from './ImagePreviewModal.tsx';

/**
 * 附件条渲染组件：
 * - 图片常显低分辨率缩略图，点击触发大图预览（若本地 HEIC 暂无法被当前浏览器解码，则显示图片图标缩略卡）；
 * - 文档渲染为文件胶囊（包含图标、文件名与体积，不可点击预览）；
 * - 处于待发送或编辑状态（传入 onRemove）时，鼠标悬停在图片或文件胶囊上右上角显现 × 移除按钮。
 */
export function AttachmentStrip({
  items,
  inBubble = false,
  disabled = false,
  removeLabel,
  previewLabel,
  onPreview,
}: {
  items: readonly AttachmentDisplayItem[];
  /** 是否位于深色用户提问气泡内部，用于切换胶囊对比度语义类。 */
  inBubble?: boolean;
  disabled?: boolean;
  removeLabel: string;
  previewLabel: string;
  onPreview: (target: PreviewTarget) => void;
}) {
  const [brokenKeys, setBrokenKeys] = useState<Set<string>>(() => new Set());

  if (items.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-2.5">
      {items.map((item) => {
        const broken = brokenKeys.has(item.key);
        const canPreview = item.kind === 'image' && item.previewUrl !== null && !broken;
        const thumbClass = inBubble ? 'size-24' : 'size-16';
        const docClass = inBubble
          ? 'flex items-center gap-2 rounded-lg bg-primary-content/15 px-3 py-2 text-left text-primary-content'
          : 'flex items-center gap-2 rounded-lg bg-base-200 px-3 py-2 text-left text-base-content';

        return (
          <div key={item.key} className="group/att relative shrink-0">
            {item.kind === 'image' ? (
              canPreview && item.thumbnailUrl !== null && item.previewUrl !== null ? (
                <button
                  type="button"
                  className={`${thumbClass} block cursor-zoom-in overflow-hidden rounded-lg bg-base-200 p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary`}
                  aria-label={`${previewLabel}: ${item.name}`}
                  title={item.name}
                  onClick={() => {
                    if (item.previewUrl !== null) {
                      onPreview({url: item.previewUrl, name: item.name});
                    }
                  }}
                >
                  <img
                    src={item.thumbnailUrl}
                    alt={item.name}
                    className="size-full object-cover"
                    decoding="async"
                    onError={() => {
                      setBrokenKeys((current) => new Set(current).add(item.key));
                    }}
                  />
                </button>
              ) : (
                <div
                  className={
                    inBubble
                      ? `${thumbClass} flex flex-col items-center justify-center gap-1 overflow-hidden rounded-lg bg-primary-content/15 p-1.5 text-primary-content`
                      : `${thumbClass} flex flex-col items-center justify-center gap-1 overflow-hidden rounded-lg bg-base-200 p-1.5 text-base-content`
                  }
                  title={item.name}
                >
                  <ImageIcon className="size-5 shrink-0 opacity-75" aria-hidden="true" />
                  <span className="max-w-full truncate text-[11px] leading-tight">{item.name}</span>
                </div>
              )
            ) : (
              <div className={docClass} title={item.name}>
                <FileText className="size-4 shrink-0 opacity-80" aria-hidden="true" />
                <div className="min-w-0">
                  <div className="max-w-44 truncate text-sm leading-snug font-medium">
                    {item.name}
                  </div>
                  <div className="text-xs leading-tight opacity-70">
                    {formatFileSize(item.sizeBytes)}
                  </div>
                </div>
              </div>
            )}
            {item.onRemove !== undefined && !disabled ? (
              <button
                type="button"
                className="btn btn-circle btn-neutral btn-xs absolute -top-1.5 -right-1.5 size-5 min-h-0 p-0 text-sm leading-none shadow opacity-0 transition-opacity duration-150 group-hover/att:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                aria-label={`${removeLabel}: ${item.name}`}
                title={removeLabel}
                onClick={(event) => {
                  event.stopPropagation();
                  item.onRemove?.();
                }}
              >
                &times;
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
