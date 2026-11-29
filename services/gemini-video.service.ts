import { ApiError, GoogleGenAI, type File as GeminiFile } from "@google/genai";
import type { Response } from "express";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { downloadMediaFile, MediaDownloadError, reserveMediaJob } from "./media-download.service.js";
import { createMediaWorkspace, removeMediaWorkspace } from "./media-workspace.service.js";
import { resolveModel } from "./model-catalog.service.js";

const sessionLifetime = 5 * 60_000;
const maxSessions = 8;

interface UploadedVideo {
  name: string;
  uri: string;
  mimeType: string;
  expirationTime?: string;
}

interface MediaSession {
  id: string;
  source: string;
  video: UploadedVideo;
  ai: GoogleGenAI;
  expiresAt: number;
  users: number;
  timer: NodeJS.Timeout;
}

const sessions = new Map<string, MediaSession>();

async function deleteUpload(ai: GoogleGenAI, name?: string) {
  if (!name) return;
  try {
    await ai.files.delete({ name, config: { abortSignal: AbortSignal.timeout(15_000) } });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) console.error("Gemini video cleanup failed");
  }
}

async function prepareVideo(ai: GoogleGenAI, source: URL, response: Response, signal: AbortSignal): Promise<UploadedVideo> {
  const directory = await createMediaWorkspace("video-gemini-");
  let uploaded: GeminiFile | undefined;
  try {
    const video = path.join(directory, "input.mp4");
    await downloadMediaFile(source.href, video, { response, signal });
    uploaded = await ai.files.upload({ file: video, config: { abortSignal: signal, mimeType: "video/mp4" } });
  } finally {
    await removeMediaWorkspace(directory);
  }

  try {
    const { name, uri, mimeType, expirationTime } = uploaded;
    if (!name || !uri || !mimeType) throw new Error("Gemini did not return a usable file.");
    let state = uploaded.state;
    while (state === "PROCESSING") {
      await delay(2_000, undefined, { signal });
      ({ state } = await ai.files.get({ name, config: { abortSignal: signal } }));
    }
    if (state !== "ACTIVE") throw new Error("Gemini could not process the uploaded video.");
    return { name, uri, mimeType, expirationTime };
  } catch (error) {
    await deleteUpload(ai, uploaded.name);
    throw error;
  }
}

async function discardSession(session: MediaSession) {
  // Active requests keep their lease until their Gemini call finishes.
  session.expiresAt = 0;
  clearTimeout(session.timer);
  if (!session.users && sessions.delete(session.id)) {
    await deleteUpload(session.ai, session.video.name);
  }
}

function keepUpload(ai: GoogleGenAI, source: URL, video: UploadedVideo) {
  if (sessions.size >= maxSessions) return;
  const providerExpiry = Date.parse(video.expirationTime ?? "");
  const now = Date.now();
  const expiresAt = Math.min(now + sessionLifetime, Number.isFinite(providerExpiry) ? providerExpiry : Infinity);
  if (expiresAt <= now) return;

  const id = randomUUID();
  const timer = setTimeout(() => {
    const session = sessions.get(id);
    if (session) void discardSession(session);
  }, expiresAt - now).unref();
  sessions.set(id, { id, source: source.href, video, ai, expiresAt, users: 0, timer });
  return id;
}

export async function generateVideoText(
  apiKey: string,
  source: URL,
  requestedModel: unknown,
  requestedSession: unknown,
  prompt: string,
  response: Response,
) {
  const release = reserveMediaJob();
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  const deadline = setTimeout(cancel, 5 * 60_000).unref();
  try {
    response.once("close", cancel);
    if (response.destroyed) cancel();
    const ai = new GoogleGenAI({ apiKey });
    const model = await resolveModel("gemini", requestedModel);
    signal.throwIfAborted();
    const generate = async (video: UploadedVideo) => {
      const result = await ai.models.generateContent({
        model,
        config: { abortSignal: signal },
        contents: [{ fileData: { fileUri: video.uri, mimeType: video.mimeType } }, prompt],
      });
      return result.text ?? "";
    };

    const session = typeof requestedSession === "string" ? sessions.get(requestedSession) : undefined;
    if (session?.source === source.href && session.expiresAt > Date.now()) {
      session.users++;
      try {
        const text = await generate(session.video);
        return { text, mediaSessionId: session.expiresAt > Date.now() ? session.id : undefined };
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
        await discardSession(session);
      } finally {
        session.users--;
        if (session.expiresAt <= Date.now()) await discardSession(session);
      }
    }

    const video = await prepareVideo(ai, source, response, signal);
    let mediaSessionId: string | undefined;
    try {
      const text = await generate(video);
      // A null ID starts a session. Clients that omit the field use an upload once.
      if (!signal.aborted && (requestedSession === null || typeof requestedSession === "string")) {
        mediaSessionId = keepUpload(ai, source, video);
      }
      return { text, mediaSessionId };
    } finally {
      if (!mediaSessionId) await deleteUpload(ai, video.name);
    }
  } catch (error) {
    if (signal.aborted) throw new MediaDownloadError(504, "Đã hết thời gian xử lý video.");
    throw error;
  } finally {
    clearTimeout(deadline);
    response.off("close", cancel);
    release();
  }
}
