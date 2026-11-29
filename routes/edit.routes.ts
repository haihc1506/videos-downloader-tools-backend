import archiver from "archiver";
import { Router, type Request, type Response } from "express";
import ffmpegStatic from "ffmpeg-static";
import ffmpeg from "fluent-ffmpeg";
import { createWriteStream } from "node:fs";
import { readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { downloadMediaFile, MediaDownloadError, parseMediaUrl, reserveMediaJob } from "../services/media-download.service.js";
import { createMediaWorkspace, removeMediaWorkspace } from "../services/media-workspace.service.js";

import { cancelEditDownload, downloadEditResult, publishEditDownload, reserveEditDownload } from "../services/edit-download.service.js";

const router = Router();
const workspacePrefix = "video-edit-";

if (typeof ffmpegStatic === "string") ffmpeg.setFfmpegPath(ffmpegStatic);

function mp4Input(file: string) {
  return ffmpeg(file, { cwd: path.dirname(file), timeout: 300 })
    .inputFormat("mov")
    .inputOptions("-protocol_whitelist file");
}

async function runFfmpeg(command: ffmpeg.FfmpegCommand, res: Response) {
  if (res.destroyed) return;
  const stop = () => command.kill("SIGKILL");
  const started = () => {
    if (res.destroyed) stop();
  };
  res.once("close", stop);
  try {
    await new Promise<void>((resolve, reject) => {
      command.once("start", started).once("end", resolve).once("error", reject).run();
    });
  } finally {
    res.off("close", stop);
  }
}

function sendFile(res: Response, file: string, filename: string) {
  if (res.destroyed) return;
  return new Promise<void>((resolve, reject) => {
    res.download(file, filename, (error) => error ? reject(error) : resolve());
  });
}

type EditOutput = { filename: string } & ({ file: string } | { segments: string[] });

async function streamArchive(res: Response, directory: string, segments: string[], file?: string) {
  const controller = new AbortController();
  const cancel = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close", cancel);
  if (res.destroyed) cancel();
  const archive = archiver("zip", { store: true });
  archive.on("warning", (error) => archive.destroy(error));
  const destination = file ? createWriteStream(file, { flags: "wx" }) : res;
  const delivery = pipeline(archive, destination, { signal: controller.signal });
  try {
    for (const segment of segments) archive.file(path.join(directory, segment), { name: segment });
    void archive.finalize().catch((error) => archive.destroy(error));
    await delivery;
  } finally {
    res.off("close", cancel);
    archive.abort();
  }
}

async function editVideo(
  req: Request,
  value: unknown,
  res: Response,
  operation: (input: string, directory: string, id: string) => Promise<EditOutput | undefined>,
  errorMessage: string,
) {
  const source = parseMediaUrl(value);
  if (!source) {
    res.status(400).send("Địa chỉ nguồn media không được hỗ trợ.");
    return;
  }

  let release: (() => void) | undefined;
  let directory: string | undefined;
  let downloadId: string | undefined;
  try {
    release = reserveMediaJob();
    if (req.query.delivery === "link") downloadId = reserveEditDownload();
    directory = await createMediaWorkspace(workspacePrefix);
    const input = path.join(directory, "input.mp4");
    await downloadMediaFile(source.href, input, { response: res });
    if (res.destroyed) return;
    const output = await operation(input, directory, path.basename(directory).slice(workspacePrefix.length));
    if (res.destroyed || !output) return;

    if (!downloadId) {
      if ("file" in output) await sendFile(res, output.file, output.filename);
      else {
        res.attachment(output.filename);
        await streamArchive(res, directory, output.segments);
      }
      return;
    }

    const file = "file" in output ? output.file : path.join(directory, "output.zip");
    if ("segments" in output) await streamArchive(res, directory, output.segments, file);
    const filenames = await readdir(directory);
    await Promise.all(filenames.filter((name) => name !== path.basename(file))
      .map((name) => unlink(path.join(path.dirname(file), name))));
    if (res.destroyed) return;

    publishEditDownload(downloadId, directory, file, output.filename);
    const id = downloadId;
    downloadId = undefined;
    directory = undefined;
    res.setHeader("Cache-Control", "no-store");
    res.json({ downloadId: id });
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) {
      res.destroy();
    } else if (error instanceof MediaDownloadError) {
      res.status(error.status).send(error.message);
    } else {
      console.error(errorMessage, error);
      res.status(500).send(errorMessage);
    }
  } finally {
    if (downloadId) cancelEditDownload(downloadId);
    if (directory) await removeMediaWorkspace(directory);
    release?.();
  }
}

