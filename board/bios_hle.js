export class BiosHLE {
  constructor(bus, keyboard, fdc, dos) {
    this.bus = bus;
    this.keyboard = keyboard;
    this.fdc = fdc;
    this.dos = dos;
    this.keyQueue = [];
    this.keyMatrix = new Uint8Array(16); // PC-98 キーマトリクス (0x00〜0x0F)
  }

  // キー入力を外部から渡す場合用
  pushKey(code) {
    this.keyQueue.push(code);
  }

  setKey(code, isDown) {
    // ブラウザの KeyboardEvent.code -> [PC-98スキャンコード, ASCII]
    const map = {
      Escape:     [0x00, 0x1B],
      Enter:      [0x1C, 0x0D],
      Space:      [0x34, 0x20],
      KeyZ:       [0x29, 0x7A],
      KeyX:       [0x2A, 0x78],
      KeyC:       [0x2B, 0x63],
      ArrowUp:    [0x3A, 0x00],
      ArrowLeft:  [0x3B, 0x00],
      ArrowRight: [0x3C, 0x00],
      ArrowDown:  [0x3D, 0x00],
      Numpad8:    [0x43, 0x38],
      Numpad4:    [0x46, 0x34],
      Numpad5:    [0x47, 0x35],
      Numpad6:    [0x48, 0x36],
      Numpad2:    [0x4B, 0x32],
      ShiftLeft:  [0x70, 0x00],
      ShiftRight: [0x70, 0x00],
      ControlLeft:[0x74, 0x00],
    };
    const entry = map[code];
    if (!entry) return false;

    const [sc, ascii] = entry;
    const group = sc >> 3;
    const bit = 1 << (sc & 7);

    if (isDown) {
      this.keyMatrix[group] |= bit;
      if (this.keyQueue.length < 16) this.keyQueue.push((sc << 8) | ascii);
    } else {
      this.keyMatrix[group] &= ~bit;
    }

    // RAM上のBIOSキーマトリクス (0000:052Ah + group) にも反映
    this.bus.memWrite8(0x052A + group, this.keyMatrix[group]);
    return true;
  }

  handleInt(vec, cpu) {
    if (vec === 0x21 && this.dos) return this.dos.handleInt21(cpu);
    const ah = cpu.getReg8(4);

    switch (vec) {
      case 0x18: { // PC-98 キーボード・CRT BIOS
        switch (ah) {
          case 0x00: // キー入力待ち
            if (this.keyQueue.length > 0) {
              cpu.setReg16(0, this.keyQueue.shift());
            } else {
              cpu.setReg16(0, 0x0000);
            }
            return true;

          case 0x01: // キーバッファセンス (BH=0: キーなし, BH=1: キーあり)
            if (this.keyQueue.length > 0) {
              cpu.setReg16(0, this.keyQueue[0]);
              cpu.setReg8(7, 1); // BH = 1
            } else {
              cpu.setReg8(7, 0); // BH = 0
            }
            return true;

          case 0x02: { // シフトキー状態取得
            let st = 0;
            if (this.keyMatrix[0x0E] & 0x01) st |= 0x01; // Shift
            if (this.keyMatrix[0x0E] & 0x10) st |= 0x10; // Ctrl
            cpu.setReg8(0, st); // AL
            return true;
          }

          case 0x04: { // キーグループ状態取得 (AL=グループ番号 -> AH=押下ビット)
            const group = cpu.getReg8(0) & 0x0F;
            cpu.setReg8(4, this.keyMatrix[group]); // AH
            return true;
          }

          case 0x0A: // テキスト画面モード設定
          case 0x0C: // テキスト表示開始
          case 0x0D: // テキスト表示停止
          case 0x10: // カーソル形状設定
          case 0x11: // カーソル表示
          case 0x12: // カーソル消去
          case 0x13: // カーソル位置設定
          case 0x16: // テキストVRAM初期化
          case 0x1A: { // 外字パターン定義 (DX=JISコード, BX:CX=パターンバッファ)
            const dx = cpu.regs[2];
            const bx = cpu.regs[3];
            const cx = cpu.regs[1];
            const hi = (((dx >> 8) & 0xFF) - 0x20) & 0x7F;
            const lo = dx & 0xFF;
            const base = ((bx << 4) + cx) & 0xFFFFF;
            const bus = cpu.bus;

            bus.ioOut8(0xA1, hi);
            bus.ioOut8(0xA3, lo);
            for (let y = 0; y < 16; y++) {
                // 左半分 (bit5 = 1)
                bus.ioOut8(0xA5, 0x20 | y);
                bus.ioOut8(0xA9, bus.memRead8(base + 2 + y * 2));
                // 右半分 (bit5 = 0)
                bus.ioOut8(0xA5, y);
                bus.ioOut8(0xA9, bus.memRead8(base + 2 + y * 2 + 1));
            }
            if (!this._loggedInt18Gaiji) {
                this._loggedInt18Gaiji = true;
                console.error(`[BIOS] INT 18h AH=1A Gaiji: DX=0x${dx.toString(16)}`);
            }
            return true;
            }
          case 0x40: // グラフィック表示開始
          case 0x41: // グラフィック表示停止
          case 0x42: // グラフィック画面モード設定
            return true;

          default:
            console.warn('[BIOS] Unhandled INT 0x18 AH=0x' + ah.toString(16));
            return true;
        }
      }

      case 0x1C: { // PC-98 タイマー・カレンダBIOS
        if (ah === 0x00) {
          // 時刻取得 (ES:BX に6バイトのBCD日時を書き込む)
          const addr = cpu.phys(cpu.sregs[0], cpu.regs[3]);
          const bcd = [0x98, 0x85, 0x14, 0x00, 0x00, 0x00]; // 1998/08/14 00:00:00
          for (let i = 0; i < 6; i++) this.bus.memWrite8(addr + i, bcd[i]);
          return true;
        }
        console.warn('[BIOS] Unhandled INT 0x1c AH=0x' + ah.toString(16));
        return true;
      }

      default:
        console.warn('[BIOS] Unhandled INT 0x' + vec.toString(16) + ' AH=0x' + ah.toString(16));
        return true;
    }
  }

  // 呼び出し元のメソッド名が異なっていた場合の互換用
  handleInterrupt(vec, cpu) {
    return this.handleInt(vec, cpu);
  }
}
