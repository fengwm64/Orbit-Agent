import type { PhoneObservation } from '@orbit/phone-host';

/** 工具只依赖观察能力；具体 HTTP 和 USB 传输由 phone-host 承担。 */
export interface PhoneObserver {
  observe(signal?: AbortSignal): Promise<PhoneObservation>;
}
