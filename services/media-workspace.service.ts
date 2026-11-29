import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export function createMediaWorkspace(prefix: string) {
  return mkdtemp(path.join(tmpdir(), prefix));
}

export async function removeMediaWorkspace(directory: string) {
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    console.error("Media workspace cleanup failed:", (error as NodeJS.ErrnoException).code);
  }
}
