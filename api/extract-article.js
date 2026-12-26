import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    let { url } = req.query;
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'URL is required' });
    }
    
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      url = 'https://' + url;
    }
    
    const MAX_IMAGES = 6;
    const BAD_IMAGE_PATTERNS = /(?:logo|avatar|icon|spinner|placeholder|loading|pixel|tracking|tracker|analytics|beacon|spacer|blank\.|1x1|sprite|emoji|smiley|author|profile-pic|badge|button|social|whatsapp|facebook|twitter|telegram|instagram|youtube|share|play-btn|play-icon|subscribe|banner-ad|doubleclick|googlesyndication|adserver|ads\/|gravatar|default-thumb)/i;

    const toAbsoluteHttpUrl = (raw, base) => {
      if (!raw || typeof raw !== 'string') return '';
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:') || trimmed.startsWith('javascript:')) {
        return '';
      }
      try {
        const resolved = new URL(trimmed, base);
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return '';
        return resolved.href;
      } catch {
        return '';
      }
    };

    const pickBestSrcFromSrcset = (srcset) => {
      if (!srcset || typeof srcset !== 'string') return '';
      const candidates = srcset
        .split(',')
        .map((entry) => {
          const parts = entry.trim().split(/\s+/);
          const candidateUrl = parts[0] || '';
          const descriptor = parts[1] || '';
          let score = 0;
          if (descriptor.endsWith('w')) {
            score = parseInt(descriptor, 10) || 0;
          } else if (descriptor.endsWith('x')) {
            score = (parseFloat(descriptor) || 1) * 1000;
          }
          return { url: candidateUrl, score };
        })
        .filter((c) => c.url);
      if (candidates.length === 0) return '';
      candidates.sort((a, b) => b.score - a.score);
      return candidates[0].url;
    };

    const normalizeImageKey = (imgUrl) => {
      try {
        const u = new URL(imgUrl);
        return `${u.hostname.replace(/^www\./, '').toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
      } catch {
        return imgUrl.split('?')[0].toLowerCase();
      }
    };

    const isUsableArticleImage = (absUrl, el) => {
      if (!absUrl) return false;
      const lower = absUrl.toLowerCase();
      if (lower.endsWith('.svg') || lower.endsWith('.ico') || lower.includes('.svg?')) return false;
      if (BAD_IMAGE_PATTERNS.test(lower)) return false;

      if (el) {
        const cls = (el.getAttribute('class') || '').toLowerCase();
        const alt = (el.getAttribute('alt') || '').toLowerCase();
        if (/(?:logo|avatar|icon|emoji|badge|social|share|author|sprite)/i.test(cls)) return false;
        if (/(?:^|\s)(?:logo|icon|avatar)(?:\s|$)/i.test(alt)) return false;

        const w = parseInt(el.getAttribute('width') || '', 10);
        const h = parseInt(el.getAttribute('height') || '', 10);
        if ((Number.isFinite(w) && w > 0 && w < 180) || (Number.isFinite(h) && h > 0 && h < 120)) {
          return false;
        }
      }
      return true;
    };

    const getElementImageUrl = (el, base) => {
      if (!el) return '';
      const rawCandidates = [
        el.getAttribute('data-original'),
        el.getAttribute('data-lazy-src'),
        el.getAttribute('data-src'),
        el.getAttribute('data-url'),
        pickBestSrcFromSrcset(el.getAttribute('data-srcset') || el.getAttribute('srcset') || ''),
        el.getAttribute('src'),
      ];
      for (const raw of rawCandidates) {
        const abs = toAbsoluteHttpUrl(raw, base);
        if (abs && isUsableArticleImage(abs, el)) {
          return abs;
        }
      }
      return '';
    };

    const fetchWithFallback = async (targetUrl) => {
      const proxies = ['none', 'twitterbot', 'facebookbot', 'googlebot', 'jina', 'allorigins', 'corsproxy', 'codetabs', 'archive'];
      let lastErrorText = '';

      for (const proxy of proxies) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 2500);

        try {
          let fetchUrl = targetUrl;
          let headers = undefined;

          if (proxy === 'none') {
            headers = {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
              "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
              "Accept-Language": "en-US,en;q=0.9",
              "Cache-Control": "no-cache",
              "Pragma": "no-cache",
              "Sec-Ch-Ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
              "Sec-Ch-Ua-Mobile": "?0",
              "Sec-Ch-Ua-Platform": '"Windows"',
              "Sec-Fetch-Dest": "document",
              "Sec-Fetch-Mode": "navigate",
              "Sec-Fetch-Site": "none",
              "Sec-Fetch-User": "?1",
              "Upgrade-Insecure-Requests": "1"
            };
          } else if (proxy === 'twitterbot') {
            headers = {
              "User-Agent": "Twitterbot/1.0",
              "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
            };
          } else if (proxy === 'facebookbot') {
            headers = {
              "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
              "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
            };
          } else if (proxy === 'googlebot') {
            headers = {
              "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
              "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
              "X-Forwarded-For": "66.249.66.1"
            };
          } else if (proxy === 'jina') {
            fetchUrl = `https://r.jina.ai/${targetUrl}`;
            headers = {
              "Accept": "text/html",
              "X-Return-Format": "html"
            };
          } else if (proxy === 'allorigins') {
            fetchUrl = `https://api.allorigins.win/raw?url=${encodeURIComponent(targetUrl)}`;
          } else if (proxy === 'corsproxy') {
            fetchUrl = `https://corsproxy.io/?${encodeURIComponent(targetUrl)}`;
          } else if (proxy === 'codetabs') {
            fetchUrl = `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(targetUrl)}`;
          } else if (proxy === 'archive') {
            fetchUrl = `https://web.archive.org/web/2/${targetUrl}`;
          }

          const response = await fetch(fetchUrl, {
            signal: controller.signal,
            headers
          });

          clearTimeout(timeoutId);

          if (response.ok) {
            const html = await response.text();

            // Check if the successful response is actually a bot protection page
            if (html.includes('captcha-delivery') ||
                html.includes('Please enable JS and disable any ad blocker') ||
                html.includes('Enable JavaScript and cookies to continue') ||
                html.includes('Just a moment...')) {
              lastErrorText = 'Blocked by bot protection';
              continue;
            }

            return html;
          }

          lastErrorText = await response.text().catch(() => 'No error text');

          if (response.status === 404 && proxy === 'none') {
            break;
          }
        } catch (error) {
          clearTimeout(timeoutId);
          let errorMsg = error.message;
          if (error.name === 'AbortError') {
            errorMsg = 'Connection timed out';
          } else if (error.cause) {
            errorMsg += ` (${error.cause.message || error.cause.code})`;
          }
          lastErrorText = errorMsg;
        }
      }

      throw new Error(`Failed to fetch URL. Last error: ${lastErrorText}`);
    };

    const html = await fetchWithFallback(url);

    // If it's markdown from Jina
    if (!html.trim().startsWith('<') && html.includes('](')) {
      let title = "Extracted Article";
      const titleMatch = html.match(/^#\s+(.+)/m);
      if (titleMatch) {
        title = titleMatch[1];
      }

      const images = [];
      const seenKeys = new Set();
      const imgRegex = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g;
      let match;
      while ((match = imgRegex.exec(html)) !== null && images.length < MAX_IMAGES) {
        const absUrl = toAbsoluteHttpUrl(match[1], url);
        if (!absUrl || !isUsableArticleImage(absUrl, null)) continue;
        const key = normalizeImageKey(absUrl);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          images.push(absUrl);
        }
      }

      return res.status(200).json({
        title: title,
        content: html,
        length: html.length,
        excerpt: html.substring(0, 200) + "...",
        image: images[0] || '',
        images: images
      });
    }

    const doc = new JSDOM(html, { url });

    // Extract video if present
    let videoUrl = '';
    const ogVideo = doc.window.document.querySelector('meta[property="og:video"], meta[property="og:video:secure_url"], meta[property="twitter:player"]');
    if (ogVideo) {
      videoUrl = ogVideo.getAttribute('content') || '';
    } else {
      const videoElements = doc.window.document.querySelectorAll('video source, video');
      for (const v of Array.from(videoElements)) {
        const src = v.getAttribute('src');
        if (src) {
          videoUrl = src;
          break;
        }
      }
    }
    videoUrl = toAbsoluteHttpUrl(videoUrl, url);

    // Collect up to MAX_IMAGES unique, clean real images (meta tags first, then in-article images)
    const images = [];
    const seenImageKeys = new Set();
    const pushUniqueImage = (rawUrl, el = null) => {
      if (images.length >= MAX_IMAGES) return;
      const absUrl = toAbsoluteHttpUrl(rawUrl, url);
      if (!absUrl || !isUsableArticleImage(absUrl, el)) return;
      const key = normalizeImageKey(absUrl);
      if (!seenImageKeys.has(key)) {
        seenImageKeys.add(key);
        images.push(absUrl);
      }
    };

    const metaSelectors = [
      'meta[property="og:image"]',
      'meta[property="og:image:secure_url"]',
      'meta[name="twitter:image"]',
      'meta[property="twitter:image"]',
      'meta[name="twitter:image:src"]'
    ];
    for (const sel of metaSelectors) {
      const els = doc.window.document.querySelectorAll(sel);
      for (const m of Array.from(els)) {
        pushUniqueImage(m.getAttribute('content') || '');
      }
    }

    // Main content container images
    const contentImgs = doc.window.document.querySelectorAll(
      'article img, main img, figure img, .post-content img, .entry-content img, .article-content img, .story-content img, .content img'
    );
    for (const img of Array.from(contentImgs)) {
      if (images.length >= MAX_IMAGES) break;
      const candidate = getElementImageUrl(img, url);
      if (candidate) pushUniqueImage(candidate, img);
    }

    // Fallback scan across page images only if no images found yet
    if (images.length === 0) {
      const allImgs = doc.window.document.querySelectorAll('img');
      for (const img of Array.from(allImgs)) {
        if (images.length >= MAX_IMAGES) break;
        const candidate = getElementImageUrl(img, url);
        if (candidate) pushUniqueImage(candidate, img);
      }
    }

    const imageUrl = images[0] || '';

    const reader = new Readability(doc.window.document);
    const article = reader.parse();

    if (!article) {
      return res.status(400).json({ error: 'Failed to extract article content', image: imageUrl, images, video: videoUrl });
    }

    res.status(200).json({
      title: article.title,
      content: article.textContent.replace(/\s+/g, ' ').trim(),
      length: article.length,
      excerpt: article.excerpt,
      image: imageUrl,
      images: images,
      video: videoUrl
    });
  } catch (error) {
    console.error('Error extracting article:', error);
    res.status(500).json({ error: error.message || 'Failed to extract article' });
  }
}
