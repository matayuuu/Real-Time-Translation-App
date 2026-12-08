export const RECORDING_SAMPLE_RATE = 48_000;
export const MP3_BITRATE_KBPS = 128;
export const MP3_FRAME_SAMPLES = 1_152; // MPEG-1 Layer III.
export const MP3_FRAME_BYTES =
  MP3_FRAME_SAMPLES * MP3_BITRATE_KBPS * 1_000 / (8 * RECORDING_SAMPLE_RATE);

export function hasPcmSignal(samples: Float32Array): boolean {
  return samples.some((sample) => Math.abs(sample) >= 1 / 32_768);
}

export function floatToPcm16(samples: Float32Array): Int16Array {
  const output = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index];
    if (value === undefined || !Number.isFinite(value)) {
      throw new Error("録音に無効な音声サンプルが含まれています。");
    }
    const sample = Math.max(-1, Math.min(1, value));
    output[index] =
      sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
  }
  return output;
}
