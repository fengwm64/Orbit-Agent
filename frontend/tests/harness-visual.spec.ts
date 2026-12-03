import { expect, test } from '@playwright/test';
import { mockWorkspace } from './visual-fixtures';

const screenshot = (name: string) => `../traces/workspace-visual/${name}.png`;

/** 追加到进行中轮（task-waiting）的 harness_context 注入事件：与生产 budget.ts 发布的字段一致。 */
const budgetWarning = {
  sequence: 15, timestamp: '2026-11-15T09:59:02.500Z', event: 'harness_context', taskId: 'task-waiting',
  kind: 'web_budget', title: '联网预算提醒', summary: '搜索 ×6 抓取 ×1',
  text: '预算提醒：这一轮包含 6 次搜索、1 次抓取（参考上限：每轮 5 次搜索、15 次抓取）。请收敛检索规模：优先复用已有结果，只在确有必要时新增查询。',
  note: '提醒文本附加在本轮第一个实际执行的联网工具结果中，随工具返回注入模型上下文。',
  meta: { batchSearches: 6, batchFetches: 1, taskSearchesBefore: 6, taskFetchesBefore: 1, warnSearches: 5, warnFetches: 15, warningCallId: 'search-call-1' },
};

test('Harness 注入节点在时间线成行，详情含注入正文与元数据（浅色/深色）', async ({ page }) => {
  const errors = await mockWorkspace(page, [budgetWarning]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.locator('.trace-dock-bar').click();
  await expect(page.locator('.trace-waterfall')).toBeVisible();
  // 基础 5 行 + 本次追加的 Harness 注入行
  await expect(page.locator('.trace-waterfall .trace-pill')).toHaveCount(6);
  const harnessRow = page.locator('.trace-waterfall .waterfall-item', { hasText: '联网预算提醒' });
  await expect(harnessRow).toHaveCount(1);
  await expect(harnessRow.locator('.waterfall-item-label')).toContainText('联网预算提醒 · 搜索 ×6 抓取 ×1');
  await harnessRow.locator('.waterfall-item-bar').click();
  const detail = page.locator('.trace-detail .trace-sidebar');
  await expect(detail).toContainText('Harness 注入');
  await expect(detail).toContainText('注入正文');
  await expect(detail).toContainText('预算提醒：这一轮包含 6 次搜索、1 次抓取');
  await expect(detail).toContainText('关联元数据');
  await expect(detail).toContainText('warningCallId');
  await page.waitForTimeout(300);
  await page.screenshot({ path: screenshot('harness-context-detail-light'), fullPage: true });
  // 深色模式：跟随系统 → 浅色 → 深色，共两跳；注入正文对比度 ≥ 4.5:1
  const themeButton = page.getByRole('button', { name: /^主题：/ });
  await themeButton.click();
  await themeButton.click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: screenshot('harness-context-detail-dark'), fullPage: true });
  const contrast = await detail.locator('.trace-section pre').first().evaluate(element => {
    const parse = (value: string) => value.match(/\d+/g)!.slice(0, 3).map(Number) as [number, number, number];
    const luminance = ([r, g, b]: [number, number, number]) => {
      const linear = (c: number) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    };
    const style = getComputedStyle(element);
    const toRgb = (value: string): [number, number, number] | undefined =>
      value.startsWith('rgb') ? parse(value) : undefined;
    const foreground = toRgb(style.color), background = toRgb(style.backgroundColor);
    if (!foreground || !background) return null;
    const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return (lighter + 0.05) / (darker + 0.05);
  });
  console.log('注入正文对比度：', contrast);
  expect(contrast).toBeGreaterThanOrEqual(4.5);
  expect(errors).toEqual([]);
});
