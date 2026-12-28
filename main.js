import { SystemBus } from './board/bus.js';
import { CPU8086 } from './board/cpu8086.js';
import { TextGDC } from './board/gdc.js';
import { Keyboard } from './board/keyboard.js';
import { FDC } from './board/fdc.js';
import { DosHLE } from './board/dos_hle.js';
import { BiosHLE } from './board/bios_hle.js';

const bus = new SystemBus();
const keyboard = new Keyboard();
const fdc = new FDC();
const dos = new DosHLE(bus);
const bios = new BiosHLE(bus, keyboard, fdc, dos);
const cpu = new CPU8086(bus, bios);
const gdc = new TextGDC(bus, document.getElementById('screen'));
const regsEl = document.getElementById('regs');
const logEl = document.getElementById('log');

window.addEventListener('keydown', (e) => {
  if (bios.setKey(e.code, true)) e.preventDefault();
});
window.addEventListener('keyup', (e) => {
  if (bios.setKey(e.code, false)) e.preventDefault();
});

let running = false;

function addLog(msg) {
  logEl.textContent += msg + '\n';
  if (logEl.textContent.length > 4000) {
    logEl.textContent = logEl.textContent.slice(-2000);
  }
  logEl.scrollTop = logEl.scrollHeight;
}

// エラー時のみ画面のログ欄に出力（通常ログのDOM負荷をカット）
{
  const origErr = console.error.bind(console);
  console.error = (...args) => {
    origErr(...args);
    addLog('[ERROR] ' + args.join(' '));
  };
}

const hex = (v) => v.toString(16).toUpperCase().padStart(4, '0');
let frameCount = 0;

function updateRegs() {
  const r = cpu.regs;
  const s = cpu.sregs;
  regsEl.textContent = [
    `AX: ${hex(r[0])}  BX: ${hex(r[3])}`,
    `CX: ${hex(r[1])}  DX: ${hex(r[2])}`,
    `SI: ${hex(r[6])}  DI: ${hex(r[7])}`,
    `SP: ${hex(r[4])}  BP: ${hex(r[5])}`,
    `CS: ${hex(s[1])}  DS: ${hex(s[3])}`,
    `ES: ${hex(s[0])}  SS: ${hex(s[2])}`,
    `IP: ${hex(cpu.ip)}  FL: ${hex(cpu.flags)}`,
    `STATE: ${cpu.crashed ? 'CRASHED' : (cpu.halted ? 'HALTED' : (running ? 'RUNNING' : 'PAUSED'))}`,
    `STEPS: ${cpu.cycles}`
  ].join('\n');
}

function updateView(forceRegs = false) {
  gdc.render();
  if (forceRegs || (++frameCount % 15 === 0)) {
    updateRegs();
  }
}

function frame() {
  if (running && !cpu.crashed) {
    // HLTで待機中でもVSYNC/タイマー割り込みで復帰できるように先に発火させる
    cpu.triggerInterrupt(0x0A); // PC-98 VSYNC割り込み (IRQ2)
    cpu.triggerInterrupt(0x08); // PC-98 タイマー割り込み (IRQ0)

    if (!cpu.halted) {
      for (let i = 0; i < 100000; i++) {
        if (!cpu.step()) break;
        if (cpu.halted) break;
      }
    }
    updateView();
  }
  requestAnimationFrame(frame);
}

let zunComData = null;

// 複数ファイルを仮想DOSドライブへマウント
document.getElementById('dos-files').onchange = async (e) => {
  const entries = [];
  zunComData = null;
  for (const file of e.target.files) {
    const buf = await file.arrayBuffer();
    const data = new Uint8Array(buf);
    entries.push({ name: file.name, data });
    if (file.name.toUpperCase() === 'ZUN.COM') {
      zunComData = data;
    }
  }
  dos.mountFiles(entries);
};

// ZUN.COM を引数 "-g" 付きで同期実行して外字を登録する
function runZunG() {
  if (!zunComData) {
    console.error('[ZUN] ZUN.COM が見つかりません');
    return;
  }
  const seg = 0x1000;
  const base = seg << 4;

  // PSP (0x0000〜0x00FF) を初期化
  for (let i = 0; i < 0x100; i++) bus.memWrite8(base + i, 0);
  bus.memWrite8(base + 0x00, 0xCD); // INT 20h (終了用)
  bus.memWrite8(base + 0x01, 0x20);

  // コマンドライン引数: " -g\r"
  const args = ' -g\r';
  bus.memWrite8(base + 0x80, args.length - 1);
  for (let i = 0; i < args.length; i++) {
    bus.memWrite8(base + 0x81 + i, args.charCodeAt(i));
  }

  // ZUN.COM 本体を CS:0100 へロード
  for (let i = 0; i < zunComData.length; i++) {
    bus.memWrite8(base + 0x100 + i, zunComData[i]);
  }

  // CPUレジスタを .COM 起動状態に設定
  cpu.sregs[0] = seg; // ES
  cpu.sregs[1] = seg; // CS
  cpu.sregs[2] = seg; // SS
  cpu.sregs[3] = seg; // DS
  cpu.ip = 0x0100;
  cpu.regs[4] = 0xFFFE; // SP
  bus.memWrite16(base + 0xFFFE, 0x0000); // RET時の戻り先(PSP:0000 = INT 20h)
  cpu.halted = false;
  cpu.crashed = false;

  // 終了するまで実行 (最大50万ステップ)
  let steps = 0;
  for (; steps < 500000; steps++) {
    if (!cpu.step() || cpu.halted || cpu.crashed) break;
  }
  console.error(`[ZUN] ZUN.COM -g finished in ${steps} steps (halted=${cpu.halted}, crashed=${cpu.crashed})`);
}

// OP.EXE をロード
document.getElementById('btn-load-op').onclick = () => {
  running = false;
  document.getElementById('btn-run').textContent = 'RUN';
  logEl.textContent = '';
  try {
    runZunG(); // 先に ZUN.COM -g を実行して外字を登録
    const ok = dos.loadExe('OP.EXE', cpu);
    if (!ok) addLog('ERROR: OP.EXE のロードに失敗しました');
  } catch (err) {
    addLog(`EXCEPTION: ${err.message}`);
  }
  updateView();
};

document.getElementById('btn-step').onclick = () => {
  running = false;
  const startOff = (cpu.ip - 16) & 0xFFFF;
  const base = cpu.phys(cpu.sregs[1], startOff);
  const bytes = Array.from({ length: 48 }, (_, i) =>
    bus.memRead8(base + i).toString(16).padStart(2, '0')
  ).join(' ');
  console.error(`[DUMP ${hex(cpu.sregs[1])}:${hex(startOff)} (IP=${hex(cpu.ip)})] ${bytes}`);
  cpu.step();
  updateView(true);
};
document.getElementById('btn-run').onclick = () => {
  running = !running;
  document.getElementById('btn-run').textContent = running ? 'PAUSE' : 'RUN';
  updateView();
};
document.getElementById('btn-reset').onclick = () => {
  running = false;
  document.getElementById('btn-run').textContent = 'RUN';
  logEl.textContent = '';
  dos.loadExe('OP.EXE', cpu);
  updateView();
};

addLog('Board ready.');
updateView();
requestAnimationFrame(frame);
