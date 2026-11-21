import { expect, test } from '@playwright/test';
import { mockWorkspace, noOverflow } from './visual-fixtures';

const screenshot = (name: string) => `../traces/workspace-visual/${name}.png`;

test('桌面三栏、折叠、拖拽、会话切换与历史观察视觉检查', async ({ page }) => {
  const errors = await mockWorkspace(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.locator('.history-item')).toHaveCount(3);
  await expect(page.locator('.ask-panel')).toBeVisible();
  await expect(page.locator('.device-panel')).toBeVisible();
  await expect(page.locator('.chat-heading')).toHaveCount(0);
  await expect(page.locator('.task-strip')).toHaveCount(0);
  await expect(page.locator('.tool-detail')).toHaveCount(0);
  await expect(page.locator('.device-subbar')).toHaveCount(0);
  await expect(page.locator('.stage-caption')).toHaveCount(0);
  await expect(page.locator('.device-controls')).toHaveCount(0);
  await expect(page.locator('.device-footer')).toHaveCount(0);
  await expect(page.locator('.observation-facts')).toHaveCount(0);
  await expect(page.locator('.phone-shell')).toBeVisible({ timeout: 12000 });
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('desktop-three-column'), fullPage: true });
  expect(await noOverflow(page)).toBe(true);

  // 诊断时间线坞：收起摘要条（mini 预览）→ 展开瀑布（类型胶囊）→ 非全屏点击条目直接进入全屏，侧边栏在 device 槽位
  await expect(page.locator('.trace-dock-bar')).toBeVisible();
  await expect(page.locator('.trace-mini')).toBeVisible();
  await page.locator('.trace-dock-bar').click();
  await expect(page.locator('.trace-waterfall')).toBeVisible();
  await expect(page.locator('.trace-waterfall .trace-pill')).toHaveCount(2); // 用户 + 工具（等待任务无模型请求，无循环告警）
  await expect(page.locator('.trace-sidebar')).toHaveCount(0);
  await page.locator('.trace-waterfall .waterfall-item-bar.dashed').click();
  await expect(page.locator('.trace-detail')).toBeVisible();
  await expect(page.locator('.trace-dock.fullscreen')).toHaveCount(0);
  await page.waitForTimeout(300);
  await page.screenshot({ path: screenshot('desktop-trace-detail'), fullPage: true });
  await page.getByRole('button', { name: '关闭详情' }).click();
  await expect(page.locator('.trace-detail')).toHaveCount(0);
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('desktop-trace-waterfall'), fullPage: true });
  // 全屏：device 槽位常驻详情侧边栏（未点条目为空态），点击条目更新内容
  await page.locator('button.trace-fullscreen').click();
  await expect(page.locator('.trace-dock.fullscreen')).toBeVisible();
  await expect(page.locator('.trace-device-slot .trace-sidebar')).toBeVisible();
  await expect(page.locator('.trace-device-slot .trace-sidebar')).toContainText('点击时间线上的条目');
  await page.locator('.trace-waterfall .waterfall-item-bar.dashed').click();
  await expect(page.locator('.trace-device-slot .trace-sidebar')).toContainText('请求你的确认');
  await page.waitForTimeout(300);
  await page.screenshot({ path: screenshot('desktop-trace-fullscreen'), fullPage: true });
  await page.getByRole('button', { name: '关闭详情' }).click();
  await expect(page.locator('.trace-device-slot .trace-sidebar')).toContainText('点击时间线上的条目');
  await page.locator('button.trace-fullscreen').click();
  await expect(page.locator('.trace-dock.fullscreen')).toHaveCount(0);
  await expect(page.locator('.trace-device-slot')).toHaveCount(0);
  await page.locator('.trace-dock-bar').click();
  await expect(page.locator('.trace-dock-bar')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.trace-body-wrap')).toHaveCSS('height', '0px');

  await page.getByRole('button', { name: '折叠会话栏' }).click();
  await expect(page.getByRole('button', { name: '展开会话栏' })).toBeVisible();
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('desktop-history-collapsed'), fullPage: true });
  await page.getByRole('button', { name: '展开会话栏' }).click();
  await page.getByRole('button', { name: '折叠手机栏' }).click();
  await expect(page.getByRole('button', { name: '展开手机栏' })).toBeVisible();
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('desktop-device-collapsed'), fullPage: true });
  await page.getByRole('button', { name: '展开手机栏' }).click();

  const handle = await page.locator('[data-testid="history-resizer"]').boundingBox().catch(() => null);
  const separator = page.getByRole('separator', { name: '调整会话栏宽度' });
  const box = handle ?? await separator.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + 300);
    await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 + 48, box.y + 300, { steps: 8 }); await page.mouse.up();
    await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('desktop-resized'), fullPage: true });
    expect(await noOverflow(page)).toBe(true);
  }

  await page.locator('.history-select').filter({ hasText: '规划周末出行' }).click();
  await expect(page.locator('.history-item.selected .history-title')).toHaveText('规划周末出行');
  await expect(page.locator('.global-busy-note')).toBeVisible();
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('desktop-other-session'), fullPage: true });

  await page.locator('.history-select').filter({ hasText: '查看哔哩哔哩评论与点赞数' }).click();
  await page.getByRole('tab', { name: '观察结果' }).click();
  await expect(page.locator('.observation-frame img')).toBeVisible();
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('desktop-observation'), fullPage: true });
  expect(errors).toEqual([]);
});

