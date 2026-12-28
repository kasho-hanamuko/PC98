export class CPU8086 {
  constructor(bus, bios = null) {
    this.bus = bus;
    this.bios = bios;
    this.reset();
  }

  reset() {
    this.regs = new Uint16Array(8);   // [AX, CX, DX, BX, SP, BP, SI, DI]
    this.regsHi = new Uint16Array(8); // 32bitレジスタの上位16bit
    this.regs[4] = 0xFFFE;            // SP
    this.sregs = new Uint16Array(6);  // [ES, CS, SS, DS, FS, GS]
    this.ip = 0x0100;
    this.flags = 0x0202; // bit1=1, IF(bit9)=1
    this.halted = false;
    this.crashed = false;
    this.cycles = 0;
  }

  getReg16(i) { return this.regs[i & 7]; }
  setReg16(i, v) { this.regs[i & 7] = v & 0xFFFF; }

  getReg32(i) { return ((this.regsHi[i & 7] << 16) | this.regs[i & 7]) >>> 0; }
  setReg32(i, v) {
    this.regs[i & 7] = v & 0xFFFF;
    this.regsHi[i & 7] = (v >>> 16) & 0xFFFF;
  }
  fetch32() { return (this.fetch16() | (this.fetch16() << 16)) >>> 0; }

  readRM32(m) {
    if (m.isReg) return this.getReg32(m.rm);
    return (this.bus.memRead16(m.addr) | (this.bus.memRead16(m.addr + 2) << 16)) >>> 0;
  }
  writeRM32(m, val) {
    if (m.isReg) {
      this.setReg32(m.rm, val);
    } else {
      this.bus.memWrite16(m.addr, val & 0xFFFF);
      this.bus.memWrite16(m.addr + 2, (val >>> 16) & 0xFFFF);
    }
  }
  alu32(op, a, b) {
    a = a >>> 0; b = b >>> 0;
    const cf = this.getFlag(0x01) ? 1 : 0;
    let res = 0;
    switch (op) {
      case 0: res = a + b; this.setFlag(0x01, res > 0xFFFFFFFF); this.setFlag(0x800, (((a ^ res) & (b ^ res)) & 0x80000000) !== 0); break;
      case 1: res = a | b; this.setFlag(0x01, false); this.setFlag(0x800, false); break;
      case 2: res = a + b + cf; this.setFlag(0x01, res > 0xFFFFFFFF); this.setFlag(0x800, (((a ^ res) & (b ^ res)) & 0x80000000) !== 0); break;
      case 3: res = a - b - cf; this.setFlag(0x01, res < 0); this.setFlag(0x800, (((a ^ b) & (a ^ res)) & 0x80000000) !== 0); break;
      case 4: res = a & b; this.setFlag(0x01, false); this.setFlag(0x800, false); break;
      case 5: case 7: res = a - b; this.setFlag(0x01, a < b); this.setFlag(0x800, (((a ^ b) & (a ^ res)) & 0x80000000) !== 0); break;
      case 6: res = a ^ b; this.setFlag(0x01, false); this.setFlag(0x800, false); break;
    }
    res = res >>> 0;
    this.setFlag(0x40, res === 0);
    this.setFlag(0x80, (res & 0x80000000) !== 0);
    return res;
  }

  getReg8(i) {
    const idx = i & 3;
    return (i & 4) ? (this.regs[idx] >> 8) & 0xFF : this.regs[idx] & 0xFF;
  }
  setReg8(i, v) {
    const idx = i & 3;
    if (i & 4) {
      this.regs[idx] = (this.regs[idx] & 0x00FF) | ((v & 0xFF) << 8);
    } else {
      this.regs[idx] = (this.regs[idx] & 0xFF00) | (v & 0xFF);
    }
  }

  getFlag(mask) { return (this.flags & mask) !== 0; }
  setFlag(mask, cond) {
    if (cond) this.flags |= mask;
    else this.flags &= ~mask;
  }

  updateFlagsSZP(val, is16) {
    const mask = is16 ? 0xFFFF : 0xFF;
    const sign = is16 ? 0x8000 : 0x80;
    const v = val & mask;
    this.setFlag(0x40, v === 0);
    this.setFlag(0x80, (v & sign) !== 0);
    let p = v & 0xFF;
    p ^= p >> 4; p ^= p >> 2; p ^= p >> 1;
    this.setFlag(0x04, (p & 1) === 0);
  }

  phys(seg, off) {
    return ((seg << 4) + (off & 0xFFFF)) & 0xFFFFF;
  }

  fetch8() {
    const v = this.bus.memRead8(this.phys(this.sregs[1], this.ip));
    this.ip = (this.ip + 1) & 0xFFFF;
    return v;
  }
  fetch16() {
    const lo = this.fetch8();
    return lo | (this.fetch8() << 8);
  }
  sign8(v) { return v < 0x80 ? v : v - 0x100; }
  sign16(v) { return v < 0x8000 ? v : v - 0x10000; }

  push16(v) {
    this.regs[4] = (this.regs[4] - 2) & 0xFFFF;
    this.bus.memWrite16(this.phys(this.sregs[2], this.regs[4]), v);
  }
  pop16() {
    const v = this.bus.memRead16(this.phys(this.sregs[2], this.regs[4]));
    this.regs[4] = (this.regs[4] + 2) & 0xFFFF;
    return v;
  }
  triggerInterrupt(vec) {
    if (this.crashed) return false;
    if (!this.getFlag(0x200)) return false;
    const newIp = this.bus.memRead16(vec * 4);
    const newCs = this.bus.memRead16(vec * 4 + 2);
    if (newIp === 0 && newCs === 0) return false; // 未登録なら無視
    this.push16(this.flags);
    this.push16(this.sregs[1]);
    this.push16(this.ip);
    this.setFlag(0x200, false); // IF=0
    this.ip = newIp;
    this.sregs[1] = newCs;
    this.halted = false;
    return true;
  }

  decodeModRM(segOverride) {
    const b = this.fetch8();
    const mod = (b >> 6) & 3;
    const reg = (b >> 3) & 7;
    const rm = b & 7;

    if (mod === 3) return { isReg: true, reg, rm };

    let ea = 0;
    let defaultSeg = this.sregs[3];
    if (mod === 0 && rm === 6) {
      ea = this.fetch16();
    } else {
      switch (rm) {
        case 0: ea = this.regs[3] + this.regs[6]; break;
        case 1: ea = this.regs[3] + this.regs[7]; break;
        case 2: ea = this.regs[5] + this.regs[6]; defaultSeg = this.sregs[2]; break;
        case 3: ea = this.regs[5] + this.regs[7]; defaultSeg = this.sregs[2]; break;
        case 4: ea = this.regs[6]; break;
        case 5: ea = this.regs[7]; break;
        case 6: ea = this.regs[5]; defaultSeg = this.sregs[2]; break;
        case 7: ea = this.regs[3]; break;
      }
      if (mod === 1) ea += this.sign8(this.fetch8());
      else if (mod === 2) ea += this.fetch16();
    }

    ea &= 0xFFFF;
    const seg = segOverride !== null ? segOverride : defaultSeg;
    return { isReg: false, reg, rm, ea, seg, addr: this.phys(seg, ea) };
  }

  readRM(m, is16) {
    if (m.isReg) return is16 ? this.getReg16(m.rm) : this.getReg8(m.rm);
    return is16 ? this.bus.memRead16(m.addr) : this.bus.memRead8(m.addr);
  }
  writeRM(m, val, is16) {
    if (m.isReg) {
      if (is16) this.setReg16(m.rm, val);
      else this.setReg8(m.rm, val);
    } else {
      if (is16) this.bus.memWrite16(m.addr, val);
      else this.bus.memWrite8(m.addr, val);
    }
  }

  alu(op, a, b, is16) {
    const mask = is16 ? 0xFFFF : 0xFF;
    const sign = is16 ? 0x8000 : 0x80;
    const cf = this.getFlag(0x01) ? 1 : 0;
    let res = 0;

    switch (op) {
      case 0:
        res = a + b;
        this.setFlag(0x01, res > mask);
        this.setFlag(0x800, (((a ^ res) & (b ^ res)) & sign) !== 0);
        break;
      case 1:
        res = a | b;
        this.setFlag(0x01, false);
        this.setFlag(0x800, false);
        break;
      case 2:
        res = a + b + cf;
        this.setFlag(0x01, res > mask);
        this.setFlag(0x800, (((a ^ res) & (b ^ res)) & sign) !== 0);
        break;
      case 3:
        res = a - b - cf;
        this.setFlag(0x01, res < 0);
        this.setFlag(0x800, (((a ^ b) & (a ^ res)) & sign) !== 0);
        break;
      case 4:
        res = a & b;
        this.setFlag(0x01, false);
        this.setFlag(0x800, false);
        break;
      case 5:
      case 7:
        res = a - b;
        this.setFlag(0x01, a < b);
        this.setFlag(0x800, (((a ^ b) & (a ^ res)) & sign) !== 0);
        break;
      case 6:
        res = a ^ b;
        this.setFlag(0x01, false);
        this.setFlag(0x800, false);
        break;
    }

    this.updateFlagsSZP(res, is16);
    return res & mask;
  }

  shiftOp(op, val, count, is16) {
    if (count === 0) return val;
    const mask = is16 ? 0xFFFF : 0xFF;
    const sign = is16 ? 0x8000 : 0x80;
    let v = val & mask;

    for (let i = 0; i < count; i++) {
      let cf = this.getFlag(0x01) ? 1 : 0;
      switch (op) {
        case 0: {
          const msb = (v & sign) ? 1 : 0;
          v = ((v << 1) | msb) & mask;
          this.setFlag(0x01, msb !== 0);
          break;
        }
        case 1: {
          const lsb = v & 1;
          v = (v >> 1) | (lsb ? sign : 0);
          this.setFlag(0x01, lsb !== 0);
          break;
        }
        case 2: {
          const msb = (v & sign) ? 1 : 0;
          v = ((v << 1) | cf) & mask;
          this.setFlag(0x01, msb !== 0);
          break;
        }
        case 3: {
          const lsb = v & 1;
          v = (v >> 1) | (cf ? sign : 0);
          this.setFlag(0x01, lsb !== 0);
          break;
        }
        case 4:
          this.setFlag(0x01, (v & sign) !== 0);
          v = (v << 1) & mask;
          break;
        case 5:
          this.setFlag(0x01, (v & 1) !== 0);
          v = v >> 1;
          break;
        case 7: {
          const msb = v & sign;
          this.setFlag(0x01, (v & 1) !== 0);
          v = (v >> 1) | msb;
          break;
        }
      }
    }
    if (op >= 4) this.updateFlagsSZP(v, is16);
    return v;
  }

  shiftOp32(op, val, count) {
    count &= 0x1F;
    if (count === 0) return val >>> 0;
    let v = val >>> 0;
    for (let i = 0; i < count; i++) {
      const cf = this.getFlag(0x01) ? 1 : 0;
      switch (op) {
        case 0: { // ROL
          const msb = (v >>> 31) & 1;
          v = ((v << 1) | msb) >>> 0;
          this.setFlag(0x01, msb !== 0);
          break;
        }
        case 1: { // ROR
          const lsb = v & 1;
          v = ((v >>> 1) | (lsb << 31)) >>> 0;
          this.setFlag(0x01, lsb !== 0);
          break;
        }
        case 2: { // RCL
          const msb = (v >>> 31) & 1;
          v = ((v << 1) | cf) >>> 0;
          this.setFlag(0x01, msb !== 0);
          break;
        }
        case 3: { // RCR
          const lsb = v & 1;
          v = ((v >>> 1) | (cf << 31)) >>> 0;
          this.setFlag(0x01, lsb !== 0);
          break;
        }
        case 4: // SHL
          this.setFlag(0x01, (v & 0x80000000) !== 0);
          v = (v << 1) >>> 0;
          break;
        case 5: // SHR
          this.setFlag(0x01, (v & 1) !== 0);
          v = v >>> 1;
          break;
        case 7: // SAR
          this.setFlag(0x01, (v & 1) !== 0);
          v = ((v | 0) >> 1) >>> 0;
          break;
      }
    }
    if (op >= 4) {
      this.setFlag(0x40, v === 0);
      this.setFlag(0x80, (v & 0x80000000) !== 0);
    }
    return v;
  }

  evalCond(cc) {
    const cf = this.getFlag(0x01), pf = this.getFlag(0x04);
    const zf = this.getFlag(0x40), sf = this.getFlag(0x80), of = this.getFlag(0x800);
    switch (cc) {
      case 0x0: return of;
      case 0x1: return !of;
      case 0x2: return cf;
      case 0x3: return !cf;
      case 0x4: return zf;
      case 0x5: return !zf;
      case 0x6: return cf || zf;
      case 0x7: return !cf && !zf;
      case 0x8: return sf;
      case 0x9: return !sf;
      case 0xA: return pf;
      case 0xB: return !pf;
      case 0xC: return sf !== of;
      case 0xD: return sf === of;
      case 0xE: return zf || (sf !== of);
      case 0xF: return !zf && (sf === of);
    }
    return false;
  }

  step() {
    if (this.halted || this.crashed) return false;

    // フックされた INT 21h から元の DOS (F000:0021) へチェーンされた場合
    if (this.sregs[1] === 0xF000 && this.ip === 0x0021) {
      if (this.bios) this.bios.handleInterrupt(0x21, this);
      const newCf = this.flags & 0x01;
      this.ip = this.pop16();
      this.sregs[1] = this.pop16();
      const savedFlags = this.pop16();
      this.flags = (savedFlags & 0x0FD4) | 0x0002 | newCf;
      this.cycles++;
      return true;
    }

    let segOverride = null;
    let repMode = 0;
    let op32 = false;
    let op = this.fetch8();

    while (true) {
      if (op === 0x26 || op === 0x2E || op === 0x36 || op === 0x3E) {
        segOverride = this.sregs[(op >> 3) & 3];
        op = this.fetch8();
      } else if (op === 0x66) {
        op32 = true;
        op = this.fetch8();
      } else if (op === 0xF3) {
        repMode = 1;
        op = this.fetch8();
      } else if (op === 0xF2) {
        repMode = 2;
        op = this.fetch8();
      } else if (op === 0xF0) {
        op = this.fetch8();
      } else if (op === 0x64) {
        segOverride = this.sregs[4]; // FS
        op = this.fetch8();
      } else if (op === 0x65) {
        segOverride = this.sregs[5]; // GS
        op = this.fetch8();
      } else {
        break;
      }
    }

    // 32bit プレフィックス (0x66) 付きの頻出命令
    if (op32) {
      if (op < 0x40 && (op & 1) === 1 && (op & 7) < 6) {
        const aluOp = (op >> 3) & 7;
        const mode = op & 7;
        if (mode === 1) {
          const m = this.decodeModRM(segOverride);
          const res = this.alu32(aluOp, this.readRM32(m), this.getReg32(m.reg));
          if (aluOp !== 7) this.writeRM32(m, res);
        } else if (mode === 3) {
          const m = this.decodeModRM(segOverride);
          const res = this.alu32(aluOp, this.getReg32(m.reg), this.readRM32(m));
          if (aluOp !== 7) this.setReg32(m.reg, res);
        } else if (mode === 5) {
          const res = this.alu32(aluOp, this.getReg32(0), this.fetch32());
          if (aluOp !== 7) this.setReg32(0, res);
        }
      } else if (op >= 0x40 && op <= 0x47) {
        const i = op - 0x40;
        const res = (this.getReg32(i) + 1) >>> 0;
        this.setReg32(i, res);
        this.setFlag(0x40, res === 0); this.setFlag(0x80, (res & 0x80000000) !== 0);
      } else if (op >= 0x48 && op <= 0x4F) {
        const i = op - 0x48;
        const res = (this.getReg32(i) - 1) >>> 0;
        this.setReg32(i, res);
        this.setFlag(0x40, res === 0); this.setFlag(0x80, (res & 0x80000000) !== 0);
      } else if (op >= 0x50 && op <= 0x57) {
        const i = op - 0x50;
        this.push16(this.regsHi[i]);
        this.push16(this.regs[i]);
      } else if (op >= 0x58 && op <= 0x5F) {
        const i = op - 0x58;
        this.regs[i] = this.pop16();
        this.regsHi[i] = this.pop16();
      } else if (op === 0x68) {
        const v = this.fetch32();
        this.push16((v >>> 16) & 0xFFFF);
        this.push16(v & 0xFFFF);
      } else if (op === 0x6A) {
        const v = this.sign8(this.fetch8()) >>> 0;
        this.push16((v >>> 16) & 0xFFFF);
        this.push16(v & 0xFFFF);
      } else if (op === 0x81) {
        const m = this.decodeModRM(segOverride);
        const res = this.alu32(m.reg, this.readRM32(m), this.fetch32());
        if (m.reg !== 7) this.writeRM32(m, res);
      } else if (op === 0x83) {
        const m = this.decodeModRM(segOverride);
        const imm = this.sign8(this.fetch8()) >>> 0;
        const res = this.alu32(m.reg, this.readRM32(m), imm);
        if (m.reg !== 7) this.writeRM32(m, res);
      } else if (op === 0x89) {
        const m = this.decodeModRM(segOverride);
        this.writeRM32(m, this.getReg32(m.reg));
      } else if (op === 0x8B) {
        const m = this.decodeModRM(segOverride);
        this.setReg32(m.reg, this.readRM32(m));
      } else if (op >= 0xB8 && op <= 0xBF) {
        this.setReg32(op - 0xB8, this.fetch32());
      } else if (op === 0xC1) {
        const m = this.decodeModRM(segOverride);
        const cnt = this.fetch8();
        this.writeRM32(m, this.shiftOp32(m.reg, this.readRM32(m), cnt));
      } else if (op === 0xD1 || op === 0xD3) {
        const m = this.decodeModRM(segOverride);
        const cnt = (op === 0xD3) ? this.getReg8(1) : 1;
        this.writeRM32(m, this.shiftOp32(m.reg, this.readRM32(m), cnt));
      } else if (op === 0xC7) {
        const m = this.decodeModRM(segOverride);
        this.writeRM32(m, this.fetch32());
      } else if (op === 0xF7) {
        const m = this.decodeModRM(segOverride);
        const v = this.readRM32(m);
        switch (m.reg) {
          case 0: case 1: // TEST r/m32, imm32
            this.alu32(4, v, this.fetch32());
            break;
          case 2: // NOT r/m32
            this.writeRM32(m, (~v) >>> 0);
            break;
          case 3: // NEG r/m32
            this.writeRM32(m, this.alu32(5, 0, v));
            break;
          case 4: { // MUL r/m32 (EDX:EAX = EAX * r/m32)
            const prod = BigInt(this.getReg32(0)) * BigInt(v);
            this.setReg32(0, Number(prod & 0xFFFFFFFFn));
            const hi = Number((prod >> 32n) & 0xFFFFFFFFn);
            this.setReg32(2, hi);
            this.setFlag(0x01, hi !== 0);
            this.setFlag(0x800, hi !== 0);
            break;
          }
          case 5: { // IMUL r/m32 (EDX:EAX = EAX * r/m32 signed)
            const prod = BigInt(this.getReg32(0) | 0) * BigInt(v | 0);
            this.setReg32(0, Number(BigInt.asUintN(32, prod)));
            this.setReg32(2, Number(BigInt.asUintN(32, prod >> 32n)));
            const ov = prod < -2147483648n || prod > 2147483647n;
            this.setFlag(0x01, ov);
            this.setFlag(0x800, ov);
            break;
          }
          case 6: { // DIV r/m32
            if (v === 0) { console.error('[CPU] DIV32 by zero'); this.halted = true; this.crashed = true; break; }
            const num = (BigInt(this.getReg32(2)) << 32n) | BigInt(this.getReg32(0));
            const d = BigInt(v);
            this.setReg32(0, Number((num / d) & 0xFFFFFFFFn));
            this.setReg32(2, Number((num % d) & 0xFFFFFFFFn));
            break;
          }
          case 7: { // IDIV r/m32
            if (v === 0) { console.error('[CPU] IDIV32 by zero'); this.halted = true; this.crashed = true; break; }
            const num = (BigInt(this.getReg32(2) | 0) << 32n) | BigInt(this.getReg32(0));
            const d = BigInt(v | 0);
            this.setReg32(0, Number(BigInt.asUintN(32, num / d)));
            this.setReg32(2, Number(BigInt.asUintN(32, num % d)));
            break;
          }
        }
      } else if (op === 0xFF) {
        const m = this.decodeModRM(segOverride);
        switch (m.reg) {
          case 0: { // INC r/m32
            const res = (this.readRM32(m) + 1) >>> 0;
            this.writeRM32(m, res);
            this.setFlag(0x40, res === 0);
            this.setFlag(0x80, (res & 0x80000000) !== 0);
            break;
          }
          case 1: { // DEC r/m32
            const res = (this.readRM32(m) - 1) >>> 0;
            this.writeRM32(m, res);
            this.setFlag(0x40, res === 0);
            this.setFlag(0x80, (res & 0x80000000) !== 0);
            break;
          }
          case 6: { // PUSH r/m32
            const v = this.readRM32(m);
            this.push16((v >>> 16) & 0xFFFF);
            this.push16(v & 0xFFFF);
            break;
          }
          default:
            console.error('[CPU] Unhandled 32-bit FF reg=' + m.reg + ' at CS:IP=' + this.sregs[1].toString(16) + ':' + this.ip.toString(16));
            this.halted = true;
            this.crashed = true;
        }
      } else if (op === 0x0F) {
        const op2 = this.fetch8();
        if (op2 === 0xAF) { // IMUL r32, r/m32
          const m = this.decodeModRM(segOverride);
          const a = this.getReg32(m.reg) | 0;
          const b = this.readRM32(m) | 0;
          const prod = a * b;
          this.setReg32(m.reg, Math.imul(a, b) >>> 0);
          const ov = prod < -2147483648 || prod > 2147483647;
          this.setFlag(0x01, ov);
          this.setFlag(0x800, ov);
        } else if (op2 === 0xB6) { // MOVZX r32, r/m8
          const m = this.decodeModRM(segOverride);
          this.setReg32(m.reg, this.readRM(m, false) & 0xFF);
        } else if (op2 === 0xB7) { // MOVZX r32, r/m16
          const m = this.decodeModRM(segOverride);
          this.setReg32(m.reg, this.readRM(m, true) & 0xFFFF);
        } else if (op2 === 0xBE) { // MOVSX r32, r/m8
          const m = this.decodeModRM(segOverride);
          this.setReg32(m.reg, this.sign8(this.readRM(m, false)) >>> 0);
        } else if (op2 === 0xBF) { // MOVSX r32, r/m16
          const m = this.decodeModRM(segOverride);
          this.setReg32(m.reg, this.sign16(this.readRM(m, true)) >>> 0);
        } else {
          console.error('[CPU] Unknown 32-bit 0F opcode: 0x' + op2.toString(16) + ' at CS:IP=' + this.sregs[1].toString(16) + ':' + (this.ip - 2).toString(16));
          this.halted = true;
          this.crashed = true;
        }
      } else if (op === 0x98) { // CWDE (AX -> EAX 符号拡張)
        this.setReg32(0, this.sign16(this.regs[0]) >>> 0);
      } else if (op === 0x99) { // CDQ (EAX -> EDX:EAX 符号拡張)
        this.setReg32(2, (this.regsHi[0] & 0x8000) ? 0xFFFFFFFF : 0x00000000);
      } else if (op === 0xA1) { // MOV EAX, moffs32
        const off = this.fetch16();
        const seg = segOverride ?? this.sregs[3];
        const lo = this.bus.memRead16(this.phys(seg, off));
        const hi = this.bus.memRead16(this.phys(seg, (off + 2) & 0xFFFF));
        this.setReg32(0, (lo | (hi << 16)) >>> 0);
      } else if (op === 0xA3) { // MOV moffs32, EAX
        const off = this.fetch16();
        const seg = segOverride ?? this.sregs[3];
        this.bus.memWrite16(this.phys(seg, off), this.regs[0]);
        this.bus.memWrite16(this.phys(seg, (off + 2) & 0xFFFF), this.regsHi[0]);
      } else if (op === 0xA5 || op === 0xAB || op === 0xAD) {
        const stepVal = this.getFlag(0x400) ? -4 : 4;
        const srcSeg = segOverride ?? this.sregs[3];
        let count = repMode ? this.regs[1] : 1;
        while (count > 0) {
          if (op === 0xA5) { // MOVSD
            const lo = this.bus.memRead16(this.phys(srcSeg, this.regs[6]));
            const hi = this.bus.memRead16(this.phys(srcSeg, (this.regs[6] + 2) & 0xFFFF));
            this.bus.memWrite16(this.phys(this.sregs[0], this.regs[7]), lo);
            this.bus.memWrite16(this.phys(this.sregs[0], (this.regs[7] + 2) & 0xFFFF), hi);
            this.regs[6] = (this.regs[6] + stepVal) & 0xFFFF;
            this.regs[7] = (this.regs[7] + stepVal) & 0xFFFF;
          } else if (op === 0xAB) { // STOSD
            this.bus.memWrite16(this.phys(this.sregs[0], this.regs[7]), this.regs[0]);
            this.bus.memWrite16(this.phys(this.sregs[0], (this.regs[7] + 2) & 0xFFFF), this.regsHi[0]);
            this.regs[7] = (this.regs[7] + stepVal) & 0xFFFF;
          } else { // LODSD (0xAD)
            this.regs[0] = this.bus.memRead16(this.phys(srcSeg, this.regs[6]));
            this.regsHi[0] = this.bus.memRead16(this.phys(srcSeg, (this.regs[6] + 2) & 0xFFFF));
            this.regs[6] = (this.regs[6] + stepVal) & 0xFFFF;
          }
          count--;
          if (repMode) this.regs[1] = count;
        }
      } else {
        console.error('[CPU] Unknown 32-bit opcode: 0x' + op.toString(16) + ' at CS:IP=' + this.sregs[1].toString(16) + ':' + (this.ip - 1).toString(16));
        this.halted = true;
      }
      this.cycles++;
      return true;
    }

    if (op < 0x40 && (op & 7) < 6) {
      const aluOp = (op >> 3) & 7;
      const mode = op & 7;
      const is16 = (mode & 1) === 1;
      if (mode === 0 || mode === 1) {
        const m = this.decodeModRM(segOverride);
        const a = this.readRM(m, is16);
        const b = is16 ? this.getReg16(m.reg) : this.getReg8(m.reg);
        const res = this.alu(aluOp, a, b, is16);
        if (aluOp !== 7) this.writeRM(m, res, is16);
      } else if (mode === 2 || mode === 3) {
        const m = this.decodeModRM(segOverride);
        const a = is16 ? this.getReg16(m.reg) : this.getReg8(m.reg);
        const b = this.readRM(m, is16);
        const res = this.alu(aluOp, a, b, is16);
        if (aluOp !== 7) {
          if (is16) this.setReg16(m.reg, res);
          else this.setReg8(m.reg, res);
        }
      } else if (mode === 4) {
        const res = this.alu(aluOp, this.getReg8(0), this.fetch8(), false);
        if (aluOp !== 7) this.setReg8(0, res);
      } else if (mode === 5) {
        const res = this.alu(aluOp, this.getReg16(0), this.fetch16(), true);
        if (aluOp !== 7) this.setReg16(0, res);
      }
    }
    else if (op >= 0x40 && op <= 0x47) {
      const i = op - 0x40;
      const v = (this.getReg16(i) + 1) & 0xFFFF;
      this.setReg16(i, v);
      this.updateFlagsSZP(v, true);
    }
    else if (op >= 0x48 && op <= 0x4F) {
      const i = op - 0x48;
      const v = (this.getReg16(i) - 1) & 0xFFFF;
      this.setReg16(i, v);
      this.updateFlagsSZP(v, true);
    }
    else if (op >= 0x50 && op <= 0x57) { this.push16(this.getReg16(op - 0x50)); }
    else if (op >= 0x58 && op <= 0x5F) { this.setReg16(op - 0x58, this.pop16()); }
    else if (op >= 0x70 && op <= 0x7F) {
      const rel = this.sign8(this.fetch8());
      if (this.evalCond(op & 0x0F)) this.ip = (this.ip + rel) & 0xFFFF;
    }
    else if (op >= 0x90 && op <= 0x97) {
      const i = op - 0x90;
      if (i !== 0) {
        const tmp = this.regs[0];
        this.regs[0] = this.regs[i];
        this.regs[i] = tmp;
      }
    }
    else if (op >= 0xB0 && op <= 0xB7) { this.setReg8(op - 0xB0, this.fetch8()); }
    else if (op >= 0xB8 && op <= 0xBF) { this.setReg16(op - 0xB8, this.fetch16()); }
    else {
      switch (op) {
        case 0x06: this.push16(this.sregs[0]); break;
        case 0x07: this.sregs[0] = this.pop16(); break;
        case 0x0E: this.push16(this.sregs[1]); break;
        case 0x0F: { // 386 2バイト命令プレフィックス
          const op2 = this.fetch8();
          if (op2 >= 0x80 && op2 <= 0x8F) { // Jcc rel16
            const rel = this.fetch16();
            if (this.evalCond(op2 & 0x0F)) this.ip = (this.ip + rel) & 0xFFFF;
          } else if (op2 >= 0x90 && op2 <= 0x9F) { // SETcc r/m8
            const m = this.decodeModRM(segOverride);
            this.writeRM(m, this.evalCond(op2 & 0x0F) ? 1 : 0, false);
          } else if (op2 === 0xA0) { // PUSH FS
            this.push16(this.sregs[4]);
          } else if (op2 === 0xA1) { // POP FS
            this.sregs[4] = this.pop16();
          } else if (op2 === 0xA8) { // PUSH GS
            this.push16(this.sregs[5]);
          } else if (op2 === 0xA9) { // POP GS
            this.sregs[5] = this.pop16();
          } else if (op2 === 0xAF) { // IMUL r16, r/m16
            const m = this.decodeModRM(segOverride);
            const prod = this.sign16(this.getReg16(m.reg)) * this.sign16(this.readRM(m, true));
            this.setReg16(m.reg, prod & 0xFFFF);
            const ov = prod < -32768 || prod > 32767;
            this.setFlag(0x01, ov); this.setFlag(0x800, ov);
          } else if (op2 === 0xB6) { // MOVZX r16, r/m8
            const m = this.decodeModRM(segOverride);
            this.setReg16(m.reg, this.readRM(m, false) & 0xFF);
          } else if (op2 === 0xB7) { // MOVZX r16, r/m16
            const m = this.decodeModRM(segOverride);
            this.setReg16(m.reg, this.readRM(m, true));
          } else if (op2 === 0xBE) { // MOVSX r16, r/m8
            const m = this.decodeModRM(segOverride);
            this.setReg16(m.reg, this.sign8(this.readRM(m, false)) & 0xFFFF);
          } else if (op2 === 0xBF) { // MOVSX r16, r/m16
            const m = this.decodeModRM(segOverride);
            this.setReg16(m.reg, this.readRM(m, true));
          } else {
            console.error('[CPU] Unknown 0F opcode: 0x' + op2.toString(16) + ' at CS:IP=' + this.sregs[1].toString(16) + ':' + (this.ip - 2).toString(16));
            this.halted = true;
          }
          break;
        }
        case 0x16: this.push16(this.sregs[2]); break;
        case 0x17: this.sregs[2] = this.pop16(); break;
        case 0x1E: this.push16(this.sregs[3]); break;
        case 0x1F: this.sregs[3] = this.pop16(); break;
        case 0x37: { // AAA (加算後のASCII調整)
          let al = this.getReg8(0);
          let ah = this.getReg8(4);
          if ((al & 0x0F) > 9 || this.getFlag(0x10)) {
            al = (al + 6) & 0x0F;
            ah = (ah + 1) & 0xFF;
            this.setFlag(0x01, true);
            this.setFlag(0x10, true);
          } else {
            al &= 0x0F;
            this.setFlag(0x01, false);
            this.setFlag(0x10, false);
          }
          this.setReg8(0, al);
          this.setReg8(4, ah);
          break;
        }

        // 80186 / 286 拡張命令
        case 0x60: {
          const sp = this.regs[4];
          this.push16(this.regs[0]); this.push16(this.regs[1]);
          this.push16(this.regs[2]); this.push16(this.regs[3]);
          this.push16(sp);           this.push16(this.regs[5]);
          this.push16(this.regs[6]); this.push16(this.regs[7]);
          break;
        }
        case 0x61: {
          this.regs[7] = this.pop16(); this.regs[6] = this.pop16();
          this.regs[5] = this.pop16(); this.pop16();
          this.regs[3] = this.pop16(); this.regs[2] = this.pop16();
          this.regs[1] = this.pop16(); this.regs[0] = this.pop16();
          break;
        }
        case 0x68: this.push16(this.fetch16()); break;
        case 0x6A: this.push16(this.sign8(this.fetch8()) & 0xFFFF); break;
        case 0x69: {
          const m = this.decodeModRM(segOverride);
          const a = this.sign16(this.readRM(m, true));
          const b = this.sign16(this.fetch16());
          const prod = a * b;
          this.setReg16(m.reg, prod & 0xFFFF);
          const ov = prod < -32768 || prod > 32767;
          this.setFlag(0x01, ov); this.setFlag(0x800, ov);
          break;
        }
        case 0x6B: {
          const m = this.decodeModRM(segOverride);
          const a = this.sign16(this.readRM(m, true));
          const b = this.sign8(this.fetch8());
          const prod = a * b;
          this.setReg16(m.reg, prod & 0xFFFF);
          const ov = prod < -32768 || prod > 32767;
          this.setFlag(0x01, ov); this.setFlag(0x800, ov);
          break;
        }

        case 0x80:
        case 0x82: {
          const m = this.decodeModRM(segOverride);
          const imm = this.fetch8();
          const res = this.alu(m.reg, this.readRM(m, false), imm, false);
          if (m.reg !== 7) this.writeRM(m, res, false);
          break;
        }
        case 0x81: {
          const m = this.decodeModRM(segOverride);
          const imm = this.fetch16();
          const res = this.alu(m.reg, this.readRM(m, true), imm, true);
          if (m.reg !== 7) this.writeRM(m, res, true);
          break;
        }
        case 0x83: {
          const m = this.decodeModRM(segOverride);
          const imm = this.sign8(this.fetch8()) & 0xFFFF;
          const res = this.alu(m.reg, this.readRM(m, true), imm, true);
          if (m.reg !== 7) this.writeRM(m, res, true);
          break;
        }

        case 0x84: { const m = this.decodeModRM(segOverride); this.alu(4, this.readRM(m, false), this.getReg8(m.reg), false); break; }
        case 0x85: { const m = this.decodeModRM(segOverride); this.alu(4, this.readRM(m, true), this.getReg16(m.reg), true); break; }
        case 0x86: {
          const m = this.decodeModRM(segOverride);
          const a = this.getReg8(m.reg), b = this.readRM(m, false);
          this.setReg8(m.reg, b); this.writeRM(m, a, false);
          break;
        }
        case 0x87: {
          const m = this.decodeModRM(segOverride);
          const a = this.getReg16(m.reg), b = this.readRM(m, true);
          this.setReg16(m.reg, b); this.writeRM(m, a, true);
          break;
        }
        case 0x88: { const m = this.decodeModRM(segOverride); this.writeRM(m, this.getReg8(m.reg), false); break; }
        case 0x89: { const m = this.decodeModRM(segOverride); this.writeRM(m, this.getReg16(m.reg), true); break; }
        case 0x8A: { const m = this.decodeModRM(segOverride); this.setReg8(m.reg, this.readRM(m, false)); break; }
        case 0x8B: { const m = this.decodeModRM(segOverride); this.setReg16(m.reg, this.readRM(m, true)); break; }
        case 0x8C: { const m = this.decodeModRM(segOverride); this.writeRM(m, this.sregs[m.reg & 7], true); break; }
        case 0x8D: { const m = this.decodeModRM(segOverride); this.setReg16(m.reg, m.ea); break; }
        case 0x8E: { const m = this.decodeModRM(segOverride); this.sregs[m.reg & 7] = this.readRM(m, true); break; }
        case 0x8F: { const m = this.decodeModRM(segOverride); this.writeRM(m, this.pop16(), true); break; }

        case 0x98: this.regs[0] = this.sign8(this.getReg8(0)) & 0xFFFF; break;
        case 0x99: this.regs[2] = (this.regs[0] & 0x8000) ? 0xFFFF : 0x0000; break;
        case 0x9A: {
          const newIp = this.fetch16(), newCs = this.fetch16();
          this.push16(this.sregs[1]); this.push16(this.ip);
          this.ip = newIp; this.sregs[1] = newCs;
          break;
        }
        case 0x9C: this.push16(this.flags); break;
        case 0x9D: this.flags = (this.pop16() & 0x0FD5) | 0x0002; break;

        case 0xA0: { const off = this.fetch16(); this.setReg8(0, this.bus.memRead8(this.phys(segOverride ?? this.sregs[3], off))); break; }
        case 0xA1: { const off = this.fetch16(); this.setReg16(0, this.bus.memRead16(this.phys(segOverride ?? this.sregs[3], off))); break; }
        case 0xA2: { const off = this.fetch16(); this.bus.memWrite8(this.phys(segOverride ?? this.sregs[3], off), this.getReg8(0)); break; }
        case 0xA3: { const off = this.fetch16(); this.bus.memWrite16(this.phys(segOverride ?? this.sregs[3], off), this.getReg16(0)); break; }

        case 0xA4: case 0xA5: case 0xA6: case 0xA7:
        case 0xAA: case 0xAB: case 0xAC: case 0xAD: case 0xAE: case 0xAF: {
          const is16 = (op & 1) === 1;
          const stepVal = this.getFlag(0x400) ? -(is16 ? 2 : 1) : (is16 ? 2 : 1);
          const srcSeg = segOverride ?? this.sregs[3];
          const isCmp = (op === 0xA6 || op === 0xA7 || op === 0xAE || op === 0xAF);

          let count = repMode ? this.regs[1] : 1;
          while (count > 0) {
            if (op === 0xA4 || op === 0xA5) {
              const v = is16 ? this.bus.memRead16(this.phys(srcSeg, this.regs[6])) : this.bus.memRead8(this.phys(srcSeg, this.regs[6]));
              if (is16) this.bus.memWrite16(this.phys(this.sregs[0], this.regs[7]), v);
              else this.bus.memWrite8(this.phys(this.sregs[0], this.regs[7]), v);
              this.regs[6] = (this.regs[6] + stepVal) & 0xFFFF;
              this.regs[7] = (this.regs[7] + stepVal) & 0xFFFF;
            } else if (op === 0xAA || op === 0xAB) {
              const v = is16 ? this.regs[0] : this.getReg8(0);
              if (is16) this.bus.memWrite16(this.phys(this.sregs[0], this.regs[7]), v);
              else this.bus.memWrite8(this.phys(this.sregs[0], this.regs[7]), v);
              this.regs[7] = (this.regs[7] + stepVal) & 0xFFFF;
            } else if (op === 0xAC || op === 0xAD) {
              const v = is16 ? this.bus.memRead16(this.phys(srcSeg, this.regs[6])) : this.bus.memRead8(this.phys(srcSeg, this.regs[6]));
              if (is16) this.regs[0] = v; else this.setReg8(0, v);
              this.regs[6] = (this.regs[6] + stepVal) & 0xFFFF;
            } else if (op === 0xA6 || op === 0xA7) {
              const a = is16 ? this.bus.memRead16(this.phys(srcSeg, this.regs[6])) : this.bus.memRead8(this.phys(srcSeg, this.regs[6]));
              const b = is16 ? this.bus.memRead16(this.phys(this.sregs[0], this.regs[7])) : this.bus.memRead8(this.phys(this.sregs[0], this.regs[7]));
              this.alu(7, a, b, is16);
              this.regs[6] = (this.regs[6] + stepVal) & 0xFFFF;
              this.regs[7] = (this.regs[7] + stepVal) & 0xFFFF;
            } else if (op === 0xAE || op === 0xAF) {
              const a = is16 ? this.regs[0] : this.getReg8(0);
              const b = is16 ? this.bus.memRead16(this.phys(this.sregs[0], this.regs[7])) : this.bus.memRead8(this.phys(this.sregs[0], this.regs[7]));
              this.alu(7, a, b, is16);
              this.regs[7] = (this.regs[7] + stepVal) & 0xFFFF;
            }

            count--;
            if (repMode) {
              this.regs[1] = count;
              if (isCmp) {
                if (repMode === 1 && !this.getFlag(0x40)) break;
                if (repMode === 2 && this.getFlag(0x40)) break;
              }
            }
          }
          break;
        }

        case 0xA8: this.alu(4, this.getReg8(0), this.fetch8(), false); break;
        case 0xA9: this.alu(4, this.getReg16(0), this.fetch16(), true); break;

        case 0xC0: case 0xC1: {
          const is16 = (op === 0xC1);
          const m = this.decodeModRM(segOverride);
          const cnt = this.fetch8() & 0x1F;
          const res = this.shiftOp(m.reg, this.readRM(m, is16), cnt, is16);
          this.writeRM(m, res, is16);
          break;
        }
        case 0xC2: { const n = this.fetch16(); this.ip = this.pop16(); this.regs[4] = (this.regs[4] + n) & 0xFFFF; break; }
        case 0xC3: this.ip = this.pop16(); break;
        case 0xC4: {
          const m = this.decodeModRM(segOverride);
          this.setReg16(m.reg, this.bus.memRead16(m.addr));
          this.sregs[0] = this.bus.memRead16(m.addr + 2);
          break;
        }
        case 0xC5: {
          const m = this.decodeModRM(segOverride);
          this.setReg16(m.reg, this.bus.memRead16(m.addr));
          this.sregs[3] = this.bus.memRead16(m.addr + 2);
          break;
        }
        case 0xC6: { const m = this.decodeModRM(segOverride); this.writeRM(m, this.fetch8(), false); break; }
        case 0xC7: { const m = this.decodeModRM(segOverride); this.writeRM(m, this.fetch16(), true); break; }
        case 0xC8: {
          const size = this.fetch16();
          const level = this.fetch8() & 0x1F;
          this.push16(this.regs[5]);
          const framePtr = this.regs[4];
          if (level > 0) {
            for (let i = 1; i < level; i++) {
              this.regs[5] = (this.regs[5] - 2) & 0xFFFF;
              this.push16(this.bus.memRead16(this.phys(this.sregs[2], this.regs[5])));
            }
            this.push16(framePtr);
          }
          this.regs[5] = framePtr;
          this.regs[4] = (this.regs[4] - size) & 0xFFFF;
          break;
        }
        case 0xC9:
          this.regs[4] = this.regs[5];
          this.regs[5] = this.pop16();
          break;
        case 0xCA: { const n = this.fetch16(); this.ip = this.pop16(); this.sregs[1] = this.pop16(); this.regs[4] = (this.regs[4] + n) & 0xFFFF; break; }
        case 0xCB: this.ip = this.pop16(); this.sregs[1] = this.pop16(); break;

        case 0xCD: {
          const intNum = this.fetch8();
          if (intNum === 0x21) {
            const ah = this.getReg8(4);
            const isInvalidHandle = (ah === 0x3E || ah === 0x3F || ah === 0x42) && this.regs[3] === 0xFFFF;
            const vecIp = this.bus.memRead16(0x21 * 4);
            const vecCs = this.bus.memRead16(0x21 * 4 + 2);
            if (!isInvalidHandle && !(vecCs === 0xF000 && vecIp === 0x0021) && (vecCs !== 0 || vecIp !== 0)) {
              if (!this.chainLog) this.chainLog = [];
              this.chainLog.push(`HOOK-21 AX=${this.regs[0].toString(16)} BX=${this.regs[3].toString(16)} CX=${this.regs[1].toString(16)} from=${this.sregs[1].toString(16)}:${this.ip.toString(16)}`);
              if (this.chainLog.length > 20) this.chainLog.shift();
              this.push16(this.flags);   // ← ここが1回だけになっていること！
              this.push16(this.sregs[1]);
              this.push16(this.ip);
              this.setFlag(0x200, false);
              this.ip = vecIp;
              this.sregs[1] = vecCs;
              break;
            }
          }
          if (this.bios) {
            const done = this.bios.handleInterrupt(intNum, this);
            if (!done) return false;
          }
          break;
        }
        case 0xCF:
          this.ip = this.pop16();
          this.sregs[1] = this.pop16();
          this.flags = (this.pop16() & 0x0FD5) | 0x0002;
          break;

        case 0xD0: case 0xD1: case 0xD2: case 0xD3: {
          const is16 = (op & 1) === 1;
          const cnt = (op & 2) ? (this.getReg8(1) & 0x1F) : 1;
          const m = this.decodeModRM(segOverride);
          const res = this.shiftOp(m.reg, this.readRM(m, is16), cnt, is16);
          this.writeRM(m, res, is16);
          break;
        }

        case 0xD7: { // XLAT (AL = [seg:BX + AL])
          const seg = segOverride ?? this.sregs[3];
          const ea = (this.regs[3] + this.getReg8(0)) & 0xFFFF;
          this.setReg8(0, this.bus.memRead8(this.phys(seg, ea)));
          break;
        }

        case 0xE0: {
          const rel = this.sign8(this.fetch8());
          this.regs[1] = (this.regs[1] - 1) & 0xFFFF;
          if (this.regs[1] !== 0 && !this.getFlag(0x40)) this.ip = (this.ip + rel) & 0xFFFF;
          break;
        }
        case 0xE1: {
          const rel = this.sign8(this.fetch8());
          this.regs[1] = (this.regs[1] - 1) & 0xFFFF;
          if (this.regs[1] !== 0 && this.getFlag(0x40)) this.ip = (this.ip + rel) & 0xFFFF;
          break;
        }
        case 0xE2: {
          const rel = this.sign8(this.fetch8());
          this.regs[1] = (this.regs[1] - 1) & 0xFFFF;
          if (this.regs[1] !== 0) this.ip = (this.ip + rel) & 0xFFFF;
          break;
        }
        case 0xE3: {
          const rel = this.sign8(this.fetch8());
          if (this.regs[1] === 0) this.ip = (this.ip + rel) & 0xFFFF;
          break;
        }

        case 0xE4: this.setReg8(0, this.bus.ioIn8(this.fetch8())); break;
        case 0xE5: { const p = this.fetch8(); this.regs[0] = this.bus.ioIn8(p) | (this.bus.ioIn8(p + 1) << 8); break; }
        case 0xE6: this.bus.ioOut8(this.fetch8(), this.getReg8(0)); break;
        case 0xE7: { const p = this.fetch8(); this.bus.ioOut8(p, this.regs[0] & 0xFF); this.bus.ioOut8(p + 1, this.regs[0] >> 8); break; }
        case 0xEC: this.setReg8(0, this.bus.ioIn8(this.regs[2])); break;
        case 0xED: { const p = this.regs[2]; this.regs[0] = this.bus.ioIn8(p) | (this.bus.ioIn8(p + 1) << 8); break; }
        case 0xEE: this.bus.ioOut8(this.regs[2], this.getReg8(0)); break;
        case 0xEF: { const p = this.regs[2]; this.bus.ioOut8(p, this.regs[0] & 0xFF); this.bus.ioOut8(p + 1, this.regs[0] >> 8); break; }

        case 0xE8: { const rel = this.fetch16(); this.push16(this.ip); this.ip = (this.ip + rel) & 0xFFFF; break; }
        case 0xE9: { const rel = this.fetch16(); this.ip = (this.ip + rel) & 0xFFFF; break; }
        case 0xEA: { const newIp = this.fetch16(); this.sregs[1] = this.fetch16(); this.ip = newIp; break; }
        case 0xEB: { const rel = this.sign8(this.fetch8()); this.ip = (this.ip + rel) & 0xFFFF; break; }

        case 0xF4: this.halted = true; break;
        case 0xF5: this.setFlag(0x01, !this.getFlag(0x01)); break;
        case 0xF8: this.setFlag(0x01, false); break;
        case 0xF9: this.setFlag(0x01, true); break;
        case 0xFA: this.setFlag(0x200, false); break;
        case 0xFB: this.setFlag(0x200, true); break;
        case 0xFC: this.setFlag(0x400, false); break;
        case 0xFD: this.setFlag(0x400, true); break;

        case 0xF6: case 0xF7: {
          const is16 = (op === 0xF7);
          const m = this.decodeModRM(segOverride);
          const v = this.readRM(m, is16);
          switch (m.reg) {
            case 0: case 1: this.alu(4, v, is16 ? this.fetch16() : this.fetch8(), is16); break;
            case 2: this.writeRM(m, ~v, is16); break;
            case 3: this.writeRM(m, this.alu(5, 0, v, is16), is16); break;
            case 4:
              if (is16) {
                const prod = this.regs[0] * v;
                this.regs[0] = prod & 0xFFFF;
                this.regs[2] = (prod >>> 16) & 0xFFFF;
                this.setFlag(0x01, this.regs[2] !== 0);
                this.setFlag(0x800, this.regs[2] !== 0);
              } else {
                const prod = this.getReg8(0) * v;
                this.regs[0] = prod & 0xFFFF;
                const hi = (prod >> 8) & 0xFF;
                this.setFlag(0x01, hi !== 0);
                this.setFlag(0x800, hi !== 0);
              }
              break;
            case 5:
              if (is16) {
                const prod = this.sign16(this.regs[0]) * this.sign16(v);
                this.regs[0] = prod & 0xFFFF;
                this.regs[2] = (prod >> 16) & 0xFFFF;
                const overflow = prod < -32768 || prod > 32767;
                this.setFlag(0x01, overflow);
                this.setFlag(0x800, overflow);
              } else {
                const prod = this.sign8(this.getReg8(0)) * this.sign8(v);
                this.regs[0] = prod & 0xFFFF;
                const overflow = prod < -128 || prod > 127;
                this.setFlag(0x01, overflow);
                this.setFlag(0x800, overflow);
              }
              break;
            case 6:
              if (v === 0) { console.error('[CPU] Divide by zero'); this.halted = true; break; }
              if (is16) {
                const num = ((this.regs[2] << 16) >>> 0) + this.regs[0];
                this.regs[0] = Math.floor(num / v) & 0xFFFF;
                this.regs[2] = (num % v) & 0xFFFF;
              } else {
                const num = this.regs[0];
                this.setReg8(0, Math.floor(num / v) & 0xFF);
                this.setReg8(4, (num % v) & 0xFF);
              }
              break;
            case 7:
              if (v === 0) { console.error('[CPU] IDIV by zero'); this.halted = true; break; }
              if (is16) {
                const num = (this.sign16(this.regs[2]) * 65536) + this.regs[0];
                const d = this.sign16(v);
                this.regs[0] = Math.trunc(num / d) & 0xFFFF;
                this.regs[2] = (num % d) & 0xFFFF;
              } else {
                const num = this.sign16(this.regs[0]);
                const d = this.sign8(v);
                this.setReg8(0, Math.trunc(num / d) & 0xFF);
                this.setReg8(4, (num % d) & 0xFF);
              }
              break;
            default:
              console.error(`[CPU] Unhandled F6/F7 reg=${m.reg}`);
              this.halted = true;
          }
          break;
        }

        case 0xFE: case 0xFF: {
          const is16 = (op === 0xFF);
          const m = this.decodeModRM(segOverride);
          switch (m.reg) {
            case 0: { const res = (this.readRM(m, is16) + 1) & (is16 ? 0xFFFF : 0xFF); this.writeRM(m, res, is16); this.updateFlagsSZP(res, is16); break; }
            case 1: { const res = (this.readRM(m, is16) - 1) & (is16 ? 0xFFFF : 0xFF); this.writeRM(m, res, is16); this.updateFlagsSZP(res, is16); break; }
            case 2: { const target = this.readRM(m, true); this.push16(this.ip); this.ip = target; break; }
            case 3: {
              const newIp = this.bus.memRead16(m.addr), newCs = this.bus.memRead16(m.addr + 2);
              this.push16(this.sregs[1]); this.push16(this.ip);
              this.ip = newIp; this.sregs[1] = newCs;
              break;
            }
            case 4: this.ip = this.readRM(m, true); break;
            case 5: this.ip = this.bus.memRead16(m.addr); this.sregs[1] = this.bus.memRead16(m.addr + 2); break;
            case 6: this.push16(this.readRM(m, true)); break;
            default:
              console.error(`[CPU] Unhandled FE/FF reg=${m.reg}`);
              this.halted = true;
          }
          break;
        }

        default:
          console.error('[CPU] Unknown opcode: 0x' + op.toString(16) + ' at CS:IP=' + this.sregs[1].toString(16) + ':' + (this.ip - 1).toString(16));
          console.error('[TRACE]\n' + this.trace.join('\n'));
          this.halted = true;
      }
    }

    this.cycles++;
    return true;
  }
}
