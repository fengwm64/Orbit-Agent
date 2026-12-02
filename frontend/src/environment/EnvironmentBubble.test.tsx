import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { EnvironmentBubble } from './EnvironmentBubble';
import type { EnvironmentSessionSummary } from '../chat/projection';

describe('EnvironmentBubble', () => {
  const browserSummary: EnvironmentSessionSummary = {
    environment: 'browser',
    status: 'done',
    toolCalls: 3,
    url: 'https://www.baidu.com/s?wd=orbit',
    title: '百度一下，你就知道',
    latestObservation: {
      id: 'obs-b1',
      observationId: 'obs-b1',
      capturedAt: '2026-12-02T10:00:00Z',
      kind: 'browser',
      url: 'https://www.baidu.com/s?wd=orbit',
      title: '百度一下，你就知道',
    },
  };

  it('渲染浏览器卡片状态、缩略图并响应点击打开预览', () => {
    const onOpen = vi.fn();
    render(
      <EnvironmentBubble
        conversationId="conv-1"
        summary={browserSummary}
        isControlling={false}
        isPreviewing={false}
        onOpen={onOpen}
      />,
    );

    expect(screen.getByText('浏览器')).toBeInTheDocument();
    expect(screen.getByText('已完成 · 百度一下，你就知道')).toBeInTheDocument();
    const img = screen.getByRole('img', { name: '浏览器最新画面' });
    expect(img).toHaveAttribute('src', '/api/conversations/conv-1/observations/obs-b1/image');

    fireEvent.click(screen.getByRole('button', { name: '打开预览' }));
    expect(onOpen).toHaveBeenCalledWith('browser');
  });

  it('接管控制且正在预览时展示控制文案与正在预览态', () => {
    render(
      <EnvironmentBubble
        conversationId="conv-1"
        summary={{ ...browserSummary, status: 'working' }}
        isControlling
        isPreviewing
        onOpen={vi.fn()}
      />,
    );

    expect(screen.getByText('你正在控制 · baidu.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '正在预览' })).toBeInTheDocument();
  });

  it('渲染手机会话卡片并回调 phone 环境', () => {
    const onOpen = vi.fn();
    render(
      <EnvironmentBubble
        conversationId="conv-2"
        summary={{
          environment: 'phone',
          status: 'working',
          toolCalls: 2,
          latestObservation: {
            id: 'obs-p1',
            observationId: 'obs-p1',
            capturedAt: '2026-12-02T10:00:00Z',
            kind: 'phone',
          },
        }}
        isControlling={false}
        isPreviewing={false}
        onOpen={onOpen}
      />,
    );

    expect(screen.getByText('手机')).toBeInTheDocument();
    expect(screen.getByText('正在操作手机')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '打开预览' }));
    expect(onOpen).toHaveBeenCalledWith('phone');
  });
});
