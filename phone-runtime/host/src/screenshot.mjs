import { writeFile } from 'node:fs/promises';
import { PhoneClient } from './client/phone-client.mjs';

const [baseUrl, timeout, outputPath] = process.argv.slice(2);
if (!baseUrl || !timeout || !outputPath) {
  console.info('用法：npm run screenshot -- <手机服务地址> <请求超时毫秒> <PNG 输出路径>');
  process.exitCode = 1;
} else {
  try {
    const { metadata, data } = await new PhoneClient(baseUrl, Number(timeout)).capture().then(result => result.screenshot);
    await writeFile(outputPath, data, { flag: 'wx' });
    await writeFile(`${outputPath}.json`, JSON.stringify(metadata, null, 2) + '\n', { flag: 'wx' });
    console.info(JSON.stringify(metadata, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
