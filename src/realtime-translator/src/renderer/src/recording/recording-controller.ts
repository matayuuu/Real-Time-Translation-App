import type {
  RecordingSessionInfo,
  RecordingStopResult,
} from "@shared/contracts";

import type { PcmBatch } from "../audio/audio-capture";
import {
  hasPcmSignal,
  MP3_FRAME_BYTES,
  MP3_FRAME_SAMPLES,
  RECORDING_SAMPLE_RATE,
} from "./pcm";

// Keep three frames behind the write cursor to cover LAME and decoder lookahead.
const COMMIT_MARGIN_SAMPLES = 3 * MP3_FRAME_SAMPLES;
const MAX_PENDING_SAMPLES = 3 * RECORDING_SAMPLE_RATE;

type WorkerOutput =
  | { type: "ready" }
  | { type: "chunk"; chunk: Uint8Array }
  | { type: "done" }
  | { type: "error"; message: string };

export class RecordingController {
  private worker: Worker | null = null;
  private session: RecordingSessionInfo | null = null;
  private appendChain: Promise<void> = Promise.resolve();
  private readyPromise: Promise<void> | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((error: Error) => void) | null = null;
  private stopPromise: Promise<void> | null = null;
  private resolveStop: (() => void) | null = null;
  private rejectStop: ((error: Error) => void) | null = null;
  private failure: Error | null = null;
  private pending: { batch: PcmBatch; end: number }[] = [];
  private submittedSamples = 0;
  private writtenBytes = 0;
  private hasCommittedSignal = false;
  private finishing = false;

  public constructor(
    private readonly onError: (message: string) => void = () => undefined,
    private readonly onCommittedAudio: (batch: PcmBatch) => Promise<void> =
      () => Promise.resolve(),
  ) {}

