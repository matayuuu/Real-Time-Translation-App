/// <reference lib="webworker" />

import { Mp3Encoder } from "@breezystack/lamejs";

import type { PcmBatch } from "../audio/audio-capture";
import { floatToPcm16, MP3_BITRATE_KBPS, RECORDING_SAMPLE_RATE } from "./pcm";

type WorkerInput =
  | { type: "initialize" }
  | ({ type: "encode" } & PcmBatch)
  | { type: "flush" };

type WorkerOutput =
  | { type: "ready" }
  | { type: "chunk"; chunk: Uint8Array }
  | { type: "done" }
  | { type: "error"; message: string };

let encoder: Mp3Encoder | null = null;

function emit(message: WorkerOutput, transfer: Transferable[] = []): void {
  self.postMessage(message, { transfer });
}

function emitEncoded(bytes: Int8Array): void {
  if (bytes.length === 0) {
    return;
  }
  const chunk = new Uint8Array(bytes.length);
  chunk.set(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  emit({ type: "chunk", chunk }, [chunk.buffer]);
}

self.onmessage = (event: MessageEvent<WorkerInput>): void => {
  try {
    const message = event.data;
    if (message.type === "initialize") {
      encoder = new Mp3Encoder(2, RECORDING_SAMPLE_RATE, MP3_BITRATE_KBPS);
      emit({ type: "ready" });
      return;
    }

    if (!encoder) {
      throw new Error("MP3 encoder is not initialized.");
    }

    if (message.type === "encode") {
      emitEncoded(encoder.encodeBuffer(
        floatToPcm16(message.speaker),
        floatToPcm16(message.microphone),
      ));
      return;
    }

    emitEncoded(encoder.flush());
    encoder = null;
    emit({ type: "done" });
  } catch (error) {
    emit({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
