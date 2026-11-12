import type { PhoneScreenshot } from '@orbit/phone-host';

export interface PhoneScreenshotter {
  screenshot(signal?: AbortSignal): Promise<PhoneScreenshot>;
}
