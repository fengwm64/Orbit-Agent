import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AsyncTaskPanel } from './AsyncTaskPanel';
import type { AsyncTaskSummary } from '../app/types';

const makeTask = (overrides: Partial<AsyncTaskSummary> = {}): AsyncTaskSummary => ({
  taskId: 'sub-1',
  conversationId: 'conv-1',
  title: '抓取竞品价格',
  instruction: '访问竞品官网并整理价格表',
  runSeq: 1,
  status: 'running',
  capabilities: ['web', 'browser'],
  createdAt: '2026-12-04T10:00:00.000Z',
  updatedAt: '2026-12-04T10:01:00.000Z',
  progress: '正在解析第 2 页商品列表',
  artifacts: [],
  ...overrides,
});

describe('AsyncTaskPanel', () => {
  it('展示运行中与终态卡片：状态、代次、进度、摘要、错误、汇报态与已授权工件链接', async () => {
    const user = userEvent.setup();
    const tasks: AsyncTaskSummary[] = [
      makeTask({
        taskId: 'sub-run',
        title: '后台调研',
        runSeq: 2,
        status: 'running',
        capabilities: ['web', 'computer'],
        progress: '正在聚合结果',
      }),
      makeTask({
        taskId: 'sub-done',
        title: '生成月度报告',
        runSeq: 1,
        status: 'completed',
        capabilities: ['computer', 'browser'],
        progress: undefined,
        summary: '已完成 11 月数据分析并生成 CSV 报告。',
        deliveryState: 'reported',
        artifacts: [
          {
            artifactId: 'art-1',
            name: 'monthly-report.csv',
            mimeType: 'text/csv',
            bytes: 2048,
            contentUrl: '/api/conversations/conv-1/artifacts/art-1/content',
            grantedToParent: true,
          },
          {
            artifactId: 'art-private',
            name: 'internal.log',
            mimeType: 'text/plain',
            bytes: 512,
            contentUrl: '/api/conversations/conv-1/artifacts/art-private/content',
            grantedToParent: false,
          },
        ],
      }),
      makeTask({
        taskId: 'sub-fail',
        title: '尝试抓取受限页',
        status: 'failed',
        capabilities: ['browser'],
        error: '目标站点超时未响应',
        deliveryState: 'pending',
      }),
    ];

    render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={tasks}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
      />,
    );

    const toggle = screen.getByRole('button', { name: /后台任务 · 1 运行中 \/ 共 3/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    expect(screen.getByText('后台调研')).toBeInTheDocument();
    expect(screen.getByText('run #2')).toBeInTheDocument();
    expect(screen.queryByText('run #1')).not.toBeInTheDocument();
    expect(screen.getByText('运行中')).toBeInTheDocument();
    expect(screen.getByText('正在聚合结果')).toBeInTheDocument();

    expect(screen.getByText('生成月度报告')).toBeInTheDocument();
    expect(screen.getByText('已完成')).toBeInTheDocument();
    expect(screen.getByText('已汇报')).toBeInTheDocument();
    expect(screen.getByText('已完成 11 月数据分析并生成 CSV 报告。')).toBeInTheDocument();

    const artifactLink = screen.getByRole('link', { name: /monthly-report\.csv/ });
    expect(artifactLink).toHaveAttribute('href', '/api/conversations/conv-1/artifacts/art-1/content');
    expect(screen.queryByText('internal.log')).not.toBeInTheDocument();

    expect(screen.getByText('失败')).toBeInTheDocument();
    expect(screen.getByText('待汇报')).toBeInTheDocument();
    expect(screen.getByText('目标站点超时未响应')).toBeInTheDocument();

    // 支持手动收起与展开
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('无子任务时展示轻量入口，新建对话框默认勾选 Web/Computer/Browser 且提交调用 onCreateTask', async () => {
    const user = userEvent.setup();
    const created = makeTask({ taskId: 'sub-new', title: '自动巡检' });
    const onCreateTask = vi.fn().mockResolvedValue(created);

    render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={[]}
        onCreateTask={onCreateTask}
        onCancelTask={vi.fn()}
      />,
    );

    const panel = screen.getByRole('region', { name: '后台异步任务' });
    expect(panel).toHaveClass('is-empty');

    await user.click(screen.getByRole('button', { name: '新建后台任务' }));
    const dialog = screen.getByRole('dialog', { name: '新建后台任务' });

    const webBox = within(dialog).getByLabelText('Web');
    const computerBox = within(dialog).getByLabelText('Computer');
    const browserBox = within(dialog).getByLabelText('Browser');
    const phoneBox = within(dialog).getByLabelText('Phone');
    expect(webBox).toBeChecked();
    expect(computerBox).toBeChecked();
    expect(browserBox).toBeChecked();
    expect(phoneBox).not.toBeChecked();

    const submit = within(dialog).getByRole('button', { name: '启动任务' });
    expect(submit).toBeDisabled();

    await user.type(within(dialog).getByLabelText('任务指令'), '巡检三个监控面板并汇总异常');
    await user.type(within(dialog).getByLabelText('任务标题（可选）'), '自动巡检');
    await user.click(browserBox); // 取消 Browser
    await user.click(phoneBox);   // 勾选 Phone

    expect(submit).toBeEnabled();
    await user.click(submit);

    await waitFor(() => expect(onCreateTask).toHaveBeenCalledTimes(1));
    expect(onCreateTask).toHaveBeenCalledWith({
      instruction: '巡检三个监控面板并汇总异常',
      title: '自动巡检',
      capabilities: ['web', 'computer', 'phone'],
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('取消按钮在请求在途时防连点，终态或 finalizing 不展示取消按钮', async () => {
    const user = userEvent.setup();
    let finishCancel!: (value: { task: AsyncTaskSummary; outcome: 'cancel_requested' }) => void;
    const onCancelTask = vi.fn(
      () => new Promise<{ task: AsyncTaskSummary; outcome: 'cancel_requested' }>(resolve => { finishCancel = resolve; }),
    );
    const tasks: AsyncTaskSummary[] = [
      makeTask({ taskId: 'sub-running', title: '运行任务', status: 'running' }),
      makeTask({ taskId: 'sub-final', title: '收尾任务', status: 'finalizing' }),
      makeTask({ taskId: 'sub-done', title: '完成任务', status: 'completed' }),
    ];

    render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={tasks}
        onCreateTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );

    const cancelBtn = screen.getByRole('button', { name: '取消任务 运行任务' });
    expect(screen.getAllByRole('button', { name: /^取消任务 / })).toHaveLength(1);

    await user.click(cancelBtn);
    expect(onCancelTask).toHaveBeenCalledTimes(1);
    expect(onCancelTask).toHaveBeenCalledWith('sub-running');
    expect(screen.getByText('正在取消')).toBeInTheDocument();
    expect(cancelBtn).toBeDisabled();

    // 连点不会触发第二次请求
    await user.click(cancelBtn);
    expect(onCancelTask).toHaveBeenCalledTimes(1);

    // 若返回 cancel_requested 且仍未终态，请求完成后依然保持「正在取消」与禁用
    finishCancel({ task: makeTask({ taskId: 'sub-running', title: '运行任务', status: 'running', cancelRequested: true }), outcome: 'cancel_requested' });
    await waitFor(() => expect(screen.getByText('正在取消')).toBeInTheDocument());
    expect(cancelBtn).toBeDisabled();
  });

  it('[P2-2] cancelRequested=true 持久化展示「正在取消」并禁用按钮，每张卡片具备独立无障碍取消按钮', async () => {
    const user = userEvent.setup();
    const onCancelTask = vi.fn().mockResolvedValue({
      outcome: 'cancel_requested',
      task: makeTask({ taskId: 'sub-active', title: '抓取财报', status: 'running', cancelRequested: true }),
    });
    const tasks: AsyncTaskSummary[] = [
      makeTask({ taskId: 'sub-cancelling', title: '整理会议纪要', status: 'running', cancelRequested: true }),
      makeTask({ taskId: 'sub-active', title: '抓取财报', status: 'running', cancelRequested: false }),
      makeTask({ taskId: 'sub-cancelled', title: '已停任务', status: 'cancelled', cancelRequested: true }),
    ];

    render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={tasks}
        onCreateTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );

    // 持久化 cancelRequested=true 的非终态卡片直接展示「正在取消」且按钮禁用
    const persistingBtn = screen.getByRole('button', { name: '取消任务 整理会议纪要' });
    expect(persistingBtn).toBeDisabled();
    expect(screen.getByText('正在取消')).toBeInTheDocument();

    // 终态已取消任务不显示取消按钮且展示「已取消」
    expect(screen.queryByRole('button', { name: '取消任务 已停任务' })).not.toBeInTheDocument();
    expect(screen.getByText('已取消')).toBeInTheDocument();

    // 另一张卡片可通过包含任务标题的 aria-label 精准触发取消
    const activeBtn = screen.getByRole('button', { name: '取消任务 抓取财报' });
    expect(activeBtn).toBeEnabled();
    await user.click(activeBtn);
    expect(onCancelTask).toHaveBeenCalledWith('sub-active');
    await waitFor(() => expect(activeBtn).toBeDisabled());
    expect(screen.getAllByText('正在取消')).toHaveLength(2);
  });

  it('[P1-4] 正确展示 paused_by_user 与 report_failed 汇报状态标签', () => {
    const tasks: AsyncTaskSummary[] = [
      makeTask({ taskId: 'sub-paused', title: '暂停汇报任务', status: 'completed', deliveryState: 'paused_by_user' }),
      makeTask({ taskId: 'sub-failed-report', title: '汇报失败任务', status: 'completed', deliveryState: 'report_failed' }),
    ];

    render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={tasks}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
      />,
    );

    expect(screen.getByText('汇报已暂停')).toBeInTheDocument();
    expect(screen.getByText('汇报失败')).toBeInTheDocument();
  });
});
