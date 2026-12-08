import { describe, expect, it } from "vitest";

import {
  floatToPcm16,
  hasPcmSignal,
} from "../../src/renderer/src/recording/pcm";

describe("PCM helpers", () => {
  it("clamps and converts float samples to signed PCM16", () => {
    expect(
      Array.from(floatToPcm16(new Float32Array([-2, -1, 0, 1, 2]))),
    ).toEqual([-32768, -32768, 0, 32767, 32767]);
  });

  it("distinguishes captured signal from zero or sub-PCM16 noise", () => {
    expect(hasPcmSignal(new Float32Array([0, 1e-8, -1e-8]))).toBe(false);
    expect(hasPcmSignal(new Float32Array([0, -0.3]))).toBe(true);
  });

  it("does not silently encode invalid samples as silence", () => {
    expect(() => floatToPcm16(new Float32Array([NaN]))).toThrow("無効な音声");
  });
});
