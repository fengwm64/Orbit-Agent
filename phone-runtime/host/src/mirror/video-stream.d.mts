import type { Socket } from 'node:net';
export function openVideoStream(options?: {
  serial?: string;
  signal?: AbortSignal;
  log?: (message: string) => void;
}): Promise<{ serial: string; socket: Socket; close(): Promise<void> }>;
