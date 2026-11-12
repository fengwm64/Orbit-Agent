import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);

// 通用工具定义。以后接 Pi 时，将元数据和 execute 适配到 Pi 的工具接口。
export const phoneTapTool = {
  name: 'phone_tap',
  description: '点击指定 Android 设备当前屏幕上的像素坐标。请根据最新观察选择坐标，执行后重新观察以验证效果。',
  inputSchema: {
    type: 'object',
    properties: {
      deviceId: { type: 'string', minLength: 1, description: 'adb devices 中的设备编号' },
      x: { type: 'integer', minimum: 0, description: '横坐标，单位为屏幕像素' },
      y: { type: 'integer', minimum: 0, description: '纵坐标，单位为屏幕像素' },
    },
    required: ['deviceId', 'x', 'y'],
    additionalProperties: false,
  },

  async execute(args) {
    // Schema 描述约束；当前手动调用入口还需要自己执行参数校验。
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('参数必须是对象');
    }
    if (Object.keys(args).some((key) => !['deviceId', 'x', 'y'].includes(key))) {
      throw new Error('仅接受 deviceId、x、y 三个参数');
    }
    const { deviceId, x, y } = args;
    if (typeof deviceId !== 'string' || !deviceId.trim()) {
      throw new Error('deviceId 必须是非空字符串');
    }
    if (![x, y].every((value) => Number.isSafeInteger(value) && value >= 0)) {
      throw new Error('x 和 y 必须是非负安全整数');
    }

    // 用参数数组调用，避免把参数拼成 shell 命令。
    // 不自动重试：调用失败或超时时，点击可能已经发生。
    try {
      await execFileAsync('adb', ['-s', deviceId, 'shell', 'input', 'tap', String(x), String(y)], {
        timeout: 5_000,
      });
    } catch (error) {
      throw new Error('ADB 点击命令未正常完成；请重新观察手机确认结果，再决定下一步。', { cause: error });
    }

    return {
      status: 'command_completed',
      x,
      y,
      verified: false,
      message: '点击命令已完成，请用新截图或 UI 树验证页面变化。',
    };
  },
};

// 手动测试入口：导入本文件时不会执行点击。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--help') {
    console.log('用法：node scripts/phone-tap.mjs <deviceId> <x> <y>');
  } else if (argv.length !== 3) {
    console.error('用法：node scripts/phone-tap.mjs <deviceId> <x> <y>');
    process.exitCode = 1;
  } else {
    try {
      const result = await phoneTapTool.execute({ deviceId: argv[0], x: Number(argv[1]), y: Number(argv[2]) });
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
