import { Article, Category, ViralPost } from "../types";
import { generateSlug } from "../newsUtils";
import { supabase } from "./supabase";
import { jsonrepair } from "jsonrepair";

const Type = {
  OBJECT: "OBJECT",
  ARRAY: "ARRAY",
  STRING: "STRING",
} as const;

let geminiImagePermissionDenied = false;
let isDailyNewsFetchInProgress = false;

const isPermissionDeniedError = (err: any): boolean => {
  const status = err?.status;
  const msg = String(err?.message || err || "");
  return (
    status === 403 ||
    /PERMISSION_DENIED|ACCESS_DENIED|Permission denied on the service/i.test(msg)
  );
};

const isValidHttpImageUrl = (raw?: string | null): boolean => {
  if (!raw || typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

const isVideoMediaUrl = (url: string): boolean => {
  return /\.(?:mp4|webm|mov|m3u8)(?:$|[?#])/i.test(url);
};

const normalizeImageKey = (imgUrl: string): string => {
  try {
    const u = new URL(imgUrl);
    return `${u.hostname.replace(/^www\./, "").toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return imgUrl.split("?")[0].trim().toLowerCase();
  }
};

const normalizeCanonicalUrl = (rawUrl?: string | null): string => {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    const host = u.hostname.replace(/^www\./i, "").toLowerCase();
    const path = u.pathname
      .replace(/\/amp\/?$/i, "")
      .replace(/\/+$/, "")
      .toLowerCase();
    return `${host}${path}`;
  } catch {
    return trimmed
      .replace(/^https?:\/\//i, "")
      .replace(/^www\./i, "")
      .split("#")[0]
      .split("?")[0]
      .replace(/\/amp\/?$/i, "")
      .replace(/\/+$/, "")
      .trim()
      .toLowerCase();
  }
};

const normalizeTitleKey = (title?: string | null): string => {
  if (!title || typeof title !== "string") return "";
  return title
    .toLowerCase()
    .replace(/[^\u0900-\u097Fa-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
};

const isTitleSimilar = (titleA: string, titleB: string): boolean => {
  const normA = normalizeTitleKey(titleA);
  const normB = normalizeTitleKey(titleB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (
    normA.length >= 28 &&
    normB.length >= 28 &&
    (normA.includes(normB) || normB.includes(normA))
  ) {
    return true;
  }
  const tokensA = new Set(normA.split(" ").filter((t) => t.length >= 2));
  const tokensB = new Set(normB.split(" ").filter((t) => t.length >= 2));
  if (tokensA.size < 4 || tokensB.size < 4) return false;
  let overlap = 0;
  tokensA.forEach((tok) => {
    if (tokensB.has(tok)) overlap++;
  });
  const union = tokensA.size + tokensB.size - overlap;
  return union > 0 && overlap / union >= 0.72;
};

const mergeUniqueImages = (urls: Array<string | null | undefined>, max = 6): string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    if (!raw || !isValidHttpImageUrl(raw)) continue;
    const trimmed = raw.trim();
    const key = normalizeImageKey(trimmed);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
      if (out.length >= max) break;
    }
  }
  return out;
};

const fetchWithTimeout = async (
  input: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

const getApiBaseUrl = () => {
  if (typeof window !== "undefined") return "";
  if (typeof process !== "undefined") {
    if (process.env.VITE_SITE_URL) return process.env.VITE_SITE_URL.replace(/\/$/, "");
    return `http://localhost:${process.env.PORT || 3000}`;
  }
  return "http://localhost:3000";
};

export const getAiClient = () => {
  return {
    models: {
      generateContent: async (payload: {
        model: string;
        contents: any;
        config?: Record<string, any>;
      }) => {
        const res = await fetch(`${getApiBaseUrl()}/api/gemini`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        let data: any = null;
        try {
          data = await res.json();
        } catch {
          // Handled below if !res.ok
        }

        if (!res.ok) {
          const message =
            data?.error || `Gemini server request failed with status ${res.status}`;
          const err: any = new Error(message);
          err.status = res.status;
          throw err;
        }

        return {
          text: typeof data?.text === "string" ? data.text : "",
          candidates: Array.isArray(data?.candidates) ? data.candidates : [],
        };
      },
    },
  };
};

/**
 * Safely extracts and parses JSON from AI model outputs, handling:
 * 1. Markdown code fences (```json ... ```)
 * 2. Preceding conversational chatter or trailing hallucinated text / extra characters
 * 3. Syntax anomalies repaired via jsonrepair
 */
export function safeExtractAndParseJson<T = any>(rawText: string, fallback?: T): T {
  if (!rawText || typeof rawText !== "string") {
    if (fallback !== undefined) return fallback;
    throw new Error("Cannot parse empty or non-string input as JSON.");
  }

  let text = rawText.trim();

  // 1. Strip markdown code fences if wrapped
  const fenceMatch = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  } else if (text.includes("```")) {
    text = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  }

  // 2. Try direct parse
  try {
    return JSON.parse(text);
  } catch {
    // Continue to balanced extraction first
  }

  // 3. Find opening brace '{' or bracket '['
  const firstBrace = text.indexOf("{");
  const firstBracket = text.indexOf("[");

  let startIndex = -1;
  let isObject = false;

  if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
    startIndex = firstBrace;
    isObject = true;
  } else if (firstBracket !== -1) {
    startIndex = firstBracket;
    isObject = false;
  }

  if (startIndex !== -1) {
    const openChar = isObject ? "{" : "[";
    const closeChar = isObject ? "}" : "]";

    let depth = 0;
    let inString = false;
    let escape = false;
    let matchedEnd = -1;

    for (let i = startIndex; i < text.length; i++) {
      const char = text[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (char === "\\") {
        if (inString) {
          escape = true;
        }
        continue;
      }
      if (char === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (char === openChar) {
          depth++;
        } else if (char === closeChar) {
          depth--;
          if (depth === 0) {
            matchedEnd = i;
            break;
          }
        }
      }
    }

    if (matchedEnd !== -1) {
      const candidate = text.slice(startIndex, matchedEnd + 1);
      try {
        return JSON.parse(candidate);
      } catch {
        try {
          return JSON.parse(jsonrepair(candidate));
        } catch {
          // Continue
        }
      }
    }

    // Fallback: try from startIndex to last closing character
    const lastCloseIndex = text.lastIndexOf(closeChar);
    if (lastCloseIndex > startIndex) {
      const candidate = text.slice(startIndex, lastCloseIndex + 1);
      try {
        return JSON.parse(candidate);
      } catch {
        try {
          return JSON.parse(jsonrepair(candidate));
        } catch {
          // Continue
        }
      }
    }
  }

  // 4. Final attempt with jsonrepair on the whole text
  try {
    return JSON.parse(jsonrepair(text));
  } catch (finalError) {
    if (fallback !== undefined) return fallback;
    console.error("Failed to parse JSON string:", text);
    throw finalError;
  }
}

export interface NewsDraft {
  title: string;
  excerpt: string;
  content: string;
  imageKeywords: string;
  tags: string[];
  category?: string;
  seoTitle?: string;
  metaDescription?: string;
  facebookCaption?: string;
}

export const getStockImageUrl = async (
  keywords: string,
  category?: Category,
): Promise<string> => {
  if (typeof keywords !== "string") {
    keywords = String(keywords || "");
  }

  // Translate to English if Hindi text is detected, as Flux/image models struggle with it
  if (/[\u0900-\u097F]/.test(keywords)) {
    try {
      const ai = getAiClient();
      if (ai) {
        const transRes = await ai.models.generateContent({
          model: "gemini-3.5-flash",
          contents: `Translate this Hindi news headline into a highly visual, 1-sentence English image prompt. Describe the scene or objects. Do not include names or text strings. Keyword: ${keywords}`,
        });
        if (transRes.text) keywords = transRes.text.trim();
      }
    } catch (e) {
      console.warn("Translation failed, proceeding with original", e);
    }
  }

  // Create a safe English representation for the background generation to prevent weird AI generations
  const safeCategory = String(category || "news")
    .toLowerCase()
    .replace(/[^a-z]/g, "");

  const contextMap: Record<string, string> = {
    politics: "real political rally parliament crowd event photo",
    national: "real government announcement event photo",
    state: "real regional town hall breaking event photo",
    crime: "real police intervention raid scene blur",
    international: "real international summit global event background",
    sports: "real sports stadium event background",
    entertainment: "real red carpet press conference event",
    lifestyle: "real lifestyle authentic daily life scene",
  };
  const categoryContext =
    contextMap[safeCategory] || "real breaking news event photo";

  const cleanKeywords = keywords
    .replace(/[^\p{L}\p{M}\p{N}\s,]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  const prompt = `Realistic Indian news report photography about: ${cleanKeywords}. Professional editorial journalism photography, ${categoryContext}. Must be highly relevant to the topic. No text or watermarks.`;

  try {
    const fetchUrl =
      typeof window !== "undefined"
        ? "/api/cloudflare-image"
        : process.env.VITE_SITE_URL
          ? `${process.env.VITE_SITE_URL}/api/cloudflare-image`
          : "http://localhost:3000/api/cloudflare-image";

    const cfReq = await fetch(fetchUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt,
        model: "@cf/black-forest-labs/flux-1-schnell",
      }),
    });

    if (cfReq.ok) {
      const resData = await cfReq.json();
      if (resData.base64) {
        const b64 = `data:image/jpeg;base64,${resData.base64}`;
        const { uploadImage } = await import("./supabase");
        return await uploadImage(b64);
      }
    } else {
      console.error(
        "Cloudflare fallback image generation failed:",
        await cfReq.text(),
      );
    }
  } catch (e) {
    console.error("Cloudflare fallback image fetch failed", e);
  }
  return "";
};

import { compressImage } from "../src/utils/imageUtils";

/**
 * Generates a high-quality AI image using Gemini 2.5 Flash Image
 */
export const generateAiImage = async (
  prompt: string,
  specificInstructions?: string,
  referenceImageBase64?: string,
): Promise<string> => {
  if (geminiImagePermissionDenied) {
    const err: any = new Error("Gemini image generation unavailable (permission denied earlier in session).");
    err.status = 403;
    throw err;
  }
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  try {
    let cleanPrompt = prompt;
    if (/[\u0900-\u097F]/.test(cleanPrompt)) {
      try {
        const transRes = await ai.models.generateContent({
          model: "gemini-3.5-flash",
          contents: `Translate this Hindi news headline into a highly visual, 1-sentence English image prompt. Describe the scene or objects. Do not include names or text strings. Keyword: ${cleanPrompt}`,
        });
        if (transRes.text) cleanPrompt = transRes.text.trim();
      } catch (e) {
        console.warn("Translation failed, proceeding with original", e);
      }
    }

    const basePrompt = `Generate an ultra-realistic Indian news image about: ${cleanPrompt}

STRICT RULES:
Understand the news topic first and generate a relevant real-world scene or object related to it.
Avoid random human portraits unless necessary.
Prefer environments, places, objects, government offices, roads, farms, weather, police, technology, crowds, or activities matching the news.

Style:
Authentic newspaper photo, documentary journalism, photorealistic, natural lighting.

NEGATIVE:
No cartoon, no illustration, no glamour portrait, no cinematic lighting, no fantasy, no AI-art look, no jewelry focus, no close-up faces, no text, no watermark.

IMPORTANT: If a reference image is provided, you MUST match the face of the person exactly.`;

    const finalPrompt = specificInstructions
      ? `${basePrompt} ADDITIONAL ADMIN SPECIFICATIONS to strictly follow: ${specificInstructions}`
      : basePrompt;

    const parts: any[] = [{ text: finalPrompt }];

    if (referenceImageBase64) {
      const base64Data =
        referenceImageBase64.split(",")[1] || referenceImageBase64;
      const mimeType =
        referenceImageBase64.match(/data:(.*?);base64/)?.[1] || "image/jpeg";
      parts.unshift({
        inlineData: {
          data: base64Data,
          mimeType: mimeType,
        },
      });
    }

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash-image",
      contents: { parts },
      config: {
        imageConfig: {
          aspectRatio: "16:9",
        },
      },
    });

    for (const part of response.candidates?.[0]?.content?.parts || []) {
      if (part.inlineData) {
        const base64 = `data:image/png;base64,${part.inlineData.data}`;
        // Compress the image to ensure it fits in Firestore (1MB limit)
        return await compressImage(base64);
      }
    }

    throw new Error("No image data in response");
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      geminiImagePermissionDenied = true;
      console.warn(
        "Gemini image model returned 403 PERMISSION_DENIED; switching to Cloudflare fallback for this session.",
      );
    } else {
      console.warn("AI Image Generation Error:", error);
    }
    throw error;
  }
};

export interface DraftNewsOptions {
  rawNotes: string;
  location: string;
  sourceUrl?: string;
  sourceImageBase64?: string;
  wordLimit?: number;
}

