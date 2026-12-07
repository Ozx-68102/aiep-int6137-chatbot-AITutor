import {useState} from 'react';
import {defaultAvatarUrl} from '../../api/profile.ts';

/**
 * 用户头像展示组件：未提供有效地址或图片加载失败时回退至默认头像。
 */
export function AvatarImage({
  src,
  alt,
  className,
}: {
  src: string | null;
  alt: string;
  className?: string;
}) {
  // 记录加载失败的图片地址；当传入的 src 变化时自动解除失败回退状态，无需额外重置。
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const url = !src || failedSrc === src ? defaultAvatarUrl : src;

  return (
    <div className="avatar shrink-0">
      <img
        src={url}
        alt={alt}
        className={className}
        onError={() => {
          setFailedSrc(src);
        }}
      />
    </div>
  );
}
