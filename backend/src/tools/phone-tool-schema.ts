import { Type } from 'typebox';

/** 模型可见的观察基准；设备层快照 ID 不暴露给模型。 */
export const observationId = Type.String({ minLength: 1,
  description: '最新 actionable=true 观察的 ID；本次动作只对该观察有效，旧观察的坐标与状态不可复用。' });
