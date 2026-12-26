import fetch from 'node-fetch';

export default async function handler(req: any, res: any) {
  const url = req.query.url;
  if (!url || typeof url !== 'string') return res.status(400).json({ error: 'url required' });

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return res.status(400).json({ error: 'Invalid URL protocol' });
    }
  } catch {
    return res.status(400).json({ error: 'Invalid URL' });
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(parsedUrl.href, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        'Referer': `${parsedUrl.origin}/`,
      }
    });

    if (!response.ok) {
      return res.status(response.status).json({ error: `Failed to fetch image (${response.status})` });
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('image/')) {
      return res.status(415).json({ error: `URL did not return an image (got ${contentType || 'unknown'})` });
    }

    const arrayBuffer = await response.arrayBuffer();
    const base64 = Buffer.from(arrayBuffer).toString('base64');

    return res.status(200).json({
      base64,
      contentType: contentType.split(';')[0].trim() || 'image/jpeg'
    });
  } catch (err: any) {
    const msg = err?.name === 'AbortError' ? 'Image proxy request timed out' : (err?.message || 'Failed to proxy image');
    return res.status(500).json({ error: msg });
  } finally {
    clearTimeout(timeoutId);
  }
}