test('1024 与 390 宽度下的抽屉、单视图和手机画面', async ({ page }) => {
  const errors = await mockWorkspace(page);
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto('/');
  await expect(page.locator('.conversation')).toBeVisible();
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('tablet-workspace'), fullPage: true });
  expect(await noOverflow(page)).toBe(true);
  await page.getByRole('button', { name: '会话历史' }).click();
  await expect(page.locator('.drawer-content')).toBeVisible();
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('tablet-history-drawer'), fullPage: true });
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.mobile-view-tabs')).toBeVisible();
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('mobile-chat'), fullPage: true });
  expect(await noOverflow(page)).toBe(true);
  await page.locator('.mobile-view-tabs').getByRole('button', { name: '手机' }).click();
  await expect(page.locator('.device-panel')).toBeVisible();
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('mobile-phone'), fullPage: true });
  expect(errors).toEqual([]);
});

test('空会话复用、重命名与删除确认视觉检查', async ({ page }) => {
  const errors = await mockWorkspace(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.locator('.history-item')).toHaveCount(3);
  await page.getByRole('button', { name: '新建会话' }).click();
  await expect(page.locator('.history-item')).toHaveCount(3);
  await page.getByRole('button', { name: '新建会话' }).click();
  await expect(page.locator('.history-item')).toHaveCount(3);

  await page.getByRole('button', { name: '打开「规划周末出行」操作菜单' }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: screenshot('conversation-actions-menu'), fullPage: true });
  await page.getByRole('menuitem', { name: '重命名' }).click();
  await page.getByLabel('会话标题').fill('周末出行安排');
  await page.screenshot({ path: screenshot('conversation-rename'), fullPage: true });
  await page.getByRole('button', { name: '保存标题' }).click();
  await expect(page.locator('.history-select').filter({ hasText: '周末出行安排' })).toBeVisible();

  await page.getByRole('button', { name: '打开「周末出行安排」操作菜单' }).click();
  await page.getByRole('menuitem', { name: '删除' }).click();
  await expect(page.getByRole('heading', { name: '删除会话？' })).toBeVisible();
  await page.waitForTimeout(250);
  await page.screenshot({ path: screenshot('conversation-delete-confirm'), fullPage: true });
  await page.getByRole('button', { name: '取消' }).click();
  await expect(page.locator('.history-select').filter({ hasText: '周末出行安排' })).toBeVisible();
  await page.getByRole('button', { name: '打开「周末出行安排」操作菜单' }).click();
  await page.getByRole('menuitem', { name: '删除' }).click();
  await page.getByRole('button', { name: '永久删除' }).click();
  await expect(page.locator('.history-select').filter({ hasText: '周末出行安排' })).toHaveCount(0);
  await expect(page.locator('.history-item.selected .history-title')).toHaveText('查看哔哩哔哩评论与点赞数');
  expect(await noOverflow(page)).toBe(true);
  expect(errors).toEqual([]);
});
