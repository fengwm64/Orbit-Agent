import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { WorkspaceLayout, type RightPanelRequest } from './WorkspaceLayout';

// jsdom has no layout. Supply geometry to exercise the real panel group's sizing API.
function mockGeometry() {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.id === 'history') return 248;
    if (this.id === 'conversation') return 1152;
    if (this.classList.contains('workspace-group')) return 1400;
    return 0;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
    return this.id === 'history' ? 0 : this.id === 'conversation' ? 248 : 1400;
  });
}

function workspace(id: string, rightEnabled: boolean, request?: RightPanelRequest) {
  return <WorkspaceLayout conversationId={id} rightEnabled={rightEnabled} rightRequest={request}
    sidebar={() => null} device={() => null} center={controls =>
      <button onClick={controls.onToggleLeft}>{controls.leftCollapsed ? 'Expand history' : 'Collapse history'}</button>} />;
}

afterEach(() => vi.restoreAllMocks());

it('keeps the center mounted when the first environment becomes available', () => {
  mockGeometry();
  const view = (enabled: boolean) => <WorkspaceLayout rightEnabled={enabled} sidebar={() => null}
    device={() => <p>Device</p>} center={() => <textarea aria-label="Draft" />} />;
  const { rerender } = render(view(false));
  const input = screen.getByRole('textbox');
  input.focus();
  expect(screen.queryByText('Device')).toBeNull();
  rerender(view(true));
  expect(screen.getByRole('textbox')).toBe(input);
  expect(input).toHaveFocus();
  rerender(view(false));
  expect(screen.queryByText('Device')).toBeNull();
  expect(input).toHaveFocus();
});

it.each([[true, true], [true, false], [false, true], [false, false]])(
  'restores history on switch (manual expansion %s, next conversation has environment %s)', (manual, nextHasEnvironment) => {
  mockGeometry();
  const { rerender } = render(workspace('a', true));
  expect(screen.getByText('Collapse history')).toBeInTheDocument();
  rerender(workspace('a', true, { id: 1, open: true, preferredWidth: '65%' }));
  expect(screen.getByText('Expand history')).toBeInTheDocument();
  if (manual) {
    fireEvent.click(screen.getByText('Expand history'));
    expect(screen.getByText('Collapse history')).toBeInTheDocument();
  }
  rerender(workspace('b', nextHasEnvironment));
  expect(screen.getByText('Collapse history')).toBeInTheDocument();
  rerender(workspace('c', false));
  expect(screen.getByText('Collapse history')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Collapse history'));
  rerender(workspace('a', true));
  expect(screen.getByText('Expand history')).toBeInTheDocument();
});