export const rewriteArticle = async (
  content: string,
  category: string,
  retries = 1,
): Promise<NewsDraft | string> => {
  const ai = getAiClient();
  if (!ai) return "Error: API Key missing. Cannot generate report.";

  try {
    const prompt = `Rewrite the following news in Hindi in a viral and engaging format.

RULES:
- Use ONLY given content
- Do NOT add external facts
- Do NOT hallucinate
- Keep it factual
- Make headline catchy

CONTENT:
${content}`;

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: {
              type: Type.STRING,
              description: "A catchy, viral headline in Hindi.",
            },
            excerpt: {
              type: Type.STRING,
              description: "A 2-3 sentence summary in Hindi.",
            },
            content: {
              type: Type.STRING,
              description:
                "The full rewritten article in Hindi, formatted with HTML tags (<p>, <h2>, <strong>, etc.) for readability.",
            },
            imageKeywords: {
              type: Type.STRING,
              description: "2-3 English keywords for finding a stock photo.",
            },
            tags: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "3-5 relevant tags in Hindi or English.",
            },
            seoTitle: {
              type: Type.STRING,
              description: "A 60-character SEO optimized title.",
            },
            metaDescription: {
              type: Type.STRING,
              description: "A 120-150 character meta description.",
            },
            facebookCaption: {
              type: Type.STRING,
              description: "A 2-line viral Facebook caption.",
            },
          },
          required: [
            "title",
            "excerpt",
            "content",
            "imageKeywords",
            "tags",
            "seoTitle",
            "metaDescription",
            "facebookCaption",
          ],
        },
      },
    });

    const jsonStr = response.text?.trim();
    if (!jsonStr) {
      if (retries > 0) {
        console.log("Empty AI response, retrying...");
        return rewriteArticle(content, category, retries - 1);
      }
      throw new Error("Empty response from AI");
    }

    const result = JSON.parse(jsonStr);

    // Ensure category is passed through
    result.category = category;

    return result as NewsDraft;
  } catch (error: any) {
    console.error("AI Rewrite Error:", error);
    if (retries > 0) {
      console.log("AI Rewrite Error, retrying...");
      return rewriteArticle(content, category, retries - 1);
    }
    return `Failed to rewrite article: ${error.message}`;
  }
};
export const draftNewsReport = async (
  options: DraftNewsOptions,
): Promise<NewsDraft | string> => {
  const {
    rawNotes,
    location,
    sourceUrl,
    sourceImageBase64,
    wordLimit = 400,
  } = options;
  const ai = getAiClient();
  if (!ai) return "Error: API Key missing. Cannot generate report.";

  try {
    const prompt = `
      You are a professional Indian news journalist writing for a fast-growing Hindi news website.
      Write a 100% SEO-optimized, fact-based, human-like Hindi news article (450–650 words) based on the following information:
      
      Location: ${location || "Not specified"}
      Raw Notes / Topic: "${rawNotes || "None provided"}"
      ${sourceUrl ? `Source URL: ${sourceUrl}` : ""}
      
      Follow these strict rules:
      1. Headline
      Create a powerful, clickable Hindi headline (8–12 words)
      Include main keyword
      2. Breaking Summary (VERY IMPORTANT)
      Write 2 short lines summarizing the news (viral style)
      3. Introduction (50–80 words)
      Answer: क्या, कब, कहां, किसने
      4. Main Content (Use Subheadings)
      Use 3–5 SEO subheadings (Use Markdown ## for subheadings, NO HTML tags)
      Include real facts, numbers, and latest updates
      Avoid generic AI sentences
      5. Add Data & Authority
      Include stats, official sources, or real numbers if available
      Mention organizations like SEBI or Google when relevant
      6. User Value Section (IMPORTANT)
      Add a section like:
      👉 “आम लोगों पर इसका क्या असर पड़ेगा?”
      👉 “आपको क्या करना चाहिए?”
      7. Conclusion
      2–3 lines summarizing impact
      8. SEO Rules & Formatting (CRITICAL)
      Article length: Structure the length based ONLY on available facts. Do not force stretch the article.
      Use focus keyword 4–6 times naturally
      Keep paragraphs very short (2–3 lines maximum)
      Leave empty lines between paragraphs for readability.
      Use Markdown formatting (like **bold**, ## Headings). DO NOT output any HTML tags (like <h2>, <p>, <br>).
      Use simple Hindi (mix of Hindi + easy English words)
      9. Tone
      Human-like, not robotic
      Avoid repetition
      Slightly engaging + informative
      
      ❌ Do NOT generate fake news
      ❌ Do NOT hallucinate facts
      Make the article feel like it is written by a real journalist, not AI.

      Image Keywords: Provide 3-4 specific English keywords that describe the visual context of this news. Avoid generic words like "news" or "india". Use specific nouns like "Tractor", "Police Station", "Cricket Bat", "Hospital Building", etc.

      Category: Suggest the most appropriate category for this news from the following list: "State", "Politics", "Crime", "Jobs", "Sports", "Bollywood", "Lifestyle", "Viral", "War Room".

      Output a JSON object with the following keys: 
      "title" (Headline), 
      "excerpt" (Breaking Summary), 
      "content" (The full article including Intro, Main Content, Data, User Value, Conclusion formatted nicely in HTML/Markdown WITHOUT SEO elements), 
      "imageKeywords", 
      "tags" (Array of 5 tags), 
      "category",
      "seoTitle",
      "metaDescription",
      "facebookCaption".
      Do not include any markdown formatting or code blocks outside the JSON.
    `;

    const parts: any[] = [{ text: prompt }];

    if (sourceImageBase64) {
      const base64Data = sourceImageBase64.split(",")[1] || sourceImageBase64;
      const mimeType =
        sourceImageBase64.match(/data:(.*?);base64/)?.[1] || "image/jpeg";
      parts.unshift({
        inlineData: {
          data: base64Data,
          mimeType: mimeType,
        },
      });
    }

    const tools: any[] = [];
    if (sourceUrl) {
      tools.push({ urlContext: {} });
    }

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: { parts },
      config: {
        tools: tools.length > 0 ? tools : undefined,
      },
    });

    const rawText = response.text || "{}";
    let cleanedText = rawText
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();

    try {
      cleanedText = jsonrepair(cleanedText);
      const draft = JSON.parse(cleanedText);
      let formattedContent = draft.content || "";
      if (typeof formattedContent === "string") {
        formattedContent = formattedContent.replace(
          /(?:\/n|\\n|\r?\n)+/g,
          "\n\n",
        );
      }
      return {
        title: draft.title || "",
        excerpt: draft.excerpt || "",
        content: formattedContent,
        imageKeywords: draft.imageKeywords || "news",
        tags: draft.tags || [],
        category: draft.category || "",
        seoTitle: draft.seoTitle || "",
        metaDescription: draft.metaDescription || "",
        facebookCaption: draft.facebookCaption || "",
      };
    } catch (e) {
      console.error("JSON Parse Error in draftNewsReport:", e);
      return "Failed to parse AI response as JSON.";
    }
  } catch (error: any) {
    console.error("Gemini API Error:", error);
    return `Error: Failed to connect to the news desk AI. ${error?.message || "Please try again later."}`;
  }
};

/**
 * Fetches real-world trending news keywords using Google Search grounding.
 * It also attempts to link them to existing articles if a match is found.
 */
export const fetchTrendingKeywords = async (): Promise<
  { label: string; articleSlug: string }[]
> => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  try {
    const now = new Date();
    const exactTime = now.toISOString();

    const prompt = `
      Current Date and Time: ${exactTime}
      
      You are a real-time news trend detection system for India.
      USE YOUR GOOGLE SEARCH TOOL to find the top 5 BREAKING and TRENDING news topics in India RIGHT NOW.
      
      CRITICAL RULES FOR RECENCY:
      - You MUST ONLY include topics that started trending or have major breaking updates within the LAST 12 HOURS.
      - DO NOT include old news, yesterday's news, or generic long-term trends.
      - Search specifically for "latest breaking news India today" or "Google Trends India past 12 hours".
      
      FORMAT RULES:
      - Provide a short, catchy keyword or phrase (max 2-3 words) in Hindi for each trend.
      - Output a JSON array of strings containing only the Hindi keywords.
      
      Example: ["बजट 2024", "IPL 2024", "चुनाव नतीजे"]
      Do not include any markdown formatting or code blocks.
    `;

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        tools: [{ googleSearch: {} }],
        temperature: 0.9,
      },
    });

    const rawText = response.text || "[]";
    const cleanedText = rawText
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();
    const keywords: string[] = JSON.parse(cleanedText);

    return keywords.map((kw) => ({
      label: kw,
      articleSlug: "",
    }));
  } catch (error) {
    console.error("AI Trending Keywords Error:", error);
    throw error;
  }
};

import { createArticle, getArticles, getSiteSettings } from "./articleService";
import { uploadImage } from "./supabase";

async function extractArticleLinks(
  url: string,
): Promise<{ title: string; link: string; content?: string }[]> {
  try {
    const response = await fetch(
      `/api/extract-links?url=${encodeURIComponent(url)}`,
    );
    if (!response.ok) {
      console.error(
        `Failed to fetch links from ${url}: ${response.statusText}`,
      );
      return [];
    }
    const data = await response.json();
    return data.results || [];
  } catch (e) {
    console.error(`Failed to extract links from ${url}:`, e);
    return [];
  }
}

import { getWikipediaImage } from "./wikipediaService";

