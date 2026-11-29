// backend/services/scraper.service.ts
import * as cheerio from "cheerio";
import { hasDomain, MediaDownloadError, parseMediaUrl, probeXhsVideo, readMediaPage, xhsMediaDomains } from "./media-download.service.js";

import { lookupTikwm, lookupXiaohongshu } from "./provider-lookup.service.js";

// Shared Xiaohongshu links can redirect to the international Rednote site.
const xhsPageDomains = ["xiaohongshu.com", "xhslink.com", "rednote.com"];
const postDomains = ["tiktok.com", "douyin.com", ...xhsPageDomains];

export function parsePostUrl(value: unknown) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim())) return;
  const url = parseMediaUrl(value.trim(), postDomains);
  if (url) url.hash = "";
  return url;
}

export function postProvider(source: URL) {
  return hasDomain(source, xhsPageDomains) ? "xiaohongshu" : "tikwm";
}

export async function processUrl(value: unknown, noWatermark: boolean, signal?: AbortSignal) {
  const source = parsePostUrl(value);
  if (!source) throw new MediaDownloadError(400, "Vui lòng nhập link Xiaohongshu, TikTok hoặc Douyin hợp lệ.");
  const isTikTok = hasDomain(source, ["tiktok.com"]);
  const isDouyin = hasDomain(source, ["douyin.com"]);
  const limit = postProvider(source) === "tikwm" ? lookupTikwm : lookupXiaohongshu;
  return limit(() => scrapePost(source, noWatermark, isTikTok, isDouyin, signal), signal);
}

