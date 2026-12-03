import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ComputerToolRow } from './ComputerToolRow';
import type { ToolCall } from './projection';

function makeCard(tool: string, args: Record<string, unknown>, overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    key: `t1:${tool}`,
    callId: `call-${tool}`,
    tool,
    args,
    result: undefined,
    summary: '',
    initialSummary: '',
    startedAt: '2026-12-02T10:00:00Z',
    status: 'done',
    taps: [],
    ...overrides,
  };
}

describe('ComputerToolRow', () => {
  it('渲染 computer_bash 命令与输出并支持折叠及打开 Trace 详情', () => {
    const onOpen = vi.fn();
    const card = makeCard(
      'computer_bash',
      { command: 'python3 analyze.py --top 5' },
      { modelOutput: { text: 'row 1\nrow 2', images: 0 } },
    );
    render(<ComputerToolRow card={card} onOpen={onOpen} />);

    expect(screen.getByText('运行命令')).toBeInTheDocument();
    expect(screen.getAllByText('python3 analyze.py --top 5').length).toBeGreaterThanOrEqual(1);
    expect(document.querySelector('.bash-cmd')?.textContent).toBe('python3');
    expect(document.querySelector('.bash-flag')?.textContent).toBe('--top');
    expect(document.querySelector('.bash-num')?.textContent).toBe('5');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fireEvent.click(screen.getByRole('button', { name: '复制命令' }));
    expect(writeText).toHaveBeenCalledWith('python3 analyze.py --top 5');
    expect(screen.getByText(/row 1/)).toBeInTheDocument();

    // 折叠 inline 代码区
    fireEvent.click(screen.getByRole('button', { name: /运行命令/ }));
    expect(screen.queryByText(/row 1/)).toBeNull();

    // 点击详情按钮触发 onOpen
    fireEvent.click(screen.getByRole('button', { name: '查看调用详情' }));
    expect(onOpen).toHaveBeenCalledWith(card);
  });

  it('渲染 computer_write 路径、行数与可展开代码内容', () => {
    const card = makeCard('computer_write', {
      path: 'summary.md',
      content: '# Title\nline 2\nline 3',
    });
    render(<ComputerToolRow card={card} onOpen={vi.fn()} />);

    expect(screen.getByText('写入文件')).toBeInTheDocument();
    expect(screen.getByText('summary.md · 3 行')).toBeInTheDocument();

    // 默认折叠，点击展开看到写入内容
    expect(screen.queryByText(/# Title/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /写入文件/ }));
    expect(screen.getByText(/# Title/)).toBeInTheDocument();
  });

  it('渲染 computer_edit 红绿行内 diff 视图', () => {
    const card = makeCard('computer_edit', {
      path: 'src/app.ts',
      oldText: 'const mode = "old";',
      newText: 'const mode = "new";',
    });
    render(<ComputerToolRow card={card} onOpen={vi.fn()} />);

    expect(screen.getByText('编辑文件')).toBeInTheDocument();
    expect(screen.getByText('src/app.ts')).toBeInTheDocument();
    expect(screen.getByText('const mode = "old";')).toBeInTheDocument();
    expect(screen.getByText('const mode = "new";')).toBeInTheDocument();
    expect(document.querySelectorAll('.computer-diff-line.removed')).toHaveLength(1);
    expect(document.querySelectorAll('.computer-diff-line.added')).toHaveLength(1);
  });

  it('超长代码输出默认截断为 6 行紧凑预览，点击可展开全部并收起', () => {
    const lines = Array.from({ length: 10 }, (_, index) => `line-${index + 1}`).join('\n');
    const card = makeCard('computer_bash', { command: 'cat log.txt' }, { modelOutput: { text: lines, images: 0 } });
    render(<ComputerToolRow card={card} onOpen={vi.fn()} />);

    const code = document.querySelector('.computer-code')!;
    expect(code.textContent).toContain('line-6');
    expect(code.textContent).not.toContain('line-7');
    fireEvent.click(screen.getByRole('button', { name: '展开全部（共 10 行）' }));
    expect(code.textContent).toContain('line-10');
    expect(document.querySelector('.computer-code-wrap.expanded')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '收起内容' }));
    expect(code.textContent).not.toContain('line-7');
  });
});
