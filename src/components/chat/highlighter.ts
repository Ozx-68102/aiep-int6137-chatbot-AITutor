/**
 * 按需加载的代码语法高亮模块（基于 react-syntax-highlighter 的 prism-light 构建）。
 *
 * 本文件仅由 MarkdownText.tsx 在首次渲染命中已注册语言的代码块时通过动态 import() 加载，
 * Vite 会将高亮核心、语言语法定义与配色主题拆分为独立分包，不增加首屏主包体积（见 docs/TECH.md）。
 *
 * 当前注册 python、javascript、typescript、java 四种语言。MarkdownText.tsx 中的 HIGHLIGHT_LANGUAGES
 * 维护了相同的静态语言集合（用于在加载本分包前判断是否需要触发加载），增删支持语言时需同步修改两处。
 *
 * 类型声明由 devDependencies 中的 @types/react-syntax-highlighter 提供，并在 tsconfig 的 types 中显式引入。
 */
import java from 'react-syntax-highlighter/dist/esm/languages/prism/java';
import javascript from 'react-syntax-highlighter/dist/esm/languages/prism/javascript';
import python from 'react-syntax-highlighter/dist/esm/languages/prism/python';
import typescript from 'react-syntax-highlighter/dist/esm/languages/prism/typescript';
import SyntaxHighlighter from 'react-syntax-highlighter/dist/esm/prism-light';
import oneDark from 'react-syntax-highlighter/dist/esm/styles/prism/one-dark';

SyntaxHighlighter.registerLanguage('python', python);
SyntaxHighlighter.registerLanguage('javascript', javascript);
SyntaxHighlighter.registerLanguage('typescript', typescript);
SyntaxHighlighter.registerLanguage('java', java);

export const Highlighter = SyntaxHighlighter;
export const highlightStyle = oneDark;
