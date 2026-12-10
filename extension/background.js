/**
 * ApplyTrack — Background Service Worker
 *
 * Auth: email + password (12 Nov 2026 — the old workspace-code auth is
 * gone). The user logs in once in the popup (or the options page), the
 * login returns a session token, and it is stored in extension storage
 * (`sessionToken` + `sessionEmail` + `sessionApiUrl`).
 *  1. Every capture/sync sends the token via `X-ApplyTrack-Session` — the
 *     server resolves it to the user `id`. No cookies are involved.
 *  2. On a 401 the token is cleared once and the user is told to log in
 *     again (a session expires after 30 days or after logout).
 *  3. "Open dashboard" navigates to `${apiUrl}/` — the web dashboard has
 *     its own login (same email + password, cookie session).
 */

importScripts("job-boards.js");

const DEFAULTS = {
  apiUrl: "http://localhost:3000",
  apiKey: "change-me",
  autoCapture: true,
  autoCaptureLinkedIn: true,
  autoCaptureGlints: true,
  autoCaptureJobStreet: true,
  autoCaptureKalibrr: true,
  autoCaptureIndeed: true,
};

let scriptRegistration = Promise.resolve();
function refreshBoardScripts() {
  scriptRegistration = scriptRegistration.catch(() => {}).then(async () => {
    const desired = [];
    for (const [platform, board] of Object.entries(JOB_BOARDS)) {
      if (!await hasBoardAccess(platform)) continue;
      desired.push(...board.scripts.map((script, index) => ({
        matches: board.origins, ...script, id: `applytrack-${platform.toLowerCase()}-${index}`,
      })));
    }
    const current = (await chrome.scripting.getRegisteredContentScripts()).filter(({ id }) => id.startsWith("applytrack-"));
    const removed = current.filter(({ id }) => !desired.some((script) => script.id === id));
    if (removed.length) await chrome.scripting.unregisterContentScripts({ ids: removed.map(({ id }) => id) });
    const added = desired.filter(({ id }) => !current.some((script) => script.id === id));
    if (added.length) await chrome.scripting.registerContentScripts(added);
  });
  return scriptRegistration;
}

function scheduleBoardScripts() {
  void refreshBoardScripts().catch((error) => console.warn("ApplyTrack could not register board scripts.", error));
}

chrome.runtime.onInstalled.addListener(scheduleBoardScripts);
chrome.runtime.onStartup.addListener(scheduleBoardScripts);
chrome.permissions.onAdded.addListener(scheduleBoardScripts);
chrome.permissions.onRemoved.addListener(scheduleBoardScripts);

async function getSettings() {
  const settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
  // A trailing slash saved in Settings (typed before the trim was added)
  // would make every `${apiUrl}/api/...` URL double-slashed and 404.
  settings.apiUrl =
    String(settings.apiUrl || DEFAULTS.apiUrl).replace(/\/+$/, "") || DEFAULTS.apiUrl;
  return settings;
}

/** The stored login session (token + email), or null when logged out. */
async function getSession(apiUrl) {
  const { sessionToken, sessionEmail, sessionApiUrl } =
    await chrome.storage.local.get({
      sessionToken: null,
      sessionEmail: null,
      sessionApiUrl: null,
    });
  if (!sessionToken || sessionApiUrl !== apiUrl) return null;
  return { token: sessionToken, email: sessionEmail };
}

/** The stored session token, or a login error asking the user to log in. */
async function requireSession(apiUrl) {
  const session = await getSession(apiUrl);
  if (!session) {
    throw new Error(
      "Not logged in — open the extension popup and log in with your email and password",
    );
  }
  return session;
}

/** Forget the stored session (after a 401, or on logout). */
async function clearSession() {
  await chrome.storage.local.remove([
    "sessionToken",
    "sessionEmail",
    "sessionApiUrl",
  ]);
  await chrome.storage.session.remove(Object.keys(JOB_BOARDS).map(pendingBoardKey));
}

async function postCapture(payload) {
  const { apiUrl, apiKey } = await getSettings();
  const session = await requireSession(apiUrl);

  const res = await fetch(`${apiUrl}/api/capture`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "X-ApplyTrack-Session": session.token,
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));

  if (res.status === 401) {
    // Session expired or logged out elsewhere — forget it once so the next
    // attempt shows the login prompt instead of failing again silently.
    await clearSession();
    throw new Error(
      "Session expired — open the extension popup and log in again",
    );
  }

  if (!res.ok) {
    const hint = data.hint ? ` (${data.hint})` : "";
    throw new Error(data.error || `HTTP ${res.status}${hint}`);
  }

  return data;
}

function notify(title, message) {
  try {
    chrome.notifications.create({
      type: "basic",
      iconUrl: "icons/icon128.png",
      title,
      message,
    });
  } catch {
    /* notifications are optional */
  }
}

async function logActivity(entry) {
  const { activity = [] } = await chrome.storage.local.get({ activity: [] });
  activity.unshift({ ...entry, at: new Date().toISOString() });
  await chrome.storage.local.set({ activity: activity.slice(0, 30) });
}

// ---------------------------------------------------------------------------
// Glints application sync
// ---------------------------------------------------------------------------

/**
 * The pull runs IN this browser on purpose: glints.com's API is behind a
 * firewall that blocks server-side requests (it answers 403 with a
 * "Glints - Firewall" HTML page, no matter the cookie). Requests made here
 * carry the user's real session and pass the firewall — and the session
 * cookie itself is never sent to ApplyTrack, only the raw API payloads.
 */

const GLINTS_ORIGIN = "https://glints.com";
const PAGE_SIZE = 20;
const MAX_PAGES = 50;
const MAX_DETAILS = 500;
const PULL_DELAY_MS = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Same "include" the My Applications detail page requests (status timeline). */
function detailInclude() {
  return encodeURIComponent(
    JSON.stringify([
      {
        association: "Job",
        include: [
          { association: "Company", attributes: ["id", "name", "brandName", "logo"] },
          { association: "JobSkills" },
          { association: "Groups" },
          { association: "JobSalaries" },
          { association: "City" },
          { association: "Country" },
        ],
      },
    ]),
  );
}

