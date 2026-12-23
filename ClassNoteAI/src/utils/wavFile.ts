/**
 * 分段讀 WAV 用的小工具：解析檔頭、把 16-bit PCM 轉成單聲道浮點。
 * 「從錄音重新產生字幕」和測試用的音檔來源都用它。
 */

export interface WavFormat {
  sampleRate: number;
  channels: number;
  dataOffset: number;
  dataBytes: number;
}

/** 讀 WAV 檔頭，找出 PCM 資料的位置。只接受 16-bit PCM。 */
export function parseWavHeader(head: Uint8Array, fileBytes: number): WavFormat {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(head[offset], head[offset + 1], head[offset + 2], head[offset + 3]);
  if (head.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
    throw new Error('音檔不是 WAV');
  }

  let sampleRate = 0;
  let channels = 0;
  let offset = 12;
  while (offset + 8 <= head.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ') {
      if (offset + 24 > head.byteLength) break;
      const format = view.getUint16(offset + 8, true);
      channels = view.getUint16(offset + 10, true);
      sampleRate = view.getUint32(offset + 12, true);
      const bits = view.getUint16(offset + 22, true);
      // 1 = PCM；0xFFFE = extensible（ffmpeg 有時會寫），內容一樣是 PCM。
      if ((format !== 1 && format !== 0xfffe) || bits !== 16) {
        throw new Error('音檔必須是 16-bit PCM 的 WAV');
      }
    } else if (id === 'data') {
      if (!sampleRate || !channels) break;
      const dataOffset = offset + 8;
      const available = Math.max(0, fileBytes - dataOffset);
      // 串流寫出的 WAV 可能把長度寫成 0 或 0xFFFFFFFF，以檔案實際大小為準。
      const dataBytes = size === 0 || size > available ? available : size;
      const frameBytes = channels * 2;
      return { sampleRate, channels, dataOffset, dataBytes: dataBytes - (dataBytes % frameBytes) };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error('音檔的 WAV 檔頭讀不懂');
}

/** 16-bit PCM（可多聲道）→ 單聲道浮點樣本。 */
export function pcm16ToMonoFloat(bytes: Uint8Array, channels: number): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frames = Math.floor(bytes.byteLength / (channels * 2));
  const out = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      sum += view.getInt16((frame * channels + ch) * 2, true);
    }
    out[frame] = sum / channels / 32768;
  }
  return out;
}