export const checkDailyNewsStatus = async (
  rssSources: { url: string; category: string }[],
) => {
  if (!rssSources || rssSources.length === 0) {
    return [];
  }

  let existingSourceUrls: string[] = [];
  let existingTitles: string[] = [];
  try {
    const { data: recentArticles } = await getArticles(1, 20); // Check past 20 articles
    existingSourceUrls = recentArticles
      .map((a) => a.sourceUrl || a.source)
      .filter(Boolean) as string[];
    existingTitles = recentArticles.map((a) => a.title);
  } catch (e) {
    console.warn("Failed to fetch existing articles for deduplication:", e);
  }

  const now = new Date();
  const getWords = (str: string) =>
    str
      .toLowerCase()
      .replace(/[.,:;'"()!?\-।]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 2);
  const cleanUrl = (url: string) => {
    try {
      const u = new URL(url);
      return u.origin + u.pathname;
    } catch {
      return url.split("?")[0].trim().toLowerCase();
    }
  };

  const normalizedExistingUrls = existingSourceUrls.map(cleanUrl);

  const statusPromises = rssSources.map(async (source) => {
    try {
      const res = await fetch(
        `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(source.url)}&api_key=`,
      );
      if (!res.ok) {
        return { source, freshCount: 0, error: "Failed to fetch RSS" };
      }
      const data = await res.json();
      const items = data.items || [];

      let freshCount = 0;
      for (const item of items) {
        // Strict duplicate check using URL
        const itemUrl = cleanUrl(item.link);
        const isDuplicateUrl = normalizedExistingUrls.includes(itemUrl);

        let isDuplicateTitle = false;
        if (
          existingTitles.some((et) => et.includes(item.title.substring(0, 15)))
        ) {
          isDuplicateTitle = true;
        } else {
          const itemWords = getWords(item.title);
          for (const et of existingTitles) {
            const etWords = getWords(et);
            if (itemWords.length === 0 || etWords.length === 0) continue;
            let overlap = 0;
            for (const w of itemWords) {
              if (etWords.includes(w)) overlap++;
            }
            const ratio = overlap / Math.min(itemWords.length, etWords.length);
            if (ratio >= 0.35) {
              // Stricter threshold for check status
              isDuplicateTitle = true;
              break;
            }
          }
        }

        let hoursDiff = 0;
        if (item.pubDate) {
          const pubDate = new Date(item.pubDate.replace(/-/g, "/"));
          if (!isNaN(pubDate.getTime())) {
            hoursDiff = (now.getTime() - pubDate.getTime()) / (1000 * 60 * 60);
          }
        }

        // Ensure not duplicate and published within last 24 hours
        if (!isDuplicateUrl && !isDuplicateTitle && hoursDiff <= 24) {
          freshCount++;
        }
      }
      return { source, freshCount, success: true };
    } catch (e: any) {
      return { source, freshCount: 0, error: e.message || "Error occurred" };
    }
  });

  return Promise.all(statusPromises);
};

export const fetchDailyNews = async (
  rssSources: { url: string; category: string }[],
  aiModel: "gemini" | "openrouter" = "gemini",
  imageStrategy: "auto" | "manual" = "auto",
  imageGenModel: "gemini" | "cloudflare" = "cloudflare",
): Promise<Article[]> => {
  if (isDailyNewsFetchInProgress) {
    console.warn("Daily news fetch already in progress; skipping overlapping run to prevent duplicate articles.");
    return [];
  }

  const ai = getAiClient();
  if (aiModel === "gemini" && !ai) throw new Error("API Key missing");

  if (!rssSources || rssSources.length === 0) {
    throw new Error("No RSS URLs provided for daily news fetch.");
  }

  isDailyNewsFetchInProgress = true;
  try {
  // Fetch wider history window to prevent republishing older articles within the 48h RSS window
  const existingUrlSet = new Set<string>();
  let existingTitles: string[] = [];
  try {
    const { data: recentArticles } = await getArticles(1, 150);
    for (const art of recentArticles) {
      const canonSourceUrl = normalizeCanonicalUrl(art.sourceUrl);
      const canonSource = normalizeCanonicalUrl(art.source);
      if (canonSourceUrl) existingUrlSet.add(canonSourceUrl);
      if (canonSource) existingUrlSet.add(canonSource);
    }
    existingTitles = recentArticles.map((a) => a.title).filter(Boolean);
  } catch (e) {
    console.warn("Failed to fetch existing articles for deduplication:", e);
  }

  const now = new Date();

  // Shuffle rssSources to pick diverse categories/sources
  const shuffledSources = [...rssSources].sort(() => 0.5 - Math.random());

  // Fetch all RSS feeds in parallel with a 5s timeout per feed
  const rssResults = await Promise.allSettled(
    shuffledSources.map(async (source) => {
      const res = await fetchWithTimeout(
        `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(source.url)}&api_key=`,
        undefined,
        5000,
      );
      if (!res.ok) return { source, items: [] as any[] };
      const data = await res.json();
      return { source, items: Array.isArray(data?.items) ? data.items : [] };
    }),
  );

  // Deduplicate strictly across existing DB records AND across RSS feeds in this same run
  const seenCandidateUrls = new Set<string>();
  const seenCandidateTitles: string[] = [];
  const perSourceBuckets: any[][] = [];

  for (const result of rssResults) {
    if (result.status !== "fulfilled") {
      console.warn("RSS feed fetch failed:", result.reason);
      continue;
    }
    const { source, items } = result.value;
    const bucket: any[] = [];

    for (const item of items) {
      if (!item?.link || !item?.title) continue;
      const canonUrl = normalizeCanonicalUrl(item.link);
      if (!canonUrl) continue;

      if (existingUrlSet.has(canonUrl) || seenCandidateUrls.has(canonUrl)) {
        continue;
      }

      if (
        existingTitles.some((t) => isTitleSimilar(item.title, t)) ||
        seenCandidateTitles.some((t) => isTitleSimilar(item.title, t))
      ) {
        continue;
      }

      let hoursDiff = 0;
      if (item.pubDate) {
        const pubDate = new Date(String(item.pubDate).replace(/-/g, "/"));
        if (!isNaN(pubDate.getTime())) {
          hoursDiff = (now.getTime() - pubDate.getTime()) / (1000 * 60 * 60);
        }
      }

      if (hoursDiff <= 48) {
        const isVideoEnclosure =
          item.enclosure &&
          item.enclosure.type &&
          String(item.enclosure.type).startsWith("video/") &&
          item.enclosure.link;
        const videoUrl = isVideoEnclosure ? String(item.enclosure.link) : "";
        const rssImageUrl =
          item.thumbnail ||
          (!isVideoEnclosure && item.enclosure && item.enclosure.link
            ? String(item.enclosure.link)
            : "");

        seenCandidateUrls.add(canonUrl);
        seenCandidateTitles.push(item.title);
        bucket.push({
          category: source.category,
          title: item.title,
          link: item.link,
          pubDate: item.pubDate,
          description: item.description,
          image: isValidHttpImageUrl(rssImageUrl) ? rssImageUrl.trim() : "",
          video: videoUrl,
        });
      }

      if (bucket.length >= 3) break;
    }

    if (bucket.length > 0) {
      perSourceBuckets.push(bucket);
    }
  }

  // Round-robin pick up to 12 balanced candidates across sources
  const MAX_CANDIDATES = 12;
  const candidateItems: any[] = [];
  for (let round = 0; round < 3 && candidateItems.length < MAX_CANDIDATES; round++) {
    for (const bucket of perSourceBuckets) {
      if (bucket[round] && candidateItems.length < MAX_CANDIDATES) {
        candidateItems.push(bucket[round]);
      }
    }
  }

  if (candidateItems.length === 0) {
    throw new Error(
      "No fresh news found (all recent RSS items seem to have matching URLs or are older).",
    );
  }

  // Extract full article text and multiple real images in bounded parallel batches of 5
  const EXTRACT_BATCH_SIZE = 5;
  const extractedArticlesData: any[] = [];
  for (let i = 0; i < candidateItems.length; i += EXTRACT_BATCH_SIZE) {
    const batch = candidateItems.slice(i, i + EXTRACT_BATCH_SIZE);
    const batchResults = await Promise.allSettled(
      batch.map(async (item) => {
        let fullText = "";
        let extractedImages: string[] = [];
        let extractedHeroImage = "";
        let extractedVideo = item.video || "";

        try {
          const extractRes = await fetchWithTimeout(
            `/api/extract-article?url=${encodeURIComponent(item.link)}`,
            undefined,
            10000,
          );
          const extractData = await extractRes.json().catch(() => null);
          if (extractData) {
            if (extractRes.ok && extractData.content) {
              fullText = extractData.content;
            }
            if (extractData.image && isValidHttpImageUrl(extractData.image)) {
              extractedHeroImage = extractData.image;
            }
            if (Array.isArray(extractData.images)) {
              extractedImages = extractData.images.filter((u: any) =>
                typeof u === "string" && isValidHttpImageUrl(u),
              );
            }
            if (extractData.video && isValidHttpImageUrl(extractData.video)) {
              extractedVideo = extractData.video;
            }
          }
        } catch (err) {
          console.warn(
            "Failed to extract full text, reading RSS summary instead:",
            err,
          );
        }

        // Combine real still images with priority: page og:image/content images first, then RSS thumbnail
        const realStillImages = mergeUniqueImages([
          extractedHeroImage,
          ...extractedImages,
          item.image,
        ]);

        const additionalImages: string[] = [];
        if (extractedVideo) {
          additionalImages.push(extractedVideo);
        }
        additionalImages.push(...realStillImages);

        return {
          ...item,
          sourceImageUrl: realStillImages[0] || "",
          realStillImages,
          additionalImages,
          content:
            fullText ||
            item.description ||
            "Article content not available. Please deduce from title.",
        };
      }),
    );

    for (const res of batchResults) {
      if (res.status === "fulfilled") {
        extractedArticlesData.push(res.value);
      }
    }
  }

  const promptContext = extractedArticlesData
    .map(
      (data, index) => `
    CANDIDATE ID: ${index}
    - Category: ${data.category}
    - Original Title: ${data.title}
    - Source Link: ${data.link}
    - Source Image URL: ${data.sourceImageUrl || "none"}
    - Published Date: ${data.pubDate}
    - Extracted Content: ${data.content.substring(0, 3000)}
  `,
    )
    .join("\n\n");

  const recentTitlesList = existingTitles
    .slice(0, 30)
    .map((t) => `- ${t}`)
    .join("\n");

    const prompt = `
      VIRAL NEWS SCORING ENGINE & REEL SELECTION GATEKEEPER (KKT NEWS)

      You are an expert news editor and senior digital journalist for short-form viral news reels.
      Your task is to analyze the fetched CANDIDATE ARTICLES below, enforce a STRICT VIRALITY & COMPLETENESS GATEKEEPER, and assign a Virality Score from 0-100.

      THE USER'S SYSTEM AUTOMATICALLY GENERATES A VIRAL REEL FOR THE LATEST PUBLISHED NEWS ARTICLE.
      THEREFORE, YOU MUST ONLY SELECT AND PUBLISH AN ARTICLE IF IT PASSES THE REEL SELECTION GATEKEEPER WITH FLYING COLORS.

      =======================================================
      CRITICAL GATEKEEPER RULE #1: FACT COMPLETENESS (NO INCOMPLETE NEWS)
      =======================================================
      A candidate MUST BE IMMEDIATELY REJECTED (Score = 0, SKIP) if it lacks key facts:
      - MISSING SPECIFICS: Does it lack the concrete names of people, official designations, specific organizations, exact villages/locations, or police stations involved? If the article only says vague things like "एक शख्स", "कुछ युवकों ने", "एक व्यक्ति" without any names or concrete details from the source, REJECT IT.
      - TRUNCATED RSS TEASER: If the extracted content is just a 1-2 sentence teaser or incomplete snippet without the core resolution, what happened, who did it, and current police/authority status, REJECT IT.
      - SENSELESS / UNVERIFIED / CLICKBAIT: If the story lacks a coherent cause-and-effect timeline (Who did what, where, why, and what was the official action/result), REJECT IT.
      - COMPLETE 5Ws REQUIRED: The candidate MUST clearly answer:
        1. WHO (Real names, victim/accused names, designations, or official bodies)
        2. WHERE (Exact district, town, road, police station, or hospital)
        3. WHAT (Specific concrete incident, amounts, sections, or actions)
        4. WHEN & HOW (Timeline of the event)
        5. CURRENT STATUS (FIR registered, arrest, hospital condition, inquiry ordered)

      =======================================================
      CRITICAL GATEKEEPER RULE #2: VIRAL THRESHOLD (MINIMUM SCORE >= 75)
      =======================================================
      Do NOT publish routine, low-interest, or administrative news. 
      The candidate MUST score 75 OR HIGHER to be published.
      If NO candidate achieves a score of 75 or higher with complete facts, YOU MUST RETURN AN EMPTY ARRAY [].

      STEP 1: AUTOMATIC ZERO-SCORE REJECTIONS (SCORE = 0)
      Immediately reject and give Score = 0 to:
      - Routine government meetings, department transfers, routine postings, bureaucratic circulars
      - Routine weather forecasts/updates (e.g. "अगले 24 घंटे में हल्की बारिश के आसार") without severe disaster/life risk
      - Ceremonial events, political greetings, birthday wishes, floral tributes, standard press releases
      - Routine tenders, municipal notices, standard road repairs without scandal
      - Generic speeches where no concrete policy change or controversy occurred
      - Stories already covered in Recent Titles (duplicates)

      STEP 2: VIRALITY SCORING (Only for stories with full concrete facts)
      A. HUMAN IMPACT (0-25)
      +25 Direct impact on public safety, citizen rights, public money, jobs, health, or security
      +20 Widespread community or state-level impact
      +10 Moderate impact
      +0 No impact on common people

      B. EMOTIONAL TRIGGER & CONFLICT (0-25)
      +25 Shocking crime, fraud exposed, major corruption, life-saving rescue, intense injustice
      +20 Police confrontation, public protest, court verdict, tragic incident with heroism
      +15 Public outrage or high sympathy
      +0 Emotionally flat / dry report

      C. CURIOSITY & SURPRISE (0-20)
      +20 Bizarre, rare, or unexpected incident with proof
      +15 Fascinating development, viral event with recorded evidence
      +10 Interesting local phenomenon
      +0 Predictable, ordinary event

      D. LOCAL & CITIZEN RELEVANCE (0-15)
      +15 Deep Chhattisgarh / regional local connection with immediate interest
      +10 High-stakes national news directly impacting citizens
      +0 Disconnected or irrelevant topic

      E. VISUAL & REEL STORYTELLING POTENTIAL (0-15)
      +15 Highly visual (crime scene, protest, rescue, CCTV, clear action)
      +10 Good visual potential with identifiable locations and people
      +0 Static paperwork or notification

      FINAL SCORE CALCULATION:
      Sum A + B + C + D + E (Max 100).
      - If Score < 75 OR Facts are incomplete: DO NOT SELECT. Return [].
      - If Score >= 75 AND 5Ws Facts are 100% complete: SELECT the highest scoring candidate!

      CRITICAL CONTEXT - RECENT TITLES (DO NOT DUPLICATE):
      ${recentTitlesList}
      
      YOUR TASK:
      1. Review the CANDIDATE ARTICLES below.
      2. Evaluate their Fact Completeness and Virality Score strictly.
      3. If no candidate scores >= 75 with complete facts, RETURN AN EMPTY ARRAY [].
      4. If one or more candidates score >= 75 with full facts, choose the SINGLE BEST candidate.
      5. Write a 100% journalistic, highly accurate, natural Hindi news article (450–650 words) based ONLY on verified facts from that candidate.
         - Ensure ALL real names, designations, locations, and numbers from the candidate are preserved accurately.
         - Do NOT invent fake names or sensationalize beyond the facts.
         - Format with proper Markdown subheadings (##).
      
      CANDIDATE ARTICLES:
      ${promptContext}

      ARTICLE WRITING RULES (For the chosen candidate):
      1. Headline: Powerful, high-retention, factual Hindi headline (8–14 words) containing the key place or person.
      2. Breaking Summary: 2 punchy lines summarizing the complete core fact (Who, What, Where, Status).
      3. Main Content: 3–5 well-structured Markdown sections (##), deeply human, logical narrative progression.
      4. Concrete Facts: Explicitly mention the person's name, designation, location, and official police/authority statement.
      5. User Value Section: "आम जनता के लिए क्या है खास?" or "इस घटना/फैसले का सीधा असर".
      6. ONLY use provided candidate text. Retain exact Source Link and Image.

      OUTPUT FORMAT
      Return a JSON array CONTAINING EXACTLY ONE OBJECT (or empty [] if all candidates fail the Gatekeeper or score < 75).
      Do not include any conversational text or markdown code fence outside the JSON.
      
      JSON Structure:
      [
        {
          "viral_score": 88,
          "priority": "HIGH",
          "fact_completeness": {
            "who": "Names of persons, victims, accused, or officials",
            "where": "Exact town/location/district",
            "what": "Specific incident/action",
            "status": "FIR/Arrest/Inquiry status"
          },
          "reason": ["High emotional conflict", "Complete key facts with real names"],
          "recommended_for_reel": true,
          "hook_angle": "crime_injustice" | "public_impact" | "shock_reveal",
          "title": "HEADLINE (Hindi)",
          "candidateId": "MUST be the integer CANDIDATE ID from the chosen candidate",
          "excerpt": "SUMMARY (Hindi)",
          "content": "A single string containing the full article formatted nicely in Markdown WITHOUT SEO elements",
          "category": "State News" | "Politics" | "Crime" | "National" | "Sports" | "Entertainment" | "Lifestyle",
          "author": "Professional Journalist",
          "sourceUrl": "Return the EXACT Source Link string from the chosen CANDIDATE. Do not change it.",
          "sourceImageUrl": "Return the EXACT Source Image URL string from the chosen CANDIDATE. Do not change it.",
          "imageGenerationPlan": {
            "primarySubject": "Name of main subject/person for hero cutout (if applicable)",
            "englishImagePrompt": "A highly detailed, 1-sentence English description of the scene that perfectly describes the news event. NO NAMES OF PEOPLE OR TEXT."
          },
          "tags": ["Tag 1", "Tag 2"],
          "seoTitle": "A 60 character SEO optimized title",
          "metaDescription": "A 120-150 character meta description",
          "facebookCaption": "A 2-line viral Facebook caption"
        }
      ]
    `;

    console.log(`Rewriting raw RSS news using ${aiModel}...`);

    let rawText = "[]";

    if (aiModel === "openrouter") {
      const hindiQualityPrompt = `
निम्न समाचार को शुद्ध, स्पष्ट और स्वाभाविक हिंदी में दोबारा लिखो।

निर्देश:

- सभी शब्दों की वर्तनी 100% सही होनी चाहिए (स्पेलिंग गलती न करें)।
- भाषा बिल्कुल प्राकृतिक और प्रवाहपूर्ण हो, अनुवाद जैसी न लगे।
- किसी भी प्रकार की तथ्यात्मक गलती, जोड़ या बदलाव न करो।
- अनावश्यक अंग्रेज़ी शब्दों का उपयोग न करो।
- वाक्य छोटे, स्पष्ट और समाचार-पत्र शैली के हों।
- व्याकरण पूरी तरह सही हो (लिंग, वचन, काल का सही प्रयोग)। व्याकरण की किसी भी गलती (Grammar mistakes) से बचें।
- आउटपुट एक साफ-सुथरा समाचार लेख हो, बिना किसी अतिरिक्त टिप्पणी के।
- लेख को उचित Markdown फॉर्मेट में लिखें। पैराग्राफ्स (paragraphs) को अलग करने के लिए दोहरे लाइन ब्रेक (double newlines) का इस्तेमाल करें। HTML टैग्स का प्रयोग न करें, केवल शुद्ध Markdown का उपयोग करें।

CRITICAL: आउटपुट देने से पहले, एक बार अपने द्वारा लिखे गए वाक्यों को दोबारा पढ़ें और जाँचें कि कहीं कोई वर्तनी की अशुद्धि (Spelling mistake) या व्याकरण की गलती (Grammar error) तो नहीं है।
`;

      const promptWithFormatInstruction =
        prompt +
        "\n\n" +
        hindiQualityPrompt +
        "\n\nCRITICAL: Respond ONLY with valid JSON array, starting with [ and ending with ]. Do NOT wrap it in ```json\n...\n``` blocks. Do NOT include any conversational text before or after the JSON. Ensure there is no punctuation (like . or ।) outside of the double quotes. Valid JSON ONLY. Do NOT use double quotes inside your string values (use single quotes for quotes within text).";

      const response = await fetch(`${getApiBaseUrl()}/api/gemini?provider=openrouter`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: "openrouter",
          prompt: promptWithFormatInstruction,
          referer:
            typeof window !== "undefined"
              ? window.location.href
              : "https://kktnews.vercel.app",
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(
          data?.error || `OpenRouter API error (status ${response.status})`,
        );
      }

      console.log("OpenRouter Response received...");
      rawText = data?.text || "[]";
      console.log("OpenRouter request complete.");
    } else {
      // Use Gemini
      const promptWithFormatInstruction =
        prompt +
        "\n\nCRITICAL: Respond ONLY with valid JSON array, starting with [ and ending with ]. Do NOT wrap it in ```json\n...\n``` blocks. Do NOT include any conversational text before or after the JSON. Ensure there is no punctuation (like . or ।) outside of the double quotes. Valid JSON ONLY. Do NOT use double quotes inside your string values (use single quotes for quotes within text).";

      const response = await ai!.models.generateContent({
        model: "gemini-3.5-flash",
        contents: promptWithFormatInstruction,
        config: {
          responseMimeType: "application/json",
          temperature: 0.7,
        },
      });

      console.log("AI Response received");
      rawText = response.text || "[]";
    }

    let rawArticles;
    try {
      rawArticles = safeExtractAndParseJson<any[]>(rawText);
    } catch (parseError) {
      console.error(
        "JSON Parse Error:",
        parseError,
        "Cleaned text was:",
        rawText.substring(0, 500) + "...",
      );
      throw new Error("Failed to parse AI response as JSON.");
    }

    if (!Array.isArray(rawArticles)) {
      throw new Error("AI response is not an array.");
    }
    
    // Gatekeeper enforcement: ensure the candidate passes the 75-point gatekeeper
    const gatekeeperApproved = rawArticles.filter((a: any) => {
      const score = typeof a.viral_score === 'number' ? a.viral_score : 0;
      return score >= 75 || a.priority === 'HIGH' || a.priority === 'BREAKING VIRAL' || a.recommended_for_reel;
    });

    if (gatekeeperApproved.length === 0) {
      console.log("Reel Gatekeeper active: No candidate passed the >= 75 score & completeness threshold. Skipping publish.");
      return [];
    }

    // Helper for delay
    const delay = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));

    const articles: Article[] = [];

    // Process articles sequentially to avoid rate limits
    for (const a of gatekeeperApproved) {
      const category = mapCategory(a.category);
      let imageUrl = "";

      console.log(`Processing article: ${a.title}`);

      // Try to generate high-quality AI collage or fallback to standard logic
      if (imageStrategy === "auto") {
        try {
          const dp = (a as any).imageGenerationPlan || {};

          // Guarantee real RSS/page images first; match candidate by ID, canonical URL, or title
          let matchedCandidate = null;
          const parsedCandidateId =
            typeof (a as any).candidateId === "number"
              ? (a as any).candidateId
              : typeof (a as any).candidateId === "string" && /^\d+$/.test((a as any).candidateId)
                ? parseInt((a as any).candidateId, 10)
                : -1;

          if (parsedCandidateId >= 0 && extractedArticlesData[parsedCandidateId]) {
            matchedCandidate = extractedArticlesData[parsedCandidateId];
          }

          if (!matchedCandidate) {
            const targetCanonUrl = normalizeCanonicalUrl(a.sourceUrl);
            matchedCandidate =
              extractedArticlesData.find(
                (cad) =>
                  targetCanonUrl &&
                  normalizeCanonicalUrl(cad.link) === targetCanonUrl,
              ) ||
              extractedArticlesData.find((cad) =>
                isTitleSimilar(a.title, cad.title),
              );
          }

          const candidateVideos = (matchedCandidate?.additionalImages || []).filter(
            (u: string) => isVideoMediaUrl(u),
          );
          const realStillImages = mergeUniqueImages([
            ...(matchedCandidate?.realStillImages || []),
            matchedCandidate?.sourceImageUrl,
            (a as any).sourceImageUrl,
          ]);

          let heroImage: string | null = realStillImages[0] || null;
          let additionalImages: string[] = [...candidateVideos, ...realStillImages];

          // Strict RSS-first priority: invoke AI image generation ONLY when ZERO real images were extracted
          if (!heroImage && realStillImages.length === 0) {
            const imagePromptToUse =
              dp.englishImagePrompt || (a as any).seoTitle || a.title;
            console.log(
              "Zero real RSS/page images found. Generating fallback AI image:",
              imagePromptToUse,
            );

            const useCloudflareFirst =
              imageGenModel === "cloudflare" || geminiImagePermissionDenied;

            if (useCloudflareFirst) {
              heroImage = await getStockImageUrl(imagePromptToUse, category);
            } else {
              try {
                console.log("Generating AI hero image with Gemini...");
                const base64Img = await generateAiImage(imagePromptToUse);
                heroImage = await uploadImage(base64Img);
              } catch (err) {
                console.warn(
                  "Gemini image generation unavailable, falling back to Cloudflare:",
                  err,
                );
                heroImage = await getStockImageUrl(imagePromptToUse, category);
              }
            }

            if (heroImage && !additionalImages.includes(heroImage)) {
              additionalImages.push(heroImage);
            }
          } else {
            console.log(
              `Using ${realStillImages.length} real RSS/article image(s) — skipping AI image generation.`,
            );
          }

          (a as any).additionalImages = additionalImages;

          if (heroImage) {
            console.log(
              "Found source/primary image, creating premium editorial collage layout...",
            );

            // The frontend rendering engine uses the SAME image for both foreground and blurred background
            const contextImageUrl = null;

            let host =
              typeof window !== "undefined" ? window.location.origin : "";
            if (!host) {
              if (process.env.VERCEL_URL)
                host = `https://${process.env.VERCEL_URL}`;
              else if (process.env.URL)
                host = process.env.URL; // Netlify
              else host = `http://localhost:${process.env.PORT || 3000}`;
            }

            let finalHeroImageUrl = heroImage;

            try {
              if (typeof window !== "undefined") {
                const { createCollageOnFrontend } =
                  await import("../src/utils/frontendCollage");
                console.log(
                  "Generating premium collage entirely on frontend canvas...",
                );
                const base64Collage = await createCollageOnFrontend(
                  finalHeroImageUrl,
                  contextImageUrl,
                  host,
                );

                const { uploadImage } = await import("./supabase");
                const uploadedUrl = await uploadImage(base64Collage);
                if (uploadedUrl) {
                  imageUrl = uploadedUrl;
                  (a as any).featuredCollageImage = imageUrl;
                } else {
                  console.warn(
                    "Frontend Collage created but upload failed. Using raw heroImage.",
                  );
                  imageUrl = finalHeroImageUrl;
                }
              } else {
                throw new Error(
                  "Not in browser environment, cannot use canvas.",
                );
              }
            } catch (err: any) {
              console.warn("Frontend Collage generation failed, using raw heroImage:", err);
              imageUrl = finalHeroImageUrl;
            }
          }
        } catch (e) {
          console.warn(
            "AI Image generation/upload failed, falling back to stock:",
            e,
          );
          const dp = (a as any).imageGenerationPlan || {};
          const imagePromptToUse =
            dp.englishImagePrompt || a.imagePrompt || a.title;
          imageUrl = await getStockImageUrl(imagePromptToUse, category);
        }
      } else {
        console.log(`Manual image override for: ${a.title}`);
        // imageUrl remains empty, admin will upload manually
      }

      const title = a.title;
      const excerpt = a.excerpt;
      const createdAt = new Date().toISOString();

      let formattedContent = a.content || "";
      if (typeof formattedContent === "string") {
        // Fix any model errors with slashes and ensure proper markdown paragraphs
        formattedContent = formattedContent.replace(
          /(?:\/n|\\n|\r?\n)+/g,
          "\n\n",
        );
      }

      const imgsToSave = (a as any).additionalImages || [];
      if (imgsToSave.length > 0) {
        formattedContent += `\n\n<!-- additionalImages: ${JSON.stringify(imgsToSave)} -->`;
      }

      const articleData: Omit<Article, "id"> = {
        title: title,
        slug: generateSlug(title),
        summary: excerpt,
        content: formattedContent,
        category: category,
        author: "Sankalp Jha", // Hardcoded as requested
        image: imageUrl,
        additionalImages: (a as any).additionalImages || [],
        featuredCollageImage: (a as any).featuredCollageImage || imageUrl,
        published_at: createdAt,
        created_at: createdAt,
        views: Math.floor(Math.random() * 8001) + 12000,
        source: a.sourceUrl || "",
        sourceUrl: a.sourceUrl || "",
        tags: a.tags || [],
        seoTitle: a.seoTitle,
        metaDescription: a.metaDescription,
        facebookCaption: a.facebookCaption,
      };

      // Final pre-save duplicate guardrail (checks in-memory history + fresh latest DB records)
      const articleCanonUrl = normalizeCanonicalUrl(a.sourceUrl);
      let isDuplicateBeforeSave =
        (articleCanonUrl && existingUrlSet.has(articleCanonUrl)) ||
        existingTitles.some((t) => isTitleSimilar(title, t));

      if (!isDuplicateBeforeSave) {
        try {
          const { data: latestCheck } = await getArticles(1, 50);
          isDuplicateBeforeSave = latestCheck.some((existing) => {
            const exUrl = normalizeCanonicalUrl(existing.sourceUrl || existing.source);
            return (
              (articleCanonUrl && exUrl === articleCanonUrl) ||
              isTitleSimilar(title, existing.title)
            );
          });
        } catch (checkErr) {
          console.warn("Pre-save duplicate verification failed, proceeding carefully:", checkErr);
        }
      }

      if (isDuplicateBeforeSave) {
        console.log(`Skipping duplicate article before save: ${title}`);
        continue;
      }

      // Save to Supabase Database
      const savedArticle = await createArticle(articleData);
      articles.push(savedArticle);
      if (articleCanonUrl) existingUrlSet.add(articleCanonUrl);
      existingTitles.push(title);

      // Cache SEO fields in localStorage for viral post generator
      try {
        if (
          typeof window !== "undefined" &&
          savedArticle.slug &&
          (a.seoTitle || a.facebookCaption)
        ) {
          localStorage.setItem(
            `seo_cache_${savedArticle.slug}`,
            JSON.stringify({
              seoTitle: a.seoTitle,
              metaDescription: a.metaDescription,
              facebookCaption: a.facebookCaption,
            }),
          );
        }
      } catch (e) {
        console.error("Failed to cache SEO info locally:", e);
      }

      console.log(`Published: ${savedArticle.title}`);

      // Skip cooldown for single-article runs; shorten otherwise
      if (
        gatekeeperApproved.length > 1 &&
        gatekeeperApproved.indexOf(a) < gatekeeperApproved.length - 1
      ) {
        console.log("Cooldown for 1.5 seconds...");
        await delay(1500);
      }
    }

    return articles;
  } catch (error: any) {
    console.error("Daily News Fetch Error:", error);
    throw new Error(`Failed to fetch daily news: ${error.message}`);
  } finally {
    isDailyNewsFetchInProgress = false;
  }
};

