export function kalibrrJobId(rawUrl?: string | null): string | undefined {
  if (!rawUrl) return;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || !/(^|\.)kalibrr\.(com|id)$/i.test(url.hostname)) return;
    return url.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?c\/[^/]+\/jobs\/(\d{1,24})(?:\/|$)/i)?.[1];
  } catch {
    return;
  }
}
