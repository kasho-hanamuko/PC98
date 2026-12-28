export class TextGDC {
  constructor(bus, canvas) {
    this.bus = bus;
    this.canvas = canvas;
    this.canvas.width = 640;
    this.canvas.height = 400;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.imgData = this.ctx.createImageData(640, 400);
    this.pixels32 = new Uint32Array(this.imgData.data.buffer);
    this.gdcCmd = 0;
    this.gdcParams = [];
    this.scrollAddr = 0;

    // 16色アナログパレット [R, G, B] と 32bit (ABGR) キャッシュ
    this.palette = new Uint8Array(16 * 3);
    this.pal32 = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
      const hi = (i & 8) ? 255 : 170;
      this.palette[i * 3 + 0] = (i & 2) ? hi : 0; // R
      this.palette[i * 3 + 1] = (i & 4) ? hi : 0; // G
      this.palette[i * 3 + 2] = (i & 1) ? hi : 0; // B
      this.updatePal32(i);
    }
    this.palIndex = 0;
    this.vsyncCounter = 0;

    // テキスト用8色パレット (アトリビュート bit5=B, bit6=R, bit7=G -> ABGR)
    this.textPal32 = new Uint32Array([
      0xFF000000, // 0: 黒
      0xFFFF0000, // 1: 青
      0xFF0000FF, // 2: 赤
      0xFFFF00FF, // 3: 紫
      0xFF00FF00, // 4: 緑
      0xFFFFFF00, // 5: 水
      0xFF00FFFF, // 6: 黄
      0xFFFFFFFF  // 7: 白
    ]);

    // CGROM / 外字キャッシュ & フォント生成用オフスクリーンCanvas
    this.cgCodeHi = 0; // 0xA1: JIS第1バイト-0x20 (ANK時は0)
    this.cgCodeLo = 0; // 0xA3: JIS第2バイト (ANK時は文字コード)
    this.cgLine = 0;   // 0xA5: ラスタ(0-15) & L/R(bit5: 1=左, 0=右)
    this.fontCache = new Map();
    this.gaijiCache = new Map();
    this.fontCanvas = document.createElement('canvas');
    this.fontCanvas.width = 16;
    this.fontCanvas.height = 16;
    this.fontCtx = this.fontCanvas.getContext('2d', { willReadFrequently: true });
    this.jisDecoder = new TextDecoder('iso-2022-jp');

    // VSYNCステータス (0x60: テキストGDC, 0xA0: グラフィックGDC)
    const getStatus = () => {
      this.vsyncCounter++;
      return ((this.vsyncCounter >> 3) & 1) ? 0x24 : 0x04;
    };
    bus.registerIO(0x60, { onIn: getStatus, onOut: () => {} });
    bus.registerIO(0xA0, {
      onIn: getStatus,
      onOut: (v) => {
        if (this.gdcCmd === 0x70) { // SCROLL コマンドのパラメータ
          this.gdcParams.push(v);
          if (this.gdcParams.length === 2) {
            const sad1 = this.gdcParams[0] | ((this.gdcParams[1] & 0x3F) << 8);
            this.scrollAddr = (sad1 * 2) % 32000;
          }
        }
      }
    });
    bus.registerIO(0xA2, {
      onOut: (v) => {
        this.gdcCmd = v;
        this.gdcParams.length = 0;
      }
    });

    // アナログパレットポート (0xA8: 番号, 0xAA: G, 0xAC: R, 0xAE: B)
    bus.registerIO(0xA8, { onOut: (v) => { this.palIndex = v & 0x0F; } });
    bus.registerIO(0xAA, { onOut: (v) => { this.palette[this.palIndex * 3 + 1] = (v & 0x0F) * 17; this.updatePal32(this.palIndex); } });
    bus.registerIO(0xAC, { onOut: (v) => { this.palette[this.palIndex * 3 + 0] = (v & 0x0F) * 17; this.updatePal32(this.palIndex); } });
    bus.registerIO(0xAE, { onOut: (v) => { this.palette[this.palIndex * 3 + 2] = (v & 0x0F) * 17; this.updatePal32(this.palIndex); } });

    // CGROM (漢字ROM) & 外字ポート
    bus.registerIO(0xA1, { onOut: (v) => { this.cgCodeHi = v & 0x7F; } });
    bus.registerIO(0xA3, { onOut: (v) => { this.cgCodeLo = v & 0xFF; } });
    bus.registerIO(0xA5, { onOut: (v) => { this.cgLine = v & 0xFF; } });
    bus.registerIO(0xA7, { onOut: () => {} });
    bus.registerIO(0xA9, {
      onIn: () => {
        const line = this.cgLine & 0x0F;
        if (this.cgCodeHi === 0) {
          return this.getAnkGlyph(this.cgCodeLo)[line];
        }
        const glyph = this.getKanjiGlyph(this.cgCodeHi, this.cgCodeLo);
        const isLeft = (this.cgLine & 0x20) !== 0;
        return glyph[isLeft ? line : (16 + line)];
      },
      onOut: (v) => {
        this._a9Count = (this._a9Count || 0) + 1;
        if (this._a9Count === 1 || this._a9Count === 100 || this._a9Count === 1000) {
          console.error(`[GDC] 0xA9 count=${this._a9Count} hi=0x${this.cgCodeHi.toString(16)} lo=0x${this.cgCodeLo.toString(16)} val=0x${(v & 0xFF).toString(16)}`);
        }
        // 外字パターンの書き込み (0x76xx 等)
        const key = (this.cgCodeHi << 8) | this.cgCodeLo;
        let glyph = this.gaijiCache.get(key);
        if (!glyph) {
          glyph = new Uint8Array(32);
          this.gaijiCache.set(key, glyph);
        }
        const line = this.cgLine & 0x0F;
        const isLeft = (this.cgLine & 0x20) !== 0;
        glyph[isLeft ? line : (16 + line)] = v & 0xFF;
      }
    });
  }

  updatePal32(i) {
    const p = i * 3;
    this.pal32[i] = 0xFF000000 | (this.palette[p + 2] << 16) | (this.palette[p + 1] << 8) | this.palette[p];
  }

  // ANK文字 (8x16) のビットマップを取得・生成
  getAnkGlyph(code) {
    const key = code & 0xFF;
    let glyph = this.fontCache.get(key);
    if (glyph) return glyph;

    glyph = new Uint8Array(16);
    if (code >= 0x21 && code <= 0x7E) {
      const ch = String.fromCharCode(code);
      const ctx = this.fontCtx;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, 16, 16);
      ctx.fillStyle = '#FFF';
      ctx.font = '14px monospace';
      ctx.textBaseline = 'top';
      ctx.fillText(ch, 0, 1);
      const d = ctx.getImageData(0, 0, 8, 16).data;
      for (let y = 0; y < 16; y++) {
        let bits = 0;
        for (let x = 0; x < 8; x++) {
          if (d[(y * 8 + x) * 4] > 100) bits |= (0x80 >> x);
        }
        glyph[y] = bits;
      }
    }
    this.fontCache.set(key, glyph);
    return glyph;
  }

  // 漢字 (16x16: 前半16B=左半分, 後半16B=右半分) のビットマップを取得・生成
  getKanjiGlyph(hi, lo) {
    const key = 0x10000 | ((hi & 0x7F) << 8) | (lo & 0x7F);
    const gaiji = this.gaijiCache.get(((hi & 0x7F) << 8) | (lo & 0xFF));
    if (gaiji) return gaiji;

    let glyph = this.fontCache.get(key);
    if (glyph) return glyph;

    glyph = new Uint8Array(32);
    const jis1 = (hi & 0x7F) + 0x20;
    const jis2 = lo & 0x7F;
    if (jis1 >= 0x21 && jis1 <= 0x7E && jis2 >= 0x21 && jis2 <= 0x7E) {
      try {
        const bytes = new Uint8Array([0x1B, 0x24, 0x42, jis1, jis2, 0x1B, 0x28, 0x42]);
        const ch = this.jisDecoder.decode(bytes);
        if (ch && ch.length > 0) {
          const ctx = this.fontCtx;
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, 16, 16);
          ctx.fillStyle = '#FFF';
          ctx.font = '15px "MS Gothic", "Meiryo", monospace';
          ctx.textBaseline = 'top';
          ctx.fillText(ch[0], 0, 0);
          const d = ctx.getImageData(0, 0, 16, 16).data;
          for (let y = 0; y < 16; y++) {
            let left = 0, right = 0;
            for (let x = 0; x < 8; x++) {
              if (d[(y * 16 + x) * 4] > 100) left |= (0x80 >> x);
              if (d[(y * 16 + x + 8) * 4] > 100) right |= (0x80 >> x);
            }
            glyph[y] = left;
            glyph[16 + y] = right;
          }
        }
      } catch (e) {}
    }
    this.fontCache.set(key, glyph);
    return glyph;
  }

  render() {
    const v = this.bus.gvram[this.bus.dispPage];
    const pixels32 = this.pixels32;
    const pal32 = this.pal32;

    // 1. グラフィックVRAM描画
    let dst = 0;
    const base = this.scrollAddr;
    for (let i = 0; i < 32000; i++) {
      const off = (base + i) % 32000;
      const b0 = v[off];
      const b1 = v[0x08000 + off];
      const b2 = v[0x10000 + off];
      const b3 = v[0x18000 + off];

      if ((b0 | b1 | b2 | b3) === 0) {
        const bg = pal32[0];
        pixels32[dst++] = bg; pixels32[dst++] = bg;
        pixels32[dst++] = bg; pixels32[dst++] = bg;
        pixels32[dst++] = bg; pixels32[dst++] = bg;
        pixels32[dst++] = bg; pixels32[dst++] = bg;
        continue;
      }

      for (let bit = 7; bit >= 0; bit--) {
        const c = ((b0 >> bit) & 1)
                | (((b1 >> bit) & 1) << 1)
                | (((b2 >> bit) & 1) << 2)
                | (((b3 >> bit) & 1) << 3);
        pixels32[dst++] = pal32[c];
      }
    }

    // 2. テキストVRAM (0xA0000〜0xA3FFF) の重ね合わせ描画 (80桁 x 25行)
    const ram = this.bus.ram;
    const textPal32 = this.textPal32;
    for (let row = 0; row < 25; row++) {
      const rowBaseY = row * 16;
      for (let col = 0; col < 80; col++) {
        const idx = (row * 80 + col) * 2;
        const attr = ram[0xA2000 + idx];
        if ((attr & 0x01) === 0) continue; // 非表示

        const lo = ram[0xA0000 + idx];
        const hi = ram[0xA0000 + idx + 1];
        const rev = (attr & 0x04) !== 0;
        if (hi === 0 && (lo === 0x00 || lo === 0x20) && !rev) continue; // 透明スペース

        const color = textPal32[(attr >> 5) & 7];
        const baseX = col * 8;

        let glyph, offset;
        if (hi === 0) {
          glyph = this.getAnkGlyph(lo);
          offset = 0;
        } else {
          // PC-98 TRAMの漢字: lo=JIS第1バイト-0x20 (bit7=1で右半分), hi=JIS第2バイト
          glyph = this.getKanjiGlyph(lo & 0x7F, hi & 0x7F);
          offset = (lo & 0x80) ? 16 : 0;
        }

        for (let y = 0; y < 16; y++) {
          let bits = glyph[offset + y];
          if (rev) bits = (~bits) & 0xFF;
          if (bits === 0) continue;
          const lineStart = (rowBaseY + y) * 640 + baseX;
          for (let x = 0; x < 8; x++) {
            if (bits & (0x80 >> x)) {
              pixels32[lineStart + x] = color;
            }
          }
        }
      }
    }

    this.ctx.putImageData(this.imgData, 0, 0);
  }
}
