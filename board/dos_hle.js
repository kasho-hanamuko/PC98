export class DosHLE {
  constructor(bus) {
    this.bus = bus;
    this.files = new Map();
    this.handles = new Map();
    this.nextHandle = 5;
    this.nextFreeSeg = 0x4000;
    this.memBlocks = []; // { seg, size } の昇順リスト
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

  loadExe(filename, cpu, keepRam = false) {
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

    if (!keepRam) {
      this.bus.ram.fill(0);
    }

    // INT 21h のデフォルトベクタを F000:0021 (HLEトラップ) に設定
    this.bus.memWrite16(0x21 * 4, 0x0021);
    this.bus.memWrite16(0x21 * 4 + 2, 0xF000);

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
    if (!keepRam) {
      this.nextFreeSeg = 0x4000;
      this.memBlocks = [];
    }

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
    if (this.traceMain > 0) {
      this.traceMain--;
      console.error(
        `[MAIN INT21] AH=0x${ah.toString(16)} AL=0x${cpu.getReg8(0).toString(16)} BX=0x${cpu.regs[3].toString(16)} DX=0x${cpu.regs[2].toString(16)}`
      );
    }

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
        console.log('[DOS] SetVec INT 0x' + vec.toString(16) + ' -> ' + cpu.sregs[3].toString(16) + ':' + cpu.regs[2].toString(16));
        this.bus.memWrite16(vec * 4, cpu.regs[2]);      // DX (offset)
        this.bus.memWrite16(vec * 4 + 2, cpu.sregs[3]); // DS (segment)
        return true;
      }

      case 0x29: { // ファイル名のFCB変換 (簡易実装: 成功を返す)
        cpu.setReg8(0, 0x00); // AL = 0 (ワイルドカードなし・成功)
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

      case 0x3C: { // ファイル新規作成・切り詰め
        const rawName = this.readAsciiZ(cpu.sregs[3], cpu.regs[2]);
        const baseName = rawName.split(/[\\/]/).pop().toUpperCase();
        const data = new Uint8Array(0);
        this.files.set(baseName, data);
        const handle = this.nextHandle++;
        this.handles.set(handle, { data, pos: 0, name: baseName });
        cpu.setReg16(0, handle);
        cpu.setFlag(0x01, false);
        return true;
      }

      case 0x3D: { // ファイルオープン (AL: 0=読込, 1=書込, 2=読み書き)
        const mode = cpu.getReg8(0) & 3;
        const rawName = this.readAsciiZ(cpu.sregs[3], cpu.regs[2]);
        const baseName = rawName.split(/[\\/]/).pop().toUpperCase();
        let data = this.files.get(baseName);
        if (!data && mode !== 0) {
          // 書き込み/読み書きモードで存在しない場合は新規作成
          data = new Uint8Array(0);
          this.files.set(baseName, data);
        }
        
        console.error(`[DOS] Open: ${rawName}`);
        if (data) {
          const handle = this.nextHandle++;
          this.handles.set(handle, { data, pos: 0, name: baseName });
          cpu.setReg16(0, handle);
          cpu.setFlag(0x01, false);
        } else {
          console.error(`[DOS] Open FAILED: ${rawName} (mode=${mode})`);
          cpu.setReg16(0, 2);
          cpu.setFlag(0x01, true);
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
        const preview = Array.from(h.data.slice(h.pos - toRead, h.pos - toRead + Math.min(16, toRead)))
          .map(b => b.toString(16).padStart(2, '0')).join(' ');
        console.log('[DOS] Read: ' + h.name + ' req=' + count + ' got=' + toRead + ' dst=' + cpu.sregs[3].toString(16) + ':' + cpu.regs[2].toString(16) + ' head=[' + preview + ']');
        return true;
      }

      case 0x40: { // ファイル/画面への書き込み (BX=ハンドル, CX=バイト数, DS:DX=データ)
        const handle = cpu.regs[3];
        const count = cpu.regs[1];
        if (handle <= 2) { // 標準出力・標準エラー
          cpu.setReg16(0, count);
          cpu.setFlag(0x01, false);
          return true;
        }
        const h = this.handles.get(handle);
        if (!h) {
          cpu.setReg16(0, 6);
          cpu.setFlag(0x01, true);
          return true;
        }
        const src = cpu.phys(cpu.sregs[3], cpu.regs[2]);
        const needed = h.pos + count;
        if (needed > h.data.length) {
          const next = new Uint8Array(needed);
          next.set(h.data);
          h.data = next;
          this.files.set(h.name, next);
        }
        for (let i = 0; i < count; i++) {
          h.data[h.pos++] = this.bus.memRead8(src + i);
        }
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

      case 0x43: { // ファイル属性取得/設定 (AL=00h: 取得, AL=01h: 設定)
        const rawName = this.readAsciiZ(cpu.sregs[3], cpu.regs[2]);
        const baseName = rawName.split(/[\\/]/).pop().toUpperCase();
        if (this.files.has(baseName)) {
          cpu.setReg16(1, 0x0020); // CX = 通常ファイル属性
          cpu.setFlag(0x01, false);
        } else {
          cpu.setReg16(0, 2);      // AX = File not found
          cpu.setFlag(0x01, true);
        }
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
        const minSeg = 0x4000;
        const maxSeg = 0x9F00;
        let cur = minSeg;
        let maxGap = 0;
        let allocSeg = -1;

        for (let i = 0; i <= this.memBlocks.length; i++) {
          const next = (i < this.memBlocks.length) ? this.memBlocks[i].seg : maxSeg;
          const gap = next - cur;
          if (gap > maxGap) maxGap = gap;
          if (allocSeg === -1 && gap >= paras) {
            allocSeg = cur;
            this.memBlocks.splice(i, 0, { seg: allocSeg, size: paras });
            break;
          }
          if (i < this.memBlocks.length) {
            cur = this.memBlocks[i].seg + this.memBlocks[i].size;
          }
        }

        if (allocSeg !== -1) {
          cpu.setReg16(0, allocSeg);
          cpu.setFlag(0x01, false);
        } else {
          cpu.setReg16(0, 8);      // Insufficient memory
          cpu.setReg16(3, maxGap); // 最大空きパラグラフ数
          cpu.setFlag(0x01, true);
        }
        return true;
      }

      case 0x49: { // メモリ解放 (ES=セグメント)
        const seg = cpu.sregs[0];
        const idx = this.memBlocks.findIndex(b => b.seg === seg);
        if (idx !== -1) this.memBlocks.splice(idx, 1);
        cpu.setFlag(0x01, false);
        return true;
      }

      case 0x4A: { // メモリブロックサイズ変更 (ES=セグメント, BX=新サイズ)
        const seg = cpu.sregs[0];
        const newSize = cpu.regs[3];
        const idx = this.memBlocks.findIndex(b => b.seg === seg);
        if (idx !== -1) {
          const next = (idx + 1 < this.memBlocks.length) ? this.memBlocks[idx + 1].seg : 0x9F00;
          const maxAvail = next - seg;
          if (newSize <= maxAvail) {
            this.memBlocks[idx].size = newSize;
            cpu.setFlag(0x01, false);
          } else {
            cpu.setReg16(0, 8);
            cpu.setReg16(3, maxAvail);
            cpu.setFlag(0x01, true);
          }
        } else {
          cpu.setFlag(0x01, false);
        }
        return true;
      }

      case 0x4B: { // プログラム実行 (EXEC: DS:DX = ファイル名)
        const rawName = this.readAsciiZ(cpu.sregs[3], cpu.regs[2]);
        const baseName = rawName.split(/[\\/]/).pop().toUpperCase();
        console.error('[DOS] EXEC -> ' + baseName);
        this.traceMain = 30;
        if (this.loadExe(baseName, cpu, true)) {
          cpu.setFlag(0x01, false);
        } else {
          cpu.setReg16(0, 2); // File not found
          cpu.setFlag(0x01, true);
        }
        return true;
      }

      case 0x4C: { // プログラム終了
        console.error('[DOS] Program exited with code ' + cpu.getReg8(0));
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
