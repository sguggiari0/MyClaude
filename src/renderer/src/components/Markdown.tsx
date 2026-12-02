import { memo, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js/lib/common';
import { Check, Copy, Image as ImageIcon } from 'lucide-react';

const ALIAS: Record<string, string> = { luau: 'lua', sh: 'bash', shell: 'bash', zsh: 'bash', ps1: 'powershell', pwsh: 'powershell', tsx: 'typescript', jsx: 'javascript', 'c++': 'cpp', h: 'cpp', hpp: 'cpp', yml: 'yaml', jsonl: 'json', cmd: 'dos', bat: 'dos' };

export function highlight(code: string, lang?: string): string {
  const l = lang ? ALIAS[lang.toLowerCase()] || lang.toLowerCase() : '';
  try {
    if (l && hljs.getLanguage(l)) return hljs.highlight(code, { language: l, ignoreIllegals: true }).value;
  } catch {}
  return code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function langForPath(p: string): string | undefined {
  const ext = /\.([\w+]+)$/.exec(p)?.[1]?.toLowerCase();
  if (!ext) return undefined;
  const map: Record<string, string> = { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', py: 'python', rs: 'rust', rb: 'ruby', cs: 'csharp', kt: 'kotlin', md: 'markdown', htm: 'xml', html: 'xml', svg: 'xml', cc: 'cpp', cxx: 'cpp', hh: 'cpp', inl: 'cpp', toml: 'ini', cfg: 'ini', conf: 'ini' };
  return map[ext] || ALIAS[ext] || ext;
}

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="icon-btn copy-btn"
      title="Copy"
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1400);
      }}
    >
      {done ? <Check size={15} /> : <Copy size={15} />}
      {label && <span>{label}</span>}
    </button>
  );
}

export const CodeBlock = memo(function CodeBlock({ code, lang, plain }: { code: string; lang?: string; plain?: boolean }) {
  const html = useMemo(() => (code.length > 200_000 ? highlight(code) : highlight(code, lang)), [code, lang]);
  return (
    <div className={`codeblock${plain ? ' plain' : ''}`}>
      {!plain && (
        <div className="codeblock-head">
          <span>{lang || 'text'}</span>
          <CopyButton text={code} />
        </div>
      )}
      <pre>
        <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
    </div>
  );
});

const components = {
  a: ({ href, children }: any) => (
    <a href={href} target="_blank" rel="noreferrer" title={href}>
      {children}
    </a>
  ),
  pre: ({ children }: any) => <>{children}</>,
  code({ className, children }: any) {
    const text = String(children ?? '');
    const lang = /language-([\w+#-]+)/.exec(className || '')?.[1];
    if (!lang && !text.includes('\n')) return <code className="inline-code">{children}</code>;
    return <CodeBlock code={text.replace(/\n$/, '')} lang={lang} />;
  },
  table: ({ children }: any) => (
    <div className="table-wrap">
      <table>{children}</table>
    </div>
  ),
  // An image on the web is not fetched just because a reply mentions it. Loading one tells its
  // server whatever is in the address, and a reply can be steered by text Claude has read (a web
  // page, a file, a tool's output) into putting things from the conversation there. It is shown
  // as a link instead, so opening it is something the user does.
  img: ({ src, alt }: any) =>
    /^data:image\//.test(src || '') ? (
      <img src={src} alt={alt || ''} className="md-img" />
    ) : /^https?:/.test(src || '') ? (
      <a href={src} target="_blank" rel="noreferrer" title={src} className="md-img-link" data-testid="md-img-link">
        <ImageIcon size={14} />
        {alt || 'image'}
      </a>
    ) : (
      <span className="muted">[image: {alt || src}]</span>
    ),
};

const Block = memo(function Block({ source }: { source: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
      {source}
    </ReactMarkdown>
  );
});

/**
 * Split markdown into top-level chunks so a streaming message only re-parses
 * its last chunk. Splits on blank lines outside fenced code.
 */
export function splitBlocks(text: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (m) {
      if (!fence) fence = m[1][0];
      else if (m[1][0] === fence) fence = null;
    }
    if (!fence && !line.trim() && cur.length && !/^(\s*([-*+]|\d+[.)])\s|\s{2,}|\|)/.test(cur[cur.length - 1])) {
      out.push(cur.join('\n'));
      cur = [];
    } else cur.push(line);
  }
  if (cur.length) out.push(cur.join('\n'));
  return out;
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => splitBlocks(text), [text]);
  return (
    <div className="md">
      {blocks.map((b, i) => (
        <Block key={i} source={b} />
      ))}
    </div>
  );
});
