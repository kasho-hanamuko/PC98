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

let running = false;

function addLog(msg) {
  logEl.textContent += msg + '\n';
  // ログが増えすぎたら古い行を削る
  if (logEl.textContent.length > 8000) {
    logEl.textContent = logEl.textContent.slice(-6000);
  }
  logEl.scrollTop = logEl.scrollHeight;
}

// console.log / warn / error を画面のログ欄にも表示する
for (const type of ['log', 'warn', 'error']) {
  const orig = console[type].bind(console);
  console[type] = (...args) => {
    orig(...args);
    const prefix = type === 'log' ? '' : `[${type.toUpperCase()}] `;
    addLog(prefix + args.join(' '));
  };
}

const hex = (v) => v.toString(16).toUpperCase().padStart(4, '0');

function updateView() {
  gdc.render();
  window._dbgF = (window._dbgF || 0) + 1;
  if (window._dbgF % 60 === 0) {
    console.log('[CPU] ' + cpu.sregs[1].toString(16) + ':' + cpu.ip.toString(16) + ' FL=' + cpu.flags.toString(16) + ' IF=' + (cpu.getFlag(0x200) ? 1 : 0));
  }
  cpu.triggerInterrupt(0x0A); // PC-98 VSYNC割り込み (IRQ2)
  cpu.triggerInterrupt(0x08); // PC-98 タイマー割り込み (IRQ0)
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
    `STATE: ${cpu.halted ? 'HALTED' : (running ? 'RUNNING' : 'PAUSED')}`,
    `STEPS: ${cpu.cycles}`
  ].join('\n');
}

function frame() {
  if (running && !cpu.halted) {
    for (let i = 0; i < 50000; i++) {
      if (!cpu.step()) break;
      if (cpu.halted) break;
    }
    updateView();
  }
  requestAnimationFrame(frame);
}

// 複数ファイルを仮想DOSドライブへマウント
document.getElementById('dos-files').onchange = async (e) => {
  const entries = [];
  for (const file of e.target.files) {
    const buf = await file.arrayBuffer();
    entries.push({ name: file.name, data: new Uint8Array(buf) });
  }
  dos.mountFiles(entries);
};

// OP.EXE をロード
document.getElementById('btn-load-op').onclick = () => {
  running = false;
  document.getElementById('btn-run').textContent = 'RUN';
  logEl.textContent = '';
  try {
    const ok = dos.loadExe('OP.EXE', cpu);
    if (!ok) addLog('ERROR: OP.EXE のロードに失敗しました');
  } catch (err) {
    addLog(`EXCEPTION: ${err.message}`);
  }
  updateView();
};

document.getElementById('btn-step').onclick = () => { running = false; cpu.step(); updateView(); };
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