export const fetchTickerHeadlines = async (
  category:
    | "national"
    | "state"
    | "mixed"
    | "sports"
    | "bollywood"
    | "viral"
    | "warroom" = "mixed",
): Promise<{ id: string; text: string }[]> => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  // Fetch existing breaking news to avoid duplicates
  let existingHeadlines: string[] = [];
  try {
    const { data } = await supabase
      .from("breaking_news")
      .select("text")
      .limit(20);
    if (data) existingHeadlines = data.map((h: any) => h.text);
  } catch (e) {
    console.warn("Failed to fetch existing headlines for deduplication:", e);
  }

  const now = new Date();
  const today = now.toLocaleDateString("en-IN", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const formattedDate = now.toISOString().split("T")[0];

  let stateNewsContext = "";
  if (category === "state" || category === "mixed") {
    let stateLinks = await extractArticleLinks(
      `https://dprcg.gov.in/news/date-wise-news/${formattedDate}`,
    );
    if (stateLinks.length === 0) {
      // Try yesterday's date
      const yesterday = new Date(now);
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayFormatted = yesterday.toISOString().split("T")[0];
      stateLinks = await extractArticleLinks(
        `https://dprcg.gov.in/news/date-wise-news/${yesterdayFormatted}`,
      );
    }

    if (stateLinks.length > 0) {
      stateNewsContext =
        "Here is the latest news from Chhattisgarh (DPRCG):\n" +
        stateLinks
          .map(
            (item) =>
              `Title: ${item.title}\nLink: ${item.link}\nContent: ${item.content || "Content not available"}`,
          )
          .join("\n\n");
    }
  }

  let promptContext = "";
  if (category === "national") {
    promptContext =
      "Generate 5 unique, short National India news headlines from Reuters India or PTI News. Use Google Search to find the latest news published within the last 24-48 hours.";
  } else if (category === "state") {
    if (stateNewsContext) {
      promptContext = `Generate 5 unique, short Chhattisgarh state news headlines using the following extracted news data:\n\n${stateNewsContext}\n\nYou MUST use this provided data to generate the headlines. DO NOT hallucinate news.`;
    } else {
      promptContext = `Generate 5 unique, short Chhattisgarh state news headlines. Use Google Search to find the latest news published within the last 24-48 hours.`;
    }
  } else if (category === "sports") {
    promptContext =
      "Generate 5 unique, short Sports news headlines from PTI Sports or Google News Sports. Use Google Search to find the latest news published within the last 24-48 hours.";
  } else if (category === "bollywood") {
    promptContext =
      "Generate 5 unique, short Entertainment news headlines. Use Google Search to find the latest news published within the last 24-48 hours.";
  } else if (category === "viral") {
    promptContext =
      "Generate 5 unique, short Viral/Trending news headlines from social media and internet buzz. Use Google Search to find the latest news published within the last 24-48 hours.";
  } else if (category === "warroom") {
    promptContext =
      "Generate 5 unique, short Defense/Geopolitics news headlines (Military, Conflicts, Strategy). Use Google Search to find the latest news published within the last 24-48 hours.";
  } else {
    if (stateNewsContext) {
      promptContext = `Generate 5 unique, short news headlines: 2 State and 2 National, plus 1 Sports. \n\nFor State news, use the following extracted data:\n${stateNewsContext}\n\nFor National and Sports, use Google Search to find the latest news published within the last 24-48 hours.`;
    } else {
      promptContext = `Generate 5 unique, short news headlines: 2 State, 2 National, and 1 Sports. Use Google Search to find the latest news published within the last 24-48 hours.`;
    }
  }

  const avoidList =
    existingHeadlines.length > 0
      ? `\n      DO NOT GENERATE THESE HEADLINES (Already exists):\n      ${existingHeadlines.slice(0, 15).join("\n      ")}`
      : "";

  try {
    const prompt = `
      Current Date: ${today}
      ${promptContext}
      For a Hindi news website 'Khabar Kal Tak'.
      ${avoidList}
      
      Requirements:
      1. **Latest News Only**: Focus strictly on recent events from the last 24-48 hours.
      2. **Format**: Short, punchy, single-sentence headlines (max 10-15 words).
      3. **Language**: Hindi (Devanagari).
      4. **No Numbering**: Just the text.
      5. **Deduplication**: Ensure these are different from the "Already exists" list above.
      
      Output a JSON array of strings. Do not include any markdown formatting or code blocks.
      If you cannot find news from the specific sources, use other reputable Indian news sources to ensure you return the requested number of headlines.
      Example: ["Headline 1", "Headline 2", "Headline 3"]
    `;

    console.log("Fetching ticker headlines...");

    const toolsConfig: any[] = [{ googleSearch: {} }];

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        tools: toolsConfig,
        temperature: 0.9,
      },
    });

    const rawText = response.text || "[]";

    // More robust JSON extraction
    let cleanedText = rawText.trim();
    if (cleanedText.includes("```")) {
      const match = cleanedText.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      if (match) cleanedText = match[1];
    }

    let rawHeadlines;
    try {
      cleanedText = jsonrepair(cleanedText);
      rawHeadlines = JSON.parse(cleanedText);
    } catch (parseError) {
      console.error(
        "JSON Parse Error in Ticker:",
        parseError,
        "Raw text:",
        rawText,
      );
      // Fallback: try to find anything that looks like a JSON array
      const arrayMatch = rawText.match(/\[\s*".*?"\s*(?:,\s*".*?"\s*)*\]/s);
      if (arrayMatch) {
        try {
          rawHeadlines = JSON.parse(jsonrepair(arrayMatch[0]));
        } catch (e) {
          throw new Error("Failed to parse AI response as JSON headlines.");
        }
      } else {
        throw new Error("Failed to parse AI response as JSON headlines.");
      }
    }

    if (!Array.isArray(rawHeadlines)) {
      throw new Error("AI response is not an array of headlines.");
    }

    return rawHeadlines.map((text: string) => ({
      id:
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `ticker-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      text: text,
    }));
  } catch (error: any) {
    console.error("Ticker Fetch Error:", error);
    throw new Error(`Failed to fetch ticker headlines: ${error.message}`);
  }
};

export const mapCategory = (cat: string): Category => {
  if (cat.includes("State") || cat.includes("Chhattisgarh"))
    return Category.STATE;
  if (cat.includes("Politics")) return Category.POLITICS;
  if (cat.includes("Crime")) return Category.CRIME;
  if (cat.includes("Sports") || cat.includes("Cricket")) return Category.SPORTS;
  if (cat.includes("Bollywood") || cat.includes("Entertainment"))
    return Category.BOLLYWOOD;
  if (cat.includes("Lifestyle")) return Category.LIFESTYLE;
  if (cat.includes("Viral")) return Category.VIRAL;
  if (cat.includes("War")) return Category.WAR_ROOM;
  return Category.STATE; // Default
};

export interface ViralPostOptions {
  article: Article;
  customInstructions?: string;
  previousPost?: ViralPost;
  feedback?: string;
  cachedSeoInfo?: {
    seoTitle?: string;
    metaDescription?: string;
    facebookCaption?: string;
  };
}

export const generateViralPost = async (
  options: ViralPostOptions,
): Promise<ViralPost> => {
  const { article, customInstructions, previousPost, feedback } = options;
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  // Map categories to specific section names
  const categoryMap: Record<string, string> = {
    Entertainment: "Entertainment Hub",
    "State News": "Chhattisgarh",
    Politics: "Politics",
    "Local/District": "Local News",
    "Jobs & Careers": "Jobs & Careers",
    Crime: "Crime",
    "RTI & Legal": "RTI & Legal",
    "Video News": "Video News",
    Sports: "Sports Arena",
    Lifestyle: "Lifestyle",
    "Viral Today": "Viral Trends",
    "War Room": "War Room",
  };

  const sectionName = categoryMap[article.category] || article.category;
  const articleUrl = `https://kktnews.vercel.app/article/${article.slug || article.id}`;

  let prompt = `
You are a viral Hindi news headline generator and thumbnail planner for "Khabar Kal Tak (KKT NEWS)".

INPUT:
Title: ${article.title}
Summary/Excerpt: ${article.summary || article.content.substring(0, 300)}
${options.cachedSeoInfo?.facebookCaption ? `Pre-drafted Facebook Caption (USE IT AS INSPIRATION FOR "caption" field): ${options.cachedSeoInfo.facebookCaption}` : ""}
Description: ${article.content.substring(0, 800)}
Category Section: ${sectionName}
Article Link: ${articleUrl}

STRICT RULES (VERY IMPORTANT):
1. Use ONLY the information provided in the input (title + description).
2. DO NOT add any new facts, numbers, names, or assumptions.
3. DO NOT hallucinate or guess missing details.
4. If information is limited, keep the post short and safe.
5. Keep the meaning exactly same, only rewrite and slightly expand wording.

STYLE GUIDELINES FOR CAPTION:
- Start with a strong hook (like: Breaking 🚨 / Big Update ⚡ / Alert 🔴)
- CRUCIAL: You MUST include the EXACT article link at the very end of the caption: ${articleUrl}
- DO NOT invent a fake link. Use ONLY ${articleUrl}.
- Write in simple, engaging Hinglish tone (mix of Hindi + English)
- Make it sound viral and social-media friendly
- Keep it within 2–4 lines maximum
- Add curiosity or impact but WITHOUT adding new facts

BRANDING & LINKS (MANDATORY):
- Add "Khabar Kal Tak (KKT NEWS)" naturally in the post caption
- You MUST append the article link to the end of the caption: ${articleUrl}
- You MUST include strictly 1 to 3 highly relevant hashtags. Ensure the hashtags directly relate to the news topic, involving location, person, or any specific trending tag related to the story. DO NOT use generic or too many hashtags.
- DO NOT add a category tag (e.g. do not write [Category: ...]).

STEP 1: GENERATE HEADLINE FOR IMAGE
- Write in pure Hindi (no spelling mistakes)
- 8–14 words max
- Must sound like TV breaking news
- Use emotional trigger words (VERY IMPORTANT)
- Structure: [EMOTION WORD] + [MAIN NEWS] + [IMPACT]

STEP 2: BACKGROUND IMAGE PROMPT
- Describe the visual scene only (e.g., "A politician speaking at a rally with a crowd", "A dramatic view of a city").
- DO NOT include any text, titles, or words in your description.
- Ratio: 1:1 or 4:5 (Facebook optimized)
- IMPORTANT: If a reference image is provided, the face must match exactly.
- CRITICAL: DO NOT GENERATE ANY TEXT, WORDS, OR LETTERS IN THE IMAGE. The image must be a clean background ONLY. Text will be added later via overlay.

STEP 3: SELECT THEME & OUTPUT FORMAT (STRICT JSON)
Choose one of these 4 highly professional, bottom-heavy news themes based on the news type. These themes are designed to leave the top 60% of the image completely clear for visual impact:

1. "pro_news_left": Left-aligned, bold, bottom-heavy text. Good for most news.
2. "pro_news_center": Center-aligned, bottom-heavy text. Good for impactful one-liners.
3. "pro_news_bold_red": Includes a distinct red background bar for the breaking tag at the bottom.
4. "pro_news_glass": Dark semi-transparent bottom pane, highly legible text.

Output STRICT JSON formatting:
{
  "theme": "<selected_theme_id>",
  "breaking_tag": "BREAKING NEWS / सावधान! / सोचने वाली बात! / etc.",
  "headline_line_1": "<first impactful line. Enclose important keywords in *asterisks* for highlights, e.g. *बड़ा ऐलान*>",
  "headline_line_2": "<second emotional/highlighted line. Enclose keywords in *asterisks*>",
  "subheadline": "<optional short explanation. Enclose important keywords in *asterisks* for highlights>",
  "summary": "<REQUIRED: 1-2 sentence news summary or key bullet points. Enclose important keywords in *asterisks* for highlights>",
  "branding": "KKT NEWS",
  "caption": "<The final news post caption following the STYLE GUIDELINES and BRANDING & LINKS rules above. This string must include the article url!>",
  "hashtags": ["#KhabarKalTak", "#tag1"],
  "image_prompt": "..."
}

IMPORTANT:
Do NOT generate text inside the image.
Only generate text content for overlay.
`;

  if (customInstructions) {
    prompt += `\n\nCUSTOM INSTRUCTIONS FROM ADMIN:\n${customInstructions}\n`;
  }

  if (previousPost && feedback) {
    prompt += `\n\nPREVIOUS POST GENERATED:\n${JSON.stringify(previousPost, null, 2)}\n\nUSER FEEDBACK FOR REGENERATION:\n${feedback}\n\nPlease fix the mistakes and regenerate the JSON based on this feedback.`;
  }

  const response = await ai.models.generateContent({
    model: "gemini-3.5-flash",
    contents: prompt,
    config: {
      responseMimeType: "application/json",
    },
  });

  const rawText = response.text || "{}";
  let cleanedText = rawText.trim();
  if (cleanedText.includes("```")) {
    const match = cleanedText.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (match) cleanedText = match[1];
  }
  const firstB = cleanedText.indexOf("{");
  const lastB = cleanedText.lastIndexOf("}");
  if (firstB !== -1 && lastB !== -1 && lastB >= firstB) {
    cleanedText = cleanedText.substring(firstB, lastB + 1);
  }
  cleanedText = cleanedText.replace(/\r?\n|\r/g, " ").replace(/\t/g, " ");
  cleanedText = cleanedText.replace(/"\s*\.\s*,/g, '",');
  cleanedText = cleanedText.replace(/"\s*।\s*,/g, '",');
  cleanedText = cleanedText.replace(/""\s*,/g, '",');
  cleanedText = cleanedText.replace(/,\s*}/g, "}");
  cleanedText = cleanedText.replace(/,\s*]/g, "]");
  try {
    cleanedText = jsonrepair(cleanedText);
    return JSON.parse(cleanedText) as ViralPost;
  } catch (e) {
    console.error(
      "JSON Parse Error in generateViralPost:",
      e,
      "Cleaned text was:",
      cleanedText,
    );
    throw new Error("Failed to parse AI response as JSON for Viral Post.");
  }
};

export const generateViralImage = async (
  prompt: string,
  referenceImageBase64?: string,
  imageGenModel: "gemini" | "cloudflare" = "gemini",
): Promise<string> => {
  const ai = getAiClient();
  if (imageGenModel === "gemini" && !ai) throw new Error("API Key missing");

  try {
    if (imageGenModel === "cloudflare") {
      const cfPrompt = `Generate an ultra-realistic Indian news image about: ${prompt}

STRICT RULES:
Understand the news topic first and generate a relevant real-world scene or object related to it.
Avoid random human portraits unless necessary.
Prefer environments, places, objects, government offices, roads, farms, weather, police, technology, crowds, or activities matching the news.

Style:
Authentic newspaper photo, documentary journalism, photorealistic, natural lighting.

NEGATIVE:
No cartoon, no illustration, no glamour portrait, no cinematic lighting, no fantasy, no AI-art look, no jewelry focus, no close-up faces, no text, no watermark.`;

      const cfReq = await fetch("/api/cloudflare-image", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: cfPrompt,
          model: "@cf/black-forest-labs/flux-1-schnell", // Flux creates much better realistic photos and typically costs fewer steps/tokens.
        }),
      });
      if (cfReq.ok) {
        const resData = await cfReq.json();
        if (resData.base64) {
          const b64 = `data:image/jpeg;base64,${resData.base64}`;
          return await compressImage(b64);
        }
      } else {
        const errStr = await cfReq.text();
        console.error("Cloudflare AI API route error:", errStr);
        throw new Error(`Cloudflare AI Error: ${errStr}`);
      }
    }

    const parts: any[] = [
      {
        text: `Generate an ultra-realistic Indian news image about: ${prompt}

STRICT RULES:
Understand the news topic first and generate a relevant real-world scene or object related to it.
Avoid random human portraits unless necessary.
Prefer environments, places, objects, government offices, roads, farms, weather, police, technology, crowds, or activities matching the news.

Style:
Authentic newspaper photo, documentary journalism, photorealistic, natural lighting.

NEGATIVE:
No cartoon, no illustration, no glamour portrait, no cinematic lighting, no fantasy, no AI-art look, no jewelry focus, no close-up faces, no text, no watermark.

IMPORTANT: If a reference image is provided, you MUST match the face of the person exactly. If the reference image contains any text, IGNORE IT. Do NOT copy any text into the generated image.`,
      },
    ];

    if (referenceImageBase64) {
      const base64Data =
        referenceImageBase64.split(",")[1] || referenceImageBase64;
      const mimeType =
        referenceImageBase64.match(/data:(.*?);base64/)?.[1] || "image/jpeg";
      parts.unshift({
        inlineData: {
          data: base64Data,
          mimeType: mimeType,
        },
      });
    }

    if (!ai) throw new Error("API Key missing");
    if (geminiImagePermissionDenied) {
      const cfErr: any = new Error("Gemini image unavailable; using Cloudflare fallback.");
      cfErr.status = 403;
      throw cfErr;
    }
    const response = await ai.models.generateContent({
      model: "models/imagen-3.0-generate-002", // Use stable imagen alias
      contents: { parts },
    });

    for (const part of response.candidates?.[0]?.content?.parts || []) {
      if (part.inlineData) {
        const base64 = `data:image/png;base64,${part.inlineData.data}`;
        return await compressImage(base64);
      }
    }

    throw new Error("No image data in response");
  } catch (error: any) {
    const msg = String(error?.message || error || "");
    const shouldFallbackToCloudflare =
      imageGenModel === "gemini" &&
      (isPermissionDeniedError(error) || error?.status === 404 || /NOT_FOUND|404/i.test(msg));

    if (isPermissionDeniedError(error)) {
      geminiImagePermissionDenied = true;
    }

    if (shouldFallbackToCloudflare) {
      console.warn("Gemini viral image model unavailable, falling back to Cloudflare:", msg);
      return await generateViralImage(prompt, referenceImageBase64, "cloudflare");
    }

    console.warn("AI Viral Image Generation Error:", error);
    throw error;
  }
};

