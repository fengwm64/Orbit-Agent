import { PhoneClient } from './client/phone-client.mjs';

const [baseUrl, timeout] = process.argv.slice(2);
if (!baseUrl || !timeout) {
  console.info('用法：npm run observe -- <手机服务地址> <请求超时毫秒>');
  process.exitCode = 1;
} else {
  try {
    const observation = await new PhoneClient(baseUrl, Number(timeout)).capture();
    console.info(JSON.stringify({ ...observation, screenshot: { metadata: observation.screenshot.metadata } }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
