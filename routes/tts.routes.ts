import { Router } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import { ModelSelectionError, resolveModel } from "../services/model-catalog.service.js";

const router = Router();
const elevenlabs = new ElevenLabsClient({
  apiKey: process.env.ELEVENLABS_API_KEY,
});

router.get("/voices", async (req, res) => {
  try {
    const voices = await elevenlabs.voices.getAll();
    res.json({ voices });
  } catch (error) {
    console.error("Fetch voices error:", error);
    res.status(500).json({ error: "Failed to fetch voices" });
  }
});

router.post("/convert", async (req, res) => {
  const controller = new AbortController();
  const cancel = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once("close", cancel);
  try {
    const { text, voiceId, modelId } = req.body;

    if (!process.env.ELEVENLABS_API_KEY) {
      return res
        .status(500)
        .json({ error: "Chưa cấu hình Elevenlabs API Key trên server" });
    }

    const model = await resolveModel("tts", modelId);
    if (res.destroyed) return;
    const audioStream = await elevenlabs.textToSpeech.convert(voiceId, {
      text,
      modelId: model,
      voiceSettings: model === "eleven_flash_v2_5" ? {
        stability: 0.5,
        similarityBoost: 0.75, // và similarity_boost
        style: 0.0,
        useSpeakerBoost: false,
      } : undefined,
    }, { abortSignal: controller.signal });

    res.type("audio/mpeg");
    await pipeline(Readable.fromWeb(audioStream), res, { signal: controller.signal });
  } catch (error: any) {
    if (res.destroyed || res.headersSent) return;
    if (error instanceof ModelSelectionError) return res.status(error.status).json({ error: error.message });
    console.error("TTS error:", error);
    res.status(500).json({ error: error.message || "Lỗi tạo voiceover" });
  } finally {
    res.off("close", cancel);
  }
});

export default router;