async function scrapePost(
  source: URL,
  noWatermark: boolean,
  isTikTok: boolean,
  isDouyin: boolean,
  signal?: AbortSignal,
): Promise<{
  type: "image" | "video";
  title: string;
  desc: string;
  images?: string[];
  videoUrl?: string;
  analysisVideoUrl?: string;
  watermarkWarning?: string;
  coverUrl?: string;
  author: string;
}> {
    // --- TIKTOK & DOUYIN LOGIC ---
    if (isTikTok || isDouyin) {
      try {
        const api = new URL("https://www.tikwm.com/api/");
        api.search = new URLSearchParams({ url: source.href, hd: "1" }).toString();
        const data = JSON.parse(await readMediaPage(api, ["tikwm.com"], { Accept: "application/json" }, signal));
        if (data.code === 0 && data.data) {
          const videoData = data.data;

          // Handle image posts
          if (videoData.images && videoData.images.length > 0) {
            return {
              type: "image",
              title:
                videoData.title ||
                (isTikTok ? "TikTok Images" : "Douyin Images"),
              desc: videoData.title || "",
              images: videoData.images,
              author: videoData.author?.nickname || "Unknown",
            };
          }

          // Determine video URL based on watermark preference
          let videoUrl = videoData.play;
          if (noWatermark) {
            videoUrl = videoData.hdplay || videoData.play;
          } else {
            videoUrl = videoData.wmplay || videoData.play;
          }

          const media = parseMediaUrl(videoUrl);
          if (!media) throw new Error("Không thể lấy dữ liệu video từ nguồn media.");

          return {
            type: "video",
            title:
              videoData.title || (isTikTok ? "TikTok Video" : "Douyin Video"),
            desc: videoData.title || "",
            videoUrl: media.href,
            coverUrl: videoData.cover,
            author: videoData.author?.nickname || "Unknown",
          };
        } else {
          throw new Error(
            data.msg ||
              "Không thể lấy dữ liệu. Link có thể không hợp lệ hoặc video ở chế độ riêng tư.",
          );
        }
      } catch (err: any) {
        if (err instanceof MediaDownloadError) throw err;
        console.error("TikTok/Douyin fetch error:", err.message);
        throw new Error(
          err.message.includes("Không thể lấy dữ liệu")
            ? err.message
            : "Lỗi kết nối đến máy chủ tải video. Vui lòng thử lại sau.",
        );
      }
    }

    // --- XIAOHONGSHU LOGIC ---
    source.pathname = source.pathname.replace(/^\/discovery\/item\//, "/explore/");

    // 1. Fetch the initial URL to handle redirects (e.g., xhslink.com)
    const html = await readMediaPage(source, xhsPageDomains, {
      "User-Agent":
        "Mozilla/5.0 (iPhone; CPU iPhone OS 14_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0.3 Mobile/15E148 Safari/604.1",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    }, signal);

    // 2. Extract window.__INITIAL_STATE__
    const $ = cheerio.load(html);
    let initialStateStr = "";

    $("script").each((i, el) => {
      const scriptContent = $(el).html();
      if (
        scriptContent &&
        scriptContent.includes("window.__INITIAL_STATE__=")
      ) {
        const startIndex = scriptContent.indexOf("window.__INITIAL_STATE__=");
        if (startIndex !== -1) {
          const jsonStart = scriptContent.indexOf("{", startIndex);
          if (jsonStart !== -1) {
            let braceCount = 0;
            let inString = false;
            let escapeNext = false;
            let jsonEnd = -1;

            for (let j = jsonStart; j < scriptContent.length; j++) {
              const char = scriptContent[j];

              if (escapeNext) {
                escapeNext = false;
                continue;
              }

              if (char === "\\") {
                escapeNext = true;
                continue;
              }

              if (char === '"') {
                inString = !inString;
                continue;
              }

              if (!inString) {
                if (char === "{") braceCount++;
                else if (char === "}") {
                  braceCount--;
                  if (braceCount === 0) {
                    jsonEnd = j + 1;
                    break;
                  }
                }
              }
            }

            if (jsonEnd !== -1) {
              initialStateStr = scriptContent.substring(jsonStart, jsonEnd);
              // Replace undefined with null to make it valid JSON
              initialStateStr = initialStateStr.replace(/undefined/g, "null");
            }
          }
        }
      }
    });

    if (!initialStateStr) {
      // Try alternative: window.__INITIAL_DATA__
      $("script").each((i, el) => {
        const scriptContent = $(el).html();
        if (
          scriptContent &&
          scriptContent.includes("window.__INITIAL_DATA__=")
        ) {
          const startIndex = scriptContent.indexOf("window.__INITIAL_DATA__=");
          if (startIndex !== -1) {
            const jsonStart = scriptContent.indexOf("{", startIndex);
            if (jsonStart !== -1) {
              // Simple extraction for now
              const jsonEnd = scriptContent.lastIndexOf("}");
              if (jsonEnd > jsonStart) {
                initialStateStr = scriptContent.substring(
                  jsonStart,
                  jsonEnd + 1,
                );
                initialStateStr = initialStateStr.replace(/undefined/g, "null");
              }
            }
          }
        }
      });
    }

    if (!initialStateStr) {
      throw new Error(
        "Could not find video data on this page. Make sure it is a valid Xiaohongshu post URL.",
      );
    }

    let initialState: any;
    try {
      initialState = JSON.parse(initialStateStr);
    } catch (e) {
      throw new Error("Failed to parse video data.");
    }

    // 3. Navigate the JSON to find the video URL
    let noteData: any = null;
    if (initialState?.note?.noteDetailMap) {
      noteData = (Object.values(initialState.note.noteDetailMap)[0] as any)
        ?.note;
    } else if (initialState?.noteData?.data?.noteData) {
      noteData = initialState.noteData.data.noteData;
    } else if (initialState?.noteData) {
      noteData = initialState.noteData;
    }

    if (!noteData) {
      throw new Error(
        "Could not find video data on this page. Make sure it is a valid Xiaohongshu post URL.",
      );
    }

    if (noteData.type !== "video" && noteData.type !== "normal") {
      const images: string[] = (noteData.imageList || []).map(
        (img: any) => img.urlDefault || img.url,
      );
      if (images.length > 0) {
        return {
          type: "image",
          title: noteData.title || "Xiaohongshu Images",
          desc: noteData.desc || "",
          images: images,
          author: noteData.user?.nickname || "Unknown",
        };
      }
      throw new Error("This post does not contain a video or images.");
    }

    const { videoUrl, analysisVideoUrl, watermarkWarning } = await selectXiaohongshuVideo(noteData.video, noWatermark, signal);

    const coverUrl =
      noteData.imageList?.[0]?.urlDefault || noteData.imageList?.[0]?.url;

    if (!videoUrl) {
      throw new Error("Could not extract video URL.");
    }

    return {
      type: "video",
      title: noteData.title || "Xiaohongshu Video",
      desc: noteData.desc || "",
      videoUrl: videoUrl,
      analysisVideoUrl,
      watermarkWarning,
      coverUrl: coverUrl,
      author: noteData.user?.nickname || "Unknown",
    };
}

interface XhsConsumer {
  originVideoKey?: string;
  origin_video_key?: string;
}

interface XhsStream {
  masterUrl?: string;
  backupUrls?: string[];
  streamType?: number | string;
}

interface XhsVideo extends XhsConsumer {
  consumer?: XhsConsumer;
  mediaV2?: string | XhsMediaV2;
  media?: { stream?: XhsStreams };
  stream?: XhsStreams;
}

interface XhsMediaV2 {
  consumer?: XhsConsumer;
  video?: {
    consumer?: XhsConsumer;
    opaque1?: { hd_screencast_stream?: string; default_screencast_stream?: string };
  };
}

type XhsStreams = Partial<Record<"h265" | "h264" | "av1", XhsStream[]>>;

function xhsMediaUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^(?:https?:)?\/\//i.test(value)) return;
  return parseMediaUrl(value, xhsMediaDomains)?.href;
}

