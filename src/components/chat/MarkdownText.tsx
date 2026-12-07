import {Check, Copy} from 'lucide-react';
import {isValidElement, memo, type ReactNode, useEffect, useMemo, useRef, useState} from 'react';
import type {Components} from 'react-markdown';
import Markdown, {defaultUrlTransform} from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import type {PluggableList} from 'unified';
import {type MessageChart, rehypeMessageCharts} from './chart-marks.ts';
import {EChartView} from './EChartView.tsx';
import {type MessageImage, rehypeMessageImages} from './image-marks.ts';

type HighlighterModule = typeof import('./highlighter.ts');

// 模块级加载单例：语法高亮动态分包仅在首次渲染已注册语言的代码块时按需加载（独立分包，不计入首屏主包）。
// 若加载失败则重置为 null 以便后续重试，加载完成前或失败时代码块保持普通 <pre> 纯文本样式。
let highlighterPromise: Promise<HighlighterModule> | null = null;

function loadHighlighter(): Promise<HighlighterModule> {
  if (highlighterPromise === null) {
    highlighterPromise = import('./highlighter.ts').catch((error: unknown) => {
      highlighterPromise = null;
      throw error;
    });
  }
  return highlighterPromise;
}

// 支持语法高亮的语言集合，与 highlighter.ts 中的注册列表保持同步（此处在主包内静态维护，
// 用于在加载动态分包前判断是否需要触发加载）；未命中的语言直接以原生 <pre> 渲染。
const HIGHLIGHT_LANGUAGES = new Set(['python', 'javascript', 'typescript', 'java']);

// 语法高亮容器的内联样式：背景色、圆角、内边距与字号均与 markdown.css 中的 .markdown pre 对齐，
// 词法标记配色由 one-dark 主题提供。
const HIGHLIGHT_CUSTOM_STYLE: Record<string, unknown> = {
  backgroundColor: 'var(--color-stone-900)',
  margin: 0,
  borderRadius: '0.5rem',
  padding: '0.75rem',
  fontSize: '0.875rem',
  lineHeight: 1.5,
};

/** 从代码块子节点的 className="language-xxx" 中提取语言标识。 */
function codeLanguage(children: ReactNode): string | null {
  const items = Array.isArray(children) ? children : [children];
  for (const item of items) {
    if (!isValidElement(item)) {
      continue;
    }
    const props = item.props as {className?: unknown};
    if (typeof props.className !== 'string') {
      continue;
    }
    const match = /language-([\w+-]+)/.exec(props.className);
    if (match !== null) {
      return match[1] ?? null;
    }
  }
  return null;
}

/** 从 React 子树递归提取字符串，不序列化 DOM。 */
function nodeText(node: ReactNode): string {
  if (typeof node === 'string') {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map(nodeText).join('');
  }
  if (isValidElement(node)) {
    return nodeText((node.props as {children?: ReactNode}).children);
  }
  return '';
}

/**
 * 代码块渲染组件：外层为相对定位容器，右上角提供复制按钮；当语言命中已注册集合且高亮分包已就绪时
 * 使用 react-syntax-highlighter 渲染，其余情况回退为原生 <pre>（由 markdown.css 提供深色背景样式）。
 */