async function glintsGetJson(path, signal) {
  const res = await fetch(GLINTS_ORIGIN + path, {
    credentials: "include",
    headers: { Accept: "application/json, text/plain, */*" },
    signal,
  });
  if (res.status === 401) {
    throw new Error("Glints session expired — open glints.com and log in");
  }
  if (res.status === 403) {
    const text = await res.text().catch(() => "");
    if (/^\s*<!doctype/i.test(text)) {
      throw new Error(
        "Glints firewall blocked this request — open glints.com in this browser and retry",
      );
    }
    throw new Error("Glints session expired — open glints.com and log in");
  }
  if (!res.ok) {
    throw new Error(`Glints API returned HTTP ${res.status}`);
  }
  return res.json();
}

/** Collect { list, details, companies } from the user's live Glints session. */
async function pullGlintsPayloads() {
  const list = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const json = await glintsGetJson(
      `/api/me/applications?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}&include=Job&order=createdAt%20DESC`,
    );
    const rows = Array.isArray(json?.data) ? json.data : [];
    list.push(...rows);
    const total = typeof json?.count === "number" ? json.count : list.length;
    if (rows.length < PAGE_SIZE || list.length >= total) break;
  }

  const applicationIds = [];
  const companyIds = new Set();
  for (const row of list) {
    if (typeof row?.id === "string" && UUID_RE.test(row.id)) {
      applicationIds.push(row.id);
    }
    const job = row?.job ?? row?.links?.job;
    const companyId = typeof job?.CompanyId === "string" ? job.CompanyId : null;
    if (companyId && UUID_RE.test(companyId)) {
      companyIds.add(companyId);
    }
  }

  const companies = [];
  const attributes = encodeURIComponent(
    JSON.stringify(["id", "name", "brandName", "logo", "LocationId"]),
  );
  const companyChunk = [];
  for (const id of companyIds) {
    companyChunk.push(id);
    if (companyChunk.length === 40) {
      const where = encodeURIComponent(
        JSON.stringify({ id: { $in: companyChunk.slice() } }),
      );
      companies.push(
        await glintsGetJson(
          `/api/companies?includeHierarchicalLocation=true&attributes=${attributes}&where=${where}`,
        ),
      );
      companyChunk.length = 0;
      await sleep(PULL_DELAY_MS);
    }
  }
  if (companyChunk.length) {
    const where = encodeURIComponent(
      JSON.stringify({ id: { $in: companyChunk.slice() } }),
    );
    companies.push(
      await glintsGetJson(
        `/api/companies?includeHierarchicalLocation=true&attributes=${attributes}&where=${where}`,
      ),
    );
  }

  const details = [];
  for (const id of applicationIds.slice(0, MAX_DETAILS)) {
    details.push(
      await glintsGetJson(
        `/api/me/applications/${id}?includeApplicationStatusTracking=true&include=${detailInclude()}`,
      ),
    );
    await sleep(PULL_DELAY_MS);
  }

  return { list, details, companies };
}

async function postPlatformSync({ apiUrl, apiKey, token, path, body }) {
  const res = await fetch(apiUrl + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "X-ApplyTrack-Session": token,
    },
    body: JSON.stringify(body),
  });

  const data = await res.json().catch(() => ({}));

  if (res.status === 401) {
    await clearSession();
    throw new Error(
      "Session expired — open the extension popup and log in again",
    );
  }
  if (!res.ok) {
    const hint = data.hint ? ` — ${data.hint}` : "";
    throw new Error((data.error || `HTTP ${res.status}`) + hint);
  }
  return data;
}

/** One-click sync: pull everything in this browser, then let the server upsert. */
async function syncGlintsApplications() {
  const { apiUrl, apiKey } = await getSettings();

  const session = await requireSession(apiUrl);

  // Cheap logged-in check: this browser must hold glints.com cookies.
  const cookies = await chrome.cookies.getAll({ domain: "glints.com" });
  const live = cookies.filter(
    (c) => !c.expirationDate || c.expirationDate * 1000 > Date.now(),
  );
  if (!live.length) {
    throw new Error("No glints.com session in this browser — open glints.com and log in");
  }

  const payloads = await pullGlintsPayloads();
  return postPlatformSync({
    apiUrl, apiKey, token: session.token, path: "/api/sync/glints", body: { payloads },
  });
}

async function readConfirmedGlintsPayload(id, jobId, appliedAt) {
  const path = `/api/me/applications/${id}?includeApplicationStatusTracking=true&include=${detailInclude()}`;
  let row;
  let job;
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await glintsGetJson(path, AbortSignal.timeout(5_000)).catch(() => null);
    const candidate = response?.data;
    const posting = candidate?.job ?? candidate?.links?.job;
    const createdAt = Date.parse(candidate?.createdAt);
    if (String(candidate?.id).toLowerCase() === id && String(posting?.id).toLowerCase() === jobId &&
      Number.isFinite(createdAt) && Math.abs(createdAt - appliedAt) <= 5 * 60_000) {
      row = candidate;
      job = posting;
      break;
    }
    if (attempt < 2) await sleep(250 * (attempt + 1));
  }

  const companies = [];
  const inline = job?.company ?? job?.links?.company;
  const companyId = job?.CompanyId ?? inline?.id;
  if (typeof companyId === "string" && UUID_RE.test(companyId)) {
    const attributes = encodeURIComponent(JSON.stringify(["id", "name", "brandName", "logo", "LocationId"]));
    const where = encodeURIComponent(JSON.stringify({ id: { $in: [companyId] } }));
    const response = await glintsGetJson(
      `/api/companies?includeHierarchicalLocation=true&attributes=${attributes}&where=${where}`,
      AbortSignal.timeout(5_000),
    ).catch(() => null);
    if (response) companies.push(response);
  }

  const knownCompany = (company) => [company?.brandName, company?.name, company?.displayName]
    .find((value) => typeof value === "string" && value.trim())?.trim();
  const companyRows = companies.flatMap((response) => Array.isArray(response?.data) ? response.data : []);
  const company = knownCompany(inline)
    ? inline
    : companyRows.find((entry) => entry?.id === companyId && knownCompany(entry));
  function payloadFor(posting, organization, name) {
    return {
      list: [{
        id, status: row?.status ?? "NEW",
        createdAt: row?.createdAt ?? new Date(appliedAt).toISOString(),
        applicationStatusTracking: row?.applicationStatusTracking,
        job: { ...posting, company: { ...organization, name } },
      }],
      companies,
    };
  }
  if (job?.title && company) {
    return payloadFor(job, company, knownCompany(company));
  }

  // For fresh recommendations the confirmed job can be ready before the
  // application's expanded record or company data is available.
  const signal = AbortSignal.timeout(3_000);
  for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
    const response = await glintsGetJson(`/api/v2/job/${jobId}`, signal).catch(() => null);
    const posting = response?.data;
    const company = posting?.company ?? posting?.links?.company;
    const name = knownCompany(company);
    if (String(posting?.id).toLowerCase() === jobId && posting?.isApplied === true && posting.title && name) {
      return payloadFor(posting, company, name);
    }
    if (attempt < 2) await sleep(250 * (attempt + 1));
  }
  return null;
}

