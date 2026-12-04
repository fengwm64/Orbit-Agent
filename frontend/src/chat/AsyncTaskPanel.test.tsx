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
    expect(onCancelTask).toHaveBeenCalledWith('sub-running', 1);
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
    expect(onCancelTask).toHaveBeenCalledWith('sub-active', 1);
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

  it('[M2] 展示任务组汇聚进度（建组中 / 等待齐备 X/Y / 已汇总）、未读红点与标为已读，以及 waiting_human 侧聊引导', async () => {
    const user = userEvent.setup();
    const onOpenTask = vi.fn();
    const onMarkTaskRead = vi.fn().mockResolvedValue(undefined);
    const tasks: AsyncTaskSummary[] = [
      makeTask({
        taskId: 'sub-ask',
        title: '核验账号权限',
        status: 'waiting_human',
        unread: true,
        groupId: 'grp-sealed',
        waitingQuestion: {
          questionId: 'q-1',
          toolCallId: 'tc-1',
          text: '是否允许导出敏感字段？',
          askedAt: '2026-12-04T10:02:00.000Z',
        },
      }),
      makeTask({
        taskId: 'sub-done',
        title: '拉取销量数据',
        status: 'completed',
        unread: true,
        groupId: 'grp-sealed',
        summary: '拉取完成',
      }),
      makeTask({
        taskId: 'sub-batch',
        title: '生成图表',
        status: 'completed',
        unread: false,
        groupId: 'grp-batched',
      }),
    ];
    const taskGroups = [
      {
        groupId: 'grp-open',
        conversationId: 'conv-1',
        title: '扩展调研组',
        state: 'open' as const,
        members: [],
        createdAt: '2026-12-04T10:03:00.000Z',
        updatedAt: '2026-12-04T10:03:00.000Z',
      },
      {
        groupId: 'grp-sealed',
        conversationId: 'conv-1',
        title: '数据核验组',
        state: 'sealed' as const,
        members: [{ taskId: 'sub-ask', runSeq: 1 }, { taskId: 'sub-done', runSeq: 1 }],
        createdAt: '2026-12-04T10:01:00.000Z',
        updatedAt: '2026-12-04T10:02:00.000Z',
      },
      {
        groupId: 'grp-batched',
        conversationId: 'conv-1',
        title: '图表汇总组',
        state: 'batched' as const,
        members: [{ taskId: 'sub-batch', runSeq: 1 }],
        createdAt: '2026-12-04T10:00:00.000Z',
        updatedAt: '2026-12-04T10:01:00.000Z',
      },
    ];

    render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={tasks}
        taskGroups={taskGroups}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onOpenTask={onOpenTask}
        onMarkTaskRead={onMarkTaskRead}
      />,
    );

    // 头部未读计数与组汇聚进度条
    expect(screen.getByLabelText('2 个未读后台任务')).toHaveTextContent('2 未读');
    const strip = screen.getByLabelText('任务组汇聚进度');
    expect(within(strip).getByText('建组中')).toBeInTheDocument();
    expect(within(strip).getByText('等待齐备 1/2')).toBeInTheDocument();
    expect(within(strip).getByText('已汇总')).toBeInTheDocument();

    // 卡片红点、等待回答标注及进入侧聊引导
    expect(screen.getAllByLabelText('未读')).toHaveLength(2);
    expect(screen.getByText('等待回答')).toBeInTheDocument();
    expect(screen.getByText(/是否允许导出敏感字段/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '进入侧聊回应' }));
    expect(onOpenTask).toHaveBeenCalledWith(tasks[0]);

    // 终态未读卡片可单独标为已读
    await user.click(screen.getByRole('button', { name: '标为已读 拉取销量数据' }));
    await waitFor(() => expect(onMarkTaskRead).toHaveBeenCalledWith('sub-done', 1, undefined));
  });

  it('[P1-5 & P2-2] 任务组按固定 (taskId, runSeq) 计算进度且 run #2 续跑不误贴旧组标签、不残留旧取消态', async () => {
    const user = userEvent.setup();
    const onCancelTask = vi.fn().mockResolvedValue({
      outcome: 'cancel_requested',
      task: makeTask({ taskId: 'sub-1', runSeq: 1, status: 'running', cancelRequested: true }),
    });
    const group = {
      groupId: 'grp-1',
      conversationId: 'conv-1',
      title: '双论文调研组',
      state: 'sealed' as const,
      members: [
        { taskId: 'sub-1', runSeq: 1, status: 'completed' as const, title: 'Infra 论文' },
        { taskId: 'sub-2', runSeq: 1, status: 'running' as const, title: '通信论文' },
      ],
      createdAt: '2026-12-04T10:00:00.000Z',
      updatedAt: '2026-12-04T10:01:00.000Z',
    };

    const { rerender } = render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={[
          makeTask({ taskId: 'sub-1', runSeq: 1, title: 'Infra 论文', status: 'running', groupId: 'grp-1' }),
          makeTask({ taskId: 'sub-2', runSeq: 1, title: '通信论文', status: 'running', groupId: 'grp-1' }),
        ]}
        taskGroups={[group]}
        onCreateTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );

    // 在 run #1 点击取消
    await user.click(screen.getByRole('button', { name: '取消任务 Infra 论文' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '取消任务 Infra 论文' })).toBeDisabled());

    // sub-1 续跑到 run #2 运行中：任务组进度仍基于成员 run #1 的 completed（等待齐备 1/2），且 run #2 卡片可取消、不误贴旧组标签
    rerender(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={[
          makeTask({ taskId: 'sub-1', runSeq: 2, title: 'Infra 论文', status: 'running', cancelRequested: false, groupId: 'grp-1' }),
          makeTask({ taskId: 'sub-2', runSeq: 1, title: '通信论文', status: 'running', groupId: 'grp-1' }),
        ]}
        taskGroups={[group]}
        onCreateTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );

    const strip = screen.getByLabelText('任务组汇聚进度');
    expect(within(strip).getByText('等待齐备 1/2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消任务 Infra 论文' })).toBeEnabled();
    // 仅有 sub-2 (run #1) 的卡片带组标签，sub-1 (run #2) 不再误贴 run #1 的组标签
    expect(screen.getAllByTitle('属于任务组：双论文调研组')).toHaveLength(1);
  });

  it('[M3] 展示 waiting_resource / fenced 安全复位确认交互、全局封锁条与 waiting_human/takeover 超时截止', async () => {
    const user = userEvent.setup();
    const onResetResourceFence = vi.fn().mockResolvedValue(undefined);
    const tasks: AsyncTaskSummary[] = [
      makeTask({
        taskId: 'sub-fenced',
        title: '手机下单核对',
        status: 'waiting_resource',
        capabilities: ['phone'],
        waitingResource: {
          resources: ['phone'],
          reason: '手机独占资源处于异常隔离期',
          fenced: true,
          fencedUntil: '2026-12-04T18:30:00.000Z',
          queuedAt: '2026-12-04T18:00:00.000Z',
        },
      }),
      makeTask({
        taskId: 'sub-takeover',
        title: '人工扫码登录',
        status: 'waiting_takeover',
        progress: '请在浏览器完成二次验证',
        waitDeadlineAt: '2026-12-04T18:45:00.000Z',
      }),
    ];

    render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={tasks}
        resourceFences={[
          { resource: 'browser', fenced: true, reason: '浏览器会话异常挂起', fencedUntil: '2026-12-04T19:00:00.000Z' },
        ]}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onResetResourceFence={onResetResourceFence}
      />,
    );

    // 全局封锁状态条与安全复位入口
    const fenceStrip = screen.getByRole('alert', { name: '独占资源封锁状态' });
    expect(within(fenceStrip).getByText('浏览器')).toBeInTheDocument();
    expect(within(fenceStrip).getByText(/浏览器会话异常挂起/)).toBeInTheDocument();

    // waiting_resource 卡片与全局封锁条均展示独占资源标签、隔离封锁原因与截止时间
    expect(screen.getByText('手机')).toBeInTheDocument();
    expect(screen.getByText('手机独占资源处于异常隔离期')).toBeInTheDocument();
    expect(screen.getAllByText(/封锁截止：/)).toHaveLength(2);

    // waiting_takeover 超时截止时间提示
    expect(screen.getByText('请在浏览器完成二次验证')).toBeInTheDocument();
    expect(screen.getByText(/超时截止：/)).toBeInTheDocument();

    // 点击卡片「安全复位资源」需要确认，取消不触发，确认只调用一次
    await user.click(screen.getByRole('button', { name: '安全复位资源' }));
    const dialog = screen.getByRole('dialog', { name: '安全复位手机资源？' });
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(onResetResourceFence).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '安全复位资源' }));
    const confirmDialog = screen.getByRole('dialog', { name: '安全复位手机资源？' });
    await user.click(within(confirmDialog).getByRole('button', { name: '确认复位' }));
    await waitFor(() => expect(onResetResourceFence).toHaveBeenCalledTimes(1));
    expect(onResetResourceFence).toHaveBeenCalledWith('phone');

    // 全局封锁条同样带确认保护并触发对应资源复位
    await user.click(within(fenceStrip).getByRole('button', { name: '安全复位' }));
    const browserDialog = screen.getByRole('dialog', { name: '安全复位浏览器资源？' });
    await user.click(within(browserDialog).getByRole('button', { name: '确认复位' }));
    await waitFor(() => expect(onResetResourceFence).toHaveBeenCalledWith('browser'));
  });

  it('[M3] 归档时禁用新建后台任务，取消归档后展示确定性完成横幅并防连点一键导入', async () => {
    const user = userEvent.setup();
    let resolveImport!: () => void;
    const onImportDeliveryBatch = vi.fn(() => new Promise<void>(resolve => { resolveImport = resolve; }));
    const deferredBatches = [
      {
        batchId: 'batch-arch-1',
        conversationId: 'conv-1',
        reason: 'deferred_archived' as const,
        taskIds: ['sub-1', 'sub-2'],
        titles: ['抓取行业研报', '对比季度数据'],
        createdAt: '2026-12-04T11:00:00.000Z',
      },
    ];

    const { rerender } = render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={[]}
        archived={true}
        deferredBatches={deferredBatches}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onImportDeliveryBatch={onImportDeliveryBatch}
      />,
    );

    // 归档态禁用「新建后台任务」，且不展示取消归档完成横幅
    expect(screen.getByRole('button', { name: '新建后台任务' })).toBeDisabled();
    expect(screen.queryByText(/归档期间有/)).not.toBeInTheDocument();

    // 取消归档后恢复「新建后台任务」并展示确定性完成横幅
    rerender(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={[]}
        archived={false}
        deferredBatches={deferredBatches}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onImportDeliveryBatch={onImportDeliveryBatch}
      />,
    );

    expect(screen.getByRole('button', { name: '新建后台任务' })).toBeEnabled();
    expect(screen.getByText('归档期间有 2 个子任务已完成')).toBeInTheDocument();
    expect(screen.getByText('抓取行业研报、对比季度数据')).toBeInTheDocument();

    const importBtn = screen.getByRole('button', { name: '导入并汇总到对话' });
    await user.click(importBtn);
    expect(onImportDeliveryBatch).toHaveBeenCalledTimes(1);
    expect(onImportDeliveryBatch).toHaveBeenCalledWith('batch-arch-1');
    expect(importBtn).toBeDisabled();

    // 连点不会重复发起导入请求
    await user.click(importBtn);
    expect(onImportDeliveryBatch).toHaveBeenCalledTimes(1);

    resolveImport();
    await waitFor(() => expect(importBtn).toBeEnabled());
  });

  it('[M3] 历史分支子任务展示「来自历史分支」与「引入当前分支」，跨分支任务组标注「跨分支组」并支持就绪导入', async () => {
    const user = userEvent.setup();
    const onImportDeliveryBatch = vi.fn().mockResolvedValue({ batchId: 'batch-cross-1', accepted: true });
    const tasks: AsyncTaskSummary[] = [
      makeTask({
        taskId: 'sub-old-branch',
        title: '历史分支调研',
        status: 'completed',
        deliveryState: 'orphaned_branch',
        branchEligible: false,
        deliveryBatchId: 'batch-orphan-1',
        summary: '已完成旧分支调研。',
      }),
      makeTask({
        taskId: 'sub-cross',
        title: '跨分支汇总子任务',
        status: 'completed',
        groupId: 'grp-cross',
        deliveryState: 'cross_branch',
      }),
    ];
    const taskGroups = [
      {
        groupId: 'grp-cross',
        conversationId: 'conv-1',
        title: '多路线对比组',
        state: 'batched' as const,
        crossBranch: true,
        batchId: 'batch-cross-1',
        members: [{ taskId: 'sub-cross', runSeq: 1, status: 'completed' as const }],
        createdAt: '2026-12-04T10:00:00.000Z',
        updatedAt: '2026-12-04T10:10:00.000Z',
      },
    ];
    const deferredBatches = [
      {
        batchId: 'batch-cross-1',
        conversationId: 'conv-1',
        reason: 'cross_branch' as const,
        taskIds: ['sub-cross'],
        titles: ['跨分支汇总子任务'],
        groupId: 'grp-cross',
        createdAt: '2026-12-04T10:10:00.000Z',
      },
    ];

    render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={tasks}
        taskGroups={taskGroups}
        deferredBatches={deferredBatches}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onImportDeliveryBatch={onImportDeliveryBatch}
      />,
    );

    // 历史分支徽标与引入当前分支按钮
    expect(screen.getByText('来自历史分支')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '引入当前分支' }));
    await waitFor(() => expect(onImportDeliveryBatch).toHaveBeenCalledWith('batch-orphan-1'));

    // 跨分支任务组标注与就绪导入按钮
    const strip = screen.getByLabelText('任务组汇聚进度');
    expect(within(strip).getByText('跨分支组')).toBeInTheDocument();
    await user.click(within(strip).getByRole('button', { name: '导入并汇总' }));
    await waitFor(() => expect(onImportDeliveryBatch).toHaveBeenCalledWith('batch-cross-1'));
  });

  it('[P1-5] 直接遍历渲染三类 deferredBatches：run #1 orphaned_branch 续跑为 run #2 后仍可一键导入，且跨入口按 batchId 防连点', async () => {
    const user = userEvent.setup();
    let resolveOrphan!: () => void;
    let resolveCross!: () => void;
    const onImportDeliveryBatch = vi.fn((batchId: string) => {
      if (batchId === 'batch-orphan-r1') {
        return new Promise<void>(resolve => { resolveOrphan = resolve; });
      }
      if (batchId === 'batch-cross-1') {
        return new Promise<void>(resolve => { resolveCross = resolve; });
      }
      return Promise.resolve();
    });

    // 卡片列表里 sub-1 已经续跑到 run #2（不再显示 run #1 的 orphaned_branch 卡片按钮）
    const tasks: AsyncTaskSummary[] = [
      makeTask({
        taskId: 'sub-1',
        title: '竞品调研',
        runSeq: 2,
        status: 'running',
        deliveryState: 'none',
      }),
      makeTask({
        taskId: 'sub-cross',
        title: '跨分支汇总子任务',
        runSeq: 1,
        status: 'completed',
        groupId: 'grp-cross',
        deliveryState: 'cross_branch',
      }),
    ];
    const taskGroups = [
      {
        groupId: 'grp-cross',
        conversationId: 'conv-1',
        title: '多路线对比组',
        state: 'batched' as const,
        crossBranch: true,
        batchId: 'batch-cross-1',
        members: [{ taskId: 'sub-cross', runSeq: 1, status: 'completed' as const }],
        createdAt: '2026-12-04T10:00:00.000Z',
        updatedAt: '2026-12-04T10:10:00.000Z',
      },
    ];
    const deferredBatches = [
      {
        batchId: 'batch-arch-1',
        conversationId: 'conv-1',
        reason: 'deferred_archived' as const,
        taskIds: ['sub-arch'],
        titles: ['归档期财报整理'],
        createdAt: '2026-12-04T10:01:00.000Z',
      },
      {
        batchId: 'batch-orphan-r1',
        conversationId: 'conv-1',
        reason: 'orphaned_branch' as const,
        taskIds: ['sub-1'],
        titles: ['竞品调研（run #1）'],
        createdAt: '2026-12-04T10:02:00.000Z',
      },
      {
        batchId: 'batch-cross-1',
        conversationId: 'conv-1',
        reason: 'cross_branch' as const,
        taskIds: ['sub-cross'],
        titles: ['跨分支汇总子任务'],
        groupId: 'grp-cross',
        createdAt: '2026-12-04T10:03:00.000Z',
      },
    ];

    render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={tasks}
        taskGroups={taskGroups}
        deferredBatches={deferredBatches}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onImportDeliveryBatch={onImportDeliveryBatch}
      />,
    );

    const batchStack = screen.getByLabelText('待导入的后台任务批次');
    expect(within(batchStack).getByText('归档期间完成')).toBeInTheDocument();
    expect(within(batchStack).getByText('历史分支结果')).toBeInTheDocument();
    expect(within(batchStack).getByText('跨分支任务组')).toBeInTheDocument();
    expect(within(batchStack).getByText('竞品调研（run #1）')).toBeInTheDocument();

    // 1. 即使卡片仅剩 run #2，仍可通过独立批次区一键导入 run #1 的 orphaned_branch 批次且防连点
    const orphanBtn = within(batchStack).getByRole('button', { name: '引入当前分支' });
    await user.click(orphanBtn);
    expect(onImportDeliveryBatch).toHaveBeenCalledTimes(1);
    expect(onImportDeliveryBatch).toHaveBeenCalledWith('batch-orphan-r1');
    expect(orphanBtn).toBeDisabled();
    await user.click(orphanBtn);
    expect(onImportDeliveryBatch).toHaveBeenCalledTimes(1);
    resolveOrphan();
    await waitFor(() => expect(orphanBtn).toBeEnabled());

    // 2. 跨入口按 batchId 共享 importingBatchIds 防重：点顶部跨分支按钮后，任务组芯片按钮同步禁用且不可重复提交
    const topCrossBtn = within(batchStack).getByRole('button', { name: '导入并汇总' });
    const groupStrip = screen.getByLabelText('任务组汇聚进度');
    const groupCrossBtn = within(groupStrip).getByRole('button', { name: '导入并汇总' });

    await user.click(topCrossBtn);
    expect(onImportDeliveryBatch).toHaveBeenCalledTimes(2);
    expect(onImportDeliveryBatch).toHaveBeenLastCalledWith('batch-cross-1');
    expect(topCrossBtn).toBeDisabled();
    expect(groupCrossBtn).toBeDisabled();

    await user.click(groupCrossBtn);
    expect(onImportDeliveryBatch).toHaveBeenCalledTimes(2);
    resolveCross();
    await waitFor(() => expect(groupCrossBtn).toBeEnabled());
  });

  it('[P1-4] 详情重载同步中或失败时禁用全部旧批次导入按钮，失败态展示错误提示与重试按钮', async () => {
    const user = userEvent.setup();
    const onImportDeliveryBatch = vi.fn().mockResolvedValue(undefined);
    const onRetrySync = vi.fn().mockResolvedValue(undefined);
    const deferredBatches = [
      {
        batchId: 'batch-stale-1',
        conversationId: 'conv-1',
        reason: 'deferred_archived' as const,
        taskIds: ['sub-1'],
        titles: ['旧归档批次'],
        createdAt: '2026-12-04T10:00:00.000Z',
      },
    ];

    const { rerender } = render(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={[]}
        syncing={true}
        deferredBatches={deferredBatches}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onImportDeliveryBatch={onImportDeliveryBatch}
        onRetrySync={onRetrySync}
      />,
    );

    expect(screen.getByText(/正在同步最新会话详情/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '导入并汇总到对话' })).toBeDisabled();

    // 重载失败：保留错误提示、继续禁用旧导入按钮并展示重试按钮
    rerender(
      <AsyncTaskPanel
        conversationId="conv-1"
        tasks={[]}
        syncing={false}
        syncError="网络断开"
        deferredBatches={deferredBatches}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onImportDeliveryBatch={onImportDeliveryBatch}
        onRetrySync={onRetrySync}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('会话详情同步失败（网络断开），已暂停旧批次导入');
    const importBtn = screen.getByRole('button', { name: '导入并汇总到对话' });
    expect(importBtn).toBeDisabled();
    await user.click(importBtn);
    expect(onImportDeliveryBatch).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '重试同步' }));
    expect(onRetrySync).toHaveBeenCalledTimes(1);
  });

  it('[P1-5] 读取 store/props 传入的 importingBatchIds：切至其他会话再切回后仍在途的批次保持禁用且不重复触发导入', async () => {
    const user = userEvent.setup();
    let resolveImport!: () => void;
    const onImportDeliveryBatch = vi.fn(() => new Promise<void>(resolve => { resolveImport = resolve; }));
    const batchA = {
      batchId: 'batch-1',
      conversationId: 'conv-a',
      reason: 'deferred_archived' as const,
      taskIds: ['sub-1'],
      titles: ['会话 A 待导入任务'],
      createdAt: '2026-12-04T10:00:00.000Z',
    };

    const { rerender } = render(
      <AsyncTaskPanel
        conversationId="conv-a"
        tasks={[]}
        deferredBatches={[batchA]}
        importingBatchIds={[]}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onImportDeliveryBatch={onImportDeliveryBatch}
      />,
    );

    await user.click(screen.getByRole('button', { name: '导入并汇总到对话' }));
    expect(onImportDeliveryBatch).toHaveBeenCalledTimes(1);
    expect(onImportDeliveryBatch).toHaveBeenCalledWith('batch-1');

    // 切至会话 B（同时 store 中 importingBatchIds 含 batch-1）
    rerender(
      <AsyncTaskPanel
        conversationId="conv-b"
        tasks={[]}
        deferredBatches={[]}
        importingBatchIds={['batch-1']}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onImportDeliveryBatch={onImportDeliveryBatch}
      />,
    );

    // 切回会话 A：按钮依然保持禁用并显示导入中，点击不触发第二次请求
    rerender(
      <AsyncTaskPanel
        conversationId="conv-a"
        tasks={[]}
        deferredBatches={[batchA]}
        importingBatchIds={['batch-1']}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onImportDeliveryBatch={onImportDeliveryBatch}
      />,
    );

    const importingBtn = screen.getByRole('button', { name: '导入中…' });
    expect(importingBtn).toBeDisabled();
    await user.click(importingBtn);
    expect(onImportDeliveryBatch).toHaveBeenCalledTimes(1);

    resolveImport();
    rerender(
      <AsyncTaskPanel
        conversationId="conv-a"
        tasks={[]}
        deferredBatches={[batchA]}
        importingBatchIds={[]}
        onCreateTask={vi.fn()}
        onCancelTask={vi.fn()}
        onImportDeliveryBatch={onImportDeliveryBatch}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '导入并汇总到对话' })).toBeEnabled());
  });
});
