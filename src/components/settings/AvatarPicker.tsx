import {CircleAlert} from 'lucide-react';
import {useRef, useState} from 'react';
import {translations} from '../../i18n/index.ts';
import {readCachedAvatarData} from '../../session/profile-cache.ts';
import {htmlLang, type Locale} from '../../type/locale.ts';
import {AvatarImage} from '../avatar/AvatarImage.tsx';

// 头像上传的客户端前置校验限制，规则与 avatarHint 提示文案保持一致：
// 仅接受 PNG/JPG/JPEG/HEIC 格式且大小不超过 5MB。客户端前置校验用于在发起请求前
// 拦截明显不合要求的文件，减少无效上传，最终校验仍以服务端为准。
const maxAvatarBytes = 5 * 1024 * 1024;

// HEIC/HEIF 的 MIME 类型以 IANA 注册规范为准（RFC 4337、ISO/IEC 23008-12）：
// 单帧图像为 image/heic 与 image/heif，多帧序列为 image/heic-sequence 与
// image/heif-sequence。Safari 为 .heic 文件提供 image/heic；部分浏览器
// （如 Windows 上的 Chrome）中 file.type 为空字符串，此时回退按文件扩展名判断，
// 避免误拒合法的 HEIC 文件。
const allowedAvatarTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/heic',
  'image/heic-sequence',
  'image/heif',
  'image/heif-sequence',
]);
const allowedAvatarExtensions = new Set(['png', 'jpg', 'jpeg', 'heic', 'heif']);

export function AvatarPicker({
  locale,
  username,
  avatarUrl,
  busy,
  custom,
  onPick,
}: {
  locale: Locale;
  username: string | null;
  avatarUrl: string | null;
  busy: boolean;
  custom: boolean;
  onPick: (file: File) => void;
}) {
  const text = translations[locale];
  const inputRef = useRef<HTMLInputElement>(null);
  // 客户端前置校验未通过时的错误提示；重新选择合规文件后清除。
  const [pickError, setPickError] = useState<string | null>(null);
  // 离线启动或个人资料接口尚未响应时，父组件传入的 avatarUrl 为 null；此时优先展示
  // 本地缓存的头像 dataURL，避免短暂闪烁默认头像。组件挂载时读取一次缓存即可，在线数据就绪后以 prop 为准。
  const [cachedAvatar] = useState(() => readCachedAvatarData());

  function handlePick(file: File) {
    const extension = file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase();
    const typeAllowed =
      allowedAvatarTypes.has(file.type) ||
      (file.type === '' && allowedAvatarExtensions.has(extension));
    if (!typeAllowed) {
      setPickError(text.avatarWrongType);
      return;
    }
    if (file.size > maxAvatarBytes) {
      setPickError(text.avatarTooLarge);
      return;
    }
    setPickError(null);
    onPick(file);
  }

  return (
    <div className="flex items-start gap-4 border-b border-base-300 py-4">
      <AvatarImage
        src={avatarUrl ?? cachedAvatar}
        alt={text.avatar}
        className="size-20 shrink-0 rounded-full border border-base-300 bg-base-200 object-cover"
      />
      <div className="flex min-w-0 flex-col items-start">
        {username ? <p className="m-0 truncate text-lg">{username}</p> : null}
        <p className="m-0 mt-4 text-xs text-stone-500" lang={htmlLang[locale]}>
          {text.avatarHint}
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <input
            ref={inputRef}
            type="file"
            accept="image/png,image/jpeg,image/heic,image/heif"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0] ?? null;
              // 清空 input 的值，以便用户连续选择同一文件时仍能触发 onChange 事件。
              event.target.value = '';
              if (file) {
                handlePick(file);
              }
            }}
          />
          <button
            type="button"
            className="btn btn-sm btn-outline"
            lang={htmlLang[locale]}
            disabled={busy}
            onClick={() => {
              inputRef.current?.click();
            }}
          >
            {busy ? text.avatarSaving : custom ? text.changeAvatar : text.uploadAvatar}
          </button>
        </div>
        {pickError ? (
          <p
            className="m-0 mt-2 flex items-center gap-1.5 text-xs"
            role="alert"
            lang={htmlLang[locale]}
          >
            <CircleAlert className="size-4 shrink-0 text-error" aria-hidden="true" />
            <span>{pickError}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
}
