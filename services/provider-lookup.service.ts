import { setTimeout as delay } from "node:timers/promises";
import { MediaDownloadError } from "./media-download.service.js";

function createLookupLimiter(concurrency: number, intervalMs = 0) {
  const queue: Array<() => void> = [];
  let running = 0;
  let nextStart = 0;

  function startNext() {
    if (running >= concurrency) return;
    const start = queue.shift();
    if (start) {
      running++;
      start();
    }
  }

  return async function run<T>(lookup: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (queue.length >= 100) {
      throw new MediaDownloadError(429, "Nguồn media đang bận. Vui lòng thử lại sau.");
    }
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener("abort", cancel);
        void execute().then(resolve, reject).finally(() => {
          running--;
          startNext();
        });
      };
      const cancel = () => {
        queue.splice(queue.indexOf(start), 1);
        reject(signal?.reason);
      };
      const execute = async () => {
        const wait = Math.ceil(nextStart - performance.now());
        if (wait > 0) await delay(wait, undefined, { signal });
        signal?.throwIfAborted();
        nextStart = performance.now() + intervalMs;
        return lookup();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      queue.push(start);
      startNext();
    });
  };
}

// TikTok and Douyin share the same TikWM quota.
export const lookupTikwm = createLookupLimiter(1, 1_200);
export const lookupXiaohongshu = createLookupLimiter(3);
