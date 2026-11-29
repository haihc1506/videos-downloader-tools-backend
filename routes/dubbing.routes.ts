import { Router } from "express";
import {
  createDubbingJob,
  getDubbingJob,
  supportsDubbingLanguage,
} from "../services/dubbing.service.js";
import { MediaDownloadError, parseMediaUrl } from "../services/media-download.service.js";
import { resolveDubbingModel } from "../services/model-catalog.service.js";

const router = Router();

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

router.post("/", (req, res) => {
  const { videoUrl, targetLanguage, modelId } = req.body ?? {};
  const source = parseMediaUrl(videoUrl);
  if (!source || !supportsDubbingLanguage(targetLanguage)) {
    return res.status(400).json({ error: "Video hoặc ngôn ngữ đích không được hỗ trợ." });
  }
  const model = resolveDubbingModel(modelId);
  if (!model) return res.status(400).json({ error: "Model không hỗ trợ lồng tiếng." });

  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: "Chưa cấu hình ElevenLabs API Key trên máy chủ." });
  }

  const job = createDubbingJob(source, targetLanguage, model, apiKey);
  if (!job) {
    return res.status(429).json({ error: "Máy chủ đang bận. Vui lòng thử lại sau." });
  }
  res.status(202).json({ id: job.id });
});

router.get("/:id", (req, res) => {
  const job = getDubbingJob(req.params.id);
  if (!job) {
    return res.status(404).json({ error: "Phiên lồng tiếng đã hết hạn hoặc không tồn tại." });
  }
  res.json({ status: job.status, error: job.error });
});

router.get("/:id/video", (req, res) => {
  const job = getDubbingJob(req.params.id);
  if (!job) {
    return res.status(404).json({ error: "Phiên lồng tiếng đã hết hạn hoặc không tồn tại." });
  }
  if (job.status !== "completed" || !job.outputPath) {
    return res.status(409).json({ error: "Video lồng tiếng chưa sẵn sàng." });
  }

  job.downloads++;
  res.download(job.outputPath, `video-long-tieng-${job.targetLanguage}.mp4`, (error) => {
    job.downloads--;
    if (error && !res.headersSent && !res.destroyed) {
      res.status(500).json({ error: "Không thể tải video lồng tiếng." });
    }
  });
});

export default router;
