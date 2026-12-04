import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AsyncTaskSideChat, type AsyncTaskSideChatProps } from './AsyncTaskSideChat';
import type { AsyncTaskCommand, AsyncTaskDetailState, AsyncTaskSummary, PendingSideEffect } from '../app/types';

const makeTask = (overrides: Partial<AsyncTaskSummary> = {}): AsyncTaskSummary => ({
  taskId: 'sub-1',
  conversationId: 'conv-1',
  title: '竞品定价调研',
  instruction: '调研主要竞品定价并输出对比报告',
  runSeq: 1,
  status: 'running',
  capabilities: ['web', 'browser'],
  createdAt: '2026-12-04T10:00:00.000Z',
  updatedAt: '2026-12-04T10:01:00.000Z',
  artifacts: [],
  ...overrides,
});

const makeCommand = (overrides: Partial<AsyncTaskCommand> = {}): AsyncTaskCommand => ({
  msgId: 'msg-1',
  taskId: 'sub-1',
  runSeq: 1,
  seq: 1,
  type: 'steer',
  source: 'user',
  text: '增加企业版年付折扣对比',
  state: 'queued_in_sdk',
  createdAt: '2026-12-04T10:00:30.000Z',
  updatedAt: '2026-12-04T10:00:31.000Z',
  ...overrides,
});

