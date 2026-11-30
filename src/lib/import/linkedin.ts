export function linkedInJobId(rawUrl?: string | null): string | undefined {
  if (!rawUrl) return;
  try {
    const url = new URL(rawUrl);
    if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return;
    const postingId = url.pathname.match(/^\/jobs\/view\/(?:[^/]+-)?(\d+)\/?$/i)?.[1];
    const id = postingId ?? (/^\/jobs\//i.test(url.pathname) ? url.searchParams.get("currentJobId") : null);
    if (id && /^\d{1,24}$/.test(id)) return id;
  } catch {
    // The URL is not a LinkedIn job posting.
  }
}

export function linkedInJobUrl(id: string): string {
  return `https://www.linkedin.com/jobs/view/${id}`;
}
