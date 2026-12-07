import {Component, type ErrorInfo, type ReactNode} from 'react';
import {translations} from '../../i18n/index.ts';
import {readCachedProfile} from '../../session/profile-cache.ts';
import {htmlLang, localeFromSystem} from '../../type/locale.ts';

type PageBoundaryState = {failed: boolean};

/**
 * 页面级错误边界（Error Boundary）：捕获未处理的渲染异常时展示错误提示与刷新页面按钮，避免页面白屏。
 * 提示文案语言优先读取本地缓存记录，无缓存时回退至系统语言。
 */
export class PageBoundary extends Component<{children: ReactNode}, PageBoundaryState> {
  state: PageBoundaryState = {failed: false};

  static getDerivedStateFromError(): PageBoundaryState {
    return {failed: true};
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error('[frontend] 页面渲染异常：', error, errorInfo);
  }

  render(): ReactNode {
    if (!this.state.failed) {
      return this.props.children;
    }
    const locale = readCachedProfile()?.locale ?? localeFromSystem();
    const text = translations[locale];
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-4 bg-stone-100 p-6"
        lang={htmlLang[locale]}
      >
        <p className="m-0 text-base">{text.pageError}</p>
        <button type="button" className="btn btn-primary" onClick={() => location.reload()}>
          {text.refreshPage}
        </button>
      </div>
    );
  }
}