async function captureConfirmedGlints(application) {
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  if (typeof application?.id !== "string" || typeof application?.jobId !== "string" ||
    !uuid.test(application.id) || !uuid.test(application.jobId) ||
    application.id.toLowerCase() === application.jobId.toLowerCase()) return { skipped: true };
  const appliedAt = typeof application.appliedAt === "string" ? Date.parse(application.appliedAt) : NaN;
  if (!Number.isFinite(appliedAt) || Math.abs(Date.now() - appliedAt) > 5 * 60_000) return { skipped: true };
  const { apiUrl, apiKey, autoCapture, autoCaptureGlints } = await getSettings();
  if (!autoCapture || !autoCaptureGlints || !await hasBoardAccess("Glints")) return { skipped: true };

  const id = application.id.toLowerCase();
  const jobId = application.jobId.toLowerCase();
  const clean = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : undefined;
  const jobTitle = clean(application.jobTitle, 200);
  const companyName = clean(application.companyName, 200);
  if (jobTitle && companyName) {
    const result = await postCapture({
      platform: "Glints", glintsApplicationId: id,
      jobTitle, companyName, jobUrl: `https://glints.com/id/jobs/${jobId}`,
      appliedAt: new Date(appliedAt).toISOString(),
      location: clean(application.location, 200),
      companyLocation: clean(application.companyLocation, 200),
      employmentType: clean(application.employmentType, 100),
      salary: clean(application.salary, 100),
    });
    if (!result.duplicate) {
      const label = `${result.application.jobTitle} @ ${result.application.companyName}`;
      await logActivity({ status: "captured", platform: "Glints", label, id: result.application.id });
      notify("Glints application captured", label);
    }
    return { ok: true };
  }

  // Recommendation rows may omit the job or company. Look up only the newly
  // submitted application, with the existing Glints session in this browser.
  const session = await requireSession(apiUrl);
  const payloads = await readConfirmedGlintsPayload(id, jobId, appliedAt);
  if (!payloads) throw new Error("Could not read the confirmed Glints application. Use Sync Glints to recover it.");
  const current = await getSettings();
  if (current.apiUrl !== apiUrl || !current.autoCapture || !current.autoCaptureGlints ||
    (await getSession(apiUrl))?.token !== session.token || !await hasBoardAccess("Glints")) {
    return { skipped: true };
  }
  const result = await postPlatformSync({
    apiUrl, apiKey, token: session.token, path: "/api/sync/glints", body: { payloads },
  });
  if (result.summary.created || result.summary.updated) await reportSyncResult("Glints", result.summary);
  return { ok: true };
}

