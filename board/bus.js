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
    this.registerIO(0xA4, { onOut: (v) => { this.dispPage = v & 1; } });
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
    this.registerIO(0x71, { onOut: () => {} });
    this.registerIO(0x77, { onOut: () => {} });

    // EGC (拡張グラフィックチャージャー)
    this.egc = {
      enabled: false,
      access: 0xFFF0, // 0x4A0: プレーンマスク (bit0-3: 0=有効, 1=無効)
      fgbg: 0x00FF,   // 0x4A2: FGC/BGCソース選択
      mode: 0x0000,   // 0x4A4: モード & ROP (下位8bit)
      fgc: 0x0000,    // 0x4A6: 前景色 (4bit)
      mask: 0xFFFF,   // 0x4A8: 書き込みビットマスク
      bgc: 0x0000,    // 0x4AA: 背景色 (4bit)
      sft: 0x0000,    // 0x4AC: シフト設定
      leng: 0x000F,   // 0x4AE: ビット長
      pat: [new Uint8Array(4), new Uint8Array(4)] // [0]:偶数バイト, [1]:奇数バイト (16bit転送対応)
    };

    // ポート 0x6A: モードF/F2
    // 0x07: EGC切替許可, 0x06: 切替禁止, 0x05: EGC有効, 0x04: EGC無効
    this.egc.modifiable = false;
    this.registerIO(0x6A, {
      onOut: (v) => {
        if (v === 0x07) this.egc.modifiable = true;
        else if (v === 0x06) this.egc.modifiable = false;
        else if (v === 0x05 && this.egc.modifiable) this.egc.enabled = true;
        else if (v === 0x04 && this.egc.modifiable) this.egc.enabled = false;
      }
    });

    // EGCレジスタ (0x4A0〜0x4AF)
    const regEgc16 = (port, key) => {
      this.registerIO(port, {
        onOut: (v) => {
          if (!this.loggedPorts.has('EGC_USE')) {
            this.loggedPorts.add('EGC_USE');
            console.error(`[EGC REG] port=0x${port.toString(16)} val=0x${v.toString(16)} enabled=${this.egc.enabled} grcg=0x${this.grcgMode.toString(16)}`);
          }
          this.egc[key] = (this.egc[key] & 0xFF00) | (v & 0xFF);
        }
      });
      this.registerIO(port + 1, { onOut: (v) => { this.egc[key] = (this.egc[key] & 0x00FF) | ((v & 0xFF) << 8); } });
    };
    regEgc16(0x4A0, 'access');
    regEgc16(0x4A2, 'fgbg');
    regEgc16(0x4A4, 'mode');
    regEgc16(0x4A6, 'fgc');
    regEgc16(0x4A8, 'mask');
    regEgc16(0x4AA, 'bgc');
    regEgc16(0x4AC, 'sft');
    regEgc16(0x4AE, 'leng');

    this.loggedPorts = new Set();
    this.loggedEgcModes = new Set();
  }

  registerIO(port, { onIn, onOut }) {
    if (onIn) this.ioInHandlers.set(port, onIn);
    if (onOut) this.ioOutHandlers.set(port, onOut);
  }

  // EGC経由のVRAM読み込み (4プレーン分をpatにロード)
  // EGC経由のVRAM読み込み (4プレーン分をpatにロード)
  egcRead8(vram, off) {
    const lane = off & 1;
    this.egc.pat[lane][0] = vram[off];
    this.egc.pat[lane][1] = vram[0x08000 + off];
    this.egc.pat[lane][2] = vram[0x10000 + off];
    this.egc.pat[lane][3] = vram[0x18000 + off];
    const readPlane = (this.egc.fgbg >> 8) & 3;
    return vram[readPlane * 0x8000 + off];
  }

  // EGC経由のVRAM書き込み (ROP演算＋ビットマスク)
  egcWrite8(vram, off, val) {
    // egcWrite8 の先頭に追加
    const modeKey = `${this.egc.mode.toString(16)}_${this.egc.fgbg.toString(16)}_${this.egc.sft.toString(16)}`;
    if (!this.loggedEgcModes.has(modeKey)) {
      this.loggedEgcModes.add(modeKey);
      console.error(`[EGC] mode=0x${this.egc.mode.toString(16)} fgbg=0x${this.egc.fgbg.toString(16)} sft=0x${this.egc.sft.toString(16)} leng=0x${this.egc.leng.toString(16)}`);
    }
    const egc = this.egc;
    const lane = off & 1;
    const rop = egc.mode & 0xFF;
    const ope = (egc.mode >> 11) & 3;
    const fgbgMode = (egc.fgbg >> 13) & 3;
    const mask = lane ? ((egc.mask >> 8) & 0xFF) : (egc.mask & 0xFF);
    const S = val & 0xFF;

    for (let p = 0; p < 4; p++) {
      if (egc.access & (1 << p)) continue; // プレーン無効

      const addr = p * 0x8000 + off;
      const D = vram[addr];
      let P;
      if (fgbgMode === 1)      P = (egc.bgc & (1 << p)) ? 0xFF : 0x00;
      else if (fgbgMode === 2) P = (egc.fgc & (1 << p)) ? 0xFF : 0x00;
      else                     P = egc.pat[lane][p];

      let out;
      if (ope === 0) {
        out = (fgbgMode === 1 || fgbgMode === 2) ? P : S;
      } else {
        // 3入力ROP (P=Pattern, S=Source/CPU, D=Dest/VRAM)
        out = 0;
        if (rop & 0x80) out |= (P & S & D);
        if (rop & 0x40) out |= (P & S & ~D);
        if (rop & 0x20) out |= (P & ~S & D);
        if (rop & 0x10) out |= (P & ~S & ~D);
        if (rop & 0x08) out |= (~P & S & D);
        if (rop & 0x04) out |= (~P & S & ~D);
        if (rop & 0x02) out |= (~P & ~S & D);
        if (rop & 0x01) out |= (~P & ~S & ~D);
        out &= 0xFF;
      }
      vram[addr] = (D & ~mask) | (out & mask);
    }
  }

  memRead8(addr) {
    addr &= 0xFFFFF;
    const isG0 = (addr >= 0xA8000 && addr < 0xC0000);
    const isG3 = (addr >= 0xE0000 && addr < 0xE8000);

    if (isG0 || isG3) {
      const page = this.gvram[this.drawPage];
      if (this.egc.enabled && (this.grcgMode & 0x80)) {
        return this.egcRead8(page, addr & 0x7FFF);
      }
      return page[isG0 ? (addr - 0xA8000) : (0x18000 + (addr - 0xE0000))];
    }
    return this.ram[addr];
  }

  memWrite8(addr, val) {
    if (!this._loggedCgWin && addr >= 0xA4000 && addr < 0xA5000 && val !== 0) {
      this._loggedCgWin = true;
      console.error(`[BUS] CG Window write: addr=0x${addr.toString(16)} val=0x${val.toString(16)}`);
    }
    addr &= 0xFFFFF;
    val &= 0xFF;

    const isG0 = (addr >= 0xA8000 && addr < 0xC0000);
    const isG3 = (addr >= 0xE0000 && addr < 0xE8000);

    if (isG0 || isG3) {
      const page = this.gvram[this.drawPage];
      if (this.egc.enabled && (this.grcgMode & 0x80)) {
        this.egcWrite8(page, addr & 0x7FFF, val);
        return;
      }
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
    addr &= 0xFFFFF;
    if (addr < 0xA7FFF || addr >= 0xE8000) {
      return this.ram[addr] | (this.ram[(addr + 1) & 0xFFFFF] << 8);
    }
    return this.memRead8(addr) | (this.memRead8(addr + 1) << 8);
  }

  memWrite16(addr, val) {
    addr &= 0xFFFFF;
    if (addr < 0xA7FFF || addr >= 0xE8000) {
      this.ram[addr] = val & 0xFF;
      this.ram[(addr + 1) & 0xFFFFF] = (val >> 8) & 0xFF;
      return;
    }
    this.memWrite8(addr, val & 0xFF);
    this.memWrite8(addr + 1, (val >> 8) & 0xFF);
  }

  ioIn8(port) {
    const h = this.ioInHandlers.get(port);
    if (h) return h() & 0xFF;
    return 0xFF;
  }

  // ioOut8 を以下に置き換え
  ioOut8(port, val) {
    const h = this.ioOutHandlers.get(port);
    if (h) { h(val & 0xFF); return; }
    if (!this.loggedPorts.has(port)) {
      this.loggedPorts.add(port);
      console.error(`[IO OUT] Unhandled port=0x${port.toString(16)} val=0x${(val & 0xFF).toString(16)}`);
    }
  }
}