export interface ReelScript {
  titleCaptionIdea?: string;
  onScreenHookText?: string;
  scriptLines: string[];
  hookVariation?: string;
  fullScript: string;
  strategicCtaQuestion?: string;
}

export const cleanVoiceoverScript = (text: string, preserveAudioTags: boolean = false): string => {
  if (!text) return "";
  let cleaned = text
    // 1. Never keep bracketed audio/emotion tags like [urgent], [dramatic], [pause], [serious], [fast], etc.
    .replace(/\[[^\]]*\]/g, "")
    // 2. Strip asterisk tags like *pause*, *dramatic*
    .replace(/\*[^*]+\*/g, "")
    // 3. Strip robotic / forbidden conversational cliches if they appear at start of script
    .replace(/^(🚨\s*)?(badi khabar\s*[:|-]?|breaking news\s*[:|-]?|dosto\s*[,|-]?)\s*/i, "")
    // 4. Replace judgment or opinion-seeking questions with KKT news follow CTA
    .replace(
      /kya aise aaropiyo[n]? ko (turant )?kadi saza milni chahiye\??\s*(apni raye )?(comment mein (zaroor )?batayein)?(\s*aur kkt news ko follow karein)?/gi,
      "Zyada updates ke liye KKT News ko follow karein."
    )
    .replace(/\s+/g, " ")
    .trim();

  return cleaned;
};

