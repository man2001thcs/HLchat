export const stickerTypes = 'image/png,image/webp,image/jpeg,image/gif';
export const stickerMax = 512 * 1024;

export async function prepareSticker(file: File): Promise<File> {
  if (!stickerTypes.split(',').includes(file.type) || !file.size) throw new Error('format');
  if (file.size > 32 * 1024 * 1024) throw new Error('size');
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error('format'); });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 512;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('format');
    const scale = 512 / Math.max(bitmap.width, bitmap.height);
    const width = bitmap.width * scale;
    const height = bitmap.height * scale;
    context.drawImage(bitmap, (512 - width) / 2, (512 - height) / 2, width, height);
    for (const quality of [0.92, 0.75, 0.5, 0.25]) {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', quality));
      if (blob?.type !== 'image/webp') throw new Error('format');
      if (blob.size <= stickerMax) return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.webp', { type: blob.type });
    }
    throw new Error('size');
  } finally {
    bitmap.close();
  }
}