  public async start(): Promise<RecordingSessionInfo> {
    if (this.worker || this.session) {
      throw new Error("Recording is already active.");
    }

    this.session = await window.desktop.recording.start(RECORDING_SAMPLE_RATE);
    try {
      this.worker = new Worker(
        new URL("./mp3-encoder.worker.ts", import.meta.url),
        { type: "module" },
      );
      this.readyPromise = new Promise<void>((resolve, reject) => {
        this.resolveReady = resolve;
        this.rejectReady = reject;
      });
      this.worker.onmessage = (event: MessageEvent<WorkerOutput>) => {
        this.handleWorkerMessage(event.data);
      };
      this.worker.onerror = (event) => {
        this.setFailure(new Error(event.message || "MP3 worker failed."));
      };
      this.worker.onmessageerror = () => this.setFailure(new Error("MP3 ワーカーの応答を読み取れませんでした。"));
      this.worker.postMessage({ type: "initialize" });
      await this.withTimeout(this.readyPromise, "MP3 ワーカーを起動できませんでした。");
      return this.session;
    } catch (error) {
      const primaryError =
        error instanceof Error ? error : new Error(String(error));
      const cleanupErrors: Error[] = [];
      try {
        await window.desktop.recording.stop(this.session.sessionId);
      } catch (cleanupFailure) {
        cleanupErrors.push(
          cleanupFailure instanceof Error
            ? cleanupFailure
            : new Error(String(cleanupFailure)),
        );
      }
      if (cleanupErrors.length === 0) {
        try {
          await window.desktop.recording.discard(this.session.sessionId);
        } catch (cleanupFailure) {
          cleanupErrors.push(
            cleanupFailure instanceof Error
              ? cleanupFailure
              : new Error(String(cleanupFailure)),
          );
        }
      }
      this.reset();
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          [primaryError, ...cleanupErrors],
          "MP3 encoder initialization and cleanup both failed.",
        );
      }
      throw primaryError;
    }
  }

  public encode(batch: PcmBatch): void {
    if (!this.worker || this.failure || this.finishing) {
      return;
    }
    if (
      batch.speaker.length === 0 ||
      batch.speaker.length !== batch.microphone.length
    ) {
      this.setFailure(new Error("録音用の音声データの長さが不正です。"));
      return;
    }
    this.submittedSamples += batch.speaker.length;
    const committedSamples = this.committedSamples();
    if (this.submittedSamples - committedSamples > MAX_PENDING_SAMPLES) {
      this.setFailure(new Error("MP3 への書き込みが音声入力に追いつきません。"));
      return;
    }
    this.pending.push({ batch, end: this.submittedSamples });
    try {
      this.worker.postMessage({ type: "encode", ...batch });
    } catch (error) {
      this.setFailure(error instanceof Error ? error : new Error(String(error)));
    }
  }

  public async stop(): Promise<RecordingStopResult | null> {
    if (!this.worker || !this.session) {
      throw new Error("Recording is not active.");
    }
    const sessionId = this.session.sessionId;
    this.finishing = true;
    if (!this.failure) {
      this.stopPromise = new Promise<void>((resolve, reject) => {
        this.resolveStop = resolve;
        this.rejectStop = reject;
      });
      try {
        this.worker.postMessage({ type: "flush" });
        await this.withTimeout(this.stopPromise, "MP3 の終了処理が応答しませんでした。");
        await this.appendChain;
        if (!this.failure && this.pending.length > 0) {
          if (this.writtenSamples() < this.submittedSamples) {
            throw new Error("MP3 に録音の末尾まで書き込めませんでした。");
          }
          await this.releaseCommittedAudio(this.submittedSamples);
        }
      } catch (error) {
        this.setFailure(error instanceof Error ? error : new Error(String(error)));
      }
    }
    try {
      await this.appendChain;
    } catch (error) {
      this.setFailure(error instanceof Error ? error : new Error(String(error)));
    }

    try {
      const result = await window.desktop.recording.stop(sessionId);
      if (result.byteLength !== this.writtenBytes) {
        throw new Error("MP3 のファイルサイズと書き込み済みフレームの長さが一致しません。");
      }
      if (!this.hasCommittedSignal || result.byteLength === 0) {
        await window.desktop.recording.discard(sessionId);
        if (!this.failure) {
          this.setFailure(new Error("保存できる音声が録音されませんでした。"));
        }
        return null;
      }
      return result;
    } finally {
      this.reset();
    }
  }

  private handleWorkerMessage(message: WorkerOutput): void {
    if (message.type === "ready") {
      this.resolveReady?.();
      return;
    }
    if (message.type === "error") {
      this.setFailure(new Error(message.message));
      return;
    }
    if (message.type === "done") {
      this.resolveStop?.();
      return;
    }
    if (!this.session) {
      return;
    }

    const sessionId = this.session.sessionId;
    this.appendChain = this.appendChain.then(async () => {
      if (this.failure) {
        return;
      }
      if (message.chunk.byteLength === 0 || message.chunk.byteLength % MP3_FRAME_BYTES !== 0) {
        throw new Error("MP3 ワーカーが不完全な音声フレームを返しました。");
      }
      await window.desktop.recording.append({ sessionId, chunk: message.chunk });
      this.writtenBytes += message.chunk.byteLength;
      await this.releaseCommittedAudio(this.committedSamples());
    });
    void this.appendChain.catch((error: unknown) => {
      this.setFailure(
        error instanceof Error ? error : new Error(String(error)),
      );
    });
  }

  private async releaseCommittedAudio(through: number): Promise<void> {
    while (!this.failure) {
      const next = this.pending[0];
      if (!next || next.end > through) {
        break;
      }
      this.pending.shift();
      this.hasCommittedSignal ||= hasPcmSignal(next.batch.speaker) || hasPcmSignal(next.batch.microphone);
      await this.withTimeout(this.onCommittedAudio(next.batch), "録音済み音声を字幕へ渡せませんでした。");
    }
  }

  private setFailure(error: Error): void {
    if (this.failure) {
      return;
    }
    this.failure = error;
    this.rejectReady?.(error);
    this.rejectStop?.(error);
    this.onError(error.message);
  }

  private committedSamples(): number {
    return Math.max(0, this.writtenSamples() - COMMIT_MARGIN_SAMPLES);
  }

  private writtenSamples(): number {
    return this.writtenBytes / MP3_FRAME_BYTES * MP3_FRAME_SAMPLES;
  }

  private async withTimeout(promise: Promise<void>, message: string): Promise<void> {
    let timeout: number | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timeout = window.setTimeout(() => reject(new Error(message)), 5_000);
        }),
      ]);
    } finally {
      window.clearTimeout(timeout);
    }
  }

  private reset(): void {
    this.worker?.terminate();
    this.worker = null;
    this.session = null;
    this.readyPromise = null;
    this.resolveReady = null;
    this.rejectReady = null;
    this.stopPromise = null;
    this.resolveStop = null;
    this.rejectStop = null;
    this.failure = null;
    this.appendChain = Promise.resolve();
    this.pending = [];
    this.submittedSamples = 0;
    this.writtenBytes = 0;
    this.hasCommittedSignal = false;
    this.finishing = false;
  }
}
