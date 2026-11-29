import axios from "axios";

type CatalogKind = "gemini" | "tts" | "dubbing";

interface ModelOption {
  id: string;
  name: string;
}

interface ModelCatalog {
  models: ModelOption[];
  defaultModelId?: string;
  connected: boolean;
  error?: string;
}

const defaultModels = {
  gemini: "gemini-2.5-flash",
  tts: "eleven_flash_v2_5",
  dubbing: "dubbing_v2",
};

const dubbingModels = [
  { id: defaultModels.dubbing, name: "ElevenLabs Dubbing v2" },
  { id: "dubbing_v1", name: "ElevenLabs Dubbing v1" },
];

// models.list reports generation methods but does not identify video input or text output.
const geminiVideoModels = /^gemini-(?:(?:2\.[05]|3(?:\.\d+)?)-(?:flash(?:-lite)?|pro)(?:(?:-preview|-exp)(?:-[\d-]+)?|-\d{3})?|4-(?:carbon|neon|hydrogen|argon)|(?:flash(?:-lite)?|pro)-latest)$/;
const preferredGeminiModels = [
  defaultModels.gemini, "gemini-3.5-flash-lite", "gemini-4-hydrogen",
  "gemini-3.1-flash-lite", "gemini-flash-latest",
];

interface GeminiPage {
  models?: Array<{ name?: string; displayName?: string; supportedGenerationMethods?: string[] }>;
  nextPageToken?: string;
}

async function listGeminiModels(apiKey: string) {
  const models = new Map<string, ModelOption>();
  const signal = AbortSignal.timeout(10_000);
  let pageToken: string | undefined;
  do {
    const { data }: { data: GeminiPage } = await axios.get("https://generativelanguage.googleapis.com/v1beta/models", {
      headers: { "x-goog-api-key": apiKey },
      params: { pageSize: 100, pageToken },
      signal,
      maxRedirects: 0,
    });
    for (const model of data.models ?? []) {
      const id = model.name?.replace(/^models\//, "");
      if (id && geminiVideoModels.test(id) && model.supportedGenerationMethods?.includes("generateContent")) {
        models.set(id, { id, name: model.displayName || id });
      }
    }
    pageToken = data.nextPageToken;
  } while (pageToken);
  return [...models.values()];
}

interface ElevenLabsModel {
  model_id: string;
  name?: string;
  can_do_text_to_speech?: boolean;
  requires_alpha_access?: boolean;
  languages?: Array<{ language_id: string }>;
}

async function listTtsModels(apiKey: string) {
  const { data } = await axios.get<ElevenLabsModel[]>("https://api.elevenlabs.io/v1/models", {
    headers: { "xi-api-key": apiKey },
    timeout: 10_000,
    maxRedirects: 0,
  });
  return data
    .filter((model) => model.can_do_text_to_speech && !model.requires_alpha_access
      && model.languages?.some((language) => language.language_id === "vi"))
    .map((model) => ({ id: model.model_id, name: model.name || model.model_id }));
}

async function checkDubbing(apiKey: string) {
  await axios.get("https://api.elevenlabs.io/v1/dubbing/project", {
    headers: { "xi-api-key": apiKey },
    params: { page_size: 1 },
    timeout: 10_000,
    maxRedirects: 0,
  });
  return dubbingModels;
}

const listModels = { gemini: listGeminiModels, tts: listTtsModels, dubbing: checkDubbing };
const cache = new Map<CatalogKind, { apiKey: string; ready: boolean; startedAt: number; catalog: Promise<ModelCatalog> }>();

async function loadCatalog(kind: CatalogKind, apiKey: string): Promise<ModelCatalog> {
  try {
    const models = (await listModels[kind](apiKey)).slice().sort((a, b) => a.name.localeCompare(b.name));
    const preferred = kind === "gemini" ? preferredGeminiModels : [defaultModels[kind]];
    const defaultModelId = preferred.find((id) => models.some((model) => model.id === id)) ?? models[0]?.id;
    const error = models.length ? undefined : "API không trả về model phù hợp với chức năng này.";
    return { models, defaultModelId, connected: true, error };
  } catch (error) {
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    const message = status === 401 || status === 403
      ? "API key thiếu quyền hoặc không hợp lệ."
      : status === 429 ? "Đã chạm giới hạn yêu cầu. Vui lòng kiểm tra lại sau."
      : "Không thể kiểm tra danh sách model từ nhà cung cấp.";
    return { models: [], connected: false, error: message };
  }
}

export function getModelCatalog(kind: CatalogKind, refresh = false): Promise<ModelCatalog> {
  const apiKey = kind === "gemini" ? process.env.GEMINI_API_KEY : process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    cache.delete(kind);
    return Promise.resolve({ models: [], connected: false, error: "Chưa cấu hình API key trên máy chủ." });
  }
  const previous = cache.get(kind);
  const freshness = refresh ? 5_000 : 60_000;
  if (previous?.apiKey === apiKey && (!previous.ready || Date.now() - previous.startedAt < freshness)) {
    return previous.catalog;
  }
  const entry = { apiKey, ready: false, startedAt: Date.now(), catalog: loadCatalog(kind, apiKey) };
  cache.set(kind, entry);
  void entry.catalog.then(() => { entry.ready = true; });
  return entry.catalog;
}

export class ModelSelectionError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function resolveModel(kind: "gemini" | "tts", requested: unknown) {
  if (requested !== undefined && (typeof requested !== "string" || !/^[a-z0-9_.-]{1,120}$/i.test(requested))) {
    throw new ModelSelectionError(400, "ID model không hợp lệ.");
  }
  const catalog = await getModelCatalog(kind);
  if (requested === undefined) return catalog.defaultModelId ?? defaultModels[kind];
  if (!catalog.connected) {
    throw new ModelSelectionError(503, catalog.error ?? "Chưa thể kiểm tra model đã chọn.");
  }
  if (!catalog.models.some((model) => model.id === requested)) {
    throw new ModelSelectionError(400, "Model đã chọn không khả dụng cho chức năng này. Hãy đổi model trong phần Hạn mức API.");
  }
  return requested;
}

export function resolveDubbingModel(requested: unknown) {
  if (requested === undefined) return defaultModels.dubbing;
  return dubbingModels.find((model) => model.id === requested)?.id;
}
