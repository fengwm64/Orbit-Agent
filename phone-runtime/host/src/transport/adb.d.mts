export function listDevices(): Promise<string[]>;
export function listDevicesDetailed(): Promise<{ serial: string; model?: string }[]>;
export function selectDevice(serial?: string): Promise<string>;
export function forwardPhone(localPort: number, devicePort: number, serial?: string, options?: {
  healthUrl?: string; timeoutMs?: number; requireHealthy?: boolean; force?: boolean;
}): Promise<string>;
export function parsePort(value: unknown): number;
export function ensureAccessibility(localPort: number, serial?: string, options?: {
  timeoutMs?: number;
}): Promise<boolean>;
