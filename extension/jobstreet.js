const JOBSTREET_PENDING_KEY = "applytrack:jobstreet-pending";
const JOBSTREET_PENDING_MS = 30 * 60 * 1000;
const JOBSTREET_SUCCESS_TEXT = /^(?:(?:your )?application (?:has been |was )?(?:successfully )?(?:submitted|sent)|you(?: have|'ve) (?:successfully )?applied|successfully applied|thanks? (?:you )?for applying|lamaran(?: kamu| anda|mu)? (?:telah )?(?:berhasil )?(?:dikirim|terkirim)|berhasil melamar)[.!]?$/i;

function jobStreetPostingId(path) {
  return path.match(/^\/(?:id\/)?job\/(\d+)\/?$/)?.[1];
}

function jobStreetSnapshot() {
  const id = jobStreetPostingId(location.pathname);
  if (!id) return undefined;
  const { jobTitle, companyName, location: jobLocation, companyLocation, employmentType, salary } = scrapePage();
  if (typeof jobTitle !== "string" || !jobTitle.trim() ||
    typeof companyName !== "string" || !companyName.trim()) return undefined;
  return {
    jobTitle: jobTitle.slice(0, 200),
    companyName: companyName.slice(0, 200),
    location: String(jobLocation || "").slice(0, 200),
    companyLocation,
    employmentType: String(employmentType || "").slice(0, 100),
    salary: String(salary || "").slice(0, 100),
    platform: "JobStreet",
    jobUrl: "https://id.jobstreet.com/id/job/" + id,
  };
}

function jobStreetPending() {
  try {
    const pending = JSON.parse(sessionStorage.getItem(JOBSTREET_PENDING_KEY));
    if (pending && pending.deadline > Date.now()) return pending;
    sessionStorage.removeItem(JOBSTREET_PENDING_KEY);
  } catch {
    // Session storage may be unavailable in this browser.
  }
  return null;
}

function markJobStreetSubmissionAttempt() {
  const pending = jobStreetPending();
  const jobId = jobStreetPostingId(location.pathname);
  if (!jobId || !pending?.payload.jobUrl.endsWith("/" + jobId)) return false;
  sessionStorage.setItem(JOBSTREET_PENDING_KEY, JSON.stringify({ ...pending, attemptedOnDetail: true }));
  return true;
}

function jobStreetSuccessVisible() {
  const elements = document.querySelectorAll("main h1, main h2, [role='alert'], [role='status'], [role='dialog'] h1, [role='dialog'] h2");
  return Array.from(elements).some((element) =>
    element.getClientRects().length && element.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false &&
    JOBSTREET_SUCCESS_TEXT.test((element.innerText || "").trim().replace(/\s+/g, " ")),
  );
}

document.addEventListener("click", (event) => {
  if (!event.isTrusted) return;
  const control = event.target instanceof Element
    ? event.target.closest("a, button, [role='button']")
    : null;
  const label = (control?.getAttribute("aria-label") || control?.innerText || "").trim();
  if (/^(?:kirim(?: lamaran)?|submit(?: application)?|send application)$/i.test(label) &&
    markJobStreetSubmissionAttempt()) return;
  if (control?.getAttribute("data-automation") !== "job-detail-apply" &&
    !/^(?:lamar(?: sekarang| pekerjaan ini| cepat)?|lamaran cepat|kirim lamaran|quick apply|apply(?: now| for this job)?)$/i.test(label)) return;
  const payload = jobStreetSnapshot();
  if (!payload || jobStreetSuccessVisible()) return;
  if (control instanceof HTMLAnchorElement && control.origin !== location.origin) return;
  sessionStorage.setItem(JOBSTREET_PENDING_KEY, JSON.stringify({
    payload,
    deadline: Date.now() + JOBSTREET_PENDING_MS,
  }));
}, true);

document.addEventListener("submit", (event) => {
  if (event.isTrusted) markJobStreetSubmissionAttempt();
}, true);

let jobStreetCaptureInProgress = false;
let jobStreetRetryAt = 0;
setInterval(async () => {
  if (jobStreetCaptureInProgress || Date.now() < jobStreetRetryAt) return;
  const pending = jobStreetPending();
  if (!pending || !jobStreetSuccessVisible()) return;
  const currentJobId = jobStreetPostingId(location.pathname);
  if (currentJobId && (!pending.attemptedOnDetail || !pending.payload.jobUrl.endsWith("/" + currentJobId))) return;

  const appliedAt = pending.appliedAt || new Date().toISOString();
  sessionStorage.setItem(JOBSTREET_PENDING_KEY, JSON.stringify({ ...pending, appliedAt }));
  jobStreetCaptureInProgress = true;
  try {
    const result = await chrome.runtime.sendMessage({
      type: "APPLYTRACK_CAPTURE",
      payload: { ...pending.payload, appliedAt },
      reason: "jobstreet-confirmed",
    });
    if (result?.ok || result?.skipped) {
      if (jobStreetPending()?.appliedAt === appliedAt) sessionStorage.removeItem(JOBSTREET_PENDING_KEY);
      return;
    }
  } catch {
    // The worker can become available on a later retry.
  } finally {
    jobStreetRetryAt = Date.now() + 30_000;
    jobStreetCaptureInProgress = false;
  }
}, 750);

window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== location.origin ||
    event.data?.type !== "applytrack:jobstreet-applied-jobs" ||
    !/^\/(?:id\/)?my-activity\/applied-jobs\/?$/.test(location.pathname) ||
    !Array.isArray(event.data.jobs)) return;

  void chrome.runtime.sendMessage({
    type: "APPLYTRACK_SYNC_JOBSTREET",
    jobs: event.data.jobs,
  }).catch(() => {});
});
