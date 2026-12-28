export class FDC {
  constructor() {
    this.diskData = null; // Uint8Array (ヘッダを除いた生データ)
    this.sectorSize = 1024;
    this.sectorsPerTrack = 8; // PC-98 2HD標準 (1.2MB: 77C x 2H x 8S x 1024B)
    this.heads = 2;
  }

  // .fdi や .img ファイルを読み込む
  loadImage(uint8Array, filename = '') {
    if (filename.toLowerCase().endsWith('.fdi') && uint8Array.length > 4096) {
      // FDI形式は先頭4096バイトがヘッダ
      this.diskData = uint8Array.slice(4096);
    } else {
      this.diskData = uint8Array;
    }
    console.log(`[FDC] Disk mounted: ${filename || 'Virtual FD'} (${this.diskData.length} bytes)`);
  }

  hasDisk() {
    return this.diskData !== null;
  }

  // C(シリンダ), H(ヘッド), R(セクタ:1始まり) から指定バイト数を読み出す
  readSectors(c, h, r, byteLength) {
    if (!this.diskData) return null;
    const lba = ((c * this.heads) + h) * this.sectorsPerTrack + (r - 1);
    const offset = lba * this.sectorSize;
    if (offset < 0 || offset >= this.diskData.length) return null;
    return this.diskData.slice(offset, offset + byteLength);
  }
}
