// 备份用的 zip：在浏览器里一件件往外写、一件件往回读，不把整个包放进内存。
// 只存不压：图片和视频本来就压不动，文字也没多大。过了 4 GB 或 65535 件用 zip64。
// 这几个函数会原样变成文字塞进管理页 (zipBrowserScript)，所以不能用这个文件以外的东西。

import { declaredName } from "./chatParse";

type Bytes = Uint8Array<ArrayBuffer>;
export interface ZipWriter { add(name: string, data: Blob | Bytes): Promise<void>; close(): Promise<void> }
export interface ZipEntry { name: string; size: number; blob(): Promise<Blob> }

export function zipCrc(bytes: Uint8Array): number {
  const known = zipCrc as unknown as { table?: Uint32Array };
  if (!known.table) {
    known.table = new Uint32Array(256).map((_, n) => {
      let c = n;
      for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c;
    });
  }
  const table = known.table;
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** 按 [字节数, 值] 排成小端的一段。 */
export function zipFields(...fields: [2 | 4 | 8, number][]): Bytes {
  const view = new DataView(new ArrayBuffer(fields.reduce((sum, [size]) => sum + size, 0)));
  let at = 0;
  for (const [size, value] of fields) {
    if (size === 2) view.setUint16(at, value, true);
    else if (size === 4) view.setUint32(at, value, true);
    else view.setBigUint64(at, BigInt(value), true);
    at += size;
  }
  return new Uint8Array(view.buffer);
}

/** write 收到的一段段按顺序接起来就是整个 zip。start 只给测试用：假装前面已经写了这么多。 */
export function zipWriter(write: (part: Bytes | Blob) => Promise<void> | void, start = 0): ZipWriter {
  const FULL = 0xffffffff;
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const day = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const index: Bytes[] = [];
  let at = start;
  let count = 0;
  const put = async (part: Bytes | Blob) => {
    await write(part);
    at += part instanceof Blob ? part.size : part.length;
  };
  return {
    async add(name, data) {
      const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
      const path = new TextEncoder().encode(name) as Bytes;
      const offset = at;
      // 0x0800：名字是 UTF-8。
      const about: [2 | 4, number][] = [[2, 0x0800], [2, 0], [2, time], [2, day], [4, zipCrc(bytes)], [4, bytes.length], [4, bytes.length], [2, path.length]];
      await put(zipFields([4, 0x04034b50], [2, 20], ...about, [2, 0]));
      await put(path);
      await put(data);
      count += 1;
      const far = offset >= FULL;
      index.push(
        zipFields([4, 0x02014b50], [2, far ? 45 : 20], [2, far ? 45 : 20], ...about, [2, far ? 12 : 0], [2, 0], [2, 0], [2, 0], [4, 0], [4, far ? FULL : offset]),
        path,
        ...(far ? [zipFields([2, 1], [2, 8], [8, offset])] : [])
      );
    },
    async close() {
      const from = at;
      for (const part of index) await put(part);
      const size = at - from;
      if (from >= FULL || count >= 0xffff) {
        const end = at;
        await put(zipFields([4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, count], [8, count], [8, size], [8, from]));
        await put(zipFields([4, 0x07064b50], [4, 0], [8, end], [4, 1]));
      }
      const few = Math.min(count, 0xffff);
      await put(zipFields([4, 0x06054b50], [2, 0], [2, 0], [2, few], [2, few], [4, size], [4, Math.min(from, FULL)], [2, 0]));
    }
  };
}

/** 包里有什么。内容等要的时候才从文件里切出来；有人解开又重新压过的也认。 */
export async function zipOpen(file: Blob): Promise<ZipEntry[]> {
  const FULL = 0xffffffff;
  const view = async (from: number, to: number) => new DataView(await file.slice(from, to).arrayBuffer());
  const tailFrom = Math.max(0, file.size - 65_600);
  const tail = await view(tailFrom, file.size);
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error("not a zip file");
  let count = tail.getUint16(end + 10, true);
  let size = tail.getUint32(end + 12, true);
  let from = tail.getUint32(end + 16, true);
  if ((count === 0xffff || from === FULL || size === FULL) && end >= 20 && tail.getUint32(end - 20, true) === 0x07064b50) {
    const where = Number(tail.getBigUint64(end - 12, true));
    const big = await view(where, where + 56);
    count = Number(big.getBigUint64(32, true));
    size = Number(big.getBigUint64(40, true));
    from = Number(big.getBigUint64(48, true));
  }
  const index = await view(from, from + size);
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let n = 0; n < count; n += 1) {
    if (index.getUint32(at, true) !== 0x02014b50) throw new Error("the zip file is damaged");
    const method = index.getUint16(at + 10, true);
    const crc = index.getUint32(at + 16, true);
    let packed = index.getUint32(at + 20, true);
    let whole = index.getUint32(at + 24, true);
    const nameLength = index.getUint16(at + 28, true);
    const extraLength = index.getUint16(at + 30, true);
    let offset = index.getUint32(at + 42, true);
    const name = new TextDecoder().decode(new Uint8Array(index.buffer, at + 46, nameLength));
    let extra = at + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = index.getUint16(extra, true);
      const length = index.getUint16(extra + 2, true);
      if (id === 1) {
        let field = extra + 4;
        const next = () => { field += 8; return Number(index.getBigUint64(field - 8, true)); };
        if (whole === FULL) whole = next();
        if (packed === FULL) packed = next();
        if (offset === FULL) offset = next();
      }
      extra += 4 + length;
    }
    at = extraEnd + index.getUint16(at + 32, true);
    entries.push({
      name,
      size: whole,
      async blob() {
        const head = await view(offset, offset + 30);
        const data = offset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
        const part = file.slice(data, data + packed);
        if (method !== 0 && method !== 8) throw new Error(`cannot unpack ${name}`);
        const bytes = new Uint8Array(await (method === 0 ? part : new Response(part.stream().pipeThrough(new DecompressionStream("deflate-raw")))).arrayBuffer());
        // 下载时断过、在硬盘上坏过的，在写回去之前认出来。
        if (bytes.length !== whole || zipCrc(bytes) !== crc) throw new Error(`${name} is damaged`);
        return new Blob([bytes]);
      }
    });
  }
  return entries;
}

/** 放进管理页的脚本：window.AeliosZip。做法和 chatParseBrowserScript 一样，为什么这样写看那边。 */
export function zipBrowserScript(): string {
  return [
    "(function () {",
    "var __name = function (fn) { return fn; };",
    ...[zipCrc, zipFields, zipWriter, zipOpen].map((fn) => fn.toString()),
    `window.AeliosZip = { write: ${declaredName(zipWriter)}, open: ${declaredName(zipOpen)} };`,
    "})();"
  ].join("\n").replace(/<\//g, "<\\/");
}
