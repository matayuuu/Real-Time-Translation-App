// @vitest-environment node

import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { RecordingService } from "../../src/main/recording-service";

const temporaryDirectories: string[] = [];

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, appendFile: vi.fn(fs.appendFile) };
});

afterEach(async () => {
  vi.mocked(appendFile).mockClear();
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { force: true, recursive: true }),
    ),
  );
});

describe("RecordingService", () => {
  it("writes tracks in order and saves a completed MP3", async () => {
    const directory = await mkdtemp(join(tmpdir(), "translator-recording-"));
    temporaryDirectories.push(directory);
    const service = new RecordingService(directory);
    await service.initialize();
    const session = await service.start(48_000);

    await Promise.all([
      service.append({
        sessionId: session.sessionId,
        chunk: new Uint8Array([1, 2]),
      }),
      service.append({
        sessionId: session.sessionId,
        chunk: new Uint8Array([3, 4]),
      }),
    ]);
    const result = await service.stop(session.sessionId);
    expect(result.byteLength).toBe(4);

    const savedPath = join(directory, "saved.mp3");
    await service.copy(session.sessionId, savedPath);
    expect(Array.from(await readFile(savedPath))).toEqual([1, 2, 3, 4]);
    await service.discard(session.sessionId);
    await expect(
      service.copy(session.sessionId, savedPath),
    ).rejects.toThrow("Unknown recording session");
  });

  it("rejects writes after stop", async () => {
    const directory = await mkdtemp(join(tmpdir(), "translator-recording-"));
    temporaryDirectories.push(directory);
    const service = new RecordingService(directory);
    await service.initialize();
    const session = await service.start(48_000);
    await service.stop(session.sessionId);

    await expect(
      service.append({
        sessionId: session.sessionId,
        chunk: new Uint8Array([1]),
      }),
    ).rejects.toThrow("already stopped");
  });

  it("keeps only complete writes when a later append partially fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "translator-recording-"));
    temporaryDirectories.push(directory);
    const service = new RecordingService(directory);
    await service.initialize();
    const { sessionId } = await service.start(48_000);
    const append = (bytes: number[]) => service.append({ sessionId, chunk: Uint8Array.from(bytes) });
    await append([1, 2]);

    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(appendFile).mockImplementationOnce(async (path) => {
      await fs.appendFile(path, new Uint8Array([3]));
      throw new Error("disk full");
    });
    await expect(append([3, 4])).rejects.toThrow("disk full");
    await expect(append([5, 6])).rejects.toThrow("after a write failure");

    const savedPath = join(directory, "saved.mp3");
    expect(await service.stop(sessionId)).toEqual({ sessionId, byteLength: 2 });
    await service.copy(sessionId, savedPath);
    expect(Array.from(await readFile(savedPath))).toEqual([1, 2]);
  });
});
