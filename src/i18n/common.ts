import type {Locale} from '../type/locale.ts';

/**
 * 通用词条：跨页面共用的操作文案、导航词和页面级提示。
 * 各领域词条文件均采用相同结构：以简体中文对象作为类型基准，通过 typeof 推导类型，
 * 繁体中文和英文显式标注为同一类型；任一语言缺失或拼错键名均会在 tsc 编译阶段报错，
 * 避免在运行时渲染为空白。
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
