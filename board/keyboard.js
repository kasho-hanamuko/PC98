export class Keyboard {
  constructor() {
    this.queue = [];
    window.addEventListener('keydown', (e) => {
      // 制御キーや通常文字をASCIIコードに変換してキューへ積む
      if (e.key === 'Enter') {
        this.queue.push(0x0D);
        e.preventDefault();
      } else if (e.key === 'Backspace') {
        this.queue.push(0x08);
        e.preventDefault();
      } else if (e.key.length === 1) {
        this.queue.push(e.key.charCodeAt(0) & 0xFF);
        if (e.key === ' ') e.preventDefault();
      }
    });
  }

  hasKey() {
    return this.queue.length > 0;
  }

  popKey() {
    return this.queue.length > 0 ? this.queue.shift() : null;
  }

  clear() {
    this.queue.length = 0;
  }
}
