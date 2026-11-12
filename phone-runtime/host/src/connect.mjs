import { PhoneClient } from './client/phone-client.mjs';
import { forwardPhone, parsePort } from './transport/adb.mjs';

const [local, remote, timeout, serial] = process.argv.slice(2);
if (!local || !remote || !timeout) {
  console.info('用法：npm run connect -- <电脑端口> <手机端口> <请求超时毫秒> [设备序列号]');
  process.exitCode = 1;
} else {
  try {
    const localPort = parsePort(local);
    const client = new PhoneClient(`http://127.0.0.1:${localPort}`, Number(timeout));
    await forwardPhone(localPort, parsePort(remote), serial || process.env.ANDROID_SERIAL);
    console.info(JSON.stringify(await client.status(), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
