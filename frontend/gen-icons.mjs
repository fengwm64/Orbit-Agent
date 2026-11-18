import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';

const svg = readFileSync('public/favicon.svg', 'utf8');
const page32 = `<body style="margin:0">${svg.replace('<svg ', '<svg width="32" height="32" ')}</body>`;
const page180 = `<body style="margin:0;background:#ffffff">${svg.replace('<svg ', '<svg width="180" height="180" ')}</body>`;
writeFileSync('/tmp/icon-32.html', page32);
writeFileSync('/tmp/icon-180.html', page180);

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage();

await page.setViewportSize({ width: 32, height: 32 });
await page.goto('file:///tmp/icon-32.html');
await page.waitForTimeout(150);
await page.screenshot({ path: 'public/favicon-32.png', omitBackground: true });

await page.setViewportSize({ width: 180, height: 180 });
await page.goto('file:///tmp/icon-180.html');
await page.waitForTimeout(150);
await page.screenshot({ path: 'public/apple-touch-icon.png' });

await browser.close();
console.log('done');