router.post("/custom-watermark", async (req, res) => {
  const { url, type, text, image, filename } = req.body;
  await editVideo(req, url, res, async (input, directory, id) => {
    const output = path.join(directory, "output.mp4");
    const command = mp4Input(input);
    if (type === "text" && text) {
      await writeFile(path.join(directory, "watermark.txt"), text);
      command.videoFilters(
        "drawtext=textfile=watermark.txt:expansion=none:x=(w-text_w)/2:y=h-text_h-20:fontsize=24:fontcolor=white:box=1:boxcolor=black@0.5:boxborderw=5",
      );
    } else if (type === "image" && image) {
      const watermark = path.join(directory, "watermark.png");
      await writeFile(watermark, image.replace(/^data:image\/\w+;base64,/, ""), "base64");
      command.input(watermark).inputFormat("image2pipe").inputOptions("-protocol_whitelist file").complexFilter([
        { filter: "scale", options: "100:-1", inputs: "[1:v]", outputs: "wm" },
        { filter: "overlay", options: "W-w-10:H-h-10", inputs: ["[0:v]", "wm"] },
      ]);
    }
    await runFfmpeg(command.output(output), res);
    return { file: output, filename: (typeof filename === "string" && filename) || `watermarked_${id}.mp4` };
  }, "Failed to apply watermark");
});

router.get("/auto-cut", async (req, res) => {
  const { url, threshold = "0.3" } = req.query;
  const sceneThreshold = typeof threshold === "string" && threshold.trim() ? Number(threshold) : NaN;
  if (!Number.isFinite(sceneThreshold) || sceneThreshold < 0 || sceneThreshold > 1) {
    return res.status(400).send("Ngưỡng phát hiện cảnh phải nằm trong khoảng 0 đến 1.");
  }

  await editVideo(req, url, res, async (input, directory, id) => {
    const timestamps: number[] = [];
    const detect = mp4Input(input)
      .outputOptions(["-filter:v", `select='gt(scene,${sceneThreshold})',showinfo`, "-f", "null"])
      .on("stderr", (line) => {
        const match = line.match(/pts_time:([0-9.]+)/);
        if (match && Number(match[1]) > 0.5) timestamps.push(Number(match[1]));
      });
    await runFfmpeg(detect.output("-"), res);
    if (res.destroyed) return;

    const command = mp4Input(input).outputOptions(["-c", "copy"]);
    if (timestamps.length) {
      command.outputOptions(["-f", "segment", "-segment_times", timestamps.join(","), "-reset_timestamps", "1"]);
    }
    const output = path.join(directory, timestamps.length ? "out_%03d.mp4" : "out_000.mp4");
    await runFfmpeg(command.output(output), res);
    if (res.destroyed) return;

    const files = (await readdir(directory)).filter((file) => /^out_\d+\.mp4$/.test(file)).sort();
    if (!files.length) throw new Error("No video segments were produced.");
    return { segments: files, filename: `auto_cut_${id}.zip` };
  }, "Failed to process video");
});

router.get("/trim", async (req, res) => {
  const { url, start, end } = req.query;
  await editVideo(req, url, res, async (input, directory, id) => {
    const output = path.join(directory, "output.mp4");
    const command = mp4Input(input).outputOptions(["-c", "copy"]);
    if (start) command.setStartTime(parseFloat(start as string));
    if (end && start) command.setDuration(parseFloat(end as string) - parseFloat(start as string));
    await runFfmpeg(command.output(output), res);
    return { file: output, filename: req.query.delivery === "link" ? "trimmed_video.mp4" : `trimmed_${id}.mp4` };
  }, "Failed to trim video");
});

router.get("/extract-audio", async (req, res) => {
  await editVideo(req, req.query.url, res, async (input, directory, id) => {
    const output = path.join(directory, "audio.mp3");
    await runFfmpeg(mp4Input(input).noVideo().audioCodec("libmp3lame").output(output), res);
    return { file: output, filename: req.query.delivery === "link" ? "extracted_audio.mp3" : `audio_${id}.mp3` };
  }, "Failed to extract audio");
});

async function burnSubtitles(req: Request, res: Response) {
  const { url, ass, filename } = (req.method === "POST" ? req.body : req.query) ?? {};
  if (typeof ass !== "string" || !ass.trim()) {
    res.status(400).send("ASS content is required");
    return;
  }
  if (Buffer.byteLength(ass, "utf8") > 1024 * 1024) {
    res.status(413).send("Nội dung phụ đề vượt quá 1 MiB.");
    return;
  }

  await editVideo(req, url, res, async (input, directory, id) => {
    const output = path.join(directory, "output.mp4");
    await writeFile(path.join(directory, "subtitles.ass"), ass);
    const command = mp4Input(input).outputOptions(["-vf", "ass=subtitles.ass", "-c:a", "copy"]);
    await runFfmpeg(command.output(output), res);
    return { file: output, filename: (typeof filename === "string" && filename) || `subtitled_${id}.mp4` };
  }, "Failed to burn subtitles");
}

router.get("/downloads/:id", downloadEditResult);
router.post("/burn-subtitles", burnSubtitles);
router.get("/burn-subtitles", burnSubtitles);

export default router;
