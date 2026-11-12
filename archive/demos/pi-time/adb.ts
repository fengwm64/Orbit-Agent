// 兼容原来的导入路径。实现按职责拆分在 phone/ 下。
export { AdbDevice } from './phone/device.js';
export type { AdbCommand, DeviceOptions, Observation, ObservationMode, ScreenElement } from './phone/types.js';
