export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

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
    "HTTP-Referer": typeof referer === "string" && /^https?:\/\//i.test(referer) ? referer : "https://kktnews.vercel.app",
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
