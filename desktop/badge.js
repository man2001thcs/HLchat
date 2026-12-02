const { nativeImage } = require('electron');

const digits = [
  '111101101101111', '010110010010111', '111001111100111', '111001111001111',
  '101101111001001', '111100111001111', '111100111101111', '111001001001001',
  '111101111101111', '111101111001111',
];

function badgeImage(count, icon) {
  const size = icon ? 24 : 16;
  const pixels = icon ? Buffer.from(icon.resize({ width: size, height: size }).toBitmap())
    : Buffer.alloc(size * size * 4);
  const label = String(Math.min(count, 99));
  const scale = label.length === 1 ? 2 : 1;
  const left = size - 16;
  const top = size - 16;

  function pixel(x, y, blue, green, red) {
    const offset = (y * size + x) * 4;
    pixels.set([blue, green, red, 255], offset);
  }

  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      if ((x - 7.5) ** 2 + (y - 7.5) ** 2 <= 64) pixel(left + x, top + y, 40, 33, 198);
    }
  }
  const startX = left + Math.floor((16 - (4 * label.length - 1) * scale) / 2);
  const startY = top + Math.floor((16 - 5 * scale) / 2);
  for (const [index, digit] of [...label].entries()) {
    for (let y = 0; y < 5 * scale; y++) {
      for (let x = 0; x < 3 * scale; x++) {
        if (digits[digit][3 * Math.floor(y / scale) + Math.floor(x / scale)] === '1') {
          pixel(startX + index * 4 * scale + x, startY + y, 255, 255, 255);
        }
      }
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 1 });
}

module.exports = { badgeImage };
