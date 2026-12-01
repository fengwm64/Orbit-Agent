import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PhoneScreenshot } from '@orbit/phone-host';
import type { ScreenshotPersister } from './runtime.js';

/** 观察截图暂存目录（相对 backend 运行目录，整体 gitignored）；将来 L4 Artifact Store 统一收编。 */
export const SCREENSHOT_STAGING_DIR = '.data/phone-screenshots';

/** L5 内部落盘构件：把观察截图按会话目录落盘；只落盘，不知道观察/设备/装配的任何语义。 */
export class PhoneScreenshotStaging implements ScreenshotPersister {
  constructor(private readonly sessionId: string, private readonly root = SCREENSHOT_STAGING_DIR) {}

  /** best-effort：成功返回落盘相对路径；失败只警告并返回 undefined，绝不影响观察结果返回模型。 */
  async persist(screenshot: PhoneScreenshot): Promise<string | undefined> {
    try {
      // metadata.snapshotId 是每次截图的设备端唯一 ID（UUID），与 captureId 一一对应。
      const file = join(this.root, this.sessionId, `${screenshot.metadata.snapshotId}.png`);
      await mkdir(join(this.root, this.sessionId), { recursive: true });
      await writeFile(file, Buffer.from(screenshot.data));
      return file;
    } catch (error) {
      console.warn(`[phone] 观察截图落盘失败（不影响观察返回）：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }
}
