import { useCallback, useEffect, useState } from 'react';
import { api } from '../app/api';

export interface PhoneDeviceItem {
  serial: string;
  model?: string;
  orbit: boolean;
  active: boolean;
}

export function usePhoneDevices(enabled: boolean) {
  const [devices, setDevices] = useState<PhoneDeviceItem[]>();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState('');

  const refreshDevices = useCallback(async () => {
    try {
      const response = await api.phoneDevices();
      setDevices(response.devices);
      setSelected(response.active);
    } catch {
      setDevices(undefined);
    }
  }, []);

  const switchDevice = useCallback(async (serial: string): Promise<boolean> => {
    setError('');
    try {
      await api.setPhoneDevice(serial);
      await refreshDevices();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  }, [refreshDevices]);

  useEffect(() => {
    if (!enabled) return;
    void refreshDevices();
  }, [enabled, refreshDevices]);

  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(''), 3500);
    return () => clearTimeout(timer);
  }, [error]);

  return { devices, selected, error, refreshDevices, switchDevice };
}
