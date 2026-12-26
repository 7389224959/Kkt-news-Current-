import { GoogleGenAI } from "@google/genai";

const ALLOWED_MODEL_PATTERN = /^(models\/)?(gemini|imagen)-[a-z0-9._-]+$/i;

function getServerGeminiKeys() {
  return [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
    process.env.GEMINI_API_KEY_4,
    process.env.GEMINI_API_KEY_5,
  ]
    .filter(
      (key) =>
        Boolean(key) &&
        !String(key).includes("your_api") &&
        String(key).trim() !== "undefined",
    )
    .map((key) => String(key).trim());
}

function getHttpStatus(error) {
  const raw = error?.status || error?.response?.status || error?.code;
  const num = Number(raw);
  if (Number.isInteger(num) && num >= 400 && num <= 599) {
    return num;
  }
  const msg = typeof error?.message === "string" ? error.message : "";
  if (msg.includes("429") || msg.toLowerCase().includes("quota") || msg.toLowerCase().includes("exhausted")) {
    return 429;
  }
  if (msg.includes("403") || msg.includes("PERMISSION_DENIED")) {
    return 403;
  }
  if (msg.includes("401") || msg.includes("API_KEY_INVALID")) {
    return 401;
  }
  if (msg.includes("404") || msg.includes("NOT_FOUND")) {
    return 404;
  }
  return 500;
}

async function handleOpenRouter(req, res) {
  const openRouterKey =
    process.env.OPENROUTER_API_KEY || process.env.VITE_OPENROUTER_API_KEY || "";

  if (!openRouterKey.trim()) {
    return res.status(500).json({
      error:
        "OPENROUTER_API_KEY is missing on the server. Please configure it in Settings > Secrets.",
    });
  }

  const { prompt, referer } = req.body || {};
  if (typeof prompt !== "string" || !prompt.trim()) {
    return res.status(400).json({ error: "Prompt is required." });
  }

  const headers = {
    Authorization: `Bearer ${openRouterKey.trim()}`,
    "HTTP-Referer":
      typeof referer === "string" && /^https?:\/\//i.test(referer)
        ? referer
        : "https://kktnews.vercel.app",
    "X-Title": "News Applet",
    "Content-Type": "application/json",
  };

  try {
    let response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "openai/gpt-oss-120b:free",
        messages: [{ role: "user", content: prompt }],
      }),
    });

    if (!response.ok) {
      console.warn(
        `Primary OpenRouter model failed with status ${response.status}. Falling back to openrouter/free...`,
      );
      response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: "openrouter/free",
          messages: [{ role: "user", content: prompt }],
        }),
      });
    }

    if (!response.ok) {
      const errText = await response.text();
      return res
        .status(response.status)
        .json({ error: `OpenRouter API error: ${errText}` });
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content || "[]";
    return res.status(200).json({ text: content });
  } catch (error) {
    console.error("OpenRouter proxy error:", error);
    return res.status(500).json({
      error: error?.message || "Internal server error while calling OpenRouter.",
    });
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const provider = String(req.query?.provider || req.body?.provider || "").toLowerCase();
  if (provider === "openrouter") {
    return handleOpenRouter(req, res);
  }

  const keys = getServerGeminiKeys();
  if (keys.length === 0) {
    return res.status(500).json({
      error:
        "GEMINI_API_KEY is missing on the server. Please configure it in Settings > Secrets.",
    });
  }

  const { model, contents, config } = req.body || {};

  if (typeof model !== "string" || !ALLOWED_MODEL_PATTERN.test(model.trim())) {
    return res.status(400).json({ error: "Invalid or missing model name." });
  }

  if (contents === undefined || contents === null) {
    return res.status(400).json({ error: "Request contents are required." });
  }

  if (config !== undefined && (typeof config !== "object" || config === null || Array.isArray(config))) {
    return res.status(400).json({ error: "Invalid config object." });
  }

  const payload = {
    model: model.trim(),
    contents,
    ...(config ? { config } : {}),
  };

  let lastError;
  const maxRetries = 3;

  for (let retry = 0; retry < maxRetries; retry++) {
    for (let i = 0; i < keys.length; i++) {
      try {
        const client = new GoogleGenAI({
          apiKey: keys[i],
          httpOptions: { headers: { "User-Agent": "aistudio-build" } },
        });
        const response = await client.models.generateContent(payload);
        return res.status(200).json({
          text: response.text ?? null,
          candidates: response.candidates ?? [],
        });
      } catch (error) {
        lastError = error;
        const status = error?.status || error?.response?.status;
        const msg =
          typeof error?.message === "string"
            ? error.message
            : JSON.stringify(error?.message || "");
        const stringifiedError = (() => {
          try {
            return JSON.stringify(error);
          } catch {
            return msg;
          }
        })();

        const isQuotaError =
          status === 429 ||
          msg.includes("429") ||
          Math.floor(Number(status)) === 429 ||
          msg.toLowerCase().includes("quota") ||
          msg.toLowerCase().includes("exhausted") ||
          msg.includes("RATE_LIMIT_EXCEEDED") ||
          stringifiedError.includes("429") ||
          stringifiedError.toLowerCase().includes("quota") ||
          stringifiedError.toLowerCase().includes("exhausted");

        const isTempError =
          Number(status) >= 500 ||
          msg.includes("Internal error") ||
          msg.toLowerCase().includes("internal") ||
          msg.includes("500") ||
          msg.includes("503") ||
          stringifiedError.includes("500") ||
          stringifiedError.includes("503");

        if (isQuotaError) {
          if (i < keys.length - 1) {
            console.warn(
              `[Gemini API Key ${i + 1}] Quota exceeded or rate limited. Falling back to key ${i + 2}.`,
            );
            continue;
          }
        } else if (isTempError) {
          console.warn(
            `[Gemini API Key ${i + 1}] Temporary error encountered (${status || "unknown"}). Triggering retry...`,
          );
          break;
        } else {
          const httpStatus = getHttpStatus(error);
          return res.status(httpStatus).json({
            error: msg || "Gemini API request failed.",
          });
        }
      }
    }

    if (retry < maxRetries - 1) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }

  const finalMsg =
    typeof lastError?.message === "string"
      ? lastError.message
      : JSON.stringify(lastError?.message || "Unknown Gemini API error");
  const finalStatus = getHttpStatus(lastError);

  if (
    finalMsg.toLowerCase().includes("quota") ||
    finalMsg.includes("429") ||
    finalMsg.toLowerCase().includes("exhausted")
  ) {
    return res.status(429).json({
      error: `Quota limit reached across ${keys.length} API key(s) after retries. Please check your quota or add more keys in Settings > Secrets. Original Error: ${finalMsg}`,
    });
  }

  return res.status(finalStatus).json({ error: finalMsg });
}
