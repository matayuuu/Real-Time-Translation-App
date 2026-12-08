import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopBridge } from "../../src/shared/contracts";
import { RecordingController } from "../../src/renderer/src/recording/recording-controller";

class FailingWorker {
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public onerror: ((event: ErrorEvent) => void) | null = null;

  public postMessage(message: { type: string }): void {
    if (message.type === "initialize") {
      queueMicrotask(() => {
        this.onmessage?.(
          new MessageEvent("message", {
            data: { type: "error", message: "encoder unavailable" },
          }),
        );
      });
    }
  }

  public terminate(): void {}
}

class SuccessfulWorker {
  public static latest: SuccessfulWorker | null = null;
  public readonly messages: Array<Record<string, unknown>> = [];
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public onerror: ((event: ErrorEvent) => void) | null = null;

  public constructor() {
    SuccessfulWorker.latest = this;
  }

  public postMessage(message: Record<string, unknown>): void {
    this.messages.push(message);
    if (message.type === "initialize") {
      queueMicrotask(() => {
        this.onmessage?.(
          new MessageEvent("message", { data: { type: "ready" } }),
        );
      });
    } else if (message.type === "encode") {
      queueMicrotask(() => {
        this.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "chunk",
              chunk: new Uint8Array(384 * 4),
            },
          }),
        );
      });
    } else if (message.type === "flush") {
      queueMicrotask(() => {
        this.onmessage?.(
          new MessageEvent("message", { data: { type: "done" } }),
        );
      });
    }
  }

  public terminate(): void {}
}

describe("RecordingController", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("stops and discards a main-process session when encoder startup fails", async () => {
    const stop = vi.fn().mockResolvedValue({
      sessionId: "session-1",
      byteLength: 0,
    });
    const discard = vi.fn().mockResolvedValue(undefined);
    const bridge = {
      recording: {
        start: vi.fn().mockResolvedValue({
          sessionId: "session-1",
          startedAt: "2026-09-03T00:00:00Z",
          sampleRate: 48_000,
        }),
        stop,
        discard,
      },
    } as unknown as DesktopBridge;
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: bridge,
    });
    vi.stubGlobal("Worker", FailingWorker);

    await expect(new RecordingController().start()).rejects.toThrow(
      "encoder unavailable",
    );
    expect(stop).toHaveBeenCalledWith("session-1");
    expect(discard).toHaveBeenCalledWith("session-1");
  });

  function setupRecording(append: DesktopBridge["recording"]["append"]) {
    const discard = vi.fn().mockResolvedValue(undefined);
    const bridge = {
      recording: {
        start: vi.fn().mockResolvedValue({
          sessionId: "session-1",
          startedAt: "2026-09-03T00:00:00Z",
          sampleRate: 48_000,
        }),
        append,
        stop: vi.fn().mockResolvedValue({
          sessionId: "session-1",
          byteLength: 384 * 4,
        }),
        discard,
      },
    } as unknown as DesktopBridge;
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: bridge,
    });
    vi.stubGlobal("Worker", SuccessfulWorker);
    const onError = vi.fn();
    const onCommittedAudio = vi.fn().mockResolvedValue(undefined);
    return { controller: new RecordingController(onError, onCommittedAudio), discard, onError, onCommittedAudio };
  }

  it("releases both PCM inputs only after their MP3 frames were written", async () => {
    let finishAppend!: () => void;
    const append = vi.fn(() => new Promise<void>((resolve) => { finishAppend = resolve; }));
    const { controller, onCommittedAudio } = setupRecording(append);
    const batch = { speaker: new Float32Array([0.5, 0]), microphone: new Float32Array([-0.5, 0]) };
    await controller.start();
    controller.encode(batch);

    await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
    expect(onCommittedAudio).not.toHaveBeenCalled();
    finishAppend();
    await vi.waitFor(() => expect(onCommittedAudio).toHaveBeenCalledExactlyOnceWith(batch));
    const result = await controller.stop();
    expect(result?.byteLength).toBe(384 * 4);
    expect(append).toHaveBeenCalledWith({
      sessionId: "session-1",
      chunk: new Uint8Array(384 * 4),
    });
    expect(SuccessfulWorker.latest?.messages).toContainEqual({
      type: "encode",
      ...batch,
    });
  });

  it("does not release unrecorded input and preserves already committed audio", async () => {
    const append = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("disk full"));
    const { controller, onCommittedAudio, onError, discard } = setupRecording(append);
    await controller.start();
    controller.encode({ speaker: new Float32Array(1_152).fill(0.5), microphone: new Float32Array(1_152) });
    controller.encode({ speaker: new Float32Array(1_152), microphone: new Float32Array(1_152).fill(0.5) });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith("disk full"));
    expect(onCommittedAudio).toHaveBeenCalledOnce();
    expect(await controller.stop()).not.toBeNull();
    expect(discard).not.toHaveBeenCalled();
  });

  it("does not offer an MP3 containing only silence, even when bytes were written", async () => {
    const { controller, discard, onError } = setupRecording(vi.fn().mockResolvedValue(undefined));
    await controller.start();
    controller.encode({ speaker: new Float32Array(1_152), microphone: new Float32Array(1_152) });
    expect(await controller.stop()).toBeNull();
    expect(discard).toHaveBeenCalledWith("session-1");
    expect(onError).toHaveBeenCalledWith("保存できる音声が録音されませんでした。");
  });
});