const JOBSTREET_APPLIED_JOBS = "https://id.jobstreet.com/id/my-activity/applied-jobs";
const JOBSTREET_APPLIED_URL = /^https:\/\/id\.jobstreet\.com\/(?:id\/)?my-activity\/applied-jobs\/?(?:[?#]|$)/;
const JOBSTREET_SYNC_TIMEOUT_MS = 25_000;
const LINKEDIN_TRACKER = "https://www.linkedin.com/jobs-tracker/";

function linkedInTrackerStage(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const stage = url.searchParams.get("stage");
    if (syncPlatformForUrl(rawUrl) === "LinkedIn" && /^\/jobs-tracker\/?$/.test(url.pathname) &&
      (stage === "applied" || stage === "clicked_apply")) return stage;
  } catch {
    // The tab does not have a usable tracker URL.
  }
}

function syncPlatformForUrl(url) {
  if (/^https:\/\/(?:[^./]+\.)*glints\.com(?:[/?#]|$)/i.test(url ?? "")) return "Glints";
  if (/^https:\/\/id\.jobstreet\.com(?:[/?#]|$)/i.test(url ?? "")) return "JobStreet";
  if (/^https:\/\/(?:[^./]+\.)*linkedin\.com(?:[/?#]|$)/i.test(url ?? "")) return "LinkedIn";
  if (/^https:\/\/(?:[^./]+\.)*kalibrr\.(?:com|id)(?:[/?#]|$)/i.test(url ?? "")) return "Kalibrr";
  return null;
}

async function readKalibrrApplications() {
  if (location.protocol !== "https:" || !/(^|\.)kalibrr\.(com|id)$/i.test(location.hostname)) {
    return { error: "Open a Kalibrr tab to sync." };
  }

  const query = new URLSearchParams({
    with_status: "true",
    with_profiler_status: "true",
    with_app_feedback_status: "true",
  });
  let rows;
  try {
    const response = await fetch(`/api/candidate/job_applications?${query}`, {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
      headers: { Accept: "application/json" },
    });
    if (response.status === 401 || response.status === 403 || response.type === "opaqueredirect") {
      return { error: "Open a tab where you are signed in to Kalibrr as a job seeker, then try again." };
    }
    if (response.status === 404) {
      return { error: "This Kalibrr site does not serve the candidate application list. Switch to your signed-in job seeker tab." };
    }
    if (!response.ok) return { error: `Kalibrr returned HTTP ${response.status}.` };
    rows = await response.json();
  } catch {
    return { error: "Could not load applications from this Kalibrr tab. Check your Kalibrr session and try again." };
  }

  if (!Array.isArray(rows)) return { error: "Kalibrr did not return an applications list. Sign in and try again." };
  const text = (value, max = 200) => typeof value === "string" ? value.trim().slice(0, max) : "";
  const jobs = new Map();
  for (const row of rows) {
    const job = row?.job;
    const id = String(row?.job_id ?? "");
    const jobTitle = text(job?.name);
    const companyName = text(job?.company?.name) || text(job?.company_info?.name);
    const companyCode = text(job?.company?.code) || text(job?.company_info?.code);
    const slug = text(job?.slug);
    const appliedAt = Date.parse(row?.date_application_completed);
    if (!/^\d{1,24}$/.test(id) || !jobTitle || !companyName || !companyCode || !slug ||
      !Number.isFinite(appliedAt)) continue;
    const candidate = {
      id, jobTitle, companyName, companyCode, slug,
      appliedAt: new Date(appliedAt).toISOString(),
      platformStatus: text(row.state_category?.name, 100) || "Application Complete",
      ...(typeof job.active === "boolean" ? { jobClosed: !job.active } : {}),
    };
    jobs.set(id, candidate);
  }
  return { jobs: [...jobs.values()], skipped: rows.length - jobs.size };
}

async function syncKalibrrApplications(tab) {
  const { apiUrl, apiKey } = await getSettings();
  const session = await requireSession(apiUrl);
  const [entry] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: readKalibrrApplications,
  });
  const snapshot = entry?.result;
  if (!Array.isArray(snapshot?.jobs)) {
    throw new Error(snapshot?.error ?? "Could not read applications from this Kalibrr tab.");
  }
  const summary = { created: 0, updated: 0, unchanged: 0, conflicts: [] };
  if (!snapshot.jobs.length) {
    return { summary, message: snapshot.skipped
      ? "Kalibrr returned no completed applications with enough information to import."
      : "Kalibrr returned an empty applications list." };
  }
  for (let offset = 0; offset < snapshot.jobs.length; offset += 100) {
    const result = await postPlatformSync({
      apiUrl, apiKey, token: session.token, path: "/api/sync/kalibrr",
      body: { jobs: snapshot.jobs.slice(offset, offset + 100) },
    });
    summary.created += result.summary.created;
    summary.updated += result.summary.updated;
    summary.unchanged += result.summary.unchanged;
    summary.conflicts.push(...result.summary.conflicts);
  }
  return { summary };
}

function isIndeedMyJobs(url) {
  return /^https:\/\/myjobs\.indeed\.com\/(?:applied|interviews|archived)\/?(?:[?#]|$)/i.test(url ?? "");
}

function readIndeedStatuses(tabId) {
  return chrome.tabs.sendMessage(tabId, { type: "APPLYTRACK_READ_INDEED_STATUSES" }, { frameId: 0 })
    .catch(() => null);
}

async function readIndeedList(tab) {
  const isMyJobs = isIndeedMyJobs(tab.url);
  if (isMyJobs) {
    const snapshot = await readIndeedStatuses(tab.id);
    if (snapshot?.listRead || snapshot?.jobs?.length) return snapshot;
  }
  const path = isMyJobs ? new URL(tab.url).pathname.replace(/\/$/, "") : "/applied";
  const reader = await chrome.tabs.create({
    active: false,
    windowId: tab.windowId,
    url: "https://myjobs.indeed.com" + path,
  });
  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const current = await chrome.tabs.get(reader.id);
      if (isIndeedMyJobs(current.url) && new URL(current.url).pathname.replace(/\/$/, "") === path) {
        const snapshot = await readIndeedStatuses(reader.id);
        if (snapshot?.listRead || snapshot?.jobs?.length) return snapshot;
      } else if (current.status === "complete" && current.url && current.url !== "about:blank") {
        throw new Error("Sign in to Indeed in this browser, then try syncing again.");
      }
      await sleep(500);
    }
    throw new Error("Indeed's My jobs list did not load. Sign in to Indeed and try again.");
  } finally {
    await chrome.tabs.remove(reader.id).catch(() => {});
  }
}

async function syncIndeedStatuses(tab) {
  const { apiUrl, apiKey } = await getSettings();
  const session = await requireSession(apiUrl);
  const snapshot = await readIndeedList(tab);
  if (!snapshot.jobs?.length) {
    if (!snapshot.listRead) throw new Error("Indeed's My jobs list has not loaded. Refresh this tab and wait for the list before syncing.");
    if (snapshot.unknownStatuses) {
      const codes = (snapshot.unknownCodes ?? []).filter((code) => typeof code === "string" && /^[A-Z_]{1,50}$/.test(code));
      throw new Error(`Indeed returned a status that ApplyTrack does not recognize${codes.length ? ` (${codes.join(", ")})` : ""}.`);
    }
    return {
      summary: { updated: 0, unchanged: 0, conflicts: [] },
      message: snapshot.total
        ? `Indeed returned ${snapshot.total} applications, but none had enough information to sync.`
        : "Indeed returned an empty My jobs list.",
    };
  }
  const currentApi = (await getSettings()).apiUrl;
  if (currentApi !== apiUrl || (await getSession(apiUrl))?.token !== session.token) {
    throw new Error("Your ApplyTrack account changed. Press Sync again.");
  }
  const summary = { created: 0, updated: 0, unchanged: 0, conflicts: [] };
  for (const job of snapshot.jobs) {
    try {
      const result = await postPlatformSync({
        apiUrl, apiKey, token: session.token, path: "/api/sync/indeed/status", body: job,
      });
      if (result.created) summary.created++;
      else if (result.updated) summary.updated++;
      else summary.unchanged++;
    } catch (err) {
      if (!/No matching Indeed application|Multiple Indeed applications match|application changed in ApplyTrack/i.test(err.message)) throw err;
      summary.conflicts.push({ jobTitle: job.jobTitle, error: err.message });
    }
  }
  if (summary.conflicts.length === snapshot.jobs.length) {
    throw new Error(summary.conflicts[0].error);
  }
  return { summary };
}

// Injected into the tracker tab. Only read rendered job rows and their labels.
function readLinkedInTrackerJobs(stage) {
  if (!/^\/jobs-tracker\/?$/.test(location.pathname) ||
    new URLSearchParams(location.search).get("stage") !== stage) return null;

  const root = document.querySelector("main, [role='main']") ?? document.body;
  const jobLinkSelector = "a[href*='/jobs/view/']";
  const jobs = new Map();
  const linesOf = (element) => (element.innerText ?? "").split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, " ")).filter(Boolean);
  function readAppliedAt(row, lines) {
    for (const time of row.querySelectorAll("time[datetime]")) {
      const container = time.closest("div, li, td");
      if (!container || !row.contains(container) || !/^(?:applied|dilamar)\b/i.test(container.innerText?.trim() ?? "") ||
        container.querySelector("time[datetime]") !== time) continue;
      const value = time.getAttribute("datetime") ?? "";
      if (!/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value)) continue;
      const date = new Date(value.length === 10 ? value + "T12:00:00" : value);
      if (Number.isFinite(date.getTime())) return { appliedAt: date.toISOString() };
    }
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const aliases = { mei: "may", agu: "aug", ags: "aug", okt: "oct", des: "dec" };
    for (const line of lines) {
      const label = line.match(/^(?:applied|dilamar)(?:\s+(?:on|pada))?[\s:·]+([^(]+?)(?:\s*\(.*)?$/i)?.[1]?.trim();
      if (!label) continue;
      const relative = label.match(/^(\d+)\s*([a-z]+)\s+(yang lalu|ago)$/i);
      if (relative) {
        const indonesianHours = relative[3].toLowerCase() === "ago" ? 60 : 1440;
        const units = {
          m: 1, min: 1, mins: 1, minute: 1, minutes: 1, menit: 1,
          j: 60, jam: 60, h: indonesianHours, hr: indonesianHours, hour: 60, hours: 60,
          d: 1440, day: 1440, days: 1440, hari: 1440,
          w: 10080, week: 10080, weeks: 10080, mgg: 10080, minggu: 10080,
          mo: 43200, month: 43200, months: 43200, bln: 43200, bulan: 43200,
          yr: 525600, year: 525600, years: 525600, thn: 525600, tahun: 525600,
        };
        const minutes = Number(relative[1]) * (units[relative[2].toLowerCase()] ?? NaN);
        if (Number.isFinite(minutes) && minutes <= 100 * 525600) {
          return { appliedAt: new Date(Date.now() - minutes * 60_000).toISOString(), appliedAtApproximate: true };
        }
      }
      const match = label.match(/^(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?$/i) ??
        label.match(/^([a-z]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?$/i);
      if (!match) continue;
      const [day, rawMonth] = /^\d/.test(match[1]) ? [Number(match[1]), match[2]] : [Number(match[2]), match[1]];
      const abbreviation = rawMonth.slice(0, 3).toLowerCase();
      const month = months.indexOf(aliases[abbreviation] ?? abbreviation);
      if (month < 0) continue;
      const now = new Date();
      let year = match[3] ? Number(match[3]) : now.getFullYear();
      if (!match[3] && (month > now.getMonth() || (month === now.getMonth() && day > now.getDate()))) year--;
      const date = new Date(year, month, day, 12);
      if (date.getFullYear() === year && date.getMonth() === month && date.getDate() === day) {
        return { appliedAt: date.toISOString() };
      }
    }
    return {};
  }
  function postingId(href) {
    if (typeof href !== "string") return;
    try {
      const url = new URL(href, location.origin);
      if (/(^|\.)linkedin\.com$/i.test(url.hostname)) {
        return url.pathname.match(/^\/jobs\/view\/(?:[^/]+-)?(\d{1,24})\/?$/i)?.[1];
      }
    } catch {
      // Ignore malformed links.
    }
  }
  function addJob(element, id, title) {
    const cleanTitle = (value) => value?.replace(/\s*\((?:pekerjaan terverifikasi|verified job)\)\s*$/i, "").trim();
    const jobTitle = cleanTitle(title ?? linesOf(element)[0]);
    if (!id || !jobTitle || jobs.has(id)) return;

    const cell = element.closest("td, [role='cell'], [role='gridcell']");
    let companyLine;
    let applied = {};
    for (let node = element, depth = 0; node && node !== root && depth < 6; node = node.parentElement, depth++) {
      const ids = new Set([...node.querySelectorAll(jobLinkSelector)].map((link) => postingId(link.href)).filter(Boolean));
      if (ids.size > 1 || (ids.size && !ids.has(id))) break;
      const lines = linesOf(node);
      const titleIndex = lines.findIndex((line) => cleanTitle(line) === jobTitle);
      const remaining = titleIndex < 0 ? [] : lines.slice(titleIndex + 1);
      if (stage === "applied" && titleIndex >= 0 && (!applied.appliedAt || applied.appliedAtApproximate)) {
        const date = readAppliedAt(node, remaining);
        if (date.appliedAt && (!applied.appliedAt || !date.appliedAtApproximate)) applied = date;
      }
      const next = remaining.find((line) => cleanTitle(line) !== jobTitle);
      if (next && !/^(?:posted|diposting|dibagikan|applied|dilamar|add (?:a )?note|tambahkan catatan)\b/i.test(next)) {
        companyLine ||= next;
      }
      if (node === cell) break;
    }
    if (!companyLine) return;
    const [companyName, ...place] = companyLine.split(/\s*[·•]\s*/);
    if (!companyName || cleanTitle(companyName).toLowerCase() === jobTitle.toLowerCase()) return;
    jobs.set(id, {
      id,
      jobTitle: jobTitle.slice(0, 200),
      companyName: companyName.slice(0, 200),
      ...applied,
      location: place.join(" · ").slice(0, 200),
    });
  }
  const jobLinks = [...root.querySelectorAll(jobLinkSelector)].filter((link) => link.getClientRects().length);
  for (const link of jobLinks) addJob(link, postingId(link.href));

  // The tracker can render job details with a navigation action instead of an
  // href. Read the destination already bound to the rendered title.
  for (const paragraph of root.querySelectorAll("p")) {
    const fiberKey = Object.keys(paragraph).find((key) => key.startsWith("__reactFiber$"));
    if (!fiberKey || !paragraph.getClientRects().length) continue;
    for (let fiber = paragraph[fiberKey], depth = 0; fiber && depth < 20; fiber = fiber.return, depth++) {
      const props = fiber.memoizedProps;
      if (props?.viewTrackingSpecs?.viewName !== "opportunity-tracker-job-details" ||
        !Array.isArray(props.triggers)) continue;
      for (const trigger of props.triggers) {
        for (const action of trigger.action?.actions ?? []) {
          const id = postingId(action.value?.content?.url?.urlValue?.url);
          if (id) {
            const visibleText = paragraph.querySelector(":scope > [aria-hidden='true']")?.innerText?.trim();
            addJob(paragraph, id, visibleText || undefined);
          }
        }
      }
      break;
    }
  }
  if (jobs.size) return [...jobs.values()];
  if (jobLinks.length) return null;
  const emptyPattern = stage === "clicked_apply"
    ? /^(?:clicked apply|diklik lamar)\s*[·•]\s*0$/i
    : /^(?:applied|dilamar)\s*[·•]\s*0$|^(?:no (?:applied jobs|applications) yet|you haven.t applied to any jobs yet|belum ada (?:pekerjaan yang dilamar|lamaran)|anda belum melamar pekerjaan apa pun)[.!]?$/i;
  const empty = linesOf(root).some((line) => emptyPattern.test(line));
  return empty ? [] : null;
}

async function syncLinkedInApplications(tab) {
  const stage = linkedInTrackerStage(tab.url) ?? "applied";
  const { apiUrl, apiKey } = await getSettings();
  const session = await requireSession(apiUrl);
  const existingTab = linkedInTrackerStage(tab.url) === stage;
  const tracker = existingTab ? tab : await chrome.tabs.create({
    windowId: tab.windowId, active: false, url: LINKEDIN_TRACKER + "?stage=" + stage,
  });
  try {
    let jobs = null;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const current = await chrome.tabs.get(tracker.id);
      if (current.status === "complete" && linkedInTrackerStage(current.url) === stage) {
        const [snapshot] = await chrome.scripting.executeScript({
          target: { tabId: tracker.id },
          func: readLinkedInTrackerJobs,
          args: [stage],
          world: "MAIN",
        });
        jobs = snapshot?.result ?? null;
        if (jobs) break;
      } else if (current.status === "complete" &&
        /linkedin\.com\/(?:login|checkpoint|authwall|uas\/login)(?:[/?#]|$)/i.test(current.url ?? "")) {
        throw new Error("Sign in to LinkedIn, then press Sync again.");
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!jobs) {
      throw new Error("Could not read LinkedIn Job Tracker. Open the Applied or Clicked Apply list and try again.");
    }
    const current = await requireSession(apiUrl);
    if (current.token !== session.token) throw new Error("Your ApplyTrack account changed. Press Sync again.");
    const summary = { created: 0, updated: 0, unchanged: 0, conflicts: [] };
    for (let offset = 0; offset < jobs.length; offset += 100) {
      const result = await postPlatformSync({
        apiUrl, apiKey, token: session.token, path: "/api/sync/linkedin",
        body: { stage, jobs: jobs.slice(offset, offset + 100) },
      });
      summary.created += result.summary.created;
      summary.updated += result.summary.updated;
      summary.unchanged += result.summary.unchanged;
      summary.conflicts.push(...result.summary.conflicts);
    }
    return { summary };
  } finally {
    if (!existingTab) await chrome.tabs.remove(tracker.id).catch(() => {});
  }
}

function jobStreetSyncKey(tabId) {
  return "jobStreetSync:" + tabId;
}

async function reportSyncResult(platform, { created = 0, updated = 0, unchanged = 0, conflicts = [] }) {
  const label = created + " new, " + updated + " updated, " + unchanged + " unchanged" +
    (conflicts.length ? ", " + conflicts.length + " conflicts" : "");
  await logActivity({ status: "synced", platform, label });
  notify(platform + " sync finished", label);
}

async function reportSyncError(platform, error) {
  await logActivity({ status: "error", label: platform + " sync", platform, error });
  notify(platform + " sync failed", error);
}

const syncInProgress = new Set();
const pendingBoardKey = (platform) => `retry-sync:${platform}`;
const RETRY_SYNC_MS = 15 * 60_000;

function syncTarget(tab) {
  return boardForUrl(tab.url) === "Indeed" ? "Indeed" : syncPlatformForUrl(tab.url);
}

function syncScope(tab, platform) {
  if (platform === "LinkedIn") return linkedInTrackerStage(tab.url) ?? "applied";
  if (platform === "Indeed") return isIndeedMyJobs(tab.url) ? new URL(tab.url).pathname.replace(/\/$/, "") : "/applied";
  return null;
}

async function queueSyncRetry(platform, scope, error, account) {
  const { apiUrl } = await getSettings();
  const session = await getSession(apiUrl);
  if (!session || !account || account.apiUrl !== apiUrl || account.email !== session.email ||
    !await hasBoardAccess(platform)) return false;
  await chrome.storage.session.set({
    [pendingBoardKey(platform)]: { expiresAt: Date.now() + RETRY_SYNC_MS, scope, apiUrl, email: session.email },
  });
  await logActivity({ status: "pending", label: `${platform} sync paused. Return to the job board to retry.`, platform, error });
  return true;
}

function canRetrySync(error) {
  return /session (?:in this browser|expired)|sign(?:ed)?[ -]in|could not (?:load|read|connect)|(?:did|has) not load|failed to fetch|(?:API returned|Kalibrr returned|HTTP) (?:429|5\d\d)/i.test(error);
}

async function syncBoard(tab, platform, allowRetry = true) {
  if (syncInProgress.has(platform)) return { ok: false, error: `${platform} sync is already running.` };
  syncInProgress.add(platform);
  let account;
  try {
    if (!await hasBoardAccess(platform)) throw new Error(`Grant ${platform} access in extension Settings before syncing.`);
    const { apiUrl } = await getSettings();
    const session = await requireSession(apiUrl);
    account = { apiUrl, email: session.email };
    if (platform === "JobStreet") {
      await startJobStreetSync(tab, allowRetry, account);
      return { ok: true, pending: true };
    }
    const result = platform === "LinkedIn" ? await syncLinkedInApplications(tab)
      : platform === "Indeed" ? await syncIndeedStatuses(tab)
      : platform === "Kalibrr" ? await syncKalibrrApplications(tab)
      : await syncGlintsApplications();
    if (result.message) {
      await logActivity({ status: "synced", platform, label: result.message });
      notify(`${platform} sync finished`, result.message);
    } else {
      await reportSyncResult(platform, result.summary);
    }
    return { ok: true, result };
  } catch (error) {
    const message = String(error.message || error);
    if (allowRetry && canRetrySync(message) && await queueSyncRetry(platform, syncScope(tab, platform), message, account)) {
      return { ok: false, retryPending: true, error: message };
    }
    await reportSyncError(platform, message).catch(() => {});
    return { ok: false, error: message };
  } finally {
    syncInProgress.delete(platform);
  }
}

const checkingRetries = new Set();
async function resumePendingSync(tab) {
  const platform = syncTarget(tab);
  if (!platform || checkingRetries.has(platform) || syncInProgress.has(platform)) return;
  checkingRetries.add(platform);
  try {
    const key = pendingBoardKey(platform);
    const pending = (await chrome.storage.session.get(key))[key];
    if (!pending) return;
    const { apiUrl } = await getSettings();
    const session = await getSession(apiUrl);
    if (pending.expiresAt <= Date.now() || !session || pending.apiUrl !== apiUrl || pending.email !== session.email ||
      !await hasBoardAccess(platform)) {
      await chrome.storage.session.remove(key);
      return;
    }
    if (pending.scope !== syncScope(tab, platform)) return;
    await chrome.storage.session.remove(key);
    await syncBoard(tab, platform, false);
  } finally {
    checkingRetries.delete(platform);
  }
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void chrome.tabs.get(tabId).then((tab) => {
    if (tab.status === "complete") return resumePendingSync(tab);
  }).catch(() => {});
});
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (tab.active && change.status === "complete") void resumePendingSync(tab).catch(() => {});
});

async function startJobStreetSync(tab, allowRetry, account) {
  const { apiUrl } = await getSettings();
  const session = await requireSession(apiUrl);
  const appliedTabs = JOBSTREET_APPLIED_URL.test(tab.url) ? [tab] : await chrome.tabs.query({
    windowId: tab.windowId,
    url: [JOBSTREET_APPLIED_JOBS + "*", "https://id.jobstreet.com/my-activity/applied-jobs*"],
  });
  const existingTab = appliedTabs.find((candidate) => JOBSTREET_APPLIED_URL.test(candidate.url ?? ""));
  const syncTab = existingTab ?? await chrome.tabs.create({ active: false, windowId: tab.windowId });
  const key = jobStreetSyncKey(syncTab.id);
  const current = (await chrome.storage.session.get(key))[key];
  if (current?.expiresAt > Date.now()) return;

  const expiresAt = Date.now() + JOBSTREET_SYNC_TIMEOUT_MS;
  await chrome.storage.session.set({ [key]: { expiresAt, apiUrl, email: session.email } });
  try {
    if (existingTab) await chrome.tabs.reload(syncTab.id);
    else await chrome.tabs.update(syncTab.id, { url: JOBSTREET_APPLIED_JOBS });
  } catch (err) {
    await chrome.storage.session.remove(key);
    if (!existingTab) await chrome.tabs.remove(syncTab.id).catch(() => {});
    throw err;
  }

  setTimeout(() => {
    void (async () => {
      const pending = (await chrome.storage.session.get(key))[key];
      if (pending?.expiresAt !== expiresAt) return;
      await chrome.storage.session.remove(key);
      const error = "Applied Jobs did not load application data. Check that you are signed in to JobStreet.";
      if (!allowRetry || !await queueSyncRetry("JobStreet", null, error, account)) {
        await reportSyncError("JobStreet", error);
      }
    })().catch(() => {});
  }, JOBSTREET_SYNC_TIMEOUT_MS);
}

// A page response can be used once, after the user starts sync for that tab.
let jobStreetSyncQueue = Promise.resolve();
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "APPLYTRACK_SYNC_JOBSTREET" || sender.frameId !== 0 ||
    !sender.tab?.id || !JOBSTREET_APPLIED_URL.test(sender.url ?? "") ||
    !Array.isArray(message.jobs)) return;

  jobStreetSyncQueue = jobStreetSyncQueue.then(async () => {
    const key = jobStreetSyncKey(sender.tab.id);
    const pending = (await chrome.storage.session.get(key))[key];
    if (!pending || pending.expiresAt <= Date.now()) {
      sendResponse({ skipped: true });
      return;
    }
    await chrome.storage.session.remove(key);

    if (!await hasBoardAccess("JobStreet")) throw new Error("JobStreet site access was removed.");
    const { apiUrl, apiKey } = await getSettings();
    const session = await requireSession(apiUrl);
    if (pending.apiUrl !== apiUrl || pending.email !== session.email) {
      throw new Error("Your ApplyTrack account changed. Press Sync again.");
    }

    const summary = { created: 0, updated: 0, unchanged: 0, conflicts: [] };
    for (let offset = 0; offset < message.jobs.length; offset += 100) {
      const result = await postPlatformSync({
        apiUrl, apiKey, token: session.token, path: "/api/sync/jobstreet",
        body: { jobs: message.jobs.slice(offset, offset + 100) },
      });
      summary.created += result.summary.created;
      summary.updated += result.summary.updated;
      summary.unchanged += result.summary.unchanged;
      summary.conflicts.push(...result.summary.conflicts);
    }
    await reportSyncResult("JobStreet", summary);
    sendResponse({ ok: true });
  }).catch(async (err) => {
    const error = String(err.message || err);
    sendResponse({ ok: false, error });
    await reportSyncError("JobStreet", error).catch(() => {});
  });
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message?.type;
  if (type === "APPLYTRACK_GLINTS_SUBMITTED") {
    if (sender.frameId !== 0 || syncPlatformForUrl(sender.url) !== "Glints") return;
    void captureConfirmedGlints(message.application).then(sendResponse, async (error) => {
      const text = String(error.message || error);
      await logActivity({ status: "error", platform: "Glints", label: "Confirmed Glints capture", error: text }).catch(() => {});
      sendResponse({ ok: false, error: text });
    });
    return true;
  }
  if (type === "APPLYTRACK_KALIBRR_SUBMITTED") {
    if (sender.frameId !== 0 || syncPlatformForUrl(sender.url) !== "Kalibrr" ||
      !message.job || typeof message.job.jobTitle !== "string") return;
    (async () => {
      const label = message.job.jobTitle.slice(0, 200);
      try {
        const { apiUrl, apiKey, autoCapture, autoCaptureKalibrr } = await getSettings();
        if (!autoCapture || !autoCaptureKalibrr || !await hasBoardAccess("Kalibrr")) {
          sendResponse({ skipped: true });
          return;
        }
        const session = await requireSession(apiUrl);
        const result = await postPlatformSync({
          apiUrl, apiKey, token: session.token, path: "/api/sync/kalibrr",
          body: { trigger: "auto-capture", jobs: [message.job] },
        });
        const changed = result.summary.created || result.summary.updated;
        await logActivity({ status: changed ? "captured" : "duplicate", platform: "Kalibrr", label });
        if (changed) notify("Kalibrr application captured", label);
        sendResponse({ ok: true, result });
      } catch (err) {
        const error = String(err.message || err);
        await logActivity({ status: "error", platform: "Kalibrr", label, error }).catch(() => {});
        sendResponse({ ok: false, error });
      }
    })();
    return true;
  }
  if (type === "APPLYTRACK_LINKEDIN_CONFIRM_EXTERNAL") {
    if (sender.frameId !== 0 || !sender.tab?.id || syncPlatformForUrl(sender.url) !== "LinkedIn") return;
    if (linkedInTrackerStage(sender.url) !== "clicked_apply") return;
    (async () => {
      try {
        const { apiUrl, apiKey, autoCapture, autoCaptureLinkedIn } = await getSettings();
        if (!autoCapture || !autoCaptureLinkedIn || !await hasBoardAccess("LinkedIn")) {
          sendResponse({ skipped: true });
          return;
        }
        const session = await requireSession(apiUrl);
        const result = await postPlatformSync({
          apiUrl, apiKey, token: session.token, path: "/api/sync/linkedin",
          body: { stage: "applied", jobs: [message.job] },
        });
        await reportSyncResult("LinkedIn", result.summary);
        sendResponse({ ok: true, result });
      } catch (err) {
        const error = String(err.message || err);
        sendResponse({ ok: false, error });
        await reportSyncError("LinkedIn", error).catch(() => {});
      }
    })();
    return true;
  }
  if (type !== "APPLYTRACK_GET_SYNC_TARGET" && type !== "APPLYTRACK_SYNC_PLATFORM") return;

  (async () => {
    let platform;
    try {
      const tab = await chrome.tabs.get(message.tabId);
      platform = syncTarget(tab);
      if (type === "APPLYTRACK_GET_SYNC_TARGET") {
        sendResponse({ platform, hasAccess: platform ? await hasBoardAccess(platform) : false });
        return;
      }
      if (!platform) throw new Error("Open a Glints, JobStreet, LinkedIn, Indeed, or Kalibrr tab to sync.");
      await chrome.storage.session.remove(pendingBoardKey(platform));
      sendResponse({ ...await syncBoard(tab, platform), platform });
    } catch (err) {
      const error = String(err.message || err);
      sendResponse({ ok: false, error });
      if (platform && type === "APPLYTRACK_SYNC_PLATFORM") {
        await reportSyncError(platform, error).catch(() => {});
      }
    }
  })();
  return true;
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "APPLYTRACK_REFRESH_BOARD_SCRIPTS") {
    void refreshBoardScripts().then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: error.message }),
    );
    return true;
  }
  if (message?.type === "APPLYTRACK_GET_SESSION") {
    (async () => {
      const { apiUrl } = await getSettings();
      const session = await getSession(apiUrl);
      sendResponse({ ok: true, session });
    })();
    return true;
  }

  if (message?.type === "APPLYTRACK_LOGOUT") {
    (async () => {
      const { apiUrl } = await getSettings();
      const session = await getSession(apiUrl);
      if (session) {
        // Tell the server to delete the session row (best-effort).
        await fetch(`${apiUrl}/api/auth/logout`, {
          method: "DELETE",
          headers: { "X-ApplyTrack-Session": session.token },
        }).catch(() => undefined);
      }
      await clearSession();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message?.type === "APPLYTRACK_INDEED_STATUS") {
    if (_sender.frameId !== 0 || !_sender.tab?.id || !isIndeedMyJobs(_sender.url)) return;
    (async () => {
      try {
        const { apiUrl, apiKey, autoCapture, autoCaptureIndeed } = await getSettings();
        if (!autoCapture || !autoCaptureIndeed || !await hasBoardAccess("Indeed")) {
          sendResponse({ skipped: true });
          return;
        }
        const session = await requireSession(apiUrl);
        const result = await postPlatformSync({
          apiUrl, apiKey, token: session.token, path: "/api/sync/indeed/status", body: message.job,
        });
        if (result.updated) {
          const label = `${result.jobTitle} @ ${result.companyName}`;
          await logActivity({ status: "synced", label, platform: "Indeed", id: result.id });
          notify("Indeed status updated", label);
        }
        sendResponse({ ok: true, result });
      } catch (err) {
        const error = String(err.message || err);
        sendResponse({ ok: false, error });
        await reportSyncError("Indeed", error).catch(() => {});
      }
    })();
    return true;
  }

  if (message?.type !== "APPLYTRACK_CAPTURE") return;

  (async () => {
    const settings = await getSettings();
    const platform = boardForUrl(_sender.url) ?? message.payload?.platform;
    const board = Object.hasOwn(JOB_BOARDS, platform) ? JOB_BOARDS[platform] : undefined;
    const platformDisabled = board && (!settings[board.key] || !await hasBoardAccess(platform));
    if (message.reason !== "manual" && (!settings.autoCapture || platformDisabled)) {
      sendResponse({ skipped: true });
      return;
    }

    try {
      const result = await postCapture(message.payload);
      const app = result.application;
      const label = `${app.jobTitle} @ ${app.companyName}`;
      const clickedApply = app.status === "CLICKED_APPLY";
      const saved = app.status === "SAVED";

      await logActivity({
        status: result.duplicate ? "duplicate" : saved ? "saved" : clickedApply ? "clicked_apply" : "captured",
        label,
        platform: app.platform,
        id: app.id,
      });

      if (result.duplicate) {
        notify("Already tracked", `${label} is already in ApplyTrack.`);
      } else if (saved) {
        notify("Job saved for later", label);
      } else if (clickedApply) {
        notify("Apply click tracked", `${label}. Update it to Applied after submitting the application.`);
      } else {
        notify("Application captured ✓", `${label} (${app.platform})`);
      }
      sendResponse({ ok: true, result });
    } catch (err) {
      const error = String(err.message || err);
      await logActivity({
        status: "error",
        label: message.payload?.jobTitle || "Unknown job",
        platform: message.payload?.platform || "",
        error,
      });
      // Content-validation failures ("capture fired on a page without job
      // context") are noisy for auto-capture — log them only, no popup.
      if (message.reason === "linkedin-clicked-apply" || !/could not extract required fields/i.test(error)) {
        notify("Capture failed", error);
      }
      sendResponse({ ok: false, error });
    }
  })();

  return true; // keep the message channel open for async response
});
