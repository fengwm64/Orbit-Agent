import { expect, test } from '@playwright/test';
import { mockWorkspace } from './visual-fixtures';

test('桌面面板切换用 260ms，拖动时面板宽度跟随指针', async ({ page }) => {
  const errors = await mockWorkspace(page);
  await page.goto('/');
  const panel = page.locator('#history');
  const handle = page.getByRole('separator', { name: '调整会话栏宽度' });
  await expect(panel).toHaveCSS('transition-property', 'flex-grow');
  await expect(panel).toHaveCSS('transition-duration', '0.26s');
  await panel.evaluate(el => Promise.allSettled(el.getAnimations().map(a => a.finished)));
  const start = (await handle.boundingBox())!;
  const x = start.x + start.width / 2;
  await page.mouse.move(x, 400);
  await page.mouse.down();
  await page.mouse.move(x + 40, 400);
  await expect(handle).toHaveAttribute('data-separator', 'active');
  await expect(panel).toHaveCSS('transition-duration', '0s');
  expect((await handle.boundingBox())!.x - start.x).toBeCloseTo(40, 0);
  await page.mouse.up();
  await expect(panel).toHaveCSS('transition-duration', '0.26s');
  expect(errors).toEqual([]);
});

for (const width of [1440, 390]) {
  for (const reduced of [false, true]) {
    test(`首条消息保留输入焦点与真实起止位置 · ${width}px · 减少动态效果 ${reduced}`, async ({ page }) => {
      const errors = await mockWorkspace(page);
      await page.setViewportSize({ width, height: 850 });
      await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference', colorScheme: width === 390 ? 'dark' : 'light' });
      await page.route('**/api/conversations/*/browser/viewport', route => route.fulfill({ json: {} }));
      await page.goto('/');
      if (width < 1200) await page.getByRole('button', { name: '会话历史', exact: true }).click();
      await page.getByText('规划周末出行', { exact: true }).click();
      await expect(page.getByRole('heading', { name: '今天想完成什么？' })).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      const input = page.getByRole('textbox', { name: '向 Orbit 发送任务' });
      await input.fill('保留草稿');
      const result = await input.evaluate(async (input: HTMLTextAreaElement) => {
        const form = input.form!;
        const stage = form.closest('.conversation-stage')!;
        await Promise.allSettled(stage.closest('main')!.getAnimations({ subtree: true }).map(animation => animation.finished));
        const top = () => form.getBoundingClientRect().top;
        const centered = top();
        window.dispatchEvent(new CustomEvent('visual-workspace-event', { detail: {
          event: 'user_message', conversationId: 'b', sequence: 1, cursor: 1, taskId: 'first', text: '首条消息',
          timestamp: '2026-12-01T12:00:00Z', summary: { id: 'b', title: '规划周末出行', updatedAt: '2026-12-01T12:00:00Z' },
        } }));
        let first: number | undefined, midway: number | undefined;
        do {
          await new Promise(requestAnimationFrame);
          const slide = form.getAnimations().find(animation => animation instanceof CSSTransition && animation.transitionProperty === 'transform');
          if (slide) {
            slide.pause();
            slide.currentTime = 0;
            first = top();
            slide.currentTime = Number(slide.effect!.getComputedTiming().duration) / 2;
            midway = top();
            slide.finish();
            break;
          }
        } while (stage.classList.contains('is-empty') || form.style.transform);
        return { centered, first, midway, bottom: top(), focused: document.activeElement === input };
      });
      expect(result.focused).toBe(true);
      expect(result.bottom - result.centered).toBeGreaterThan(100);
      if (reduced) expect(result.first).toBeUndefined();
      else {
        expect(result.first).toBeCloseTo(result.centered, 0);
        expect(result.midway!).toBeGreaterThan(result.centered);
        expect(result.midway!).toBeLessThan(result.bottom);
      }
      await expect(input).toHaveValue('保留草稿');
      expect(errors).toEqual([]);
    });
  }
}
