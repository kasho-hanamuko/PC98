export class SystemBus {
  constructor() {
    this.ram = new Uint8Array(0x100000);
    this.ioOutHandlers = new Map();
    this.ioInHandlers = new Map();
    // GRCG (グラフィックチャージャー)
    this.grcgMode = 0;
    this.grcgTile = new Uint8Array(4);
    this.grcgTileIdx = 0;
    this.registerIO(0x7C, { onOut: (v) => { this.grcgMode = v; this.grcgTileIdx = 0; } });
    this.registerIO(0x7E, { onOut: (v) => { this.grcgTile[this.grcgTileIdx] = v; this.grcgTileIdx = (this.grcgTileIdx + 1) & 3; } });
    this.registerIO(0x5F, { onOut: () => {} }); // 0.6usウェイトポート
    // グラフィックVRAM 2ページ分 (各128KB: B, R, G, I の4プレーン x 32KB)
    this.gvram = [new Uint8Array(0x20000), new Uint8Array(0x20000)];
    this.dispPage = 0; // 0xA4: 表示ページ
    this.drawPage = 0; // 0xA6: CPU描画ページ
    this.registerIO(0xA4, { onOut: (v) => {
      if (this.dispPage !== (v & 1)) console.log('[GDC] Page flip -> ' + (v & 1));
      this.dispPage = v & 1;
    } });
    this.registerIO(0xA6, { onOut: (v) => { this.drawPage = v & 1; } });
    // PIC (割り込みコントローラ) と VSYNC割り込みトリガの受け皿
    this.registerIO(0x00, { onIn: () => 0x00, onOut: () => {} }); // マスタPIC (EOI)
    this.registerIO(0x08, { onIn: () => 0x00, onOut: () => {} }); // スレーブPIC (EOI)
    this.registerIO(0x64, { onOut: () => {} });                   // VSYNC割り込み再許可
    // FM音源ポート (0xFFを返して「音源なし」として扱う)
    this.registerIO(0x188, { onIn: () => 0xFF, onOut: () => {} });
    this.registerIO(0x18A, { onIn: () => 0xFF, onOut: () => {} });
    // PICマスク・PITタイマー・システムポートの仮受け皿
    this.registerIO(0x02, { onIn: () => 0x00, onOut: () => {} });
    this.registerIO(0x68, { onOut: () => {} });
    this.registerIO(0x6A, { onOut: () => {} });
    this.registerIO(0x71, { onOut: () => {} });
    this.registerIO(0x77, { onOut: () => {} });
    for (let p = 0x4A0; p <= 0x4AF; p++) {
      this.registerIO(p, { onOut: () => {} });
    }
  }

  registerIO(port, { onIn, onOut }) {
    if (onIn) this.ioInHandlers.set(port, onIn);
    if (onOut) this.ioOutHandlers.set(port, onOut);
  }

  memRead8(addr) {
    addr &= 0xFFFFF;
    if (addr >= 0xA8000 && addr < 0xC0000) return this.gvram[this.drawPage][addr - 0xA8000];
    if (addr >= 0xE0000 && addr < 0xE8000) return this.gvram[this.drawPage][0x18000 + (addr - 0xE0000)];
    return this.ram[addr];
  }
  memWrite8(addr, val) {
    addr &= 0xFFFFF;
    val &= 0xFF;

    const isG0 = (addr >= 0xA8000 && addr < 0xC0000);
    const isG3 = (addr >= 0xE0000 && addr < 0xE8000);

    if (isG0 || isG3) {
      const page = this.gvram[this.drawPage];
      if (this.grcgMode & 0x80) {
        const off = addr & 0x7FFF;
        const isRMW = (this.grcgMode & 0x40) !== 0;
        for (let p = 0; p < 4; p++) {
          if ((this.grcgMode & (1 << p)) === 0) {
            const idx = (p * 0x8000) + off;
            if (isRMW) page[idx] = (page[idx] & ~val) | (this.grcgTile[p] & val);
            else page[idx] = this.grcgTile[p];
          }
        }
      } else {
        page[isG0 ? (addr - 0xA8000) : (0x18000 + (addr - 0xE0000))] = val;
      }
      return;
    }

    this.ram[addr] = val;
  }

  memRead16(addr) {
    return this.memRead8(addr) | (this.memRead8(addr + 1) << 8);
  }
  memWrite16(addr, val) {
    this.memWrite8(addr, val & 0xFF);
    this.memWrite8(addr + 1, (val >> 8) & 0xFF);
  }

  ioIn8(port) {
    const h = this.ioInHandlers.get(port);
    if (h) return h() & 0xFF;
    console.warn(`[BUS] Unimplemented IO IN  port=0x${port.toString(16)}`);
    return 0xFF;
  }

  ioOut8(port, val) {
    const h = this.ioOutHandlers.get(port);
    if (h) { h(val & 0xFF); return; }
    console.warn(`[BUS] Unimplemented IO OUT port=0x${port.toString(16)} val=0x${val.toString(16)}`);
  }
}