function baseProps(overrides: Partial<AsyncTaskSideChatProps> = {}): AsyncTaskSideChatProps {
  return {
    conversationId: 'conv-1',
    task: makeTask(),
    detail: {
      taskId: 'sub-1',
      conversationId: 'conv-1',
      events: [],
      commands: [],
      latestSequence: 0,
      loaded: true,
    },
    onClose: vi.fn(),
    onLoadDetail: vi.fn().mockResolvedValue(undefined),
    onMarkRead: vi.fn().mockResolvedValue(undefined),
    onCancelTask: vi.fn().mockResolvedValue({ task: makeTask({ cancelRequested: true }), outcome: 'cancel_requested' }),
    onSendCommand: vi.fn().mockResolvedValue({
      accepted: true,
      command: makeCommand({ state: 'accepted' }),
      task: makeTask(),
    }),
    onAnswerQuestion: vi.fn().mockResolvedValue({
      accepted: true,
      command: makeCommand({ type: 'ask_human_reply', state: 'applied' }),
      task: makeTask({ status: 'running', waitingQuestion: undefined }),
    }),
    onResumeTask: vi.fn().mockResolvedValue(makeTask({ status: 'queued', runSeq: 2 })),
    onResolveSideEffect: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('AsyncTaskSideChat', () => {
  it('显示中断恢复及核验操作，批准重试使用副作用的来源代次', async () => {
    const effect: PendingSideEffect = {
      effectId: 'effect-1', taskId: 'sub-1', runSeq: 1, toolCallId: 'call-1', toolName: 'computer_bash',
      argsSummary: '参数值已隐藏', domain: 'computer', status: 'unverified', detectedAt: '2026-12-04T10:01:00.000Z',
    };
    const task = makeTask({ status: 'interrupted', runSeq: 2, interruptedReason: '服务重启使子任务中断。',
      pendingSideEffects: [effect] });
    const props = baseProps({ task });
    const { rerender } = render(<AsyncTaskSideChat {...props} />);
    const user = userEvent.setup();
    expect(screen.getByText(/服务重启使子任务中断/)).toBeInTheDocument();
    const review = screen.getByRole('region', { name: '外部操作核验' });
    expect(within(review).getByText(effect.argsSummary)).toBeInTheDocument();
    await user.click(within(review).getByRole('button', { name: '批准重试一次' }));
    expect(props.onResolveSideEffect).toHaveBeenCalledWith('sub-1', 'effect-1', { resolution: 'approve_once', runSeq: 1 });

    rerender(<AsyncTaskSideChat {...props} archived />);
    expect(within(review).getByText('取消归档后可提交核验结果。')).toBeInTheDocument();
    expect(within(review).queryByRole('button', { name: '批准重试一次' })).toBeNull();
    rerender(<AsyncTaskSideChat {...props} task={{ ...task, pendingSideEffects: [{ ...effect, status: 'consumed' }] }} />);
    expect(within(review).getByText('单次批准已使用')).toBeInTheDocument();
  });

  it('展示分代次执行事件流、命令作者与精确送达回执（已排入 / 已纳入上下文 / 未应用），并在打开未读非阻塞任务时自动标已读', async () => {
    const detail: AsyncTaskDetailState = {
      taskId: 'sub-1',
      conversationId: 'conv-1',
      latestSequence: 4,
      loaded: true,
      events: [
        { sequence: 1, timestamp: '2026-12-04T10:00:01.000Z', event: 'task_started', taskId: 'sub-1', runSeq: 1 },
        { sequence: 2, timestamp: '2026-12-04T10:00:05.000Z', event: 'tool_execution_start', taskId: 'sub-1', runSeq: 1, toolCallId: 'tc-1', tool: 'web_search', args: { query: '竞品定价' } },
        { sequence: 3, timestamp: '2026-12-04T10:00:08.000Z', event: 'tool_execution_end', taskId: 'sub-1', runSeq: 1, toolCallId: 'tc-1', tool: 'web_search', result: { count: 5 }, durationMs: 800 },
        { sequence: 4, timestamp: '2026-12-04T10:00:12.000Z', event: 'assistant_message', taskId: 'sub-1', runSeq: 1, messageId: 'm1', thinking: '先整理三家主流定价', text: '已收集首批三家竞品定价。' },
      ],
      commands: [
        makeCommand({ msgId: 'c1', seq: 1, source: 'user', type: 'steer', state: 'queued_in_sdk', text: '补充海外区价格' }),
        makeCommand({ msgId: 'c2', seq: 2, source: 'main_agent', type: 'follow_up', state: 'applied', text: '完成后附带 CSV 工件' }),
        makeCommand({ msgId: 'c3', seq: 3, source: 'user', type: 'steer', state: 'unapplied', unappliedReason: '子任务已完成收尾', text: '顺便看下免费版限制' }),
      ],
    };
    const props = baseProps({
      task: makeTask({ unread: true, status: 'running' }),
      detail,
    });

    render(<AsyncTaskSideChat {...props} />);

    expect(props.onLoadDetail).toHaveBeenCalledWith('sub-1');
    await waitFor(() => expect(props.onMarkRead).toHaveBeenCalledWith('sub-1', 1, undefined));

    expect(screen.getByText('调研主要竞品定价并输出对比报告')).toBeInTheDocument();
    expect(screen.getByText('搜索网页')).toBeInTheDocument();
    expect(screen.getByText('5 条结果')).toBeInTheDocument();
    expect(screen.getByText('已收集首批三家竞品定价。')).toBeInTheDocument();

    expect(screen.getAllByText('你').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('主代理')).toBeInTheDocument();
    expect(screen.getByText('已排入')).toBeInTheDocument();
    expect(screen.getByText('已纳入上下文')).toBeInTheDocument();
    expect(screen.getByText('未应用')).toBeInTheDocument();
    expect(screen.getByText(/子任务已完成收尾/)).toBeInTheDocument();
  });

  it('运行中支持切换 steer / follow_up 发送补充指令', async () => {
    const user = userEvent.setup();
    const props = baseProps({ task: makeTask({ status: 'running' }) });
    render(<AsyncTaskSideChat {...props} />);

    const input = screen.getByLabelText('向子任务发送补充指令');
    await user.type(input, '优先核对官网最新公告');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(props.onSendCommand).toHaveBeenCalledWith('sub-1', {
      type: 'steer',
      text: '优先核对官网最新公告',
      runSeq: 1,
    }));
    expect(input).toHaveValue('');

    // 切换到 follow_up
    await user.click(screen.getByRole('button', { name: 'follow_up · 顺延补充' }));
    await user.type(input, '再整理成 Markdown 表格');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(props.onSendCommand).toHaveBeenCalledWith('sub-1', {
      type: 'follow_up',
      text: '再整理成 Markdown 表格',
      runSeq: 1,
    }));
  });

  it('发送指令命中 409 task_already_finished 时保留原文本并可一键切换为「基于当前上下文续跑」', async () => {
    const user = userEvent.setup();
    const finished = makeTask({ status: 'completed', runSeq: 1 });
    const onSendCommand = vi.fn().mockResolvedValue({
      accepted: false,
      reason: 'task_already_finished',
      message: '任务已结束，当前补充指令未送达。',
      task: finished,
    });
    const onResumeTask = vi.fn().mockResolvedValue(makeTask({ status: 'queued', runSeq: 2 }));
    const props = baseProps({
      task: makeTask({ status: 'running', runSeq: 1 }),
      onSendCommand,
      onResumeTask,
    });

    render(<AsyncTaskSideChat {...props} />);

    const input = screen.getByLabelText('向子任务发送补充指令');
    await user.type(input, '把价格换算成人民币并重算折扣');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('任务已结束，当前补充指令未送达。'));
    const resumeInput = screen.getByLabelText('输入续跑指令');
    expect(resumeInput).toHaveValue('把价格换算成人民币并重算折扣');
    expect(screen.getByText('显式续跑（新建 run #2）')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '基于当前上下文续跑' }));
    await waitFor(() => expect(onResumeTask).toHaveBeenCalledWith('sub-1', {
      instruction: '把价格换算成人民币并重算折扣',
      runSeq: 1,
    }));
    expect(resumeInput).toHaveValue('');
  });

  it('waiting_human 时置顶独立问答卡片（支持选项与自定义回答，不自动消未读），并优雅提示 409 question_settled', async () => {
    const user = userEvent.setup();
    const onAnswerQuestion = vi.fn()
      .mockResolvedValueOnce({
        accepted: false,
        reason: 'question_settled',
        message: '该提问已由其他窗口处理。',
        task: makeTask({ status: 'running' }),
      })
      .mockResolvedValueOnce({
        accepted: true,
        command: makeCommand({ type: 'ask_human_reply', state: 'applied' }),
        task: makeTask({ status: 'running' }),
      });

    const props = baseProps({
      task: makeTask({
        status: 'waiting_human',
        unread: true,
        waitingQuestion: {
          questionId: 'q-1',
          toolCallId: 'tc-ask',
          text: '需要包含企业定制版报价吗？',
          options: ['需要包含', '仅公开套餐'],
          askedAt: '2026-12-04T10:02:00.000Z',
        },
      }),
      onAnswerQuestion,
    });

    render(<AsyncTaskSideChat {...props} />);

    // waiting_human 阻塞待答时不自动 markRead
    expect(props.onMarkRead).not.toHaveBeenCalled();

    const card = screen.getByRole('region', { name: '子任务独立提问' });
    expect(within(card).getByText('需要包含企业定制版报价吗？')).toBeInTheDocument();

    // 点击快捷选项触发 409 question_settled，显示友好状态提示
    await user.click(within(card).getByRole('button', { name: '仅公开套餐' }));
    await waitFor(() => expect(onAnswerQuestion).toHaveBeenCalledWith('sub-1', 'q-1', '仅公开套餐'));
    expect(within(card).getByRole('status')).toHaveTextContent('该提问已由其他窗口处理。');

    // 通过独立输入框提交自定义回答
    const answerBox = within(card).getByLabelText('回答子任务提问');
    await user.type(answerBox, '仅对比公开套餐并标注年付优惠');
    await user.click(within(card).getByRole('button', { name: '提交回答' }));
    await waitFor(() => expect(onAnswerQuestion).toHaveBeenCalledWith('sub-1', 'q-1', '仅对比公开套餐并标注年付优惠'));
  });

  it('终态任务底部切换为显式续跑（新建 run #N+1）并调用 onResumeTask', async () => {
    const user = userEvent.setup();
    const onResumeTask = vi.fn().mockResolvedValue(makeTask({ status: 'queued', runSeq: 3 }));
    const props = baseProps({
      task: makeTask({ status: 'completed', runSeq: 2, summary: '已完成全部调研。' }),
      onResumeTask,
    });

    render(<AsyncTaskSideChat {...props} />);

    expect(screen.getByText('显式续跑（新建 run #3）')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'steer · 实时纠偏' })).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('输入续跑指令'), '补充对比历史价格变动');
    await user.click(screen.getByRole('button', { name: '续跑任务' }));

    await waitFor(() => expect(onResumeTask).toHaveBeenCalledWith('sub-1', {
      instruction: '补充对比历史价格变动',
      runSeq: 2,
    }));
  });

  it('[P1-3 & P1-5 & P2-1] 渲染历史代次 task_completed 摘要、取消态按 runSeq 隔离并在续跑 run #2 恢复可取消、已读透传 unreadToken', async () => {
    const user = userEvent.setup();
    const onCancelTask = vi.fn().mockResolvedValue({
      outcome: 'cancel_requested',
      task: makeTask({ taskId: 'sub-1', runSeq: 1, status: 'running', cancelRequested: true }),
    });
    const onMarkRead = vi.fn().mockResolvedValue(undefined);
    const props = baseProps({
      task: makeTask({ taskId: 'sub-1', runSeq: 1, status: 'running', title: '调研竞品' }),
      onCancelTask,
      onMarkRead,
    });

    const { rerender } = render(<AsyncTaskSideChat {...props} />);
    const cancelBtn1 = screen.getByRole('button', { name: '取消任务 调研竞品' });
    await user.click(cancelBtn1);
    await waitFor(() => expect(screen.getByText('正在取消')).toBeInTheDocument());
    expect(cancelBtn1).toBeDisabled();

    // run #1 终结且带 unreadToken，随后续跑 run #2（保持侧聊打开）
    rerender(
      <AsyncTaskSideChat
        {...props}
        task={makeTask({
          taskId: 'sub-1',
          runSeq: 1,
          status: 'completed',
          unread: true,
          unreadToken: 'terminal:2026-12-04T10:05:00.000Z',
          title: '调研竞品',
        })}
        detail={{
          taskId: 'sub-1',
          conversationId: 'conv-1',
          latestSequence: 2,
          loaded: true,
          commands: [],
          events: [
            { sequence: 1, timestamp: '2026-12-04T10:01:00.000Z', event: 'assistant_message', taskId: 'sub-1', runSeq: 1, text: '初版结果', thinking: '先核对公开价格' },
            { sequence: 2, timestamp: '2026-12-04T10:05:00.000Z', event: 'task_completed', taskId: 'sub-1', runSeq: 1, summary: 'run #1 独立完成结论' },
          ],
        }}
      />,
    );
    await waitFor(() => expect(onMarkRead).toHaveBeenCalledWith('sub-1', 1, 'terminal:2026-12-04T10:05:00.000Z'));

    // 续跑进入 run #2：取消按钮必须重新可用，且 run #1 的完成摘要依然保留
    rerender(
      <AsyncTaskSideChat
        {...props}
        task={makeTask({ taskId: 'sub-1', runSeq: 2, status: 'running', cancelRequested: false, title: '调研竞品' })}
        detail={{
          taskId: 'sub-1',
          conversationId: 'conv-1',
          latestSequence: 3,
          loaded: true,
          commands: [],
          events: [
            { sequence: 1, timestamp: '2026-12-04T10:01:00.000Z', event: 'assistant_message', taskId: 'sub-1', runSeq: 1, text: '初版结果', thinking: '先核对公开价格' },
            { sequence: 2, timestamp: '2026-12-04T10:05:00.000Z', event: 'task_completed', taskId: 'sub-1', runSeq: 1, summary: 'run #1 独立完成结论' },
            { sequence: 3, timestamp: '2026-12-04T10:06:00.000Z', event: 'task_started', taskId: 'sub-1', runSeq: 2, instruction: '补充历史价格' },
          ],
        }}
      />,
    );

    const cancelBtn2 = screen.getByRole('button', { name: '取消任务 调研竞品' });
    expect(cancelBtn2).toBeEnabled();
    expect(screen.queryByText('正在取消')).not.toBeInTheDocument();
    expect(screen.getByText('run #1 独立完成结论')).toBeInTheDocument();
  });

  it('[P1-1 & P1-5] run #1 迟到命令收到 409 run_seq_mismatch 时不把运行中的 run #2 切成续跑模式，且旧代次取消报错不污染 run #2', async () => {
    const user = userEvent.setup();
    let rejectCancel!: (error: Error) => void;
    const onCancelTask = vi.fn(() => new Promise<{ task: AsyncTaskSummary; outcome: 'cancelled' }>((_, reject) => {
      rejectCancel = reject;
    }));
    const onSendCommand = vi.fn().mockResolvedValue({
      accepted: false,
      reason: 'run_seq_mismatch',
      message: '任务已进入 run #2，旧代次指令未送达。',
      task: makeTask({ taskId: 'sub-1', runSeq: 2, status: 'running' }),
    });
    const props = baseProps({
      task: makeTask({ taskId: 'sub-1', runSeq: 1, status: 'running', title: '调研竞品' }),
      onSendCommand,
      onCancelTask,
    });

    const { rerender } = render(<AsyncTaskSideChat {...props} />);

    // 1) 在 run #1 发起取消（在途），切到 run #2 后旧请求报错不应污染 run #2
    await user.click(screen.getByRole('button', { name: '取消任务 调研竞品' }));
    expect(onCancelTask).toHaveBeenCalledWith('sub-1', 1);

    // 2) run #1 发出命令，收到 409 run_seq_mismatch 返回运行中的 run #2
    const input = screen.getByLabelText('向子任务发送补充指令');
    await user.type(input, '旧代次补充');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('任务已进入 run #2'));

    // 必须保持实时发送模式，绝不切为「显式续跑（新建 run #3）」
    expect(screen.getByLabelText('向子任务发送补充指令')).toBeInTheDocument();
    expect(screen.queryByText(/显式续跑/)).not.toBeInTheDocument();

    // 切至 run #2 后让旧 run #1 的取消请求失败，头部不应出现旧报错
    rerender(
      <AsyncTaskSideChat
        {...props}
        task={makeTask({ taskId: 'sub-1', runSeq: 2, status: 'running', title: '调研竞品' })}
      />,
    );
    rejectCancel(new Error('旧代次网络错误'));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(screen.queryByText('旧代次网络错误')).not.toBeInTheDocument();
  });

  it('[P1-1] run #1 指令在途、界面已切至运行中 run #2 后才收到 run #1 的 task_already_finished，不闪切续跑且展示未送达提示', async () => {
    const user = userEvent.setup();
    let resolveCommand!: (result: { accepted: false; reason: 'task_already_finished'; message: string; task: AsyncTaskSummary }) => void;
    const onSendCommand = vi.fn(() => new Promise<{ accepted: false; reason: 'task_already_finished'; message: string; task: AsyncTaskSummary }>(resolve => {
      resolveCommand = resolve;
    }));
    const props = baseProps({
      task: makeTask({ taskId: 'sub-1', runSeq: 1, status: 'running', title: '调研竞品' }),
      onSendCommand,
    });

    const { rerender } = render(<AsyncTaskSideChat {...props} />);
    await user.type(screen.getByLabelText('向子任务发送补充指令'), '给 run #1 的旧指令');
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(onSendCommand).toHaveBeenCalledWith('sub-1', { type: 'steer', text: '给 run #1 的旧指令', runSeq: 1 });

    // 旧请求尚未返回前，界面已通过 SSE 切到运行中的 run #2
    rerender(
      <AsyncTaskSideChat
        {...props}
        task={makeTask({ taskId: 'sub-1', runSeq: 2, status: 'running', title: '调研竞品' })}
      />,
    );

    // 迟到的 run #1 终态 409 返回（使用后端真实 message：'子任务已停止接收命令。'）
    resolveCommand({
      accepted: false,
      reason: 'task_already_finished',
      message: '子任务已停止接收命令。',
      task: makeTask({ taskId: 'sub-1', runSeq: 1, status: 'completed' }),
    });

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('任务已进入新代次，run #1 的补充指令未送达。'));
    expect(screen.getByLabelText('向子任务发送补充指令')).toBeInTheDocument();
    expect(screen.queryByText(/显式续跑/)).not.toBeInTheDocument();
  });

  it('[M3] 侧聊顶部展示 waiting_resource 独占资源与 fenced 安全复位确认交互，且 Escape 先关确认框不误关侧聊', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onResetResourceFence = vi.fn().mockResolvedValue(undefined);
    const props = baseProps({
      task: makeTask({
        status: 'waiting_resource',
        capabilities: ['phone'],
        waitingResource: {
          resources: ['phone'],
          reason: '手机独占资源隔离封锁中，等待确认复位',
          fenced: true,
          fencedUntil: '2026-12-04T19:30:00.000Z',
          queuedAt: '2026-12-04T19:00:00.000Z',
        },
      }),
      onClose,
      onResetResourceFence,
    });

    render(<AsyncTaskSideChat {...props} />);

    const card = screen.getByRole('region', { name: '等待独占资源' });
    expect(within(card).getByText('资源隔离封锁中')).toBeInTheDocument();
    expect(within(card).getByText('手机')).toBeInTheDocument();
    expect(within(card).getByText('手机独占资源隔离封锁中，等待确认复位')).toBeInTheDocument();
    expect(within(card).getByText(/封锁截止：/)).toBeInTheDocument();

    // 打开复位确认对话框后按 Escape 只关闭确认框，不关闭侧聊
    await user.click(within(card).getByRole('button', { name: '安全复位资源' }));
    expect(screen.getByRole('dialog', { name: '安全复位手机资源？' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(onResetResourceFence).not.toHaveBeenCalled();

    // 再次点击并确认复位
    await user.click(within(card).getByRole('button', { name: '安全复位资源' }));
    const confirmDialog = screen.getByRole('dialog', { name: '安全复位手机资源？' });
    await user.click(within(confirmDialog).getByRole('button', { name: '确认复位' }));
    await waitFor(() => expect(onResetResourceFence).toHaveBeenCalledWith('phone'));
  });

  it('[M3] 侧聊在 waiting_human 与 waiting_takeover 状态下展示清晰的超时截止时间提示', () => {
    const { rerender } = render(
      <AsyncTaskSideChat
        {...baseProps({
          task: makeTask({
            status: 'waiting_human',
            waitDeadlineAt: '2026-12-04T20:00:00.000Z',
            waitingQuestion: {
              questionId: 'q-deadline',
              toolCallId: 'tc-1',
              text: '是否继续执行？',
              askedAt: '2026-12-04T19:30:00.000Z',
            },
          }),
        })}
      />,
    );

    const questionCard = screen.getByRole('region', { name: '子任务独立提问' });
    expect(within(questionCard).getByText(/超时截止：/)).toBeInTheDocument();

    rerender(
      <AsyncTaskSideChat
        {...baseProps({
          task: makeTask({
            status: 'waiting_takeover',
            progress: '请手动完成验证码校验',
            waitDeadlineAt: '2026-12-04T20:15:00.000Z',
          }),
        })}
      />,
    );

    const takeoverCard = screen.getByRole('region', { name: '等待接管' });
    expect(within(takeoverCard).getByText('请手动完成验证码校验')).toBeInTheDocument();
    expect(within(takeoverCard).getByText(/超时截止：/)).toBeInTheDocument();
  });

  it('[P2-1] 会话归档后侧聊禁用续跑与补充指令提交、拦截 Enter 快捷键并展示清晰提示，无法触发 onResumeTask / onSendCommand', async () => {
    const user = userEvent.setup();
    const onResumeTask = vi.fn().mockResolvedValue(makeTask({ status: 'queued', runSeq: 2 }));
    const onSendCommand = vi.fn();

    // 1. 终态任务（续跑模式）在归档会话中：提示明确、输入框与按钮禁用、无法触发 onResumeTask
    const { rerender } = render(
      <AsyncTaskSideChat
        {...baseProps({
          archived: true,
          task: makeTask({ status: 'completed', runSeq: 1, summary: '已完成' }),
          onResumeTask,
          onSendCommand,
        })}
      />,
    );

    expect(screen.getByText('当前会话已归档，取消归档后可续跑或发送指令')).toBeInTheDocument();
    const resumeInput = screen.getByLabelText('输入续跑指令');
    const resumeBtn = screen.getByRole('button', { name: '续跑任务' });
    expect(resumeInput).toBeDisabled();
    expect(resumeBtn).toBeDisabled();

    // 即使直接派发键盘 Enter 或尝试提交表单也不得触发 onResumeTask
    await user.click(resumeBtn);
    resumeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    resumeInput.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(onResumeTask).not.toHaveBeenCalled();

    // 2. 运行中任务（补充指令模式）在归档会话中：同样禁用输入与按钮并拦截提交
    rerender(
      <AsyncTaskSideChat
        {...baseProps({
          archived: true,
          task: makeTask({ status: 'running', runSeq: 1 }),
          onResumeTask,
          onSendCommand,
        })}
      />,
    );

    const cmdInput = screen.getByLabelText('向子任务发送补充指令');
    const sendBtn = screen.getByRole('button', { name: '发送' });
    expect(cmdInput).toBeDisabled();
    expect(sendBtn).toBeDisabled();
    expect(screen.getByRole('button', { name: 'steer · 实时纠偏' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'follow_up · 顺延补充' })).toBeDisabled();

    cmdInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    cmdInput.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(onSendCommand).not.toHaveBeenCalled();
  });

  it('[P2-1] 会话归档后同时禁用 waiting_human 独立问答卡片（选项、输入框、Enter、提交按钮）并拦截 onAnswerQuestion', async () => {
    const user = userEvent.setup();
    const onAnswerQuestion = vi.fn();
    const waitingTask = makeTask({
      status: 'waiting_human',
      runSeq: 1,
      waitingQuestion: {
        questionId: 'q-arch-1',
        toolCallId: 'tc-arch-1',
        text: '是否继续导出完整报告？',
        options: ['继续导出', '仅摘要'],
        askedAt: '2026-12-04T10:10:00.000Z',
      },
    });

    // 先在未归档状态下输入草稿，再切换为归档态，确保即使已有非空输入也无法提交
    const { rerender } = render(
      <AsyncTaskSideChat
        {...baseProps({
          archived: false,
          task: waitingTask,
          onAnswerQuestion,
        })}
      />,
    );

    const cardBefore = screen.getByRole('region', { name: '子任务独立提问' });
    await user.type(within(cardBefore).getByLabelText('回答子任务提问'), '请导出完整版');

    rerender(
      <AsyncTaskSideChat
        {...baseProps({
          archived: true,
          task: waitingTask,
          onAnswerQuestion,
        })}
      />,
    );

    const card = screen.getByRole('region', { name: '子任务独立提问' });
    expect(within(card).getByText('当前会话已归档，取消归档后可回答此提问')).toBeInTheDocument();

    const opt1 = within(card).getByRole('button', { name: '继续导出' });
    const opt2 = within(card).getByRole('button', { name: '仅摘要' });
    const answerInput = within(card).getByLabelText('回答子任务提问');
    const submitBtn = within(card).getByRole('button', { name: '提交回答' });

    expect(opt1).toBeDisabled();
    expect(opt2).toBeDisabled();
    expect(answerInput).toBeDisabled();
    expect(submitBtn).toBeDisabled();

    await user.click(opt1);
    await user.click(submitBtn);
    answerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    answerInput.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(onAnswerQuestion).not.toHaveBeenCalled();
  });
});
