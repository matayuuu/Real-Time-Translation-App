import { afterEach, describe, expect, it, vi } from "vitest";

import { RecordedAudioTracks } from "../../src/renderer/src/audio/recorded-audio-tracks";

class FakeAudioData {
  public readonly close = vi.fn();

  public constructor(public readonly init: AudioDataInit) {}
}

class FakeAudioTrack {
  public enabled = true;
  public readonly stop = vi.fn();
  public readonly writer = {
    write: vi.fn<(frame: FakeAudioData) => Promise<void>>().mockResolvedValue(undefined),
    releaseLock: vi.fn(),
  };
  public readonly writable = { getWriter: () => this.writer };
}

describe("RecordedAudioTracks", () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup() {
    const speaker = new FakeAudioTrack();
    const microphone = new FakeAudioTrack();
    vi.stubGlobal("MediaStreamTrackGenerator", vi.fn()
      .mockImplementationOnce(function () { return speaker; })
      .mockImplementationOnce(function () { return microphone; }));
    vi.stubGlobal("AudioData", FakeAudioData);
    return { tracks: new RecordedAudioTracks(), speaker, microphone };
  }

  it("sends the same samples to the corresponding tracks and enables subtitles only after a non-silent write", async () => {
    const { tracks, speaker, microphone } = setup();
    const batch = { speaker: new Float32Array([0.3, -0.3]), microphone: new Float32Array(2) };
    let write!: () => void;
    speaker.writer.write.mockImplementationOnce(() => new Promise<void>((resolve) => { write = resolve; }));
    const sending = tracks.send(batch);
    expect(tracks.hasSentAudio("speaker")).toBe(false);
    write();
    await sending;
    expect(tracks.hasSentAudio("speaker")).toBe(true);
    expect(tracks.hasSentAudio("microphone")).toBe(false);
    expect(speaker.writer.write.mock.calls[0]![0].init.data).toBe(batch.speaker);
    expect(microphone.writer.write.mock.calls[0]![0].init.data).toBe(batch.microphone);
    expect(speaker.writer.write.mock.calls[0]![0].close).toHaveBeenCalledOnce();
  });

  it("does not send audio while paused or stopped", async () => {
    const { tracks, speaker, microphone } = setup();
    const batch = { speaker: new Float32Array([0.3]), microphone: new Float32Array([0.3]) };
    speaker.enabled = false;
    await tracks.send(batch);
    speaker.enabled = true;
    await tracks.send(batch);
    tracks.stop();
    await tracks.send(batch);
    expect(speaker.writer.write).toHaveBeenCalledOnce();
    expect(microphone.writer.write).toHaveBeenCalledOnce();
    expect(speaker.stop).toHaveBeenCalledOnce();
    expect(tracks.hasSentAudio("speaker")).toBe(false);
  });
});
