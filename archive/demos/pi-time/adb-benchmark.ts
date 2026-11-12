import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { AdbDevice } from './phone/device.js';
import { AdbBackend } from './phone/backend.js';
import { connectAdb, FOCUS_COMMAND, parseFocus, SCREENSHOT_COMMAND } from './phone/transport.js';

// 仅采集，不点击、不调用模型。与旧实现使用相同的单设备连接。
const command = await connectAdb();
parseFocus((await command(FOCUS_COMMAND)).toString());
const device = new AdbDevice(new AdbBackend(command));
const samples = Number(process.argv.find((arg) => arg.startsWith('--samples='))?.split('=')[1] ?? 3);
if (!Number.isInteger(samples) || samples < 1 || samples > 10) throw new Error('samples 需在 1 到 10 之间');

async function legacy() {
  const path = `/data/local/tmp/orbit-bench-${randomUUID()}.xml`;
  let xml: Buffer;
  try {
    await command(['shell', 'uiautomator', 'dump', path]);
    xml = await command(['exec-out', 'cat', path]);
  } finally { await command(['shell', 'rm', '-f', path]); }
  const png = await command(SCREENSHOT_COMMAND);
  return { imageBytes: png.length, xmlBytes: xml.length };
}

const modes = {
  legacy_tree_and_png: legacy,
  tree_only: async () => {
    const { observation } = await device.observe('tree');
    return { imageBytes: 0, xmlBytes: 0, timing: observation.timing, elements: observation.elements.length };
  },
  image_only_jpeg: async () => {
    const { observation, image } = await device.observe('image');
    return { imageBytes: image!.data.length, xmlBytes: 0, timing: observation.timing,
      width: observation.width, height: observation.height };
  },
};
const results = [];
for (const [mode, run] of Object.entries(modes)) {
  const rows = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    const payload = await run();
    rows.push({ ms: Math.round(performance.now() - start), ...payload });
  }
  const sorted = rows.map((row) => row.ms).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  const result = { mode, medianMs, samples: rows };
  results.push(result);
  console.log(JSON.stringify(result));
}
const output = fileURLToPath(new URL('../../screenshots/adb-demo/', import.meta.url));
await mkdir(output, { recursive: true });
await writeFile(`${output}/benchmark.json`, JSON.stringify({ capturedAt: new Date().toISOString(), results }, null, 2));
