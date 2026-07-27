// icon.svg を Chrome 拡張用の PNG（16/32/48/128px）に書き出す。
// 使い方: node icons/render.js
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const dir = __dirname;
const svg = fs.readFileSync(path.join(dir, 'icon.svg'));
const sizes = [16, 32, 48, 128];

(async () => {
  for (const size of sizes) {
    const out = path.join(dir, `icon${size}.png`);
    await sharp(svg, { density: 384 })
      .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toFile(out);
    console.log(`wrote ${out}`);
  }
})();
