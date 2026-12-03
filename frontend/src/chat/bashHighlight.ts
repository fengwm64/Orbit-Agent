export type BashTokenKind = 'plain' | 'cmd' | 'kw' | 'flag' | 'string' | 'var' | 'op' | 'comment' | 'num';

export interface BashToken {
  kind: BashTokenKind;
  text: string;
}

const KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until',
  'case', 'esac', 'function', 'select', 'time', 'export', 'local', 'readonly', 'unset',
  'return', 'exit', 'break', 'continue', 'source', 'eval', 'exec', 'set', 'trap',
]);

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** 轻量 Bash 词法高亮：零依赖、保留原始空白与换行，供命令展示区着色。 */
export function tokenizeBash(source: string): BashToken[] {
  const tokens: BashToken[] = [];
  const push = (kind: BashTokenKind, text: string) => {
    if (!text) return;
    const last = tokens[tokens.length - 1];
    if (last && last.kind === kind) last.text += text;
    else tokens.push({ kind, text });
  };

  let index = 0;
  let expectCommand = true;

  while (index < source.length) {
    const ch = source[index];

    if (ch === '\n') {
      push('plain', ch);
      expectCommand = true;
      index++;
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      let end = index + 1;
      while (end < source.length && (source[end] === ' ' || source[end] === '\t' || source[end] === '\r')) end++;
      push('plain', source.slice(index, end));
      index = end;
      continue;
    }

    if (ch === '#' && (index === 0 || /[\s;|&()]/.test(source[index - 1]))) {
      let end = source.indexOf('\n', index);
      if (end < 0) end = source.length;
      push('comment', source.slice(index, end));
      index = end;
      continue;
    }

    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      let end = index + 1;
      while (end < source.length) {
        if (quote !== '\'' && source[end] === '\\' && end + 1 < source.length) { end += 2; continue; }
        if (source[end] === quote) { end++; break; }
        end++;
      }
      push('string', source.slice(index, end));
      expectCommand = false;
      index = end;
      continue;
    }

    const opMatch = source.slice(index).match(/^(?:\d?>>|2>&1|&>|&&|\|\||;;|<<-?|[|;&<>()])/);
    if (opMatch) {
      const op = opMatch[0];
      push('op', op);
      if (op === '|' || op === '&&' || op === '||' || op === ';' || op === '(') expectCommand = true;
      index += op.length;
      continue;
    }

    if (ch === '$') {
      const varMatch = source.slice(index).match(/^\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9?*@#$!-])/);
      if (varMatch) {
        push('var', varMatch[0]);
        expectCommand = false;
        index += varMatch[0].length;
        continue;
      }
    }

    let end = index;
    while (end < source.length && !/[\s;|&<>()'"`#]/.test(source[end])) {
      if (source[end] === '\\' && end + 1 < source.length) { end += 2; continue; }
      end++;
    }
    const word = source.slice(index, end);
    if (!word) { push('plain', source[index]); index++; continue; }

    if (expectCommand && ENV_ASSIGN.test(word)) {
      const eq = word.indexOf('=');
      push('var', word.slice(0, eq));
      push('op', '=');
      push('string', word.slice(eq + 1));
    } else if (KEYWORDS.has(word)) {
      push('kw', word);
      expectCommand = word === 'then' || word === 'do' || word === 'else' || word === 'elif' || word === 'time';
    } else if (expectCommand) {
      push('cmd', word);
      expectCommand = false;
    } else if (/^-{1,2}[A-Za-z0-9][A-Za-z0-9_-]*(?:=.*)?$/.test(word)) {
      const eq = word.indexOf('=');
      if (eq > 0) {
        push('flag', word.slice(0, eq));
        push('op', '=');
        push('string', word.slice(eq + 1));
      } else {
        push('flag', word);
      }
    } else if (/^\d+(?:\.\d+)?$/.test(word)) {
      push('num', word);
    } else {
      push('plain', word);
    }
    index = end;
  }

  return tokens;
}
