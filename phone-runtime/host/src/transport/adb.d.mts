export function listDevices(): Promise<string[]>;
export function selectDevice(serial?: string): Promise<string>;
export function forwardPhone(localPort: number, devicePort: number, serial?: string, options?: {
  healthUrl?: string; timeoutMs?: number; requireHealthy?: boolean;
}): Promise<string>;
export function parsePort(value: unknown): number;
