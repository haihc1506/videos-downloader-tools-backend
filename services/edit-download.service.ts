import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { MediaDownloadError } from "./media-download.service.js";
import { removeMediaWorkspace } from "./media-workspace.service.js";

interface PreparedDownload {
  directory: string;
  file: string;
  filename: string;
  readers: number;
  expired: boolean;
  timer: NodeJS.Timeout;
}

const downloads = new Map<string, PreparedDownload | undefined>();

export function reserveEditDownload() {
  if (downloads.size >= 8) {
    throw new MediaDownloadError(429, "Máy chủ đang bận. Vui lòng thử lại sau.");
  }
  const id = randomUUID();
  downloads.set(id, undefined);
  return id;
}

export function cancelEditDownload(id: string) {
  downloads.delete(id);
}

function retire(id: string, download: PreparedDownload) {
  download.expired = true;
  clearTimeout(download.timer);
  if (!download.readers) {
    downloads.delete(id);
    void removeMediaWorkspace(download.directory);
  }
}

export function publishEditDownload(id: string, directory: string, file: string, filename: string) {
  const timer = setTimeout(() => {
    const download = downloads.get(id);
    if (download) retire(id, download);
  }, 5 * 60_000).unref();
  downloads.set(id, { directory, file, filename, readers: 0, expired: false, timer });
}

export function downloadEditResult(req: Request, res: Response) {
  const { id } = req.params;
  res.setHeader("Cache-Control", "no-store");
  const download = downloads.get(id);
  if (!download || download.expired) {
    res.status(404).send("Tệp không còn sẵn sàng. Vui lòng xử lý lại video.");
    return;
  }

  download.readers++;
  res.download(download.file, download.filename, { acceptRanges: false, cacheControl: false }, (error) => {
    download.readers--;
    if (download.expired || (!error && req.method === "GET" && res.statusCode === 200)) {
      retire(id, download);
    }
    if (!error || res.destroyed) return;
    if (res.headersSent) res.destroy();
    else res.status(500).send("Không thể tải tệp.");
  });
}