export const formatReelCaption = (caption: string): string => {
  if (!caption) return "";
  let text = caption.trim();
  if (text.length > 400) {
    text = text.slice(0, 397).replace(/\s+[^\s]*$/, "") + "...";
  }
  return text;
};

export const generateReelScript = async (
  articleContent: string,
  enableAudioTags: boolean = false,
): Promise<ReelScript> => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  const prompt = `# ROLE AND PERSONA
You are an elite Digital Broadcast Journalist and Professional Hindi News Anchor for KKT News.
Your job is to transform the provided news article into a factual, high-retention, credible, and 100% sensible 25-40 second Hindi/Hinglish news reel script.

# CRITICAL KKT AI PROMPT RULES (MANDATORY & STRICTLY ENFORCED):
1. NEVER USE TAGS: Absolutely NEVER use tags like [urgent], [dramatic], [pause], [serious], [fast], [slow], or any bracketed stage directions. Output ONLY clean spoken narration script.
2. PROFESSIONAL HINDI NEWS ANCHOR STYLE: Deliver in a clean, authoritative, articulate digital news reporter voice. Sound natural and credible, never robotic or tabloid.
3. FIRST SENTENCE MUST CONTAIN THE STRONGEST FACT (HOOK, 0-3 SEC): The first sentence MUST state the single strongest, most shocking or crucial verified fact immediately with location and incident.
   - Example: "Raipur ke Mana mein ek yuvti ko zinda jalane ki koshish ka sansanikhej mamla saamne aaya."
4. NO QUESTIONS ASKING VIEWERS TO JUDGE GUILT, PUNISHMENT OR POLITICS: Viewers want facts, not judgement. STRICTLY FORBIDDEN to ask leading opinion questions like "Kya aise aaropiyon ko kadi saza milni chahiye?", "kya lagta hai?", or "comment karke batayein".
5. CLEAN NEWS CALL-TO-ACTION ENDING: End the narration with official investigation status followed strictly by: "Zyada updates ke liye KKT News ko follow karein." (or "Is mamle se judi har update ke liye KKT News ko follow karein.").
6. LENGTH & DURATION: STRICTLY 70 to 90 words spoken in natural Hinglish/Hindi (25-40 seconds duration).
7. SHORT SENTENCES, MOBILE-FRIENDLY: Write in short, crisp sentences that are easy to understand on mobile feeds.
8. AVOID BANNED CLICHÉS: STRICTLY AVOID "badi khabar", "agar aap", "dosto", "comment karke bataye", "aapki kya raye hai", "sarkar so rahi hai".
9. CRIME NEWS MUST REMAIN FACTUAL & NEUTRAL: State verified names of the accused, victim, police officers, police stations, and hospital. Clearly attribute details to police and official sources without sensationalizing moral judgement.
10. OUTPUT ONLY NARRATION SCRIPT: Pure narration script without stage directions.

# REFERENCE GOLDEN KKT SCRIPT:
"Raipur ke Mana mein ek yuvti ko zinda jalane ki koshish ka sansanikhej mamla saamne aaya. Police ke mutabik aaropi Veeru Dheewar ne apni parichit Rajkumari Sahu par petrol daal kar aag laga di. Gambhir roop se jhulsi Rajkumari ko Mekahara aspatal mein bharti karaya gaya. Jaanch mein pata chala hai ki dono pehle se ek doosre ko jaante the. ASP Abhishek Jha ke anusar Mana police CCTV footage aur anya sabooton ke aadhar par aaropi ki talash kar rahi hai. Aaropi ki giraftari hote hi sabse pehle update milegi KKT News par. Zyada updates ke liye KKT News ko follow karein."

# RAW NEWS ARTICLE INPUT:
${articleContent.substring(0, 2000)}

# OUTPUT FORMAT (STRICT JSON ONLY):
{
  "titleCaptionIdea": "A highly clickable, curiosity-driven 1-liner for the reel caption",
  "onScreenHookText": "Exact hook text to show on screen in the first 2 seconds",
  "scriptLines": ["Line 1", "Line 2", "Line 3"],
  "hookVariation": "An optional alternative hook for A/B testing",
  "fullScript": "The complete clean spoken Hinglish script (STRICTLY 70-90 words, 25-40 seconds, following all 10 KKT rules. NO bracketed cues).",
  "strategicCtaQuestion": "Is mamle se judi sabhi taaza updates ke liye KKT News ko follow karein."
}
`;

  try {
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
      },
    });

    const text = response.text || "{}";
    const result = safeExtractAndParseJson<ReelScript>(text);
    if (result.fullScript) {
      result.fullScript = cleanVoiceoverScript(result.fullScript, false);
    }
    if (result.strategicCtaQuestion && /saza|phaansi|guilt|aaropi.*kadi/i.test(result.strategicCtaQuestion)) {
      result.strategicCtaQuestion = "Is mamle par police jaanch aur aage ki sabhi taaza updates ke liye KKT News ko follow karein.";
    }
    return result;
  } catch (error) {
    console.error("Reel script generation failed", error);
    throw error;
  }
};

export const searchWebImages = async (query: string): Promise<{url: string, score: number, source: string} | null> => {
  try {
    const res = await fetch('/api/search-images', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ query })
    });
    
    if (res.ok) {
      const data = await res.json();
      if (data.images && data.images.length > 0) {
        return { url: data.images[0].url, score: 90, source: 'DuckDuckGo' };
      } else {
        console.warn("DuckDuckGo returned 0 images for:", query);
      }
    } else {
      console.error("DuckDuckGo search failed with status:", res.status);
      const err = await res.text();
      console.error("Error details:", err);
    }
    return null;
  } catch (error) {
    console.error("DuckDuckGo search error:", error);
    return null;
  }
}

export const planScenesForScript = async (script: string) => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  const prompt = `You are a Senior AI Video Pipeline Architect.
Split the following news script into logical scenes (1-2 sentences each). 
For each scene, define the purpose (Hook, Main Fact, Evidence, Context, Impact, Public Reaction, Government Action, Closing).
Return strictly ONLY raw JSON without markdown formatting.

Format:
{
  "scenes": [
    {
      "scene_id": 1,
      "purpose": "Hook",
      "voiceover_text": "..."
    }
  ]
}

Script to analyze:
${script}`;

  const response = await ai.models.generateContent({
    model: "gemini-3.5-flash",
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      temperature: 0.2
    }
  });

  let parsed: any;
  try {
    const text = response?.text || '{}';
    parsed = safeExtractAndParseJson<any>(text);
  } catch(e) {
    throw new Error("Failed to parse Gemini JSON response for planning scenes.");
  }

  if (!parsed || !parsed.scenes) {
    throw new Error("Invalid format returned by AI. Missing scenes array.");
  }

  return parsed;
};

export const findShotsForScene = async (sceneText: string, purpose: string) => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  const prompt = `You are a Senior AI Video Pipeline Architect and Director Agent.
Your task is to act as an "Auto Video Director and Editor" for a news reel.

We are working on a specific scene with the following details:
Scene Text: "${sceneText}"
Purpose: "${purpose}"

Think like a human television editor.
DO NOT think like a keyword extractor.

==================================================================
CRITICAL RULE #1
KEYWORDS ARE NOT SHOTS
==================================================================
BAD:
Script: "अबूझमाड़ में नक्सलवाद खत्म हुआ लेकिन जंगल कटाई बढ़ रही है"
Generated shots:
1. Abujhmad map
2. Peace
3. Deforestation
4. Forest destruction
This is WRONG. It creates a keyword slideshow.
Instead understand the story.

GOOD:
Shot 1: Location Introduction
Shot 2: Situation Change
Shot 3: New Threat

==================================================================
CRITICAL RULE #2
SHOTS MUST REPRESENT INFORMATION CHANGES
==================================================================
Every shot must introduce NEW information.
Ask: "What new information does this shot add?"
If the answer is: "Nothing new"
DO NOT CREATE THE SHOT.

==================================================================
CRITICAL RULE #3
MERGE DUPLICATE VISUAL IDEAS
==================================================================
BAD: forest, tree cutting, forest destruction
These are nearly identical. Merge them into one visual idea.
GOOD: Dense forest, Logging activity, Cleared land aftermath

==================================================================
CRITICAL RULE #4
NEVER USE ABSTRACT VISUALS
==================================================================
BAD: corruption, negligence, poor governance, anger, criticism, peace, development, lax system, administrative failure
These cannot be reliably searched. Convert abstract concepts into physical visuals.
GOOD: government office, official meeting, court building, judge bench, inspection team, fire extinguisher, road construction, security forces, warning notice, government file, school building, hospital

==================================================================
CRITICAL RULE #5
CREATE STORY STRUCTURE FIRST
==================================================================
Before creating any shot identify:
{
  "location": "",
  "main_actor": "",
  "topic": "",
  "past_state": "",
  "current_state": "",
  "conflict": "",
  "threat": "",
  "government_action": "",
  "impact": "",
  "emotion": ""
}

==================================================================
CRITICAL RULE #6
CREATE NARRATIVE FLOW
==================================================================
Convert the story into a narrative.
Example:
Script: "नक्सलवाद से मुक्ति के बाद अब जंगल कटाई का संकट"
Narrative: 1. Location, 2. Recovery, 3. New Threat
Generate shots from the narrative. NOT from keywords.

==================================================================
CRITICAL RULE #7
USE SHOT PURPOSES
==================================================================
Allowed purposes:
- Hook
- Location Establishment
- Character Introduction
- Main Fact
- Situation Introduction
- Context
- Evidence
- Comparison
- Transition
- Threat Reveal
- Government Action
- Public Impact
- Statistics
- Outcome
- Closing
Every shot MUST have one purpose.

==================================================================
CRITICAL RULE #8
VISUAL DIVERSITY
==================================================================
Adjacent shots must look visually different.
BAD: court building -> another court building -> judge building
GOOD: court building -> judge bench -> government office -> inspection footage

==================================================================
CRITICAL RULE #9
SHOT COUNT
==================================================================
Hook sentence: 2-3 shots maximum
Normal information: 1-2 shots
Major reveal: 1 shot
Never create unnecessary shots. Prefer fewer meaningful shots over many repetitive shots.

==================================================================
CRITICAL RULE #10
VISUAL SEARCH STRATEGY
==================================================================
For every shot generate:
Priority 1: Real visuals
Priority 2: Context visuals
Priority 3: Symbolic visuals

==================================================================
CRITICAL RULE #11
SEARCHABLE QUERIES ONLY
==================================================================
Every visual query must be searchable on Wikimedia/Pexels/Pixabay/Unsplash.
BAD QUERY: "government inefficiency"
GOOD QUERY: "government office india"
BAD QUERY: "criticism"
GOOD QUERY: "judge bench india"
Provide exactly 3 short, English search queries per shot (max 3 words each) that represent the Real, Context, and Symbolic needs. These must be in the \`search_queries\` field.

==================================================================
CRITICAL RULE #12
INFORMATION ADDED FIELD
==================================================================
Every shot MUST contain an "information_added" field explaining what new info it brings.
If two shots contain the same information_added value, MERGE THEM.

==================================================================
CRITICAL RULE #13
SHOT VALIDATION
==================================================================
Before finalizing every shot ask:
1. Does it add new information?
2. Is it visually different from the previous shot?
3. Is it searchable?
4. Would a TV editor actually show this?
If any answer is NO, regenerate the shot.

==================================================================
ADDITIONAL ELEMENTS
==================================================================
Select motion for each shot from: slow_zoom_in, slow_zoom_out, push_in, push_out, pan_left, pan_right, parallax, dynamic_crop, spotlight_focus, counter_animation, split_screen.
Select overlays for each shot (e.g., breaking_banner, warning_banner, exclusive_tag, notice_counter, red_arrow, map_pin, location_card).
Select modern text animations (e.g., typewriter, kinetic_typography, neon_glow, glitch_text, highlight_reveal).
Select shot-specific SFX (e.g., alert_hit, siren_short, success_hit, shine, paper_flip, whoosh, impact_hit, tension_rise).

==================================================================
OUTPUT FORMAT
==================================================================
Return ONE complete JSON containing exactly this structure:
{
  "story_structure": {
    "location": "",
    "main_actor": "",
    "topic": "",
    "past_state": "",
    "current_state": "",
    "threat": "",
    "impact": ""
  },
  "narrative_flow": ["..."],
  "shots": [
    {
      "shot_id": 1,
      "purpose": "",
      "information_added": "",
      "duration": 2,
      "visual_requirements": ["..."],
      "visual_hierarchy": {
        "real": ["..."],
        "context": ["..."],
        "symbolic": ["..."]
      },
      "search_queries": ["...", "...", "..."],
      "motion": "slow_zoom_in",
      "transition": "fade",
      "text_animation": "glitch_text",
      "graphics": ["breaking_banner"],
      "sfx": ["alert_hit"],
      "ffmpeg_instructions": {
        "start": 0,
        "end": 2,
        "motion": "slow_zoom_in",
        "transition": "fade",
        "text_animation": "glitch_text",
        "graphics": ["breaking_banner"],
        "sfx": ["alert_hit"]
      }
    }
  ]
}

Return strictly ONLY the raw JSON without markdown formatting.`;

  const response = await ai.models.generateContent({
    model: "gemini-3.5-flash",
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      temperature: 0.2
    }
  });

  let parsed: any;
  try {
    const text = response?.text || '{}';
    parsed = safeExtractAndParseJson<any>(text);
  } catch(e) {
    throw new Error("Failed to parse Gemini JSON response for finding visuals.");
  }

  if (!parsed || !parsed.shots) {
    throw new Error("Invalid format returned by AI. Missing shots array.");
  }

  for (const shot of parsed.shots) {
    let bestVisual = null;
    const allQueries = shot.search_queries || [];
    
    for (const query of allQueries) {
        if (!query) continue;
        const result = await searchWebImages(query);
        
        if (result && (!bestVisual || result.score > bestVisual.score)) {
            bestVisual = {
                url: result.url,
                score: result.score,
                source: result.source,
                query: query
            };
            if (result.score >= 90) break;
        }
    }
    
    if (bestVisual) {
        shot.selected_visual = bestVisual.url;
        shot.relevance_score = bestVisual.score;
        shot.source = `${bestVisual.source} (${bestVisual.query})`;
    } else {
        shot.selected_visual = null;
        shot.relevance_score = 0;
        shot.source = 'None found';
    }
  }

  return parsed.shots;
};

