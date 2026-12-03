import { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  FileDiff,
  FilePlus,
  FileSearch,
  FileText,
  FolderOpen,
  SearchCode,
  Terminal,
} from 'lucide-react';
import { tokenizeBash } from './bashHighlight';
import { formatElapsed, toolLabels, type ToolCall } from './projection';
import { useExitPresence } from '../components/useExitPresence';

const PREVIEW_LINE_LIMIT = 6;
const outcome = { running: '', waiting: '等待中', done: '', error: '失败', interrupted: '已中断' };

function ComputerIcon({ tool }: { tool: string }) {
  switch (tool) {
    case 'computer_bash': return <Terminal size={13} />;
    case 'computer_read': return <FileText size={13} />;
    case 'computer_write': return <FilePlus size={13} />;
    case 'computer_edit': return <FileDiff size={13} />;
    case 'computer_ls': return <FolderOpen size={13} />;
    case 'computer_find': return <FileSearch size={13} />;
    case 'computer_grep': return <SearchCode size={13} />;
    default: return <Terminal size={13} />;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function targetPillText(card: ToolCall): string {
  const args = asRecord(card.args);
  switch (card.tool) {
    case 'computer_bash': {
      const cmd = asString(args.command).replace(/\s+/g, ' ').trim();
      return cmd.length > 72 ? `${cmd.slice(0, 72)}…` : cmd;
    }
    case 'computer_write': {
      const path = asString(args.path);
      const content = asString(args.content);
      const lines = content ? content.split('\n').length : 0;
      return path ? (lines ? `${path} · ${lines} 行` : path) : '';
    }
    case 'computer_edit':
      return asString(args.path);
    case 'computer_read': {
      const path = asString(args.path);
      const offset = typeof args.offset === 'number' ? args.offset : undefined;
      const limit = typeof args.limit === 'number' ? args.limit : undefined;
      if (!path) return '';
      if (offset !== undefined && limit !== undefined) return `${path}:${offset}-${offset + limit - 1}`;
      if (offset !== undefined) return `${path}:${offset}+`;
      if (limit !== undefined) return `${path} (前 ${limit} 行)`;
      return path;
    }
    case 'computer_grep': {
      const pattern = asString(args.pattern);
      const path = asString(args.path);
      return [pattern ? `/${pattern}/` : '', path].filter(Boolean).join(' · ');
    }
    case 'computer_find': {
      const pattern = asString(args.pattern);
      const path = asString(args.path);
      return [pattern, path].filter(Boolean).join(' · ');
    }
    case 'computer_ls':
      return asString(args.path) || '.';
    default:
      return card.summary || card.initialSummary;
  }
}

function extractOutputText(card: ToolCall): string {
  if (card.modelOutput?.text) return card.modelOutput.text;
  const result = asRecord(card.result);
  if (typeof result.stdout === 'string' || typeof result.stderr === 'string') {
    return [asString(result.stdout), asString(result.stderr)].filter(Boolean).join('\n');
  }
  if (typeof result.output === 'string') return result.output;
  if (typeof result.text === 'string') return result.text;
  if (typeof result.content === 'string') return result.content;
  if (Array.isArray(card.result)) {
    return card.result
      .filter((part): part is { type?: string; text?: string } => Boolean(part && typeof part === 'object'))
      .map(part => part.text ?? '')
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function TruncatedCode({ text, className = '' }: { text: string; className?: string }) {
  const [showAll, setShowAll] = useState(false);
  const lines = text.split('\n');
  const needsClamp = lines.length > PREVIEW_LINE_LIMIT;
  const visible = needsClamp && !showAll ? lines.slice(0, PREVIEW_LINE_LIMIT).join('\n') : text;
  return <div className={`computer-code-wrap ${showAll ? 'expanded ' : ''}${className}`.trim()}>
    <pre className="computer-code"><code>{visible}</code></pre>
    {needsClamp && <button type="button" className="computer-expand-all" onClick={() => setShowAll(value => !value)}>
      {showAll ? '收起内容' : `展开全部（共 ${lines.length} 行）`}
    </button>}
  </div>;
}

function EditDiffBody({ oldText, newText }: { oldText: string; newText: string }) {
  const [showAll, setShowAll] = useState(false);
  const removed = oldText ? oldText.split('\n') : [];
  const added = newText ? newText.split('\n') : [];
  const total = removed.length + added.length;
  const maxEach = Math.ceil(PREVIEW_LINE_LIMIT / 2);
  const clamped = !showAll && total > PREVIEW_LINE_LIMIT;
  const visibleRemoved = clamped ? removed.slice(0, maxEach) : removed;
  const visibleAdded = clamped ? added.slice(0, maxEach) : added;
  return <div className={`computer-diff-wrap${showAll ? ' expanded' : ''}`}>
    <div className="computer-diff" role="region" aria-label="代码差异">
      {visibleRemoved.map((line, index) => <div key={`r-${index}`} className="computer-diff-line removed">
        <span className="computer-diff-sign" aria-hidden="true">-</span>
        <code>{line || ' '}</code>
      </div>)}
      {visibleAdded.map((line, index) => <div key={`a-${index}`} className="computer-diff-line added">
        <span className="computer-diff-sign" aria-hidden="true">+</span>
        <code>{line || ' '}</code>
      </div>)}
    </div>
    {total > PREVIEW_LINE_LIMIT && <button type="button" className="computer-expand-all" onClick={() => setShowAll(value => !value)}>
      {showAll ? '收起差异' : `展开全部差异（共 ${total} 行）`}
    </button>}
  </div>;
}

function hasInlineBody(card: ToolCall): boolean {
  const args = asRecord(card.args);
  if (card.tool === 'computer_bash') return Boolean(asString(args.command) || extractOutputText(card));
  if (card.tool === 'computer_write') return Boolean(asString(args.content));
  if (card.tool === 'computer_edit') return Boolean(asString(args.oldText) || asString(args.newText));
  return Boolean(extractOutputText(card));
}

function BashCommandBar({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(command);
      setCopied(true);
    } catch { /* ignore clipboard errors in restricted contexts */ }
  };
  const tokens = tokenizeBash(command);
  return <div className="computer-bash-cmd">
    <span className="computer-bash-prompt" aria-hidden="true">$</span>
    <code className="bash-code">{tokens.map((token, index) => token.kind === 'plain'
      ? token.text
      : <span key={index} className={`bash-${token.kind}`}>{token.text}</span>)}</code>
    <button
      type="button"
      className={`computer-bash-copy ${copied ? 'copied' : ''}`}
      title={copied ? '已复制命令' : '复制命令'}
      aria-label={copied ? '已复制命令' : '复制命令'}
      onClick={copy}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </button>
  </div>;
}

export function ComputerToolRow({ card, onOpen }: { card: ToolCall; onOpen(card: ToolCall): void }) {
  const args = asRecord(card.args);
  const live = card.status === 'running' || card.status === 'waiting';
  const defaultExpanded = live || card.tool === 'computer_bash' || card.tool === 'computer_edit';
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);

  const target = targetPillText(card);
  const statusText = outcome[card.status];
  const startedMs = Date.parse(card.startedAt);
  const elapsed = live && Number.isFinite(startedMs) ? formatElapsed(Math.max(0, now - startedMs)) : '';
  const outputText = extractOutputText(card);
  const expandable = hasInlineBody(card);
  const open = expanded && expandable;
  const body = useExitPresence(open ? true : undefined);

  return <div className={`tool-row computer-tool-row ${card.status}`} data-tool={card.tool} data-expanded={open}>
    <div className="computer-tool-head">
      <button
        type="button"
        className="computer-tool-toggle"
        aria-expanded={expandable ? expanded : undefined}
        onClick={() => expandable ? setExpanded(value => !value) : onOpen(card)}
      >
        <span className="computer-tool-chevron" aria-hidden="true">
          {expandable ? <ChevronRight size={12} /> : <span className="computer-chevron-spacer" />}
        </span>
        <span className="computer-tool-icon"><ComputerIcon tool={card.tool} /></span>
        <span className="tool-label">{toolLabels[card.tool] ?? card.tool}</span>
        {target && <code className="computer-target" title={target}>{target}</code>}
        {statusText && <span className="tool-outcome">{statusText}</span>}
        {elapsed && <span className="tool-timer">{elapsed}</span>}
      </button>
      <button
        type="button"
        className="computer-trace-btn"
        title="查看调用详情"
        aria-label="查看调用详情"
        onClick={event => { event.stopPropagation(); onOpen(card); }}
      >
        <ArrowUpRight size={12} />
      </button>
    </div>

    {body.visible && <div className="computer-tool-body" ref={body.ref} inert={!open} aria-hidden={!open}>
      {card.tool === 'computer_bash' && <>
        {asString(args.command) && <BashCommandBar command={asString(args.command)} />}
        {outputText && <TruncatedCode text={outputText} className="computer-bash-output" />}
        {!outputText && live && <div className="computer-running-hint">正在执行命令…</div>}
      </>}
      {card.tool === 'computer_write' && asString(args.content) && <TruncatedCode text={asString(args.content)} />}
      {card.tool === 'computer_edit' && <EditDiffBody oldText={asString(args.oldText)} newText={asString(args.newText)} />}
      {!['computer_bash', 'computer_write', 'computer_edit'].includes(card.tool) && outputText && <TruncatedCode text={outputText} />}
    </div>}
  </div>;
}
