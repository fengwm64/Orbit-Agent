import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { AdbDevice } from './adb.js';

// 无模型调用：先亲手检查底层观察结果，再进入 Agent 循环。
try {
  const device = await AdbDevice.connect();
  const { observation, image } = await device.observe(process.argv.includes('--image') ? 'image' : 'tree');
  const output = fileURLToPath(new URL('../../screenshots/adb-demo/', import.meta.url));
  await mkdir(output, { recursive: true });
  if (image) await writeFile(`${output}/screen.jpg`, image.data);
  await writeFile(`${output}/observation.json`, JSON.stringify(observation, null, 2));
  console.log(`模式：${observation.mode}，坐标尺寸：${observation.width} × ${observation.height}`);
  console.log(`简化节点：${observation.elements.length}，截断：${observation.truncated}`);
  console.log(`已保存到 ${output}`);
  console.log(`耗时：${JSON.stringify(observation.timing)}，图片：${image?.data.length ?? 0} bytes`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
