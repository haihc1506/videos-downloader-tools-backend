import { Router, type Response } from "express";
import { parsePostUrl, postProvider, processUrl } from "../services/scraper.service.js";
import { MediaDownloadError, sendMedia } from "../services/media-download.service.js";

const router = Router();

function lookupSignal(response: Response) {
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  if (response.destroyed) controller.abort();
  return controller.signal;
}

async function lookupBulk(urls: unknown[], noWatermark: boolean, signal: AbortSignal) {
  const sources = urls.map(parsePostUrl);
  const groups = { tikwm: new Set<string>(), xiaohongshu: new Set<string>() };
  for (const source of sources) {
    if (source) groups[postProvider(source)].add(source.href);
  }
  type Outcome =
    | { success: true; data: Awaited<ReturnType<typeof processUrl>> }
    | { success: false; error: string };
  const outcomes = new Map<string, Outcome>();
  const runGroup = async (group: Set<string>, workers: number) => {
    const links = group.values();
    await Promise.all(Array.from({ length: Math.min(workers, group.size) }, async () => {
      for (const link of links) {
        if (signal.aborted) return;
        try {
          outcomes.set(link, { success: true, data: await processUrl(link, noWatermark, signal) });
        } catch (error) {
          outcomes.set(link, { success: false, error: error instanceof Error ? error.message : "Không thể tra cứu link." });
        }
      }
    }));
  };
  await Promise.all([runGroup(groups.tikwm, 1), runGroup(groups.xiaohongshu, 3)]);
  const invalid: Outcome = { success: false, error: "Vui lòng nhập link Xiaohongshu, TikTok hoặc Douyin hợp lệ." };
  return urls.map((url, index) => ({ url, ...(outcomes.get(sources[index]?.href ?? "") ?? invalid) }));
}

router.get("/proxy-download", async (req, res) => {
  const { url, filename } = req.query;
  if (!url || typeof url !== "string") {
    return res.status(400).send("URL is required");
  }

  try {
    await sendMedia(url, typeof filename === "string" && filename ? filename : "video.mp4", res);
  } catch (error) {
    if (res.destroyed || res.headersSent) return;
    if (error instanceof MediaDownloadError) return res.status(error.status).send(error.message);
    console.error("Proxy download error:", error);
    res.status(500).send("Failed to download file");
  }
});

router.post("/", async (req, res) => {
  try {
    const { url, noWatermark } = req.body;
    if (!url) return res.status(400).json({ error: "URL is required" });
    const result = await processUrl(url, !!noWatermark, lookupSignal(res));
    if (res.destroyed) return;
    return res.json(result);
  } catch (error: any) {
    if (res.destroyed) return;
    if (error instanceof MediaDownloadError) return res.status(error.status).json({ error: error.message });
    console.error("Download error:", error.message);
    res
      .status(500)
      .json({ error: error.message || "Failed to process the URL." });
  }
});

router.post("/bulk-download", async (req, res) => {
  try {
    const { urls, noWatermark } = req.body;
    if (!urls || !Array.isArray(urls)) {
      return res.status(400).json({ error: "URLs array is required" });
    }

    const results = await lookupBulk(urls, !!noWatermark, lookupSignal(res));
    if (!res.destroyed) return res.json({ results });
  } catch (error: any) {
    console.error("Bulk download error:", error.message);
    res.status(500).json({ error: "Failed to process bulk download." });
  }
});

export default router;
