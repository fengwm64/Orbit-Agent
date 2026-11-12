export interface PreparedImage {
  data: Buffer;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  deviceWidth: number;
  deviceHeight: number;
}

// 图像处理按需加载；只使用 XML 的回合无需加载 WASM 或编码图片。
export async function prepareImage(png: Buffer, maxEdge = 1280, quality = 75): Promise<PreparedImage> {
  if (png.length < 24 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('截图返回值不是 PNG');
  }
  if (!Number.isInteger(maxEdge) || maxEdge < 280 || !Number.isInteger(quality) || quality < 1 || quality > 100) {
    throw new Error('图像尺寸或质量参数无效');
  }
  const deviceWidth = png.readUInt32BE(16);
  const deviceHeight = png.readUInt32BE(20);
  if (!deviceWidth || !deviceHeight) throw new Error('截图尺寸无效');
  const scale = Math.min(1, maxEdge / Math.max(deviceWidth, deviceHeight));
  const width = Math.max(1, Math.round(deviceWidth * scale));
  const height = Math.max(1, Math.round(deviceHeight * scale));
  const { PhotonImage, resize, SamplingFilter } = await import('@silvia-odwyer/photon-node');
  const original = PhotonImage.new_from_byteslice(png);
  let resized: InstanceType<typeof PhotonImage> | undefined;
  try {
    const image = scale < 1 ? (resized = resize(original, width, height, SamplingFilter.Triangle)) : original;
    return { data: Buffer.from(image.get_bytes_jpeg(quality)), mimeType: 'image/jpeg', width, height, deviceWidth, deviceHeight };
  } finally {
    resized?.free();
    original.free();
  }
}
