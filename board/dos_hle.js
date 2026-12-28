export class DosHLE {
  constructor(bus) {
    this.bus = bus;
    this.files = new Map();
    this.handles = new Map();
    this.nextHandle = 5;
    this.nextFreeSeg = 0x4000;
  }

  mountFiles(fileEntries) {
    this.files.clear();
    this.handles.clear();
    this.nextHandle = 5;
    for (const { name, data } of fileEntries) {
      this.files.set(name.toUpperCase(), data);
    }
    console.log('[DOS] Mounted ' + this.files.size + ' files:', [...this.files.keys()]);
  }

  loadExe(filename, cpu) {
    const data = this.files.get(filename.toUpperCase());
    if (!data) {
      console.error('[DOS] File not found: ' + filename);
      return false;
    }

    if (data[0] !== 0x4D || data[1] !== 0x5A) {
      console.error('[DOS] Not a valid MZ EXE file: ' + filename);
      return false;
    }

    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const relocCount = view.getUint16(6, true);
    const headerParas = view.getUint16(8, true);
    const initSS = view.getUint16(14, true);
    const initSP = view.getUint16(16, true);
    const initIP = view.getUint16(20, true);
    const initCS = view.getUint16(22, true);
    const relocOffset = view.getUint16(24, true);

    const headerSize = headerParas * 16;
    const pspSeg = 0x1000;
    const loadSeg = pspSeg + 0x10;
    const loadPhys = loadSeg << 4;

    this.bus.ram.fill(0);

    // PSP (0x1000:0000) の最小限の初期化
    const pspPhys = pspSeg << 4;
    this.bus.memWrite16(pspPhys + 0x00, 0x20CD); // INT 20h (終了命令)
    this.bus.memWrite16(pspPhys + 0x02, 0x9FFF); // 使用可能メモリの終端セグメント (640KB)

    for (let i = headerSize; i < data.length; i++) {
      this.bus.memWrite8(loadPhys + (i - headerSize), data[i]);
    }

    for (let i = 0; i < relocCount; i++) {
      const entryOff = relocOffset + i * 4;
      const off = view.getUint16(entryOff, true);
      const seg = view.getUint16(entryOff + 2, true);
      const targetAddr = ((loadSeg + seg) << 4) + off;
      const oldVal = this.bus.memRead16(targetAddr);
      this.bus.memWrite16(targetAddr, (oldVal + loadSeg) & 0xFFFF);
    }

    // 解凍後のプログラム本体と重ならないよう 0x4000 以降を空きメモリにする
    this.nextFreeSeg = 0x4000;

    cpu.reset();
    cpu.sregs[0] = pspSeg;
    cpu.sregs[3] = pspSeg;
    cpu.sregs[1] = (loadSeg + initCS) & 0xFFFF;
    cpu.sregs[2] = (loadSeg + initSS) & 0xFFFF;
    cpu.ip = initIP;
    cpu.regs[4] = initSP;

    console.log('[DOS] Loaded ' + filename + ' -> CS:IP=' + cpu.sregs[1].toString(16) + ':' + cpu.ip.toString(16) + ' SS:SP=' + cpu.sregs[2].toString(16) + ':' + cpu.regs[4].toString(16));
    return true;
  }

  readAsciiZ(seg, off) {
    const bytes = [];
    const addr = ((seg << 4) + off) & 0xFFFFF;
    for (let i = 0; i < 128; i++) {
      const b = this.bus.memRead8(addr + i);
      if (b === 0) break;
      bytes.push(b);
    }
    return new TextDecoder('shift-jis').decode(new Uint8Array(bytes));
  }

  handleInt21(cpu) {
    const ah = cpu.getReg8(4);

    if (this.handles.has(5)) {
      console.log(
        '[DOS-TRACE] INT 21h AH=0x' + ah.toString(16) +
        ' AL=0x' + cpu.getReg8(0).toString(16) +
        ' BX=0x' + cpu.regs[3].toString(16) +
        ' CX=0x' + cpu.regs[1].toString(16)
      );
    }

    switch (ah) {
      case 0x09: {
        let addr = cpu.phys(cpu.sregs[3], cpu.regs[2]);
        let out = '';
        for (let i = 0; i < 256; i++) {
          const b = this.bus.memRead8(addr + i);
          if (b === 0x24) break;
          out += String.fromCharCode(b);
        }
        console.log('[DOS PRINT] ' + out);
        return true;
      }

      case 0x25: { // 割り込みベクタ設定 (AL=番号, DS:DX=ハンドラ)
        const vec = cpu.getReg8(0);
        this.bus.memWrite16(vec * 4, cpu.regs[2]);      // DX (offset)
        this.bus.memWrite16(vec * 4 + 2, cpu.sregs[3]); // DS (segment)
        return true;
      }

      case 0x30: { // DOSバージョン取得 (5.00)
        cpu.setReg8(0, 5);
        cpu.setReg8(4, 0);
        return true;
      }

      case 0x35: { // 割り込みベクタ取得 (AL=番号 -> ES:BX)
        const vec = cpu.getReg8(0);
        cpu.regs[3] = this.bus.memRead16(vec * 4);      // BX (offset)
        cpu.sregs[0] = this.bus.memRead16(vec * 4 + 2); // ES (segment)
        return true;
      }

      case 0x3D: { // ファイルオープン
        const rawName = this.readAsciiZ(cpu.sregs[3], cpu.regs[2]);
        const baseName = rawName.split(/[\\/]/).pop().toUpperCase();
        const data = this.files.get(baseName);
        if (data) {
          const handle = this.nextHandle++;
          this.handles.set(handle, { data, pos: 0, name: baseName });
          cpu.setReg16(0, handle);
          cpu.setFlag(0x01, false);
          console.log('[DOS] Open OK: ' + baseName + ' (handle=' + handle + ')');
        } else {
          cpu.setReg16(0, 2);
          cpu.setFlag(0x01, true);
          console.warn('[DOS] Open FAILED: ' + rawName);
        }
        return true;
      }

      case 0x3E: { // ファイルクローズ
        const h = this.handles.get(cpu.regs[3]);
        if (h) console.log('[DOS] Close: ' + h.name + ' (handle=' + cpu.regs[3] + ')');
        this.handles.delete(cpu.regs[3]);
        cpu.setFlag(0x01, false);
        return true;
      }

      case 0x3F: { // ファイル読み込み
        const h = this.handles.get(cpu.regs[3]);
        if (!h) { cpu.setReg16(0, 6); cpu.setFlag(0x01, true); return true; }
        const count = cpu.regs[1];
        const dest = cpu.phys(cpu.sregs[3], cpu.regs[2]);
        const remain = h.data.length - h.pos;
        const toRead = Math.min(count, remain);
        for (let i = 0; i < toRead; i++) {
          this.bus.memWrite8(dest + i, h.data[h.pos++]);
        }
        cpu.setReg16(0, toRead);
        cpu.setFlag(0x01, false);
        console.log('[DOS] Read: ' + h.name + ' req=' + count + ' got=' + toRead + ' pos=' + h.pos);
        return true;
      }

      case 0x40: { // ファイル/画面への書き込み (BX=ハンドル, CX=バイト数, DS:DX=データ)
        const handle = cpu.regs[3];
        const count = cpu.regs[1];
        const src = cpu.phys(cpu.sregs[3], cpu.regs[2]);
        const bytes = new Uint8Array(count);
        for (let i = 0; i < count; i++) bytes[i] = this.bus.memRead8(src + i);
        const text = new TextDecoder('shift-jis').decode(bytes);
        console.log('[DOS OUT h=' + handle + ' len=' + count + '] ' + text);
        cpu.setReg16(0, count);
        cpu.setFlag(0x01, false);
        return true;
      }

      case 0x42: { // ファイルシーク
        const h = this.handles.get(cpu.regs[3]);
        if (!h) { cpu.setFlag(0x01, true); return true; }
        const origin = cpu.getReg8(0);
        const offset = ((cpu.regs[1] << 16) | cpu.regs[2]) | 0;
        if (origin === 0) h.pos = offset;
        else if (origin === 1) h.pos += offset;
        else if (origin === 2) h.pos = h.data.length + offset;
        h.pos = Math.max(0, Math.min(h.data.length, h.pos));
        cpu.regs[0] = h.pos & 0xFFFF;
        cpu.regs[2] = (h.pos >>> 16) & 0xFFFF;
        cpu.setFlag(0x01, false);
        return true;
      }

      case 0x44: { // IOCTL (AL=00h: デバイス情報取得)
        const al = cpu.getReg8(0);
        if (al === 0x00) {
          const handle = cpu.regs[3];
          cpu.setReg16(2, handle <= 2 ? 0x0083 : 0x0000);
          cpu.setFlag(0x01, false);
        }
        return true;
      }

      case 0x48: { // メモリ確保 (BX=パラグラフ数 -> AX=確保セグメント)
        const paras = cpu.regs[3];
        if (this.nextFreeSeg + paras > 0x9F00) {
          cpu.setReg16(0, 8);
          cpu.setReg16(3, Math.max(0, 0x9F00 - this.nextFreeSeg));
          cpu.setFlag(0x01, true);
        } else {
          const seg = this.nextFreeSeg;
          this.nextFreeSeg += paras + 1;
          cpu.setReg16(0, seg);
          cpu.setFlag(0x01, false);
        }
        return true;
      }

      case 0x49: { // メモリ解放 (ES=セグメント)
        cpu.setFlag(0x01, false);
        return true;
      }

      case 0x4A: { // メモリブロックサイズ変更 (ES=セグメント, BX=新サイズ)
        const endSeg = cpu.sregs[0] + cpu.regs[3] + 1;
        if (endSeg > this.nextFreeSeg) this.nextFreeSeg = endSeg;
        cpu.setFlag(0x01, false);
        return true;
      }

      case 0x4C: { // プログラム終了
        console.log('[DOS] Program exited with code ' + cpu.getReg8(0));
        cpu.halted = true;
        return true;
      }

      case 0x63: { // DBCS (2バイト文字) テーブル取得
        const tbl = [0x81, 0x9F, 0xE0, 0xFC, 0x00, 0x00];
        for (let i = 0; i < tbl.length; i++) this.bus.memWrite8(0x0500 + i, tbl[i]);
        cpu.sregs[3] = 0x0000; // DS
        cpu.regs[6] = 0x0500;  // SI
        cpu.setReg8(0, 0x00);
        cpu.setFlag(0x01, false);
        return true;
      }

      default:
        console.warn('[DOS] Unhandled INT 21h AH=0x' + ah.toString(16));
        return true;
    }
  }
}
