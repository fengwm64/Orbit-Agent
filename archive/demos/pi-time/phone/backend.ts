import { performance } from 'node:perf_hooks';
import { FOCUS_COMMAND, parseFocus, SCREENSHOT_COMMAND, TREE_COMMAND } from './transport.js';
import { parseUiTree } from './ui-tree.js';
import type { AdbCommand, UiTree } from './types.js';

// 设备控制器依赖这些能力，而非 shell 命令；后续可替换成长驻设备服务。
export interface PhoneBackend {
  readTree(signal?: AbortSignal): Promise<{ tree: UiTree; focus: string; captureMs: number; processingMs: number }>;
  readImage(signal?: AbortSignal): Promise<{ png: Buffer; focus: string; captureMs: number }>;
  readFocus(signal?: AbortSignal): Promise<string>;
  tap(x: number, y: number, signal?: AbortSignal): Promise<void>;
  back(signal?: AbortSignal): Promise<void>;
}

export class AdbBackend implements PhoneBackend {
  constructor(private readonly command: AdbCommand) {}

  async readTree(signal?: AbortSignal) {
    const started = performance.now();
    const output = (await this.command(TREE_COMMAND, signal)).toString();
    const captureMs = Math.round(performance.now() - started);
    const processingStarted = performance.now();
    const focus = parseFocus(output);
    const tree = parseUiTree(output);
    return { tree, focus, captureMs, processingMs: Math.round(performance.now() - processingStarted) };
  }

  async readImage(signal?: AbortSignal) {
    const started = performance.now();
    const [png, state] = await Promise.all([
      this.command(SCREENSHOT_COMMAND, signal), this.command(FOCUS_COMMAND, signal),
    ]);
    return { png, focus: parseFocus(state.toString()), captureMs: Math.round(performance.now() - started) };
  }

  async readFocus(signal?: AbortSignal) { return parseFocus((await this.command(FOCUS_COMMAND, signal)).toString()); }
  async tap(x: number, y: number, signal?: AbortSignal) {
    await this.command(['shell', 'input', 'tap', String(x), String(y)], signal);
  }
  async back(signal?: AbortSignal) { await this.command(['shell', 'input', 'keyevent', 'KEYCODE_BACK'], signal); }
}
