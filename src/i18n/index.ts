import type {Locale} from '../type/locale.ts';
import {admin} from './admin.ts';
import {auth} from './auth.ts';
import {chat} from './chat.ts';
import {common} from './common.ts';
import {errors} from './errors.ts';

/**
 * 界面文案按功能域拆分为五个模块（common、chat、auth、admin、errors），每个模块内
 * 集中维护三种语言以便对照核对。本文件将各模块合并为统一的 translations 字典，
 * 调用方通过 translations[locale] 读取当前语言的词条。
 */

/** 语言切换菜单的可选项：label 使用各语言自身的名称，不随当前界面语言变化。 */
export const locales = [
  {id: 'zh-CN', label: '简体中文'},
  {id: 'zh-TW', label: '繁體中文'},
  {id: 'en', label: 'English'},
] as const satisfies readonly {id: Locale; label: string}[];

// 以简体中文合并对象的结构作为唯一类型基准，并由此推导 Messages 类型。
// 各领域模块内已对繁体中文和英文做过类型约束，此处再对合并结果显式标注 Messages 类型；
// 任一语言缺失键名均会触发 tsc 编译错误，避免在运行时变为 undefined 并渲染为空白。
const zhCN = {
  ...common['zh-CN'],
  ...chat['zh-CN'],
  ...auth['zh-CN'],
  ...admin['zh-CN'],
  ...errors['zh-CN'],
};

/** 全部界面文案的类型结构（由简体中文对象推导，缺键或键名拼写错误均会触发编译错误）。 */
export type Messages = typeof zhCN;

const zhTW: Messages = {
  ...common['zh-TW'],
  ...chat['zh-TW'],
  ...auth['zh-TW'],
  ...admin['zh-TW'],
  ...errors['zh-TW'],
};

const en: Messages = {
  ...common.en,
  ...chat.en,
  ...auth.en,
  ...admin.en,
  ...errors.en,
};

export const translations: Record<Locale, Messages> = {'zh-CN': zhCN, 'zh-TW': zhTW, en};

export {format} from './format.ts';
