import { expect, test } from '@playwright/test';
import { mockWorkspace, noOverflow } from './visual-fixtures';

const screenshot = (name: string) => `../traces/workspace-visual/${name}.png`;

test('思考档位随模型动态变化：Luna 六档、deepseek 四档，滑块不溢出', async ({ page }) => {
  const errors = await mockWorkspace(page);
  // 选空闲会话 b（a 处于 running，模型选择器被禁用）。
  await page.addInitScript(() => localStorage.setItem('orbit.selected-conversation', 'b'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.locator('.model-pill')).toBeVisible({ timeout: 12000 });

  // 默认 Luna：thinkingLevels 为 off/low/medium/high/xhigh/max 六档。
  await page.locator('.model-pill').click();
  await expect(page.locator('.picker')).toBeVisible();
  await expect(page.locator('.thinking-slider-dot')).toHaveCount(6);
  // 弹层大字为英文全称（默认 medium → Medium），pill 小字为英文缩写（Med）。
  await expect(page.locator('.picker-model b')).toHaveText('Medium');
  await expect(page.locator('.model-pill .pill-thinking')).toHaveText('Med');
  await page.screenshot({ path: screenshot('thinking-luna-five-levels'), fullPage: true });
  expect(await noOverflow(page)).toBe(true);

  // none 档显示 None，确认无中文残留。
  await page.locator('.thinking-slider').focus();
  await page.keyboard.press('Home');
  await expect(page.locator('.picker-model b')).toHaveText('None');
  await expect(page.locator('.model-pill .pill-thinking')).toHaveText('Off');

  // 切到 deepseek-flash：off/low/high/max 四档，dot 数随之减少，无残留档位。
  await page.locator('.picker-model-link').click();
  await expect(page.locator('.picker-heading')).toHaveText('选择模型');
  await page.getByRole('button', { name: /deepseek-flash/i }).click();
  await page.locator('.model-pill').click();
  await expect(page.locator('.picker')).toBeVisible();
  await expect(page.locator('.thinking-slider-dot')).toHaveCount(4);
  // 局部截图锁定 picker：fullPage 在切换动画期间可能漏掉弹层。
  await page.locator('.picker').screenshot({ path: screenshot('thinking-deepseek-three-levels') });
  expect(await noOverflow(page)).toBe(true);

  expect(errors).toEqual([]);
});

test('滑杆几何：端点隐藏档位点，填充右缘与圆钮右缘对齐、整颗圆钮落在填充上', async ({ page }) => {
  await mockWorkspace(page);
  await page.addInitScript(() => localStorage.setItem('orbit.selected-conversation', 'b'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const slider = page.locator('.thinking-slider');
  // 滑杆在 picker 内，只有弹层打开时才渲染。
  await page.locator('.model-pill').click();
  await expect(slider).toBeVisible({ timeout: 12000 });

  const dots = page.locator('.thinking-slider-dot');
  const fill = page.locator('.thinking-slider-fill');
  const knob = page.locator('.thinking-slider-knob');
  const box = async (locator: ReturnType<typeof page.locator>) => {
    const b = await locator.boundingBox();
    expect(b, '元素必须有可见尺寸').not.toBeNull();
    return b!;
  };
  const opacity = async (locator: ReturnType<typeof page.locator>) =>
    Number(await locator.evaluate(node => getComputedStyle(node).opacity));

  // 先到最低档（off）：全部档位点隐藏。
  await slider.focus();
  await page.keyboard.press('Home');
  await expect(slider).toHaveClass(/at-end/);
  await page.waitForTimeout(220); // 等 .18s 透明度过渡
  for (let i = 0; i < await dots.count(); i++) expect(await opacity(dots.nth(i))).toBeLessThan(0.05);
  await page.locator('.picker').screenshot({ path: screenshot('slider-off-no-dots') });

  // 圆钮比填充高（探出上下），且填充右缘止于圆钮右缘：圆钮盖住接缝，带光环嵌在填充上。
  await page.keyboard.press('ArrowRight'); // low
  await page.waitForTimeout(360); // 等 .34s 弹性过渡结束
  const fillBox = await box(fill), knobBox = await box(knob);
  expect(knobBox.height - fillBox.height).toBeGreaterThan(4);
  expect(Math.abs(fillBox.x + fillBox.width - (knobBox.x + knobBox.width))).toBeLessThan(2);

  // 最高档：档位点同样全部隐藏，填充止于圆钮中心。
  await page.keyboard.press('End');
  await expect(slider).toHaveClass(/at-end/);
  await page.waitForTimeout(360);
  for (let i = 0; i < await dots.count(); i++) expect(await opacity(dots.nth(i))).toBeLessThan(0.05);
  const fillEnd = await box(fill), knobEnd = await box(knob);
  expect(Math.abs(fillEnd.x + fillEnd.width - (knobEnd.x + knobEnd.width))).toBeLessThan(2);
  await page.locator('.picker').screenshot({ path: screenshot('slider-max-no-dots') });
});

test('快速模式闪电：GPT 可点击高亮，切到非 GPT 自动禁用', async ({ page }) => {
  const errors = await mockWorkspace(page);
  await page.addInitScript(() => localStorage.setItem('orbit.selected-conversation', 'b'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.locator('.model-pill').click();
  const fast = page.locator('.picker-fast');
  await expect(fast).toBeVisible();

  // 默认 Luna（GPT）：闪电可用、初始未开启。
  await expect(fast).toBeEnabled();
  await expect(fast).toHaveAttribute('aria-pressed', 'false');
  await fast.click();
  await expect(fast).toHaveAttribute('aria-pressed', 'true');
  await expect(fast).toHaveClass(/active/);
  // 悬停在开启态上仍须保持强调色（hover 规则不能覆盖 active）。
  await page.waitForTimeout(200);
  const activeColor = await fast.evaluate(node => getComputedStyle(node).color);
  expect(activeColor).toBe('rgb(23, 23, 23)');
  await page.locator('.picker').screenshot({ path: screenshot('fast-on-gpt') });

  // 切到 deepseek-flash（非 GPT）：闪电禁用并自动关闭。
  await page.locator('.picker-model-link').click();
  await page.getByRole('button', { name: /deepseek-flash/i }).click();
  await page.locator('.model-pill').click();
  await expect(fast).toBeDisabled();
  await expect(fast).toHaveAttribute('aria-pressed', 'false');
  await expect(fast).not.toHaveClass(/active/);
  await page.locator('.picker').screenshot({ path: screenshot('fast-disabled-non-gpt') });
  expect(await noOverflow(page)).toBe(true);
  expect(errors).toEqual([]);
});

test('切换会话时未提交的快速模式不残留', async ({ page }) => {
  await mockWorkspace(page);
  await page.addInitScript(() => localStorage.setItem('orbit.selected-conversation', 'b'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.locator('.model-pill').click();
  const fast = page.locator('.picker-fast');
  // 在 b 会话开启 fast 但不发送。
  await fast.click();
  await expect(fast).toHaveAttribute('aria-pressed', 'true');
  // 切到 c 会话：dirty 状态应清空，fast 回到该会话的初始值（false）。
  // a 会话在 fixture 里是 running（选择器禁用），切到空闲的 c 会话。
  await page.getByRole('button', { name: /整理手机相册/ }).first().click();
  await page.locator('.model-pill').click();
  await expect(page.locator('.picker-fast')).toHaveAttribute('aria-pressed', 'false');
  expect(await noOverflow(page)).toBe(true);
});

test('滑杆手感：抓住圆钮时变大带光环，松手后 settling 回弹', async ({ page }) => {
  await mockWorkspace(page);
  await page.addInitScript(() => localStorage.setItem('orbit.selected-conversation', 'b'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const slider = page.locator('.thinking-slider');
  await page.locator('.model-pill').click();
  await expect(slider).toBeVisible({ timeout: 12000 });
  const knob = page.locator('.thinking-slider-knob');

  const rest = await knob.boundingBox();
  const restShadow = await knob.evaluate(n => getComputedStyle(n).boxShadow);
  expect(rest).not.toBeNull();

  // 抓住并拖动：出现 dragging 类，圆钮变大、光环加宽。
  const x = rest!.x + rest!.width / 2, y = rest!.y + rest!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 24, y, { steps: 4 });
  await expect(slider).toHaveClass(/dragging/);
  await page.waitForTimeout(120);
  const dragged = await knob.boundingBox();
  expect(dragged!.width).toBeGreaterThan(rest!.width * 1.1);
  expect(await knob.evaluate(n => getComputedStyle(n).boxShadow)).not.toBe(restShadow);

  // 松手：dragging 移除、出现 settling 回弹脉冲，随后恢复。
  await page.mouse.up();
  await expect(slider).not.toHaveClass(/dragging/);
  await expect(slider).toHaveClass(/settling/);
  await page.waitForTimeout(420);
  await expect(slider).not.toHaveClass(/settling/);
  expect(await noOverflow(page)).toBe(true);
});

test('滑杆快速二次拖动不被上一次回弹打断', async ({ page }) => {
  await mockWorkspace(page);
  await page.addInitScript(() => localStorage.setItem('orbit.selected-conversation', 'b'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const slider = page.locator('.thinking-slider');
  await page.locator('.model-pill').click();
  await expect(slider).toBeVisible({ timeout: 12000 });
  const knob = page.locator('.thinking-slider-knob');
  const b = await knob.boundingBox();
  const x = b!.x + b!.width / 2, y = b!.y + b!.height / 2;

  // 第一次拖动并松手，进入 settling。
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x + 20, y, { steps: 3 }); await page.mouse.up();
  await expect(slider).toHaveClass(/settling/);
  // 立刻第二次抓住：settling 必须清除，只剩 dragging。
  await page.mouse.move(x + 20, y); await page.mouse.down();
  await page.mouse.move(x + 40, y, { steps: 3 });
  await expect(slider).toHaveClass(/dragging/);
  await expect(slider).not.toHaveClass(/settling/);
  const dragged = await knob.boundingBox();
  const rest = await knob.evaluate(n => parseFloat(getComputedStyle(n).width));
  expect(dragged!.width).toBeGreaterThan(rest * 1.05);
  await page.mouse.up();
});

test('思考默认折叠：同一行图标 + 思考 + 省略预览', async ({ page }) => {
  const errors = await mockWorkspace(page);
  // a 会话含一条归档 assistant_message（带 thinking）；点击会话列表里的 a 查看执行历史。
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: /查看哔哩哔哩评论与点赞数/ }).first().click();
  // 已完成任务的执行过程默认折叠，先展开。
  await page.locator('.execution-process > summary').first().click();
  await expect(page.locator('.execution-steps-inner').first()).toBeVisible({ timeout: 12000 });
  const thought = page.locator('.process-thought').first();
  await expect(thought).toBeVisible();
  await expect(thought).not.toHaveAttribute('open');
  // 图标 +「思考」+ 单行省略预览在同一行。
  await expect(thought.locator('.orbit-mark')).toBeVisible();
  await expect(thought.locator('.thought-label')).toHaveText('思考');
  const preview = thought.locator('.thought-preview');
  await expect(preview).toContainText('MAS²');
  const layout = await preview.evaluate(node => {
    const style = getComputedStyle(node);
    return { whiteSpace: style.whiteSpace, overflow: style.overflow, ellipsis: style.textOverflow };
  });
  expect(layout.whiteSpace).toBe('nowrap');
  expect(layout.overflow).toBe('hidden');
  expect(layout.ellipsis).toBe('ellipsis');
  const summaryBox = await thought.locator('summary').boundingBox();
  const previewBox = await preview.boundingBox();
  expect(summaryBox && previewBox).toBeTruthy();
  expect(Math.abs(previewBox!.y - summaryBox!.y)).toBeLessThan(10); // 同一行
  await page.screenshot({ path: screenshot('thought-collapsed-inline'), fullPage: true });
  expect(await noOverflow(page)).toBe(true);
  expect(errors).toEqual([]);
});

test('执行流字号层次对齐：标签层与内容层字号分别一致', async ({ page }) => {
  await mockWorkspace(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: /查看哔哩哔哩评论与点赞数/ }).first().click();
  await page.locator('.execution-process > summary').first().click();
  await expect(page.locator('.execution-steps-inner').first()).toBeVisible({ timeout: 12000 });

  const fs = (selector: string) => page.locator(selector).first().evaluate(n => getComputedStyle(n).fontSize);
  // 小标题层：思考标签 / 观察手机界面标签 / 点击屏幕标签 —— 同为 12px。
  const thoughtLabel = await fs('.thought-label');
  const observeLabel = await page.locator('.tool-label', { hasText: '观察手机界面' }).first().evaluate(n => getComputedStyle(n).fontSize);
  const progressLabel = await page.locator('.tool-label', { hasText: '更新任务进度' }).first().evaluate(n => getComputedStyle(n).fontSize);
  expect(thoughtLabel).toBe(observeLabel);
  expect(thoughtLabel).toBe(progressLabel);

  // 内容层：思考预览 / 工具的点击截图摘要 —— 同为 12px。
  const thoughtPreview = await fs('.thought-preview');
  const toolSummary = await page.locator('.tool-summary').first().evaluate(n => getComputedStyle(n).fontSize);
  expect(thoughtPreview).toBe(toolSummary);
  expect(thoughtPreview).toBe(thoughtLabel); // 两层同为 12px，靠颜色/字重区分

  await page.screenshot({ path: screenshot('execution-levels-fontsize'), fullPage: true });
  expect(await noOverflow(page)).toBe(true);
});

test('思考展开：悬停箭头显现、展开翻转、正文左侧引用竖线，text 行间距均衡', async ({ page }) => {
  await mockWorkspace(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: /查看哔哩哔哩评论与点赞数/ }).first().click();
  await page.locator('.execution-process > summary').first().click();
  await expect(page.locator('.execution-steps-inner').first()).toBeVisible({ timeout: 12000 });

  const thought = page.locator('.process-thought').first();
  const toggle = thought.locator('.thought-toggle');
  await expect(thought).not.toHaveAttribute('open');
  // 箭头默认隐藏，悬停显现。
  expect(await toggle.evaluate(n => getComputedStyle(n).opacity)).toBe('0');
  await thought.locator('summary').hover();
  await page.waitForTimeout(180);
  expect(Number(await toggle.evaluate(n => getComputedStyle(n).opacity))).toBeGreaterThan(0.5);
  await page.screenshot({ path: screenshot('thought-hover-arrow'), fullPage: true });

  // 点击展开：open、箭头翻转、正文左侧竖线。
  await thought.locator('summary').click();
  await expect(thought).toHaveAttribute('open');
  await page.waitForTimeout(200);
  const transform = await toggle.evaluate(n => getComputedStyle(n).transform);
  expect(transform).not.toBe('none'); // rotate(180deg)
  const body = thought.locator('.thought-body');
  const border = await body.evaluate(n => getComputedStyle(n).borderLeftWidth);
  expect(parseFloat(border)).toBeGreaterThanOrEqual(2);
  await page.screenshot({ path: screenshot('thought-expanded-quote'), fullPage: true });

  // text 行间距：与上方思考、下方工具行的间隔大致均衡（不再贴上离下远）。
  const process = thought.locator('xpath=..');
  const textRow = process.locator('.process-body').first();
  const textBox = await textRow.boundingBox();
  const bodyBox = await thought.locator('.thought-body').boundingBox();
  expect(textBox && bodyBox).toBeTruthy();
  // 上方：思考正文底到 text 行顶；下方：text 行底到工具行顶
  const gapAbove = textBox!.y - (bodyBox!.y + bodyBox!.height);
  const toolRow = page.locator('.tool-row').first();
  const toolBox = await toolRow.boundingBox();
  const gapBelow = toolBox!.y - (textBox!.y + textBox!.height);
  // 间距统一由 row-gap 承担：思考正文→text、text→下一行都应是 4px 左右，且不悬殊。
  expect(gapAbove).toBeGreaterThanOrEqual(2);
  expect(Math.abs(gapAbove - gapBelow)).toBeLessThan(5); // 上下间距大致均衡
  expect(await noOverflow(page)).toBe(true);
});
