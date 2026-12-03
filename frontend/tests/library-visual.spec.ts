import { expect, test } from '@playwright/test';
import { mockWorkspace } from './visual-fixtures';

for (const width of [1440, 390]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`资料空间与居中草稿 · ${width}px · ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 850 });
      const errors = await mockWorkspace(page);
      await page.emulateMedia({ colorScheme: theme });
      await page.route('**/theme-init.js', route => route.fulfill({ body: '' }));
      await page.route('**/api/conversations/*/browser/viewport', route => route.fulfill({ json: {} }));
      const file = { name: '季度预算.csv', safeName: 'budget.csv', fileId: 'budget', contentUrl: '/content/budget',
        createdAt: '2026-12-01', bytes: 980, isImage: false, previewable: true, mimeType: 'text/csv' };
      await page.route('**/api/library/files', route => route.fulfill({ json: { files: [file] } }));
      await page.route('**/attachments/from-library', route => route.fulfill({ json: { ...file, artifactId: 'copied' } }));
      await page.goto('/');
      if (width < 1200) await page.getByLabel('会话历史', { exact: true }).first().click();
      await page.getByText('规划周末出行', { exact: true }).click();
      await expect(page.locator('.welcome')).toBeVisible();
      const prompt = page.getByRole('textbox', { name: '向 Orbit 发送任务' });
      await prompt.fill('分析预算');
      const dock = await page.locator('.composer-dock').boundingBox();
      const panel = await page.locator('.workspace-main').boundingBox();
      expect(Math.abs(dock!.y + dock!.height / 2 - panel!.y - panel!.height / 2)).toBeLessThan(2);
      await page.getByRole('button', { name: '资料空间' }).click();
      const card = page.getByRole('listitem').filter({ hasText: file.name });
      await expect(card).toBeVisible();
      await expect(card).toHaveCSS('border-top-width', '1px');
      const badge = card.locator('.badge-sheet');
      await expect(badge).toBeVisible();
      const contrast = await badge.evaluate(el => {
        // Canvas resolves computed CSS colors (including color-mix) to sRGB pixels.
        const ctx = document.createElement('canvas').getContext('2d')!;
        const luminance = (color: string) => {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
            const c = byte / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const style = getComputedStyle(el);
        const cardStyle = getComputedStyle(el.closest('li')!);
        return [[style.color, style.backgroundColor], [cardStyle.borderTopColor, cardStyle.backgroundColor]].map(pair => {
          const [dark, light] = pair.map(luminance).sort((a, b) => a - b);
          return (light + 0.05) / (dark + 0.05);
        });
      });
      expect(Math.min(...contrast)).toBeGreaterThanOrEqual(4.5);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.locator('.library-page').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await card.getByRole('button', { name: '引用到当前会话' }).click();
      await expect(prompt).toBeFocused();
      await expect(prompt).toHaveValue('分析预算');
      await expect(page.locator('.file-chip .badge-sheet')).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
}
