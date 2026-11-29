import axios from "axios";
import { Router } from "express";
import { getModelCatalog } from "../services/model-catalog.service.js";

const router = Router();

async function getElevenLabsQuota() {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) return { available: false, error: "Chưa cấu hình API key trên máy chủ." };
  try {
    const { data } = await axios.get("https://api.elevenlabs.io/v1/user", {
      headers: { "xi-api-key": apiKey },
      timeout: 10_000,
      maxRedirects: 0,
    });
    const characterLimit = data.subscription?.character_limit || 0;
    const characterCount = data.subscription?.character_count || 0;
    return {
      available: true,
      characterLimit,
      characterCount,
      percentageUsed: characterLimit > 0 ? Math.round((characterCount / characterLimit) * 100) : 0,
    };
  } catch {
    return { available: false, error: "Không thể đọc hạn mức tài khoản ElevenLabs." };
  }
}

router.get("/", async (req, res) => {
  const refresh = req.query.refresh === "1";
  const [gemini, tts, dubbing, elevenlabs] = await Promise.all([
    getModelCatalog("gemini", refresh),
    getModelCatalog("tts", refresh),
    getModelCatalog("dubbing", refresh),
    getElevenLabsQuota(),
  ]);
  res.setHeader("Cache-Control", "no-store");
  res.json({
    gemini: { available: gemini.connected, error: gemini.connected ? undefined : gemini.error },
    elevenlabs,
    models: { gemini, tts, dubbing },
  });
});

export default router;
