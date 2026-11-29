import axios, { type AxiosInstance } from "axios";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rmdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import ffmpegPath from "ffmpeg-static";
import { downloadDubbingResult, downloadMediaFile, MediaDownloadError, reserveMediaJob } from "./media-download.service.js";

const run = promisify(execFile);
const ffmpegBinary = typeof ffmpegPath === "string" ? ffmpegPath : "ffmpeg";
const languages = new Set(["vi", "en", "zh", "ja", "ko", "th", "id", "es", "fr"]);
const jobTimeout = 30 * 60_000;
const resultLifetime = 60 * 60_000;
const audioLimit = 100 * 1024 * 1024;

type DubbingStatus = "preparing" | "translating" | "rendering" | "completed" | "failed";
interface DubbingJob {
  id: string;
  targetLanguage: string;
  modelId: string;
  status: DubbingStatus;
  downloads: number;
  outputPath?: string;
  error?: string;
}
const jobs = new Map<string, DubbingJob>();
let activeJobs = 0;

class DubbingError extends Error {}

export function supportsDubbingLanguage(value: unknown): value is string {
  return typeof value === "string" && languages.has(value);
}

export function getDubbingJob(id: string) {
  return jobs.get(id);
}

export function createDubbingJob(source: URL, targetLanguage: string, modelId: string, apiKey: string) {
  if (activeJobs >= 2 || jobs.size >= 12) return;

  const release = reserveMediaJob();
  const job: DubbingJob = { id: randomUUID(), targetLanguage, modelId, status: "preparing", downloads: 0 };
  jobs.set(job.id, job);
  activeJobs++;
  void processJob(job, source, apiKey, release);
  return job;
}

