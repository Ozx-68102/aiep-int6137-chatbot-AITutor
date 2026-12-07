import {useEffect} from 'react';
import {htmlLang, type Locale} from '../type/locale.ts';

const appTitle = 'H^2 Bot';
// 用户输入的会话标题长度不一，在写入标签页标题前按上限截断。
const maxPageTitleLength = 30;

/**
 * 统一同步文档元信息：更新 <html> 元素的 lang 属性与浏览器标签页标题。
 *
 * 标签页标题规则：当 pageTitle 非空时格式化为「{pageTitle} - H^2 Bot」（超出长度上限时先行截断），
 * 未传入或为空白字符串时显示为「H^2 Bot」。document.title 为纯文本赋值，不存在脚本注入风险。
 */
export function useDocumentMeta(locale: Locale, pageTitle?: string | null): void {
  useEffect(() => {
    document.documentElement.lang = htmlLang[locale];
    const name = pageTitle?.trim() ?? '';
    if (name === '') {
      document.title = appTitle;
      return;
    }
    const short = name.length > maxPageTitleLength ? `${name.slice(0, maxPageTitleLength)}…` : name;
    document.title = `${short} - ${appTitle}`;
  }, [locale, pageTitle]);
}
