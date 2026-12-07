import type {LoginOutcome} from '../../api/failure.ts';
import type {Locale} from '../../type/locale.ts';
import {LoginScreen} from '../login/LoginScreen.tsx';
import {Modal} from './Modal.tsx';

type ReloginModalProps = {
  open: boolean;
  locale: Locale;
  error: string | null;
  submitting: boolean;
  onLocale: (locale: Locale) => void;
  onSubmit: (
    usernameValue: string,
    password: string,
    turnstileToken: string,
  ) => Promise<LoginOutcome>;
  onClose: () => void;
};

/**
 * 会话过期后的当前页重新登录弹窗：在 Modal 容器内以嵌入模式渲染 LoginScreen。
 * 弹窗的显隐由调用方控制（账号停用 disabled 为终态，不提供重新登录）。
 */
export function ReloginModal({
  open,
  locale,
  error,
  submitting,
  onLocale,
  onSubmit,
  onClose,
}: ReloginModalProps) {
  return (
    <Modal open={open} titleId="relogin-title" panelClass="w-full max-w-sm p-0" onClose={onClose}>
      <LoginScreen
        locale={locale}
        error={error}
        submitting={submitting}
        embedded
        headingId="relogin-title"
        onLocale={onLocale}
        onSubmit={onSubmit}
      />
    </Modal>
  );
}
