import { expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppRail } from './AppRail';

it('cycles the rail theme button through system, light and dark', async () => {
  const user = userEvent.setup();
  render(<AppRail active="home" onNavigate={() => {}} />);
  for (const [label, preference] of [['跟随系统', 'light'], ['浅色', 'dark'], ['深色', 'system']]) {
    await user.click(screen.getByRole('button', { name: new RegExp('主题：' + label) }));
    expect(localStorage.getItem('orbit.theme-v1')).toBe(preference);
  }
});
