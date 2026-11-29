import axios from "axios";
import { lookup } from "node:dns/promises";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { BlockList } from "node:net";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Response } from "express";

export const xhsMediaDomains = ["xhscdn.com", "xhscdn.net", "xiaohongshu.com", "rednotecdn.com"];
const mediaDomains = [
  "tikwm.com", "tiktokcdn.com", "tiktokcdn-us.com", "douyinvod.com",
  ...xhsMediaDomains,
];
const mediaLimit = 250 * 1024 * 1024;
const mediaHeaders = { "User-Agent": "Mozilla/5.0", Referer: "https://www.xiaohongshu.com/" };
const tikwm = "https://www.tikwm.com";
const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(address, prefix);
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) blocked.addSubnet(address, prefix, "ipv6");
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");

export class MediaDownloadError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export function hasDomain(url: URL, domains: readonly string[]) {
  return domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
}

export function parseMediaUrl(value: unknown, domains: readonly string[] = mediaDomains) {
  if (typeof value !== "string" || !/^(?:https?:\/\/|\/)/i.test(value) || /[\\\s]/.test(value)) return;
  try {
    const url = new URL(value, tikwm);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password &&
        !url.port && hasDomain(url, domains)) return url;
  } catch {
    return;
  }
}

function makeLimiter(max: number) {
  let active = 0;
  return () => {
    if (active >= max) throw new MediaDownloadError(429, "Máy chủ đang bận. Vui lòng thử lại sau.");
    active++;
    return () => { active--; };
  };
}

const reserveDownload = makeLimiter(6);
export const reserveMediaJob = makeLimiter(4);

async function lookupPublic(hostname: string) {
  const addresses = (await lookup(hostname, { all: true })).filter(({ address, family }) =>
    family === 4 ? !blocked.check(address)
      : globalIPv6.check(address, "ipv6") && !blocked.check(address, "ipv6"));
  if (!addresses.length) throw new MediaDownloadError(502, "Không thể kết nối đến nguồn media.");
  return addresses;
}

interface DownloadOptions {
  limit?: number;
  timeout?: number;
  redirects?: number;
  domains?: readonly string[];
  headers?: Record<string, string>;
  signal?: AbortSignal;
  response?: Response;
}

async function withDownload<T>(
  source: URL,
  options: DownloadOptions,
  consume: (stream: Readable, contentType: string, signal: AbortSignal) => Promise<T>,
  providerResult = false,
): Promise<T> {
  const release = reserveDownload();
  const controller = new AbortController();
  const { signal } = controller;
  const { response, signal: parent, limit = mediaLimit } = options;
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, options.timeout ?? 60_000).unref();
  let stream: Readable | undefined;
  try {
    response?.once("close", cancel);
    parent?.addEventListener("abort", cancel, { once: true });
    if (response?.destroyed || parent?.aborted) cancel();

    let url = source;
    let redirects = options.redirects ?? 5;
    while (true) {
      const result = await axios.get<Readable>(url.href, {
        adapter: "http",
        responseType: "stream",
        validateStatus: () => true,
        maxRedirects: 0,
        proxy: false,
        httpAgent: false,
        httpsAgent: false,
        lookup: lookupPublic,
        headers: options.headers ?? mediaHeaders,
        signal,
      });
      stream = result.data;
      if ([301, 302, 303, 307, 308].includes(result.status)) {
        if (providerResult || redirects-- <= 0 || typeof result.headers.location !== "string") {
          throw new MediaDownloadError(502, "Nguồn media chuyển hướng không hợp lệ.");
        }
        const redirect = new URL(result.headers.location, url);
        const next = parseMediaUrl(redirect.href, options.domains);
        if (!next) throw new MediaDownloadError(502, "Nguồn media chuyển hướng không hợp lệ.");
        stream.destroy();
        url = next;
        continue;
      }
      if (result.status !== 200 && result.status !== 206) {
        throw new MediaDownloadError(502, "Nguồn media không trả về tệp tải được.");
      }
      if (Number(result.headers["content-length"]) > limit) {
        throw new MediaDownloadError(413, "Tệp vượt quá dung lượng tải cho phép.");
      }
      return await consume(stream, String(result.headers["content-type"] ?? ""), signal);
    }
  } catch (error) {
    if (error instanceof MediaDownloadError) throw error;
    if (signal.aborted) throw new MediaDownloadError(504, "Đã hết thời gian tải hoặc kết nối đã đóng.");
    throw new MediaDownloadError(502, "Không thể tải dữ liệu từ nguồn media.");
  } finally {
    stream?.destroy();
    clearTimeout(timer);
    response?.off("close", cancel);
    parent?.removeEventListener("abort", cancel);
    release();
  }
}

function requireMediaUrl(value: unknown, domains?: readonly string[]) {
  const url = parseMediaUrl(value, domains);
  if (!url) throw new MediaDownloadError(400, "Địa chỉ nguồn media không được hỗ trợ.");
  return url;
}

function limitBytes(limit: number) {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > limit) callback(new MediaDownloadError(413, "Tệp vượt quá dung lượng tải cho phép."));
      else callback(null, chunk);
    },
  });
}

async function downloadFile(source: URL, file: string, options: DownloadOptions, providerResult = false) {
  await withDownload(source, options, async (stream, _type, signal) => {
    const output = createWriteStream(file, { flags: "wx" });
    let created = false;
    output.once("open", () => { created = true; });
    try {
      await pipeline(stream, limitBytes(options.limit ?? mediaLimit), output, { signal });
    } catch (error) {
      if (created) await unlink(file).catch(() => {});
      throw error;
    }
  }, providerResult);
}

export function downloadMediaFile(value: unknown, file: string, options: DownloadOptions = {}) {
  return downloadFile(requireMediaUrl(value, options.domains), file, options);
}

export function downloadDubbingResult(url: URL, file: string, signal: AbortSignal) {
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !/^(?:[a-z\d-]+\.)+[a-z][a-z\d-]*$/i.test(url.hostname)) {
    throw new MediaDownloadError(502, "Đường dẫn âm thanh lồng tiếng không hợp lệ.");
  }
  return downloadFile(url, file, { signal, headers: {} }, true);
}

export function sendMedia(value: unknown, filename: string, response: Response) {
  const source = requireMediaUrl(value);
  return withDownload(source, { response }, async (stream, type, signal) => {
    response.set({
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Content-Type": /^(?:video|image|audio)\/[\w.+-]+$/i.test(type) ? type : "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
    });
    await pipeline(stream, limitBytes(mediaLimit), response, { signal });
  });
}

export function readMediaPage(source: URL, domains: readonly string[], headers: Record<string, string>, signal?: AbortSignal) {
  const limit = 4 * 1024 * 1024;
  return withDownload(requireMediaUrl(source.href, domains), { domains, headers, limit, timeout: 15_000, signal },
    async (stream) => {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > limit) throw new MediaDownloadError(413, "Trang nguồn vượt quá dung lượng cho phép.");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString("utf8");
    });
}

export function probeXhsVideo(value: string, signal: AbortSignal) {
  return withDownload(requireMediaUrl(value, xhsMediaDomains), {
    domains: xhsMediaDomains, headers: { ...mediaHeaders, Range: "bytes=0-63" },
    timeout: 2_500, redirects: 2, signal,
  }, async (_stream, type) => /^(?:video\/|application\/(?:octet-stream|mp4)(?:;|$))/i.test(type));
}
