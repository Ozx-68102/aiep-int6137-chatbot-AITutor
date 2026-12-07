import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {defineConfig} from 'vite';

// 第三方依赖代码分块配置：将低频变更的第三方依赖按功能域拆分为独立 vendor chunk，
// 当 src/ 下的业务代码变更时仅更新业务 chunk 的内容哈希，第三方依赖 chunk 可继续命中浏览器缓存。
//
// Vite 8 基于 Rolldown 构建，已废弃 build.rollupOptions.output.manualChunks，此处使用 codeSplitting.groups。

// 从模块路径中提取 npm 包名。pnpm 实际物理路径格式为
// .../node_modules/.pnpm/<pkg>@<ver>.../node_modules/<pkg>/...，
// 截取最后一段 /node_modules/ 之后的包名部分，@scope/name 视为完整包名。
function packageNameOf(id: string): string | null {
  // String.prototype.split 至少返回一个元素，下标 0 必然存在，?? 仅用于满足类型检查。
  const clean = id.split('?')[0] ?? id;
  if (clean.startsWith('\0') || clean.endsWith('.css')) return null;
  const marker = '/node_modules/';
  const at = clean.lastIndexOf(marker);
  if (at === -1) return null;
  const parts = clean.slice(at + marker.length).split('/');
  // String.prototype.split 至少返回一个元素，parts[0] 必然存在，?? 仅用于满足类型检查。
  const head = parts[0] ?? '';
  if (head.startsWith('@')) return parts.slice(0, 2).join('/');
  return head;
}

// React 核心运行时与路由依赖，除升级依赖版本外保持稳定。
const REACT_PACKAGES = new Set([
  'react',
  'react-dom',
  'scheduler',
  'react-router',
  '@remix-run/route-pattern',
  'cookie-es',
]);

// Markdown 与数学公式渲染依赖树（含 react-markdown、remark、rehype、micromark、mdast、
// unist、unified、vfile、katex 及其底层工具包）。通过带连字符边界的前缀匹配（见 isMarkdownFamily）：
// 包名须精确等于列表项，或以「列表项 + '-'」开头，避免 'ms'、'debug'、'entities' 等短名称误匹配无关依赖包。
const MARKDOWN_PREFIXES = [
  'react-markdown',
  'remark',
  'rehype',
  'micromark',
  'mdast',
  'hast-util',
  'unist-util',
  'unified',
  'vfile',
  'katex',
  'devlop',
  'bail',
  'trough',
  'zwitch',
  'ccount',
  'longest-streak',
  'markdown-table',
  'trim-lines',
  'is-plain-obj',
  'html-url-attributes',
  'style-to-object',
  'inline-style-parser',
  'web-namespaces',
  'parse5',
  'entities',
  '@ungap/structured-clone',
  'estree-util-is-identifier-name',
  'escape-string-regexp',
  'extend',
  'dequal',
  'debug',
  'ms',
  'supports-color',
  'commander',
  'stringify-entities',
  'character-entities-html4',
];

// 以下依赖包同时被 Markdown 渲染树与按需动态加载的 react-syntax-highlighter 依赖树引用（已根据 pnpm-lock.yaml 核对）。
// 不将其强制划入 vendor-markdown，交由打包器默认分块策略处理，避免代码高亮动态 chunk 产生跨块耦合。
const SHARED_WITH_HIGHLIGHTER = new Set([
  'character-entities',
  'character-entities-legacy',
  'character-reference-invalid',
  'decode-named-character-reference',
  'parse-entities',
  'is-alphabetical',
  'is-alphanumerical',
  'is-decimal',
  'is-hexadecimal',
  'comma-separated-tokens',
  'space-separated-tokens',
  'property-information',
  'hast-util-parse-selector',
  'hastscript',
]);

/**
 * 判断包名是否属于 Markdown 渲染依赖组：精确匹配列表项，或匹配「前缀 + '-'」边界
 * （如 remark-parse、mdast-util-from-markdown）；带作用域的包名（如 @ungap/structured-clone）走精确匹配。
 */
function isMarkdownFamily(name: string): boolean {
  return MARKDOWN_PREFIXES.some((prefix) => name === prefix || name.startsWith(`${prefix}-`));
}

// 返回模块所属的 vendor 分块名称；不属于固定 vendor 分块时返回 undefined。
function vendorFamilyOf(id: string): string | undefined {
  const name = packageNameOf(id);
  // 项目自身源码（非 node_modules）不归入 vendor 分块。
  if (name === null) return undefined;
  // react-syntax-highlighter 在 MarkdownText 中通过动态 import 按需加载，保持为独立异步 chunk。
  if (name.startsWith('react-syntax-highlighter')) return undefined;
  if (SHARED_WITH_HIGHLIGHTER.has(name)) return undefined;
  if (REACT_PACKAGES.has(name)) return 'vendor-react';
  if (isMarkdownFamily(name)) {
    return 'vendor-markdown';
  }
  return undefined;
}

export default defineConfig({
  plugins: [tailwindcss(), react()],
  build: {
    // 生成独立的 .map 文件，但不在构建产物 JS 末尾追加 sourceMappingURL 注释：
    // 便于根据线上堆栈结合 sourcemap 离线定位问题，同时避免生产环境浏览器自动探测源码映射文件。
    sourcemap: 'hidden',
    rolldownOptions: {
      output: {
        codeSplitting: {
          // 仅归入 test 回调直接命中的包，不递归吞并其下游依赖（依赖归属由上方白名单显式控制）。
          includeDependenciesRecursively: false,
          groups: [
            {
              name: 'vendor-react',
              test: (id) => vendorFamilyOf(id) === 'vendor-react',
            },
            {
              name: 'vendor-markdown',
              test: (id) => vendorFamilyOf(id) === 'vendor-markdown',
            },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:3001',
    },
  },
});
