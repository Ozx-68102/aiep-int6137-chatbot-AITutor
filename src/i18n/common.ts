import type {Locale} from '../type/locale.ts';

/**
 * 通用词条：跨页面共用的动作词、导航词和页面级提示。
 * 每个域文件都是这个结构：简中对象是形状基准，类型从它推导（typeof），
 * 繁中和英文显式标注成同一个类型——任何一种语言缺一个键、拼错一个键，
 * 都是 tsc 编译错误，不会留到运行时渲染成空白。
 */
const zhCN = {
  language: '语言',
  profile: '系统设置',
  close: '关闭',
  cancel: '取消',
  actionFailed: '操作失败，请重试',
  pageError: '页面发生错误',
  refreshPage: '刷新页面',
  newVersionRefresh: '检测到新版本，请刷新页面以更新',
};

export type CommonCopy = typeof zhCN;

const zhTW: CommonCopy = {
  language: '語言',
  profile: '系統設定',
  close: '關閉',
  cancel: '取消',
  actionFailed: '操作失敗，請重試',
  pageError: '頁面發生錯誤',
  refreshPage: '重新整理頁面',
  newVersionRefresh: '偵測到新版本，請重新整理頁面以更新',
};

const en: CommonCopy = {
  language: 'Language',
  profile: 'System settings',
  close: 'Close',
  cancel: 'Cancel',
  actionFailed: 'Action failed. Please try again.',
  pageError: 'An unexpected error occurred',
  refreshPage: 'Reload page',
  newVersionRefresh: 'A new version is available. Please reload the page.',
};

export const common: Record<Locale, CommonCopy> = {'zh-CN': zhCN, 'zh-TW': zhTW, en};
