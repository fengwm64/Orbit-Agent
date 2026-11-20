import { PhoneClient } from './client/phone-client.mjs';

const [baseUrl, timeout, lines] = process.argv.slice(2);
if (!baseUrl || !timeout) {
  console.info('用法：npm run logs -- <手机服务地址> <请求超时毫秒> [行数]');
  process.exitCode = 1;
} else {
  try {
    const { logs } = await new PhoneClient(baseUrl, Number(timeout))
      .logs(undefined, { lines: lines === undefined ? undefined : Number(lines) });
    for (const line of logs) console.info(line);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
