import { resizeImage } from '@earendil-works/pi-coding-agent';
import { harnessConfig } from '../app/harness-config.js';

export interface ImageFit { width: number; height: number }
export interface ModelImage extends ImageFit { base64: string }

/**
 * 计算适配模型图像上限的最大尺寸：保持宽高比，同时受长边与总像素预算约束，且从不放大。
 * 与 API 侧的 compute_max_api_fit 等价；返回值为向下取整的像素尺寸。
 */
export function computeApiFit(nativeWidth: number, nativeHeight: number): ImageFit {
  if (!Number.isFinite(nativeWidth) || !Number.isFinite(nativeHeight) || nativeWidth < 1 || nativeHeight < 1)
    throw new Error('截图像素尺寸必须为正的有限数。');
  const { maxLongEdge, maxPixels } = harnessConfig.image;
  const aspect = nativeWidth / nativeHeight;
  const heightFromPixels = Math.sqrt(maxPixels / aspect);
  const widthFromPixels = heightFromPixels * aspect;

  let width: number, height: number;
  if (nativeWidth >= nativeHeight) {
    width = Math.min(widthFromPixels, maxLongEdge);
    height = width / aspect;
  } else {
    height = Math.min(heightFromPixels, maxLongEdge);
    width = height * aspect;
  }
  width = Math.min(width, nativeWidth);
  height = Math.min(height, nativeHeight);
  if (width < 1 || height < 1) throw new Error('按图像上限计算出的截图尺寸无效。');
  return { width: Math.floor(width), height: Math.floor(height) };
}

/**
 * 用 PiAgent SDK 原生图像缩放（Photon worker）产出 PNG Base64。
 * maxBytes 设为极大值，使 SDK 始终采用其首选候选 PNG，不降级为 JPEG 或二次缩小尺寸。
 */
export async function fitModelImage(bytes: Uint8Array, native: ImageFit): Promise<ModelImage> {
  const fit = computeApiFit(native.width, native.height);
  if (fit.width === native.width && fit.height === native.height)
    return { base64: Buffer.from(bytes).toString('base64'), ...fit };
  const resized = await resizeImage(bytes, 'image/png', {
    maxWidth: fit.width, maxHeight: fit.height,
    maxBytes: Number.MAX_SAFE_INTEGER, jpegQuality: 100,
  });
  if (!resized || resized.mimeType !== 'image/png')
    throw new Error('观察截图缩放失败：PiAgent SDK 未返回 PNG 图像。');
  return { base64: resized.data, width: resized.width, height: resized.height };
}
