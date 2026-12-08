import type { AudioSource } from "@shared/contracts";

import type { PcmBatch } from "./audio-capture";
import { hasPcmSignal, RECORDING_SAMPLE_RATE } from "../recording/pcm";

interface AudioTrackGenerator extends MediaStreamTrack {
  readonly writable: WritableStream<AudioData>;
}

declare const MediaStreamTrackGenerator:
  | (new (options: { kind: "audio" }) => AudioTrackGenerator)
  | undefined;

export class RecordedAudioTracks {
  public readonly tracks: Record<AudioSource, AudioTrackGenerator>;
  private readonly writers: Record<AudioSource, WritableStreamDefaultWriter<AudioData>>;
  private readonly sentSignal = new Set<AudioSource>();
  private nextTimestamp = 0;
  private stopped = false;

  public constructor() {
    if (typeof MediaStreamTrackGenerator !== "function" || typeof AudioData !== "function") {
      throw new Error("録音済み音声を字幕へ送信できない環境です。");
    }
    const speaker = new MediaStreamTrackGenerator({ kind: "audio" });
    let microphone: AudioTrackGenerator | undefined;
    try {
      microphone = new MediaStreamTrackGenerator({ kind: "audio" });
      this.tracks = { speaker, microphone };
      this.writers = {
        speaker: speaker.writable.getWriter(),
        microphone: microphone.writable.getWriter(),
      };
    } catch (error) {
      speaker.stop();
      microphone?.stop();
      throw error;
    }
  }

  public hasSentAudio(source: AudioSource): boolean {
    return !this.stopped && this.sentSignal.has(source);
  }

  public async send(batch: PcmBatch): Promise<void> {
    if (this.stopped || !this.tracks.speaker.enabled || !this.tracks.microphone.enabled) {
      return;
    }
    const timestamp = Math.max(this.nextTimestamp, Math.round(performance.now() * 1_000));
    this.nextTimestamp = timestamp + Math.round(batch.speaker.length * 1_000_000 / RECORDING_SAMPLE_RATE);
    await Promise.all((["speaker", "microphone"] as const).map(async (source) => {
      const samples = batch[source];
      const frame = new AudioData({
        format: "f32",
        sampleRate: RECORDING_SAMPLE_RATE,
        numberOfFrames: samples.length,
        numberOfChannels: 1,
        timestamp,
        data: samples,
      });
      try {
        await this.writers[source].write(frame);
        if (hasPcmSignal(samples)) {
          this.sentSignal.add(source);
        }
      } finally {
        frame.close();
      }
    }));
  }

  public stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    for (const source of ["speaker", "microphone"] as const) {
      this.tracks[source].stop();
      this.writers[source].releaseLock();
    }
  }
}
