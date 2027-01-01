/**
 * Renders an assistant turn as GitHub-flavoured markdown with highlighted code.
 *
 * Everything here is local: `react-markdown` builds a React tree rather than
 * setting `innerHTML`, so no script or event handler in model output can run.
 * The strict CSP in `tauri.conf.json` has no room for remote scripts or inline
 * script either. Raw HTML in a message is dropped rather than trusted.
 *
 * Syntax highlighting is loaded on demand. rehype-highlight pulls the whole
 * `common` grammar set (about 330 kB minified), so it is fetched only once a
 * message actually contains a fenced code block. Until then - and if the
 * fetch fails - code renders plainly, which is still correct.
 */
import { memo, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import Markdown, { type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CheckIcon, CopyIcon } from './icons';
import { FileTypeIcon } from './FileTypeIcon';

// Derived from react-markdown's own props rather than importing `unified`
// directly: pnpm's strict layout does not hoist it into this package, and this
// way the list stays typed however the upstream option is spelled.
type PluginList = NonNullable<Options['rehypePlugins']>;

const REMARK_PLUGINS: PluginList = [remarkGfm];
const NO_PLUGINS: PluginList = [];

/** A fenced block at the start of a line, ``` or ~~~. */
const FENCE = /(?:^|\n)[ \t]*(?:```|~~~)/;

/*
  The highlighter is a one-shot module-level resource rather than per-component
  state: every message shares the same parse, and the chunk is fetched once no
  matter how many code blocks appear.
*/
let plugins: PluginList = NO_PLUGINS;
let status: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
let version = 0;
const listeners = new Set<() => void>();

function emit(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getVersion(): number {
  return version;
}

function loadHighlighter(): void {
  if (status !== 'idle') return;
  status = 'loading';
  void import('rehype-highlight')
    .then((module) => {
      plugins = [[module.default, { detect: false, ignoreMissing: true }]];
      status = 'ready';
    })
    .catch(() => {
      // A missing highlighter is cosmetic. Keep the plain rendering and do not
      // retry, so a blocked chunk cannot turn into a request loop.
      status = 'failed';
    })
    .finally(emit);
}

function useHighlighter(needed: boolean): PluginList {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  useEffect(() => {
    if (needed) loadHighlighter();
  }, [needed]);
  return plugins;
}

/** Flatten a React subtree to its text, for the copy button. */
function toText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(toText).join('');
  if (typeof node === 'object' && 'props' in node) {
    return toText((node as { props: { children?: ReactNode } }).props.children);
  }
  return '';
}

/** The `language-xxx` class react-markdown adds from the fence info string. */
function languageOf(children: ReactNode): string | undefined {
  const first = Array.isArray(children) ? children[0] : children;
  if (typeof first !== 'object' || first === null || !('props' in first)) return undefined;
  const className = (first as { props: { className?: string | string[] } }).props.className;
  const classes = Array.isArray(className) ? className.join(' ') : (className ?? '');
  return /language-([\w+#.-]+)/.exec(classes)?.[1];
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API can be unavailable or denied; fall back to a hidden
    // textarea, which still works inside the webview.
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      onClick={() => {
        void copyText(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        });
      }}
      className="rounded p-1 opacity-60 transition-opacity hover:opacity-100 focus-visible:opacity-100"
      style={{ color: 'var(--text-muted)' }}
    >
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
    </button>
  );
}

function CodeBlock({ children, language }: { children: ReactNode; language: string | undefined }) {
  const text = useMemo(() => toText(children).replace(/\n$/, ''), [children]);
  const lang = (language || '').trim();
  return (
    <div className="md-code">
      <div className="md-code-bar">
        <span className="md-code-lang inline-flex items-center gap-2">
          {lang ? <FileTypeIcon path={lang} size={14} /> : null}
          <span>{lang || 'text'}</span>
        </span>
        <CopyButton text={text} label={lang ? `Copy ${lang} code` : 'Copy code'} />
      </div>
      <pre>
        <code className={lang ? `language-${lang}` : undefined}>{children}</code>
      </pre>
    </div>
  );
}

export const MarkdownView = memo(function MarkdownView({ text }: { text: string }) {
  const rehypePlugins = useHighlighter(FENCE.test(text));
  return (
    <div className="md selectable">
      <Markdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        // Raw HTML in model output is ignored, not rendered.
        skipHtml
        components={{
          a: ({ children, href }) => (
            <a href={href} title={href} rel="noreferrer noopener" target="_blank">
              {children}
            </a>
          ),
          pre: ({ children }) => <CodeBlock language={languageOf(children)}>{children}</CodeBlock>,
          // CodeBlock already supplies the <pre>; unwrap the nested one.
          code: ({ children, className }) => <code className={className}>{children}</code>,
        }}
      >
        {text}
      </Markdown>
    </div>
  );
});
