/** 测试用最小 ZIP 写入器：只支持 deflate，用来验证解包与自更新。 */
import zlib from 'node:zlib';
import { crc32 } from '../../src/core/zip.js';

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n & 0xffff);
  return b;
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

export function makeZip(files = []) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data ?? ''), 'utf8');
    const comp = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0x800), u16(8), u16(0), u16(0),
      u32(crc), u32(comp.length), u32(data.length), u16(name.length), u16(0), name, comp
    ]);
    locals.push(local);
    centrals.push(Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0x800), u16(8), u16(0), u16(0),
      u32(crc), u32(comp.length), u32(data.length), u16(name.length), u16(0), u16(0),
      u16(0), u16(0), u32((0o100644 << 16) >>> 0), u32(offset), name
    ]));
    offset += local.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(cd.length), u32(offset), u16(0)
  ]);
  return Buffer.concat([...locals, cd, eocd]);
}
