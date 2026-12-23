import { describe, expect, it } from 'vitest';
import {
  isDevAudioFileSourceEnabled,
  parseWavHeader,
  pcm16ToMonoFloat,
} from '../devAudioFileSource';

function wavHeader(opts: {
  sampleRate: number;
  channels: number;
  bits?: number;
  format?: number;
  dataSize: number;
  extraChunk?: boolean;
}): Uint8Array {
  const extra = opts.extraChunk ? 8 + 6 : 0;
  const bytes = new Uint8Array(44 + extra);
  const view = new DataView(bytes.buffer);
  const put = (offset: number, text: string) =>
    [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  put(0, 'RIFF');
  put(8, 'WAVE');
  put(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, opts.format ?? 1, true);
  view.setUint16(22, opts.channels, true);
  view.setUint32(24, opts.sampleRate, true);
  view.setUint16(34, opts.bits ?? 16, true);
  let offset = 36;
  if (opts.extraChunk) {
    put(offset, 'LIST');
    view.setUint32(offset + 4, 6, true);
    offset += 14;
  }
  put(offset, 'data');
  view.setUint32(offset + 4, opts.dataSize, true);
  return bytes;
}

describe('開發用音檔來源', () => {
  it('沒設建置變數時是關的（正式版預設）', () => {
    expect(isDevAudioFileSourceEnabled()).toBe(false);
  });

  it('讀得出取樣率、聲道與資料位置', () => {
    const head = wavHeader({ sampleRate: 16000, channels: 1, dataSize: 345_600_000 });
    expect(parseWavHeader(head, 345_600_044)).toEqual({
      sampleRate: 16000,
      channels: 1,
      dataOffset: 44,
      dataBytes: 345_600_000,
    });
  });

  it('跳過 data 之前的其他區塊', () => {
    const head = wavHeader({ sampleRate: 48000, channels: 2, dataSize: 4000, extraChunk: true });
    expect(parseWavHeader(head, 58 + 4000)).toMatchObject({ dataOffset: 58, dataBytes: 4000 });
  });

  it('檔頭長度寫錯（串流寫出的檔）時以實際檔案大小為準，並對齊到整個樣本', () => {
    const head = wavHeader({ sampleRate: 16000, channels: 1, dataSize: 0xffffffff });
    expect(parseWavHeader(head, 44 + 32_001).dataBytes).toBe(32_000);
  });

  it('不是 16-bit PCM 的 WAV 就拒絕，不會餵雜訊進錄音', () => {
    expect(() => parseWavHeader(wavHeader({ sampleRate: 16000, channels: 1, bits: 24, dataSize: 10 }), 54))
      .toThrow('16-bit PCM');
    expect(() => parseWavHeader(wavHeader({ sampleRate: 16000, channels: 1, format: 3, dataSize: 10 }), 54))
      .toThrow('16-bit PCM');
    expect(() => parseWavHeader(new Uint8Array(64), 64)).toThrow('不是 WAV');
  });

  it('PCM 轉成 -1..1 的浮點；立體聲取平均', () => {
    const mono = new Uint8Array(new Int16Array([0, 16384, -32768, 32767]).buffer);
    expect(Array.from(pcm16ToMonoFloat(mono, 1))).toEqual([0, 0.5, -1, 32767 / 32768]);

    const stereo = new Uint8Array(new Int16Array([16384, 0, -16384, -16384]).buffer);
    expect(Array.from(pcm16ToMonoFloat(stereo, 2))).toEqual([0.25, -0.5]);
  });
});
