import { Type } from 'typebox';

/** 模型可见的观察基准；设备层快照 ID 不暴露给模型。 */
export const observationId = Type.String({ minLength: 1,
  description: '最近一次工具返回的观察 ID，该观察须标为「可操作：是」。' });

/** 截图宽高的具体数值随观察返回，Schema 只约束非负；上界由观察运行时按当前截图校验。 */
export const imageX = (target: string) => Type.Number({ minimum: 0,
  description: `${target}距当前截图左边缘的像素数，小于截图宽度。` });
export const imageY = (target: string) => Type.Number({ minimum: 0,
  description: `${target}距当前截图上边缘的像素数，小于截图高度。` });