function CodeBlock({
  children,
  copyLabel,
  copiedLabel,
}: {
  children?: ReactNode;
  copyLabel: string;
  copiedLabel: string;
}) {
  const [copied, setCopied] = useState(false);
  const [highlighter, setHighlighter] = useState<HighlighterModule | null>(null);
  const copyTimer = useRef<number | null>(null);
  const language = codeLanguage(children);
  const highlightable = language !== null && HIGHLIGHT_LANGUAGES.has(language);
  useEffect(
    () => () => {
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
      }
    },
    [],
  );
  useEffect(() => {
    if (!highlightable) {
      return;
    }
    let cancelled = false;
    loadHighlighter().then(
      (loaded) => {
        if (!cancelled) {
          setHighlighter(loaded);
        }
      },
      () => {
        // 语法高亮分包加载失败时静默降级为原生 <pre> 纯文本代码块展示。
      },
    );
    return () => {
      cancelled = true;
    };
  }, [highlightable]);
  async function copyCode() {
    try {
      await navigator.clipboard.writeText(nodeText(children));
    } catch {
      // 剪贴板 API 不可用或无权限时静默返回（HTTPS 与 localhost 环境下可正常调用）。
      return;
    }
    setCopied(true);
    if (copyTimer.current !== null) {
      window.clearTimeout(copyTimer.current);
    }
    // 1.5 秒后自动复位复制状态与按钮图标。
    copyTimer.current = window.setTimeout(() => {
      setCopied(false);
    }, 1500);
  }
  return (
    <div className="code-block-wrap relative">
      {highlighter !== null && language !== null ? (
        <highlighter.Highlighter
          language={language}
          style={highlighter.highlightStyle}
          customStyle={HIGHLIGHT_CUSTOM_STYLE}
        >
          {nodeText(children)}
        </highlighter.Highlighter>
      ) : (
        <pre>{children}</pre>
      )}
      <button
        type="button"
        className="btn btn-ghost btn-xs absolute right-1.5 top-1.5 text-stone-300 hover:text-white"
        aria-label={copied ? copiedLabel : copyLabel}
        onClick={() => {
          void copyCode();
        }}
      >
        {copied ? (
          <Check className="size-3.5" aria-hidden="true" />
        ) : (
          <Copy className="size-3.5" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

/**
 * Markdown URL 安全转换规则：普通超链接沿用 react-markdown 默认协议白名单（http、https、mailto 等）；
 * 图片 src 属性仅放行经 message-body.ts 校验、净化并重新编码的内嵌 SVG data URL（data:image/svg+xml;base64,），
 * 其余图片地址一律置空，确保前端不向外部地址发起图片请求。
 */
function imageUrlTransform(value: string, key: string): string {
  if (key === 'src') {
    return value.startsWith('data:image/svg+xml;base64,') ? value : '';
  }
  return defaultUrlTransform(value);
}

/**
 * 助手消息的 Markdown 富文本渲染组件。
 *
 * 安全策略：react-markdown 默认不解析原始 HTML 标签（直接按纯文本转义输出），超链接与图片地址通过
 * imageUrlTransform 执行协议白名单过滤。
 *
 * 数学公式：由 remark-math 识别 `$...$` 与 `$$...$$`，再由 rehype-katex 排版渲染；
 * 语法有误的公式保持原文本输出，颜色继承正文颜色（currentColor）。
 *
 * 代码块：自定义 pre 节点映射为 CodeBlock，提供右上角一键复制与按需加载的语法高亮。
 *
 * 内嵌图片与图表：message-body.ts 预先将内嵌 SVG 图片与 ```echarts 代码块替换为私有区占位标记，
 * 此处分别通过 rehypeMessageImages 与 rehypeMessageCharts 插件将占位标记还原为图片（含下方说明文字）与图表容器，
 * 从而在打字机渐进播放阶段跳过长串 Base64 数据与 JSON 配置文本。
 */
export const MarkdownText = memo(function MarkdownText({
  text,
  copyLabel,
  copiedLabel,
  images = [],
  showImages = true,
  imageLabel,
  imageUnavailableLabel,
  onImageLoad,
  charts = [],
  showCharts = true,
  chartLabel,
  chartUnavailableLabel,
  onChartReady,
}: {
  text: string;
  /** 代码块复制按钮的文案（对应 i18n copy / copied）。 */
  copyLabel: string;
  copiedLabel: string;
  /** 消息内提取出的图片列表（由 message-body.ts 按占位标记序号排列）。 */
  images?: readonly MessageImage[];
  /** 是否渲染图片主体：打字机渐进播放期间为 false（仅展示图片说明文字），文字播放完毕后设为 true。 */
  showImages?: boolean;
  /** 图片无说明文字时的无障碍替代文本（对应 i18n image）。 */
  imageLabel?: string;
  /** 图片未通过安全校验时的提示文本（对应 i18n imageUnavailable）。 */
  imageUnavailableLabel?: string;
  /** 图片解码加载完成导致布局高度更新时的回调，供处于底部的滚动容器同步跟随。 */
  onImageLoad?: () => void;
  /** 消息内提取出的 ECharts 图表列表（由 message-body.ts 按占位标记序号排列）。 */
  charts?: readonly MessageChart[];
  /** 是否渲染图表主体：与 showImages 一致，待文字播放完毕后设为 true。 */
  showCharts?: boolean;
  /** 图表配置未包含无障碍描述时的默认替代文本（对应 i18n chart）。 */
  chartLabel?: string;
  /** 图表配置校验未通过或渲染异常时的提示文本（对应 i18n chartUnavailable）。 */
  chartUnavailableLabel?: string;
  /** 图表初次渲染完成且尺寸确定后的回调，供处于底部的滚动容器同步跟随。 */
  onChartReady?: () => void;
}) {
  // 自定义节点映射表：外部链接在新标签页打开；图片仅渲染通过校验的内嵌 SVG；表格外层包裹横向滚动容器；
  // 代码块使用 CodeBlock。因按钮与提示文案随当前界面语言变化，使用 useMemo 按依赖缓存映射对象。
  const components = useMemo<Components>(
    () => ({
      a({href, children}) {
        return (
          <a href={href} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        );
      },
      img({src, alt, width, height}) {
        // src 已预先由 imageUrlTransform 过滤；若为空字符串表示图片未通过校验或非内嵌 SVG，
        // 此时不渲染空 <img> 节点，仅保留说明文字。
        if (src === undefined || src === '') {
          return alt === undefined || alt === '' ? null : (
            <span className="chat-image-failed">{alt}</span>
          );
        }
        // 传入固有宽高比参数以便浏览器在解码前预留占位空间（配合 CSS max-width: 100% 适配气泡宽度），
        // 避免图片加载完成时发生布局偏移。
        return (
          <img
            className="chat-image"
            src={src}
            alt={alt ?? ''}
            width={width}
            height={height}
            decoding="async"
            onLoad={onImageLoad}
          />
        );
      },
      // 识别由 chart-marks.ts 生成的图表占位 div（带 data-chart-index 属性），按序号读取已校验配置渲染图表；
      // 其他普通 div 原样输出。
      div({node, children, ...rest}) {
        // 该 HAST 节点由 chart-marks.ts 直接构造，属性名保持短横线格式 data-chart-index
        // （未经 HTML 解析器转换为驼峰 dataChartIndex）。
        const raw = node?.properties?.['data-chart-index'];
        if (typeof raw !== 'number') {
          return <div {...rest}>{children}</div>;
        }
        const chart = charts[raw];
        if (chart === undefined || !chart.ok) {
          return null;
        }
        return (
          <EChartView
            chartKey={chart.key}
            option={chart.option}
            label={chart.label === '' ? (chartLabel ?? '') : chart.label}
            unavailableLabel={chartUnavailableLabel ?? ''}
            {...(onChartReady === undefined ? {} : {onReady: onChartReady})}
          />
        );
      },
      table({children}) {
        return (
          <div className="markdown-table-wrap">
            <table>{children}</table>
          </div>
        );
      },
      pre({children}) {
        return (
          <CodeBlock copyLabel={copyLabel} copiedLabel={copiedLabel}>
            {children}
          </CodeBlock>
        );
      },
    }),
    [copyLabel, copiedLabel, onImageLoad, charts, chartLabel, chartUnavailableLabel, onChartReady],
  );
  // 配置 rehype 插件链：依次执行 KaTeX 公式渲染、图片占位标记还原与图表占位标记还原。
  const rehypePlugins = useMemo<PluggableList>(
    () => [
      [rehypeKatex, {errorColor: 'currentColor'}],
      [
        rehypeMessageImages,
        {
          images,
          showImages,
          labels: {
            image: imageLabel ?? '',
            unavailable: imageUnavailableLabel ?? '',
          },
        },
      ],
      [
        rehypeMessageCharts,
        {
          charts,
          showCharts,
          labels: {
            chart: chartLabel ?? '',
            unavailable: chartUnavailableLabel ?? '',
          },
        },
      ],
    ],
    [
      images,
      showImages,
      imageLabel,
      imageUnavailableLabel,
      charts,
      showCharts,
      chartLabel,
      chartUnavailableLabel,
    ],
  );
  return (
    <div className="markdown">
      <Markdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={rehypePlugins}
        urlTransform={imageUrlTransform}
        components={components}
      >
        {text}
      </Markdown>
    </div>
  );
});
