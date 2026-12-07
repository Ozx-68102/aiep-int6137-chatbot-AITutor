import {useEffect, useRef, useState} from 'react';
import type {ResetPasswordResult} from '../../api/admin.ts';
import {translations} from '../../i18n/index.ts';
import {htmlLang, type Locale} from '../../type/locale.ts';
import {CloseButton} from '../close-button/CloseButton.tsx';
import {Modal} from '../shell/Modal.tsx';

/**
 * 重置密码成功后的展示弹窗：临时新密码仅在此处回显一次，关闭后无法再次查看，
 * 面板中会提示管理员立即复制并妥善保存。关闭弹窗时需播放退出过渡动画，
 * 因此在组件状态中保留最近一次结果，避免动画播放期间内容提前清空。
 *
 * 为防止管理员在记录新密码前误触遮罩层或按 Esc 关闭弹窗，此处向 Modal 的 onClose
 * 传入空函数以屏蔽背景点击与 Esc 关闭，仅允许通过面板内的显式关闭按钮触发 onClose。
 */
export function NewPasswordPanel({
  locale,
  result,
  onClose,
}: {
  locale: Locale;
  result: ResetPasswordResult | null;
  onClose: () => void;
}) {
  const text = translations[locale];
  const [shown, setShown] = useState<ResetPasswordResult | null>(result);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);
  if (result !== null && result !== shown) {
    setShown(result);
  }

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) {
        window.clearTimeout(copiedTimer.current);
      }
    },
    [],
  );

  async function copyPassword() {
    try {
      await navigator.clipboard.writeText(shown?.password ?? '');
      setCopied(true);
      if (copiedTimer.current !== null) {
        window.clearTimeout(copiedTimer.current);
      }
      copiedTimer.current = window.setTimeout(() => {
        setCopied(false);
        copiedTimer.current = null;
      }, 2000);
    } catch {
      // 剪贴板 API 不可用（如非安全上下文或权限被拒绝）时静默忽略，
      // 密码文本区域带有 select-all 样式，仍可手动选中复制。
    }
  }

  return (
    <Modal
      open={result !== null}
      titleId="admin-new-password-title"
      panelClass="w-full max-w-md p-8"
      onClose={() => {
        // 留空以屏蔽点击遮罩层和按 Esc 关闭，仅允许通过面板内的显式按钮关闭。
      }}
    >
      <div className="flex flex-col gap-6">
        <CloseButton label={text.close} onClick={onClose} />
        <h2 id="admin-new-password-title" className="m-0 pr-10 text-xl" lang={htmlLang[locale]}>
          {text.resetPassword}
        </h2>
        <div className="flex flex-col gap-1">
          <p className="m-0 text-sm text-stone-600" lang={htmlLang[locale]}>
            {text.username}
          </p>
          <p className="m-0 break-all">{shown?.username}</p>
        </div>
        <div className="flex flex-col gap-1">
          <p className="m-0 text-sm text-stone-600" lang={htmlLang[locale]}>
            {text.newPassword}
          </p>
          <div className="flex items-stretch gap-2">
            <p
              className="m-0 flex-1 rounded-field border border-base-300 bg-base-200 px-3 py-2.5 font-mono text-lg break-all select-all"
              lang="en"
            >
              {shown?.password}
            </p>
            <button
              type="button"
              className="btn btn-outline btn-sm shrink-0"
              onClick={() => {
                void copyPassword();
              }}
            >
              <span lang={htmlLang[locale]}>{copied ? text.copied : text.copy}</span>
            </button>
          </div>
        </div>
        <p className="m-0 text-sm text-stone-600" lang={htmlLang[locale]}>
          {text.passwordShownOnce}
        </p>
        <div className="flex justify-end">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            {text.close}
          </button>
        </div>
      </div>
    </Modal>
  );
}
