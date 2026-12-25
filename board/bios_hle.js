// bios_hle.js の修正例
export class BiosHLE {
  constructor(bus, keyboard, fdc, dos) {
    this.bus = bus;
    this.keyboard = keyboard;
    this.fdc = fdc;
    this.dos = dos;
    this.keyQueue = [];
  }

  handleInt(vec, cpu) {
  if (vec === 0x21) return false; // INT 21h は DosHLE に任せる
  const ah = cpu.getReg8(4);
    // ...

  // キー入力を外部から渡す場合用
  pushKey(code) {
    this.keyQueue.push(code);
  }

  handleInt(vec, cpu) {
    if (vec === 0x21) return false; // INT 21h は DosHLE に任せる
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

          case 0x02: // シフトキー状態取得
            cpu.setReg8(0, 0x00); // AL = 0
            return true;

          case 0x04: // キーグループ状態取得
            cpu.setReg8(4, 0x00); // AH = 0 (押下なし)
            return true;

          case 0x0A: // テキスト画面モード設定
          case 0x0C: // テキスト表示開始
          case 0x0D: // テキスト表示停止
          case 0x10: // カーソル形状設定
          case 0x11: // カーソル表示
          case 0x12: // カーソル消去
          case 0x13: // カーソル位置設定
          case 0x16: // テキストVRAM初期化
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
