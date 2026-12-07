/**
 * 具名占位符插值工具：将文案模板中的 {name} 替换为 params 中对应键的值。
 * 当前词条仅需简单参数替换，无需引入 i18next 或 FormatJS 等第三方国际化库。
 *
 * 用法示例：
 *   // 词条（auth 域）：passwordTooShort: '密码长度须为 {min} 至 {max} 个字符'
 *   format(text.passwordTooShort, {min: 6, max: 128})
 *   // → '密码长度须为 6 至 128 个字符'
 *
 * params 中未提供的占位符保持原样输出，不抛出异常也不替换为 'undefined'。
 * 不含占位符的词条可直接使用原始字符串，无需调用此函数。
 */

/**
 * 提取模板字符串中 {xxx} 占位符的名称以约束 params 的键名：当模板为字符串字面量时
 * （例如 format('…{min}…', …)），参数键名拼写错误或缺失均会触发编译错误，并提供自动补全；
 * 当模板类型为宽泛的 string 时，params 退化为 Record<string, string | number>。
 */
type Placeholder<T extends string> = T extends `${string}{${infer Name}}${infer Rest}`
  ? Name | Placeholder<Rest>
  : never;

export function format<T extends string>(
  template: T,
  params: Record<Placeholder<T>, string | number> & Record<string, string | number>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
}