function xhsOriginalUrl(consumer?: XhsConsumer) {
  const key = consumer?.originVideoKey || consumer?.origin_video_key;
  if (!key || typeof key !== "string") return;
  const url = xhsMediaUrl(key);
  if (url) return url;
  if (/^\/?[\w-]+(?:\/[\w-]+)*(?:\.mp4)?$/i.test(key)) {
    return `https://sns-video-bd.xhscdn.com/${key.replace(/^\//, "")}`;
  }
}

function parseXhsMediaV2(value?: string | XhsMediaV2): XhsMediaV2 | undefined {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return;
  }
}

function xhsStreamUrls(stream: XhsStream) {
  const backups = Array.isArray(stream.backupUrls) ? stream.backupUrls : [];
  return [stream.masterUrl, ...backups].map(xhsMediaUrl).filter((url) => url !== undefined);
}

async function isXhsVideoAvailable(url: string, signal: AbortSignal) {
  try {
    return await probeXhsVideo(url, signal);
  } catch {
    return false;
  }
}

async function selectXiaohongshuVideo(video: XhsVideo | undefined, noWatermark: boolean, parent?: AbortSignal) {
  const streams = video?.media?.stream ?? video?.stream;
  const webStreams = [streams?.h265, streams?.h264, streams?.av1]
    .flatMap((group) => Array.isArray(group) ? group : []).filter(Boolean);
  const webUrl = webStreams.flatMap(xhsStreamUrls)[0];
  if (!noWatermark && webUrl) return { videoUrl: webUrl };

  const mediaV2 = parseXhsMediaV2(video?.mediaV2);
  const screencast = mediaV2?.video?.opaque1;
  const preferredUrls = [
    xhsOriginalUrl(video?.consumer),
    xhsOriginalUrl(video),
    xhsOriginalUrl(mediaV2?.video?.consumer),
    xhsOriginalUrl(mediaV2?.consumer),
    xhsMediaUrl(screencast?.hd_screencast_stream),
    xhsMediaUrl(screencast?.default_screencast_stream),
    ...webStreams
      .filter((stream) => ["258", "301"].includes(String(stream.streamType)))
      .flatMap(xhsStreamUrls),
  ];
  const timeout = AbortSignal.timeout(6_500);
  const signal = parent ? AbortSignal.any([timeout, parent]) : timeout;
  for (const url of new Set(preferredUrls)) {
    if (signal.aborted) break;
    if (url && await isXhsVideoAvailable(url, signal)) {
      return { videoUrl: url, analysisVideoUrl: webUrl !== url ? webUrl : undefined };
    }
  }

  return {
    videoUrl: webUrl,
    watermarkWarning: webUrl
      ? "Chưa tìm được bản không watermark từ Xiaohongshu. Video này có thể có logo của nền tảng."
      : undefined,
  };
}
