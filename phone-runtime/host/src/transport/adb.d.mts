export function selectDevice(serial?: string): Promise<string>;
export function forwardPhone(localPort: number, devicePort: number, serial?: string): Promise<void>;
export function parsePort(value: unknown): number;
