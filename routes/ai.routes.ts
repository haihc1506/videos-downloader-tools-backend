import { Router, type Request, type Response } from "express";
import { generateVideoText } from "../services/gemini-video.service.js";
import { MediaDownloadError, parseMediaUrl } from "../services/media-download.service.js";
import { ModelSelectionError } from "../services/model-catalog.service.js";

const router = Router();

const scriptPrompt = `Bạn là một chuyên gia biên kịch và lồng tiếng. Hãy xem video này và thực hiện các bước sau:
                        1. Phân tích nội dung hình ảnh và âm thanh gốc của video.
                        2. Viết lại kịch bản lời thoại (voice over) bằng tiếng Việt.
                        3. Yêu cầu quan trọng: Lời thoại mới phải bám sát nội dung video, hấp dẫn, tự nhiên và đặc biệt là phải có độ dài (số chữ/tốc độ nói) phù hợp hoàn hảo với thời lượng của video để khi lồng tiếng không bị quá nhanh hay quá chậm.
                        4. Trình bày kịch bản theo định dạng: Voiceover Script liên tục, không phân đoạn theo thời gian, không có timestamp, chỉ có nội dung lời thoại thuần túy, tùy vào nội dung của video mà sẽ thêm CTA phù hợp ở cuối để thúc đẩy hành động từ người xem.

                        Chỉ trả về nội dung kịch bản bằng tiếng Việt.`;

const subtitlePrompt = String.raw`Bạn là một chuyên gia làm phụ đề video. Hãy nghe âm thanh/xem video đầu vào và tạo tệp phụ đề định dạng ASS (Advanced SubStation Alpha) với các yêu cầu sau:

                        1. Ngôn ngữ & Nội dung: Nếu ngôn ngữ gốc là tiếng Việt, hãy chép lời chính xác. Nếu là ngôn ngữ khác, hãy dịch sát nghĩa sang tiếng Việt. Chia nhỏ phụ đề một cách tự nhiên theo ngữ điệu (tối đa khoảng 10 từ mỗi dòng).

                        2. Cấu trúc File ASS: Bạn PHẢI xuất ra đầy đủ 3 phần chuẩn của một file ASS: [Script Info], [V4+ Styles], và [Events].
                        3. Cấu hình như sau:
                        - PlayResX: 1080
                        - PlayResY: 1920
                        - BorderStyle=3
                        - Alignment=2
                        - MarginV=30
                        - PrimaryColour=&H00FFFFFF 
                        - BackColour=&H00000000
                        - WrapStyle=0
                        - Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
                        - Style: Default,Arial,75,&H00FFFFFF,&H000000FF,&H0000A5FF,&H00000000,-1,0,0,0,100,100,0,0,3,10,0,2,10,10,120,1

                        4. Định dạng thời gian: Tuân thủ nghiêm ngặt chuẩn thời gian của ASS là H:MM:SS.cc (Giờ:Phút:Giây.Phần_trăm_giây, ví dụ: 0:01:23.45).

                        5. Định dạng Dòng thoại (Dialogue): Cấu trúc mỗi dòng trong phần [Events] phải tuân theo mẫu:
                        Dialogue: 0,Start_Time,End_Time,Default,,0,0,0,,Nội dung phụ đề

                        6. Định dạng hiển thị thêm (Tùy chọn): Nếu cần in nghiêng giọng nói suy nghĩ/nhạc, dùng thẻ {\i1}văn bản{\i0}.

                        7. Xử lý khoảng lặng: Nếu video hoàn toàn không có lời nói, xuất phần [Events] với một dòng duy nhất:
                        Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\i1}[Không có tiếng]{\i0}

                        8. Định dạng xuất ra: CHỈ xuất ra văn bản định dạng ASS thô. Tuyệt đối KHÔNG bọc trong khối mã (code block như ass), không dùng Markdown, không có lời chào hay giải thích thừa.`;

async function analyzeVideo(req: Request, res: Response, kind: "script" | "subtitle") {
  const { videoUrl, modelId, mediaSessionId } = req.body ?? {};
  const source = parseMediaUrl(videoUrl);
  if (!source) return res.status(400).json({ error: "Địa chỉ nguồn media không được hỗ trợ." });
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(500).json({ error: "Chưa cấu hình Gemini API Key" });

  try {
    const prompt = kind === "script" ? scriptPrompt : subtitlePrompt;
    const { text, mediaSessionId: sessionId } = await generateVideoText(apiKey, source, modelId, mediaSessionId, prompt, res);
    if (res.destroyed) return;
    res.setHeader("Cache-Control", "no-store");
    if (kind === "script") {
      if (!text.trim()) return res.status(502).json({ error: "Gemini không trả về kịch bản." });
      return res.json({ script: text, mediaSessionId: sessionId });
    }

    const ass = text.trim().replace(/^```(?:ass|srt)?[ \t]*\r?\n/i, "").replace(/\r?\n```$/, "").trim();
    if (!ass) return res.status(502).json({ error: "Gemini không trả về nội dung phụ đề." });
    return res.json({ srt: ass, mediaSessionId: sessionId });
  } catch (error) {
    if (res.destroyed) return;
    if (error instanceof MediaDownloadError || error instanceof ModelSelectionError) {
      return res.status(error.status).json({ error: error.message });
    }
    const message = kind === "script" ? "Lỗi phân tích video từ AI" : "Lỗi tạo phụ đề từ AI";
    console.error(message, error instanceof Error ? error.name : typeof error);
    return res.status(500).json({ error: message });
  }
}

router.post("/rewrite-voiceover", (req, res) => analyzeVideo(req, res, "script"));
router.post("/generate-subtitle", (req, res) => analyzeVideo(req, res, "subtitle"));

export default router;
