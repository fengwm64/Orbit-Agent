import { StrictMode, useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { Composer, resetComposerDrafts, type ComposerRequest } from './Composer';
import { workspaceStore } from '../app/store';
import type { WorkspaceState } from '../app/types';

const state: WorkspaceState = {
  workspaceId: 'w', conversationId: 'a', serverId: 's', status: 'idle', busy: false,
  model: 'test', models: [], thinkingLevel: 'medium', sequence: 0,
  capabilities: { observations: true, modelSelection: false, messageEditing: true },
};

function Host({ conversationId, mount }: { conversationId: string; mount: number }) {
  const [edit, setEdit] = useState<ComposerRequest>();
  return <>
    <button onClick={() => setEdit({ conversationId, id: 1, taskId: 't', text: 'original' })}>Edit</button>
    <Composer key={mount} conversationId={conversationId} state={{ ...state, conversationId }}
      editRequest={edit} onEditRequestConsumed={() => setEdit(undefined)} onPromptRequestConsumed={() => {}} />
  </>;
}

beforeEach(() => resetComposerDrafts());

it.each(['', 'unsent draft'])('restores draft %j after edit submission and preserves it across switch or remount', async previous => {
  const send = vi.spyOn(workspaceStore, 'send').mockResolvedValue(undefined);
  const view = (conversationId: string, mount = 0) => <StrictMode><Host conversationId={conversationId} mount={mount} /></StrictMode>;
  const { rerender } = render(view('a'));
  const input = () => screen.getByRole('textbox');
  fireEvent.change(input(), { target: { value: previous } });
  fireEvent.click(screen.getByText('Edit'));
  expect(input()).toHaveValue('original');
  fireEvent.change(input(), { target: { value: 'updated' } });
  fireEvent.click(screen.getByRole('button', { name: '保存并重新生成' }));
  await waitFor(() => expect(screen.queryByLabelText('取消修改消息')).toBeNull());
  expect(send).toHaveBeenCalledWith('updated', 'test', 'medium', false, 't');
  expect(input()).toHaveValue(previous);
  rerender(view('b'));
  expect(input()).toHaveValue('');
  rerender(view('a'));
  expect(input()).toHaveValue(previous);
  rerender(view('a', 1));
  expect(screen.queryByLabelText('取消修改消息')).toBeNull();
  expect(input()).toHaveValue(previous);
  send.mockRestore();
});