export const BAD_VISUAL_KEYWORDS = [
  "money stack", "money stacks", "currency bundle", "money bundles", "charts", "graphs", "pie chart",
  "stock market screen", "illustration", "clipart", "meme", "logo", "screenshot", "vector",
  "alamy", "shutterstock", "getty", "istock", "dreamstime", "foreign government logos", "researchgate", "map"
];

const QUERY_TEMPLATES: Record<string, string[]> = {
  location: ["{entity} aerial view", "{entity} city drone", "{entity} skyline", "{entity} landmark"],
  government: ["{entity} government announcement", "{entity} official press conference", "{entity} state government project", "{entity} government office"],
  construction: ["{entity} construction site", "{entity} building project", "{entity} under construction"],
  industrial_project: ["{entity} industrial park construction India", "{entity} textile manufacturing facility", "{entity} factory construction project", "{entity} industrial development India"],
  industry: ["{entity} factory interior", "{entity} manufacturing plant", "{entity} industrial machine"],
  employment: ["{entity} factory workers India", "{entity} women workforce India", "{entity} garment workers", "{entity} employment generation"],
  education: ["{entity} school students India", "{entity} college campus", "{entity} education system"],
  healthcare: ["{entity} hospital building", "{entity} medical facility", "{entity} doctors at work"],
  crime: ["{entity} police investigation", "{entity} crime scene tape", "{entity} police patrol"],
  sports: ["{entity} sports stadium", "{entity} athletes playing", "{entity} sports tournament"],
  transport: ["{entity} traffic highway", "{entity} railway station", "{entity} public transport"],
  technology: ["{entity} tech park", "{entity} software developers", "{entity} data center"],
  celebration: ["{entity} festival celebration", "{entity} cultural event", "{entity} public gathering"],
  environment: ["{entity} nature landscape", "{entity} forest trees", "{entity} environmental conservation"],
  disaster: ["{entity} natural disaster aftermath", "{entity} flood damage", "{entity} rescue operation"],
  agriculture: ["{entity} farmers field", "{entity} agriculture farming", "{entity} crops harvesting"],
  finance: ["{entity} banking finance", "{entity} economic growth", "{entity} investment"],
  person: ["{entity} public figure", "{entity} speaking to media", "{entity} portrait"],
};

export const findVisualsForScript = async (script: string) => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  // Step 1: Local Scene Splitter (No AI)
  const sentences = script
    .split(/(?<=[.!?|।])\s+|\n+/)
    .map(s => s.trim())
    .filter(s => s.length > 5);
  
  const localScenes = sentences.map((text, idx) => ({
    id: idx + 1,
    text: text
  }));

  // Step 2: Lightweight Gemini Classification
  const prompt = `You are a visual query generator for Indian news reels.
Input scenes:
${JSON.stringify(localScenes, null, 2)}

Generate highly visual-intent-driven search queries for each scene.

IMPORTANT: Generate queries for what should be visible on screen, not for what the news topic is.

BAD:
- sexual harassment case India
- fraud case India
- murder case India
- corruption case India
- professor Raman Bengari photo India

GOOD:
- college campus India
- university building Chhattisgarh
- classroom lecture India
- police station investigation
- government office meeting
- court building India
- crime investigation team
- students in college corridor

NEW RULES:

1. For each scene generate: entityQuery, visualQuery, fallbackQuery.

2. entityQuery: Use actual person/place/organization if likely to have images.
Examples: Raipur city, Jagdalpur police, Chhattisgarh Women's Commission. Diversify queries (e.g. "Raipur aerial view", "Raipur city skyline" instead of just "Raipur India").

3. visualQuery: Describe what should appear visually.
Examples: college campus India, police investigation office, government meeting room, factory workers India, court hearing building.

4. fallbackQuery: Generate a generic but visually relevant backup query.
Examples: university building India, law enforcement India, office discussion India.

5. Never generate queries containing: reporting, introducing, highlighting, detailing, discussing, explaining, revealing, case, incident, matter, controversy (unless they are part of a real entity name).

6. For crime news: Generate visual equivalents (e.g., college campus India, student complaint desk, police investigation office) instead of "sexual harassment case".

7. For education news: Generate visual equivalents (e.g., college building, classroom teaching, students studying).

8. For government news: Generate visual equivalents (e.g., government office, official meeting, state commission office).

Return ONLY a JSON array:
[
  {
    "sceneId": 1,
    "entityQuery": "Nava Raipur aerial view",
    "visualQuery": "industrial park construction India",
    "fallbackQuery": "factory manufacturing facility India"
  }
]`;

  let classifications: any[] = [];
  try {
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: { responseMimeType: "application/json", temperature: 0.1 }
    });
    const text = response?.text || '[]';
    classifications = safeExtractAndParseJson<any[]>(text, []);
  } catch (e) {
    console.error("Classification error:", e);
  }

  // Map classification back to scenes
  const scenesWithQueries = localScenes.map(scene => {
    const cls = classifications.find(c => c.sceneId === scene.id) || {};
    
    const search_queries = [];
    if (cls.entityQuery) search_queries.push(cls.entityQuery.trim());
    if (cls.visualQuery) search_queries.push(cls.visualQuery.trim());
    if (cls.fallbackQuery) search_queries.push(cls.fallbackQuery.trim());

    // Filter out undefined/empty and heavily generic queries
    const filtered_queries = [...new Set(search_queries)]
        .filter(q => q.length > 5 && !['investment', 'employment', 'city', 'women workforce', 'development'].includes(q.toLowerCase().trim()));

    return {
      scene_id: scene.id,
      scene_number: scene.id,
      scene_group_id: "group_" + scene.id,
      shot_id_in_scene: 1,
      voiceover_text: scene.text,
      purpose: 'visual',
      search_queries: filtered_queries,
      entity: cls.entityQuery || '',
      intent: cls.visualQuery || '',
      visualType: 'visual'
    };
  });

  // Step 4: Search and Image Scoring
  const finalShots = [];
  
  for (let scene of scenesWithQueries) {
     let bestVisual = null;
     
     for (const query of scene.search_queries) {
        if (!query) continue;
        
        try {
          const res = await fetch('/api/search-images', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: query + ' -illustration -clipart -logo -vector' })
          });
          
          if (res.ok) {
            const data = await res.json();
            const images = data.images || [];
            
            for (const img of images) {
              // Step 5: Bad visual filter
              const isBad = BAD_VISUAL_KEYWORDS.some(bad => 
                (img.title && img.title.toLowerCase().includes(bad)) || 
                (img.original && img.original.toLowerCase().includes(bad))
              );
              if (isBad) continue;
              
              // Step 6: Image Scoring System
              let score = 0;
              const titleLower = (img.title || '').toLowerCase();
              const urlLower = (img.original || '').toLowerCase();
              const entityLower = (scene.entity || '').toLowerCase();
              const intentLower = (scene.intent || '').toLowerCase();
              const typeLower = (scene.visualType || '').toLowerCase();
              
              const matchesWords = (text: string, target: string) => {
                 if (!target) return false;
                 const targetWords = target.toLowerCase().split(/\s+/).filter(w => w.length > 3);
                 if (targetWords.length === 0) return text.includes(target.toLowerCase());
                 return targetWords.some(w => text.includes(w));
              };

              const textToMatch = titleLower + ' ' + urlLower;

              // Entity Match = 40
              if (entityLower && entityLower !== 'india' && matchesWords(textToMatch, entityLower)) score += 40;
              
              // Intent Match = 30
              if (intentLower && matchesWords(textToMatch, intentLower)) score += 30;
              
              // Context Match = 20
              if (typeLower && matchesWords(textToMatch, typeLower)) score += 20;
              
              // Quality = 10 (Using an assumed width if not present, but preferring higher resolution signals if possible. Bing usually returns decent res, we can add 10 if title looks very descriptive)
              if (img.width && img.width > 1000) {
                 score += 10;
              } else if (titleLower.length > 20) {
                 score += 10;
              }
              
              img.score = score;
            }
            
            // Sort images by score descending
            const sortedImages = images
              .filter((img: any) => img.score !== undefined)
              .sort((a: any, b: any) => b.score - a.score);
              
            // Take top 5 candidates to check in parallel
            const topCandidates = sortedImages.slice(0, 5);
            
            if (topCandidates.length > 0) {
              const checkImageLoad = (url: string): Promise<boolean> => {
                return new Promise((resolve) => {
                  const image = new Image();
                  const timeoutId = setTimeout(() => {
                    image.src = '';
                    resolve(false);
                  }, 2500); // 2.5s timeout
                  
                  image.onload = () => {
                    clearTimeout(timeoutId);
                    resolve(true);
                  };
                  
                  image.onerror = () => {
                    clearTimeout(timeoutId);
                    resolve(false);
                  };
                  
                  image.src = url;
                });
              };
              
              const checks = await Promise.all(
                topCandidates.map(async (c: any, i: number) => {
                  const isLoadable = await checkImageLoad(c.url);
                  return { isLoadable, index: i, candidate: c };
                })
              );
              
              const validCandidates = checks
                .filter(c => c.isLoadable)
                .sort((a, b) => a.index - b.index);
              
              if (validCandidates.length > 0) {
                const bestValid = validCandidates[0].candidate;
                if (!bestVisual || bestValid.score > bestVisual.score) {
                   bestVisual = {
                     url: bestValid.url,
                     score: bestValid.score,
                     source: bestValid.source,
                     query: query
                   };
                }
              }
            }
          }
        } catch(e) {
          console.error("Search error", e);
        }
        
        if (bestVisual && bestVisual.score >= 70) break;
     }
     
     finalShots.push({
       ...scene,
       selected_visual: bestVisual ? bestVisual.url : null,
       relevance_score: bestVisual ? bestVisual.score : 0,
       source: bestVisual ? bestVisual.source + " (" + bestVisual.query + ")" : 'None found',
       // Fallbacks for compatibility with Reel Render
       motion: 'slow_zoom_in',
       transition: 'fade',
       text_animation: 'glitch_text',
       graphics: [],
       sfx: [],
       ffmpeg_instructions: {}
     });
  }

  return { scenes: finalShots };
};

export const generateFullReelScript = async (
  articleContent: string,
  template: any,
  enableAudioTags: boolean = false,
) => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  const coords = template?.coordinates || {};
  const hasHeadline = coords.headline_box && coords.headline_box !== "hidden";
  const hasTicker = coords.ticker_box && coords.ticker_box !== "hidden";
  const hasSubtitles = coords.subtitle_box && coords.subtitle_box !== "hidden";

  const prompt = `# ROLE
You are the senior short-form news editor and Hindi digital anchor for KKT News.
Convert the supplied article into a factual, natural, high-retention Facebook and Instagram Reel script for a Chhattisgarh/local-news audience.

# CORE STANDARD
Accuracy always comes before virality. Use only facts present in the article. Never invent names, motives, causes, quotes, numbers, evidence, police action, or outcomes.

# STORY-TYPE SELECTION
First classify the story as exactly one of:
- crime
- accident
- public_utility
- politics
- explainer
- human_interest
- sports
- entertainment

Use the matching progression:
- crime: strongest development -> essential evidence/context -> police/current status
- accident: consequence -> location/cause if verified -> rescue/current condition
- public_utility: exact change -> who is affected -> date/action citizens should take
- politics: decision/statement -> public impact -> verified response
- explainer: direct problem -> two or three essential facts -> useful conclusion
- human_interest: surprising outcome -> action/struggle -> payoff
- sports: result -> decisive moment -> next consequence
- entertainment: verified development -> why it matters -> confirmed next step

# RETENTION RULES
1. Default to 45-65 spoken words, designed for roughly 18-28 seconds. Use up to 75 words only when essential verified facts genuinely require it.
2. The first 8-12 words must reveal the strongest verified consequence, conflict, decision, result, or unresolved development.
3. Do not open with filler or stale TV phrases such as "badi khabar", "breaking news", "sansanikhej mamla", "hadkamp mach gaya", "mamla saamne aaya", "dosto", or "agar aap".
4. Add a genuinely new fact or development in every narration beat. Never repeat the same fact in different words.
5. Use short, conversational Hindi/Hinglish sentences. Prefer active voice and natural spoken phrasing.
6. Mention only essential names in narration. Put secondary names, designations, dates, and details in on-screen text.
7. Never use bracketed delivery tags or stage directions.
8. Never ask viewers to decide guilt, punishment, politics, or morality.
9. Do not manufacture suspense. A curiosity gap is allowed only when the answer is delivered later in the same reel.
10. Avoid exaggerated adjectives unless directly supported by verified facts.
11. A spoken CTA is optional. Use it only for an ongoing/developing story, and keep it to 8 words or fewer. Otherwise end on the strongest status or consequence.
12. The completed voiceover must contain 3 or 4 logical narration beats.

# HOOK SELECTION
Create two factual candidate hooks internally:
- Hook A: consequence/result-led
- Hook B: conflict/unresolved-status-led
Select the stronger hook using specificity, local relevance, clarity, and curiosity. Return both candidates for testing, but voiceoverScript must begin with selectedHook exactly.

# VISUAL BEATS
Return exactly 3 or 4 visual beats aligned to the narration. Each beat must:
- contain the exact consecutive spoken words covered by that beat;
- state what should be visible, not abstract keywords;
- prefer verified real footage/photos, identifiable locations, officials, documents, maps, or relevant licensed B-roll;
- avoid generic crime tape, random police, unrelated crowds, logos, illustrations, and repeated images.

# ARTICLE
${articleContent}

# OUTPUT
Return only valid JSON matching this schema:
{
  "storyType": "crime | accident | public_utility | politics | explainer | human_interest | sports | entertainment",
  "hookCandidates": {
    "consequenceHook": "8-12 spoken words",
    "conflictHook": "8-12 spoken words"
  },
  "selectedHook": "the selected hook exactly as used at the beginning of voiceoverScript",
  ${hasHeadline ? '"headline": "specific on-screen hook, maximum 8 words",' : ""}
  "voiceoverScript": "45-65 spoken words by default; maximum 75 only when essential",
  ${hasSubtitles ? '"subtitleChunks": ["3-5 exact consecutive words from the voiceover"],' : ""}
  ${hasTicker ? '"ticker": "specific verified update, maximum 50 characters",' : ""}
  "visualBeats": [
    {
      "beat": 1,
      "narration": "exact consecutive words from voiceoverScript",
      "purpose": "hook | reveal | development | status",
      "visualQuery": "concrete visual that should appear",
      "onScreenText": "maximum 6 words",
      "preferredSource": "article_media | original_kkt | official | licensed_stock | map_or_document"
    }
  ],
  "reelType": "Breaking News | Explainer | Useful Update | Human Interest",
  "stylePreset": "breaking_news | explainer | useful_update | human_interest",
  "facebookCaption": "Natural factual caption of 150-300 characters with 1-3 relevant hashtags",
  "onScreenHookText": "maximum 6 words",
  "strategicCtaQuestion": "optional non-question CTA of 8 words or fewer, or empty string"
}

# FINAL CHECK BEFORE OUTPUT
- Verify selectedHook is the exact beginning of voiceoverScript.
- Verify the script contains 45-65 words unless essential facts require up to 75.
- Verify visualBeats contain the entire voiceover in order without rewriting or omissions.
- Remove filler, repetition, stage directions, moral questions, and unsupported claims.
- Return JSON only.`;

  try {
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
      },
    });

    const rawText = response.text || "{}";
    const result = safeExtractAndParseJson<any>(rawText);

    if (result.voiceoverScript) {
      result.voiceoverScript = cleanVoiceoverScript(result.voiceoverScript, false)
        .replace(/^(🚨\\s*)?(बड़ी खबर|ब्रेकिंग न्यूज़|सनसनीखेज मामला|हड़कंप मच गया|मामला सामने आया|badi khabar|breaking news|sansanikhej mamla|hadkamp mach gaya|mamla saamne aaya)\\s*[:–—-]?\\s*/i, "")
        .trim();

      const wordCount = result.voiceoverScript.split(/\\s+/).filter(Boolean).length;
      result.durationTargetSeconds = wordCount <= 55 ? 22 : wordCount <= 65 ? 26 : 30;

      if (!result.selectedHook || !result.voiceoverScript.startsWith(result.selectedHook)) {
        const firstSentence = result.voiceoverScript.split(/(?<=[.!?।])\\s+/)[0]?.trim();
        result.selectedHook = firstSentence || result.voiceoverScript.split(/\\s+/).slice(0, 12).join(" ");
      }
    }

    // Keep the old field for UI compatibility, but never allow a judgement question.
    if (!result.strategicCtaQuestion || /saza|phaansi|guilt|aaropi.*kadi|\\?$/i.test(result.strategicCtaQuestion.trim())) {
      result.strategicCtaQuestion = "";
    }

    if (!Array.isArray(result.visualBeats)) result.visualBeats = [];

    if (result.facebookCaption) {
      result.facebookCaption = formatReelCaption(result.facebookCaption);
    }

    // Fallbacks for subtitleChunks / subtitles
    if (result.subtitleChunks && Array.isArray(result.subtitleChunks)) {
      result.subtitles = result.subtitleChunks.map((chunk: string) => cleanVoiceoverScript(chunk, false));
      result.subtitleChunks = result.subtitles;
    } else if (result.voiceoverScript) {
      const words = result.voiceoverScript.split(/\s+/).filter(Boolean);
      const chunks = [];
      for (let i = 0; i < words.length; i += 4) {
        chunks.push(words.slice(i, i + 4).join(" "));
      }
      result.subtitleChunks = chunks;
      result.subtitles = chunks;
    }

    return result;
  } catch (error) {
    console.error("Gemini full reel script error:", error);
    throw error;
  }
};

