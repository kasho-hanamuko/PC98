export class TextGDC {
  constructor(bus, canvas) {
    this.bus = bus;
    this.canvas = canvas;
    this.canvas.width = 640;
    this.canvas.height = 400;
    this.ctx = canvas.getContext('2d');
    this.imgData = this.ctx.createImageData(640, 400);

    // 16色アナログパレット [R, G, B] (初期値は標準デジタル16色)
    this.palette = new Uint8Array(16 * 3);
    for (let i = 0; i < 16; i++) {
      const hi = (i & 8) ? 255 : 170;
      this.palette[i * 3 + 0] = (i & 2) ? hi : 0; // R
      this.palette[i * 3 + 1] = (i & 4) ? hi : 0; // G
      this.palette[i * 3 + 2] = (i & 1) ? hi : 0; // B
    }
    this.palIndex = 0;
    this.vsyncCounter = 0;

    // VSYNCステータス (0x60: テキストGDC, 0xA0: グラフィックGDC)
    // bit5 (0x20) を定期的に切り替えてVSYNC待ちループを抜けさせる
    const getStatus = () => {
      this.vsyncCounter++;
      return ((this.vsyncCounter >> 3) & 1) ? 0x24 : 0x04;
    };
    bus.registerIO(0x60, { onIn: getStatus, onOut: () => {} });
    bus.registerIO(0xA0, { onIn: getStatus, onOut: () => {} });

    // アナログパレットポート (0xA8: 番号, 0xAA: G, 0xAC: R, 0xAE: B)
    bus.registerIO(0xA8, { onOut: (v) => { this.palIndex = v & 0x0F; } });
    bus.registerIO(0xAA, { onOut: (v) => { this.palette[this.palIndex * 3 + 1] = (v & 0x0F) * 17; } });
    bus.registerIO(0xAC, { onOut: (v) => { this.palette[this.palIndex * 3 + 0] = (v & 0x0F) * 17; } });
    bus.registerIO(0xAE, { onOut: (v) => { this.palette[this.palIndex * 3 + 2] = (v & 0x0F) * 17; } });

    // CGROM(漢字ROM)ポートの仮受け皿
    bus.registerIO(0xA1, { onOut: () => {} });
    bus.registerIO(0xA3, { onOut: () => {} });
    bus.registerIO(0xA5, { onOut: () => {} });
    bus.registerIO(0xA9, { onIn: () => 0x00 });
  }

  render() {
    this.dbgFrame = (this.dbgFrame || 0) + 1;
    let palSum = 0;
    for (let i = 0; i < 48; i++) palSum += this.palette[i];

    if (this.dbgFrame % 60 === 0) {
      let nz0 = 0, nz1 = 0;
      for (let i = 0; i < 0x20000; i++) {
        if (this.bus.gvram[0][i]) nz0++;
        if (this.bus.gvram[1][i]) nz1++;
      }
      console.log('[GDC] disp=' + this.bus.dispPage + ' draw=' + this.bus.drawPage + ' nz0=' + nz0 + ' nz1=' + nz1 + ' palSum=' + palSum);
    }

    const v0 = this.bus.gvram[0];
    const v1 = this.bus.gvram[1];
    const pixels = this.imgData.data;
    const pal = this.palette;

    let dst = 0;
    for (let y = 0; y < 400; y++) {
      const rowOff = y * 80;
      for (let xByte = 0; xByte < 80; xByte++) {
        const off = rowOff + xByte;
        // 確認用：表画面と裏画面を重ねて取得
        const b0 = v0[0x00000 + off] | v1[0x00000 + off];
        const b1 = v0[0x08000 + off] | v1[0x08000 + off];
        const b2 = v0[0x10000 + off] | v1[0x10000 + off];
        const b3 = v0[0x18000 + off] | v1[0x18000 + off];

        for (let bit = 7; bit >= 0; bit--) {
          const c = ((b0 >> bit) & 1)
                  | (((b1 >> bit) & 1) << 1)
                  | (((b2 >> bit) & 1) << 2)
                  | (((b3 >> bit) & 1) << 3);
          if (palSum === 0 && c !== 0) {
            // パレットが全黒のときだけ仮の白で表示
            pixels[dst++] = 255;
            pixels[dst++] = 255;
            pixels[dst++] = 255;
            pixels[dst++] = 255;
          } else {
            const p = c * 3;
            pixels[dst++] = pal[p];
            pixels[dst++] = pal[p + 1];
            pixels[dst++] = pal[p + 2];
            pixels[dst++] = 255;
          }
        }
      }
    }

    this.ctx.putImageData(this.imgData, 0, 0);
  }
}