async function removeFiles(files: string[]) {
  await Promise.all(files.map(async (file) => {
    try {
      await unlink(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Dubbing cleanup failed", error);
    }
  }));
}

async function removeDirectory(directory: string) {
  try {
    await rmdir(directory);
  } catch (error) {
    console.error("Dubbing cleanup failed", error);
  }
}

function expireJob(job: DubbingJob, directory?: string, output?: string) {
  // Keep an in-progress download intact until Express closes it.
  if (job.downloads) {
    setTimeout(() => expireJob(job, directory, output), 60_000).unref();
    return;
  }
  jobs.delete(job.id);
  if (directory && output) void removeFiles([output]).then(() => removeDirectory(directory));
}

async function ffmpeg(args: string[], signal: AbortSignal) {
  await run(ffmpegBinary, ["-nostdin", "-hide_banner", "-loglevel", "error", ...args], { signal });
}

function providerError(error: unknown, fallback: string) {
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  if (status === 401 || status === 403) {
    return new DubbingError("Kiểm tra API key và quyền Dubbing trên ElevenLabs.");
  }
  if (status === 402) return new DubbingError("Tài khoản ElevenLabs không đủ hạn mức lồng tiếng.");
  if (status === 429) return new DubbingError("ElevenLabs đang giới hạn số yêu cầu. Vui lòng thử lại sau.");
  return new DubbingError(fallback);
}

async function waitForDub(provider: AxiosInstance, projectPath: string, signal: AbortSignal) {
  let languagePath = "";
  let failures = 0;
  while (true) {
    await delay(5_000, undefined, { signal });
    try {
      if (!languagePath) {
        const { data: project } = await provider.get(projectPath);
        if (project.status === "failed") {
          throw new DubbingError("ElevenLabs không thể nhận dạng lời thoại. Hãy kiểm tra âm thanh video.");
        }
        if (project.status === "ready" && typeof project.language_ids?.[0] === "string") {
          languagePath = `${projectPath}/language/${encodeURIComponent(project.language_ids[0])}`;
        }
      } else {
        const { data: language } = await provider.get(languagePath);
        if (language.status === "failed" || language.status === "stale") {
          throw new DubbingError("ElevenLabs không thể tạo bản dịch lồng tiếng cho video này.");
        }
        if (language.status === "completed") {
          const url = new URL(language.outputs?.lossless_audio);
          if (url.protocol !== "https:") throw new DubbingError("Đường dẫn âm thanh lồng tiếng không hợp lệ.");
          return url;
        }
      }
      failures = 0;
    } catch (error) {
      if (!axios.isAxiosError(error)) throw error;
      const status = error.response?.status;
      if ((status && status < 500 && status !== 429) || ++failures >= 4) {
        throw providerError(error, "Không thể kiểm tra tiến độ lồng tiếng trên ElevenLabs.");
      }
    }
  }
}

async function processJob(job: DubbingJob, source: URL, apiKey: string, release: () => void) {
  const signal = AbortSignal.timeout(jobTimeout);
  let directory: string | undefined;
  let files: string[] = [];
  try {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-dub-"));
    directory = workspace;
    const [video, speech, dub, output] = ["source.mp4", "source.mp3", "dub.flac", "output.mp4"]
      .map((name) => path.join(workspace, name));
    files = [video, speech, dub, output];

    try {
      await downloadMediaFile(source.href, video, { signal });
    } catch (error) {
      if (error instanceof MediaDownloadError) throw error;
      throw new DubbingError("Không thể lấy video gốc. Hãy lấy lại nội dung video rồi thử lại.");
    }
    try {
      await ffmpeg([
        "-protocol_whitelist", "file", "-f", "mov", "-i", video,
        "-map", "0:a:0", "-ac", "2", "-b:a", "192k", "-fs", String(audioLimit), speech,
      ], signal);
    } catch {
      throw new DubbingError("Không đọc được âm thanh. Hãy chọn video MP4 có lời thoại.");
    }
    if ((await stat(speech)).size >= audioLimit) {
      throw new DubbingError("Âm thanh vượt quá giới hạn xử lý. Hãy chọn video ngắn hơn.");
    }

    job.status = "translating";
    const provider = axios.create({
      baseURL: "https://api.elevenlabs.io/v1/dubbing/project",
      headers: { "xi-api-key": apiKey },
      timeout: 60_000,
      maxRedirects: 0,
      maxBodyLength: audioLimit + 4096,
      signal,
    });
    const audio = createReadStream(speech, { signal });
    let projectId: string;
    try {
      const form = axios.toFormData({
        file: audio,
        target_language: job.targetLanguage,
        model_id: job.modelId,
      });
      const { data } = await provider.post("", form);
      if (typeof data.project_id !== "string" || !data.project_id) throw new Error("Invalid project ID");
      projectId = data.project_id;
    } catch (error) {
      throw providerError(error, "Không thể tạo yêu cầu lồng tiếng trên ElevenLabs.");
    } finally {
      audio.destroy();
    }

    const dubbedAudio = await waitForDub(provider, `/${encodeURIComponent(projectId)}`, signal);
    job.status = "rendering";
    await downloadDubbingResult(dubbedAudio, dub, signal);
    await ffmpeg([
      "-protocol_whitelist", "file", "-f", "mov", "-i", video,
      "-protocol_whitelist", "file", "-f", "flac", "-i", dub,
      "-map", "0:v:0", "-map", "1:a:0",
      "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
      "-af", "apad", "-shortest", "-movflags", "+faststart", output,
    ], signal);

    await removeFiles([video, speech, dub]);
    job.outputPath = output;
    job.status = "completed";
  } catch (error) {
    job.error = signal.aborted ? "Video xử lý quá lâu. Hãy thử với video ngắn hơn."
      : (error instanceof DubbingError || error instanceof MediaDownloadError) ? error.message
      : "Không thể xuất video lồng tiếng. Vui lòng thử lại.";
    job.status = "failed";
    await removeFiles(files);
    if (directory) await removeDirectory(directory);
  } finally {
    activeJobs--;
    release();
    setTimeout(() => expireJob(job, directory, job.outputPath), resultLifetime).unref();
  }
}