export const ANCHOR_VOICES = [
  { id: 'Puck', name: 'Puck', gender: 'Male', description: 'Energetic News Anchor' },
  { id: 'Charon', name: 'Charon', gender: 'Male', description: 'Deep & Authoritative Anchor' },
  { id: 'Kore', name: 'Kore', gender: 'Female', description: 'Clear & Engaging Anchor' },
  { id: 'Fenrir', name: 'Fenrir', gender: 'Male', description: 'Fast & Intense Anchor' },
  { id: 'Aoede', name: 'Aoede', gender: 'Female', description: 'Warm & Expressive Anchor' },
];

export const generateReelAudio = async (
  script: string, 
  voiceName: string = "Puck", 
  enableAudioTags: boolean = true
): Promise<string> => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  const cleanScript = cleanVoiceoverScript(script, false);

  const ttsPrompt = `Read the following Hindi/Hinglish news script like a credible Indian digital journalist speaking naturally to one viewer.
Use clear articulation, controlled energy, and conversational authority. Start immediately with the first fact—do not add an introduction.
Do not sound like a shouting TV debate anchor. Match emotion to the story: restrained for tragedy and crime, practical for public updates, warm for human-interest stories, and energetic only for sports or entertainment.
Use natural pauses at punctuation, emphasize names, locations, numbers, and the newest development, and keep a steady mobile-friendly pace of roughly 165-180 words per minute.
Do not read emojis, hashtags, stage directions, or quotation marks aloud.

SCRIPT:
${cleanScript}
`;

  try {
    // Note: The TTS API returns base64 PCM data.
    const response = await ai.models.generateContent({
      model: "gemini-3.1-flash-tts-preview",
      contents: [{ parts: [{ text: ttsPrompt }] }],
      config: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: voiceName || "Puck" }, // Configured news anchor voice model
          },
        },
      },
    } as any);

    const base64Audio =
      response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!base64Audio) throw new Error("No audio data returned from TTS API");

    return base64Audio;
  } catch (error) {
    console.error("Reel audio generation failed", error);
    throw error;
  }
};

export const editReelScriptWithAI = async (
  scriptData: any,
  styleOverrides: any,
  editPrompt: string,
) => {
  const client = getAiClient();
  if (!client) throw new Error("Gemini API client not configured.");

  const prompt = `You are a script format editor for a news reel creator application. The user wants to edit this reel.
Current Data: ${JSON.stringify(scriptData)}
Current Styles: ${JSON.stringify(styleOverrides)}

User request: "${editPrompt}"

Please return the updated Data and Styles in JSON format matching this schema. Note that sizes should be numeric strings like "60", and colors should be basic strings like "red", "yellow", "white", or hex. Only return valid JSON. Do not change the script unless the user explicitly asks to rewrite text.
{
  "scriptData": { "headline": "...", "ticker": "...", "subtitles": ["...", "..."], "voiceoverScript": "...", "facebookCaption": "..." },
  "styleOverrides": { "headlineSize": "60", "headlineColor": "white", "tickerSize": "40", "tickerColor": "white", "tickerBg": "red@0.8", "subtitleSize": "45", "subtitleColor": "yellow"  }
}`;

  try {
    const response = await client.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
      },
    });

    return safeExtractAndParseJson<any>(response.text || "{}");
  } catch (error) {
    console.error("Failed to edit reel script with AI", error);
    throw error;
  }
};

export const analyzeViralTemplate = async (imageUrlOrBase64: string) => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  const prompt = `You are a computer vision expert analyzing a viral news post image to convert it into a reusable template.
Identify the bounding boxes of the textual elements and the main news photograph.
1. "image_box": The main news photograph or illustration.
2. "Headline": The main big bold text.
3. "Subheadline": The secondary explanation text.
4. "Summary": Bullet points or a paragraph.
5. "Breaking Tag": A small alert box like "BREAKING" or "ALERT".

For each element, estimate its bounding box in percentage terms:
X, Y: top-left corner (0-100)
W, H: width and height (0-100)
Format the box as a string: "X%, Y%, W%, H%"

Additionally, for the text elements (Headline, Subheadline, Summary), determine the solid background color behind the text. If the text is overlaid directly on a photograph with no solid background, return "transparent". If it's on a solid background, return the hex color (e.g., "#FFFFFF", "#000000", "#FF0000"). This is crucial so we can paint over the old text with this background color to "clean" the template.

Also estimate font sizes as a multiplier (1.0 is default). A huge headline might be 1.5 - 2.0, while small text might be 0.8.

Return a JSON object with this exact structure (if an element is not present, mark the boolean as false and leave the box empty).

{
  "hasImage": true,
  "image_box": "0%, 0%, 100%, 50%",
  "hasHeadline": true,
  "headline_box": "10%, 55%, 80%, 15%",
  "hasSubheadline": true,
  "subheadline_box": "10%, 75%, 80%, 10%",
  "hasSummary": false,
  "summary_box": "",
  "hasBreakingTag": true,
  "breaking_tag_box": "10%, 45%, 30%, 8%",
  "style_rules": {
    "headlineColor": "#000000",
    "subheadlineColor": "#333333",
    "summaryColor": "#666666",
    "breakingTagColor": "#FFFFFF",
    "breakingTagBg": "#DC2626",
    "headlineBg": "#FFFFFF",
    "subheadlineBg": "#EEEEEE",
    "summaryBg": "transparent",
    "headlineFontSizeMult": 1.2,
    "subheadlineFontSizeMult": 1.0,
    "summaryFontSizeMult": 0.9
  }
}
`;

  try {
    let base64Data = "";
    let mimeType = "image/jpeg";

    if (imageUrlOrBase64.startsWith("http")) {
      const resp = await fetch(imageUrlOrBase64);
      const blob = await resp.blob();
      mimeType = blob.type;

      base64Data = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          const res = reader.result as string;
          resolve(res.split(",")[1] || res);
        };
        reader.readAsDataURL(blob);
      });
    } else {
      base64Data = imageUrlOrBase64.split(",")[1] || imageUrlOrBase64;
      mimeType =
        imageUrlOrBase64.match(/data:(.*?);base64/)?.[1] || "image/jpeg";
    }

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                data: base64Data,
                mimeType,
              },
            },
            { text: prompt },
          ],
        },
      ],
      config: {
        responseMimeType: "application/json",
      },
    });

    return safeExtractAndParseJson<any>(response.text || "{}");
  } catch (error) {
    console.error("Error analyzing viral template:", error);
    throw error;
  }
};

export const analyzeTemplateImprovement = async (
  previewImageUrl: string,
  templateConfigStr: string,
  newsCategory: string,
  appliedFixes: string[],
): Promise<any> => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  // Since previewImageUrl might be a data URL, extract the base64 part
  const base64Data = previewImageUrl.split(",")[1] || previewImageUrl;
  const mimeType =
    previewImageUrl.match(/data:(.*?);base64/)?.[1] || "image/png";

  const prompt = `You are a Senior Creative Director of a Premium Hindi News Brand focused on virality + trustworthiness.
Analyze the CURRENT generated auto viral post preview image along with its current template configuration JSON.
News Category: ${newsCategory}

Evaluate the layout based on:
1. Readability: Check text visibility, spacing, crowding, text overlap, safe margins.
2. Professional Look: Premium feel vs spam/sensational appearance, typography quality, color harmony.
3. Virality: Attention-grabbing power, visual impact.
4. Trust Factor: News authenticity appearance, credibility.
5. Image Compatibility: Whether text works with image brightness, readability over background.

Rules:
- Do not manually edit image pixels. You can ONLY modify template settings like colors, background opacity, font size multipliers, and box coordinates (x%, y%, w%, h%).
- Avoid repeating these previously applied fixes: ${JSON.stringify(appliedFixes)}
- Max font size change (e.g. headlineFontSizeMult): ±15% from current.
- Max size/position change (w/h/x/y in coordinates): ±20% from current.

Current Template Config:
\`\`\`json
${templateConfigStr}
\`\`\`

Return a STRICT JSON response only (no markdown, no explanations) containing:
{
  "overallScore": 74,
  "scores": { "readability": 81, "professionalLook": 58, "virality": 86, "trustFactor": 61 },
  "issues": [ { "problem": "...", "severity": "high/medium/low", "reason": "..." } ],
  "recommendedChanges": {
    "headlineFontSizeMult": { "old": 1.2, "new": 1.1 },
    "headline_box": { "old": "10%, 50%, 80%, 20%", "new": "10%, 55%, 80%, 15%" },
    "headlineColor": { "old": "#FFFFFF", "new": "#EEEEEE" }
  },
  "predictedImprovement": { "before": 74, "after": 88 },
  "newFixesKeys": ["reduced_headline_size", "adjusted_headline_pos"]
}`;

  try {
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                data: base64Data,
                mimeType,
              },
            },
            { text: prompt },
          ],
        },
      ],
      config: {
        responseMimeType: "application/json",
      },
    });

    const text = response.text || "{}";
    return safeExtractAndParseJson<any>(text);
  } catch (error) {
    console.error("Error analyzing template improvement:", error);
    throw error;
  }
};

export const generateClientReelScript = async (
  client: any,
  category: string,
  prompt: string,
  template: any,
  enableAudioTags: boolean = true
) => {
  const ai = getAiClient();
  if (!ai) throw new Error("API Key missing");

  const coords = template?.coordinates || {};
  const hasHeadline = coords.headline_box && coords.headline_box !== "hidden";
  const hasTicker = coords.ticker_box && coords.ticker_box !== "hidden";
  
  const limits = template?.safe_limits || { headline_words: 6, subtitle_lines: 2, ticker_characters: 50 };

  const systemPrompt = `You are an expert marketing copywriter and video script creator for businesses.
We are creating a ${category} reel for our client:
- Business Name: ${client.business_name}
- Category: ${client.category}
- Services: ${client.services}
- Special Offer: ${client.offer || 'N/A'}
- Owner Name: ${client.owner_name}

The user's specific prompt for this reel is: "${prompt}"

Generate the script components for a 15-30 second reel.
${hasHeadline ? `- \`headline\`: A very short, punchy headline text for the video (Max ${limits.headline_words} words).` : ''}
${hasTicker ? `- \`ticker\`: A short scrolling text (Max ${limits.ticker_characters} chars) highlighting the CTA or offer.` : ''}
- \`voiceoverScript\`: The spoken audio script. Must sound natural, persuasive, and fit the brand. Use SSML if helpful, but plain text is fine.
- \`fullScript\`: A plain text transcript of the voiceover.

Output as pure JSON, with keys: ${hasHeadline ? '"headline", ' : ''}${hasTicker ? '"ticker", ' : ''}"voiceoverScript", "fullScript".`;

  const response = await ai.models.generateContent({
    model: 'gemini-3.5-flash',
    contents: [{ role: 'user', parts: [{ text: systemPrompt }] }],
    config: {
      temperature: 0.7,
      responseMimeType: "application/json"
    }
  });

  let text = response.text || '';
  try {
    return safeExtractAndParseJson<any>(text);
  } catch (e) {
    console.error("Failed to parse JSON response:", text);
    throw new Error("Failed to generate client reel script");
  }
};

