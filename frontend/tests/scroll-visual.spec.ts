import { expect, test } from '@playwright/test';
import { mockWorkspace } from './visual-fixtures';

test('执行流悬停滚轮可滚动外层会话；仅内容真溢出时才隔离滚动链接', async ({ page }) => {
  await mockWorkspace(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: /查看哔哩哔哩评论与点赞数/ }).first().click();
  const conv = page.locator('.conversation').first();

  // 已完成任务：步骤区未限高、内容不溢出，滚轮须冒泡到外层会话。
  const done = page.locator('.execution-process').nth(0);
  await done.locator('> summary').click();
  const doneSteps = done.locator('.execution-steps');
  await doneSteps.waitFor();
  expect(await doneSteps.evaluate(n => ({
    capped: n.classList.contains('is-capped'), overscroll: getComputedStyle(n).overscrollBehaviorY,
  }))).toEqual({ capped: false, overscroll: 'auto' });

  await conv.evaluate(n => { n.scrollTop = 0; });
  const before = await conv.evaluate(n => n.scrollTop);
  const box = await doneSteps.boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + Math.min(box!.height / 2, 40));
  await page.mouse.wheel(0, 500);
  await page.waitForTimeout(150);
  expect(await conv.evaluate(n => n.scrollTop)).toBeGreaterThan(before);

  // 运行任务：步骤区被限高（maxHeight:140px）但内容仅 120px、未溢出——同样不能带 contain，
  // 否则用户投诉的「悬停滚轮失效」会在运行态少步骤时复现。
  const runningSteps = page.locator('.execution-process').nth(1).locator('.execution-steps');
  await runningSteps.waitFor();
  expect(await runningSteps.evaluate(n => ({
    overflow: n.scrollHeight > n.clientHeight + 1,
    maxHeight: getComputedStyle(n).maxHeight,
    capped: n.classList.contains('is-capped'), overscroll: getComputedStyle(n).overscrollBehaviorY,
  }))).toEqual({ overflow: false, maxHeight: '140px', capped: false, overscroll: 'auto' });

  // 内容增高到溢出时，ResizeObserver（观察内容层）应加上 is-capped 隔离滚动链接。
  await runningSteps.evaluate(n => {
    const inner = n.firstElementChild as HTMLElement;
    const pad = document.createElement('div');
    pad.id = 'overflow-pad';
    pad.style.height = '300px';
    inner.appendChild(pad);
  });
  await expect(runningSteps).toHaveClass(/is-capped/);
  expect(await runningSteps.evaluate(n => getComputedStyle(n).overscrollBehaviorY)).toBe('contain');

  // 内容回落后须移除 is-capped：否则限高容器自身尺寸不变、看不到内容变化，contain 残留会让滚轮再次失效。
  await runningSteps.evaluate(n => n.querySelector('#overflow-pad')?.remove());
  await expect(runningSteps).not.toHaveClass(/is-capped/);
  expect(await runningSteps.evaluate(n => getComputedStyle(n).overscrollBehaviorY)).toBe('auto');
});
