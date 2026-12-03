import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConversationStage } from './ConversationStage';

function stage(empty: boolean, text = '') {
  return <ConversationStage empty={empty} messages={<p>{text}</p>} onPrompt={() => {}}>
    <form className="composer"><textarea defaultValue="草稿" /></form>
  </ConversationStage>;
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('在同一次布局切换前后读取输入框位置，下一帧归位，流式更新不再测量', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  const { rerender } = render(stage(true));
  const input = screen.getByRole<HTMLTextAreaElement>('textbox');
  input.focus();
  input.setSelectionRange(1, 2);
  const form = input.form!;
  const measure = vi.spyOn(form, 'getBoundingClientRect').mockImplementation(() =>
    new DOMRect(0, form.closest('.is-empty') ? 250 : 610, 400, 80));
  rerender(stage(false, '首条消息'));
  expect(form.style.transform).toBe('translateY(-360px)');
  expect(frames).toHaveLength(1);
  frames[0](0);
  rerender(stage(false, '首条消息与新回复'));
  expect(measure).toHaveBeenCalledTimes(2);
  expect(form.style.transform).toBe('');
  expect(form.style.transition).toBe('');
  expect(screen.getByRole('textbox')).toBe(input);
  expect(input).toHaveFocus();
  expect([input.selectionStart, input.selectionEnd]).toEqual([1, 2]);
});

it('减少动态效果时跳过测量和动画帧', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const frame = vi.spyOn(window, 'requestAnimationFrame');
  const { rerender } = render(stage(true));
  const form = screen.getByRole<HTMLTextAreaElement>('textbox').form!;
  const measure = vi.spyOn(form, 'getBoundingClientRect');
  rerender(stage(false));
  expect(measure).not.toHaveBeenCalled();
  expect(frame).not.toHaveBeenCalled();
  expect(form.style.transform).toBe('');
});
