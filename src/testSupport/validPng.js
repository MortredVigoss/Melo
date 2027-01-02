import { crc32, deflateSync } from 'node:zlib';

// A valid RGB PNG of an exact wire size. A text chunk keeps size-boundary
// tests deterministic without appending invalid bytes after IEND.
function chunk(type, payload) {
  const data = Buffer.concat([Buffer.from(type),payload]);
  const length = Buffer.alloc(4), check = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  check.writeUInt32BE(crc32(data));
  return Buffer.concat([length,data,check]);
}

export function pngBytes(size=4096) {
  const signature=Buffer.from([137,80,78,71,13,10,26,10]);
  const header=chunk('IHDR',Buffer.from([0,0,0,1,0,0,0,1,8,2,0,0,0]));
  const pixels=chunk('IDAT',deflateSync(Buffer.from([0,100,140,170])));
  const end=chunk('IEND',Buffer.alloc(0));
  const textLength=size-signature.length-header.length-pixels.length-end.length-12;
  const comment=chunk('tEXt',Buffer.from('Test\0'+'x'.repeat(textLength-5)));
  return Buffer.concat([signature,header,comment,pixels,end]);
}
export const pngBase64 = (size=2048)=>pngBytes(size).toString('base64');
