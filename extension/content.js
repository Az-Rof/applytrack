/**
 * ApplyTrack — Content Script
 *
 * Strategy:
 *  1. Detect "Apply" clicks / form submits (click delegation + submit listener).
 *  2. After a short delay give the SPA time to navigate, then scrape the page.
 *  3. Send the payload to the background service worker, which POSTs to the API.
 */

const PLATFORM_RULES = {
  "glints.com": { name: "Glints" },
  "id.jobstreet.com": { name: "JobStreet" },
  "linkedin.com": { name: "LinkedIn" },
  "kalibrr.com": { name: "Kalibrr" },
  "indeed.com": { name: "Indeed" },
};

function platformForHost() {
  const host = location.hostname.replace(/^www\./, "");
  for (const key of Object.keys(PLATFORM_RULES)) {
    if (host === key || host.endsWith(`.${key}`)) return PLATFORM_RULES[key].name;
  }
  return "Others";
}

/* ------------------------------- scraping ------------------------------- */

function firstText(selectors) {
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el && el.textContent && el.textContent.trim()) {
      return el.textContent.trim().replace(/\s+/g, " ");
    }
  }
  return "";
}

/** Parse schema.org baseSalary (single value or min–max range) to text. */
function jsonLdSalary(node) {
  const bs = node.baseSalary;
  const v = bs?.value ?? {};
  const currency = bs?.currency || v.currency || "";
  if (v.value != null) {
    return `${v.value}${currency ? ` ${currency}` : ""}`.trim();
  }
  if (v.minValue != null || v.maxValue != null) {
    const range = [v.minValue, v.maxValue].filter((x) => x != null).join(" - ");
    const unit = v.unitText ? ` / ${String(v.unitText).toLowerCase()}` : "";
    return `${range}${currency ? ` ${currency}` : ""}${unit}`.trim();
  }
  return "";
}

/** Standalone employment-type words (EN/ID) → canonical label. */
const EMPLOYMENT_TYPE_WORDS = {
  "full-time": "Full-time",
  "full time": "Full-time",
  "penuh waktu": "Full-time",
  permanent: "Full-time",
  "part-time": "Part-time",
  "part time": "Part-time",
  "paruh waktu": "Part-time",
  contract: "Contract",
  kontrak: "Contract",
  temporary: "Contract",
  internship: "Internship",
  intern: "Internship",
  magang: "Internship",
  freelance: "Freelance",
};

/** Scan small leaf elements for a standalone employment-type word. */
function findEmploymentType() {
  const els = document.querySelectorAll("div, span, p, li, td, a, button");
  const limit = Math.min(els.length, 3000);
  for (let i = 0; i < limit; i++) {
    const el = els[i];
    if (el.children.length > 0) continue; // leaves only — avoid big containers
    const text = (el.textContent ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    if (!text || text.length > 25) continue;
    const mapped = EMPLOYMENT_TYPE_WORDS[text];
    if (mapped) return mapped;
  }
  return "";
}

/** Best-effort: first salary-looking amount (Rp/IDR) in the main content. */
function findSalaryText() {
  const root = document.querySelector("main") ?? document.body;
  const text = (root.innerText || "").replace(/\s+/g, " ");
  const m = text.match(
    /(?:Rp|IDR)\s?[\d.,]+\s*(?:[-–—]\s*(?:Rp\s?)?[\d.,]+)?(?:\s*\/?\s*(?:bulan|bln|month|jam|hour|hari|day|tahun|thn|year))?/i,
  );
  return m ? m[0].trim() : "";
}

function fromJsonLd() {
  const scripts = document.querySelectorAll('script[type="application/ld+json"]');
  for (const s of scripts) {
    try {
      const data = JSON.parse(s.textContent);
      const list = Array.isArray(data) ? data : [data];
      for (const node of list) {
        if (node["@type"] === "JobPosting") {
          return {
            jobTitle: node.title ?? "",
            companyName:
              (typeof node.hiringOrganization === "string"
                ? node.hiringOrganization
                : node.hiringOrganization?.name) ?? "",
            location:
              node.jobLocation?.address?.addressLocality ??
              (Array.isArray(node.jobLocation)
                ? node.jobLocation[0]?.address?.addressLocality
                : "") ??
              "",
            employmentType: Array.isArray(node.employmentType)
              ? node.employmentType[0]
              : node.employmentType ?? "",
            salary: jsonLdSalary(node),
            description: (node.description ?? "").replace(/<[^>]+>/g, " ").slice(0, 3000),
          };
        }
      }
    } catch {
      /* ignore malformed JSON-LD */
    }
  }
  return null;
}

function scrapePage() {
  const platform = platformForHost();
  const jsonLd = fromJsonLd() ?? {};

  let jobTitle = jsonLd.jobTitle;
  let companyName = jsonLd.companyName;

  // Platform-specific selectors (best-effort, kept short & resilient)
  if (platform === "LinkedIn") {
    jobTitle ||= firstText([
      ".job-details-jobs-unified-top-card__job-title h1",
      ".jobs-unified-top-card__job-title",
      "h1",
    ]);
    companyName ||= firstText([
      ".job-details-jobs-unified-top-card__company-name",
      ".jobs-unified-top-card__company-name",
      ".jobs-details__main-content a[href*='/company/']",
      ".jobs-search__job-details--container a[href*='/company/']",
    ]);
  } else if (platform === "Glints") {
    jobTitle ||= firstText(["h1"]);
    companyName ||= firstText(["a[href*='/companies/']", "[data-testid='company-name']"]);
  } else if (platform === "JobStreet") {
    jobTitle ||= firstText(["[data-automation='job-detail-title']", "main h1"]);
    companyName ||= firstText(["[data-automation='advertiser-name']", "[data-automation='job-detail-company']"]);
  } else if (platform === "Kalibrr") {
    jobTitle ||= firstText(["h1"]);
    companyName ||= firstText(["a[href*='/c/']", ".company-name"]);
  } else if (platform === "Indeed") {
    jobTitle ||= firstText([".jobsearch-JobInfoHeader-title", "h1"]);
    companyName ||= firstText([
      "[data-testid='inlineHeader-companyName']",
      ".jobsearch-CompanyInfoContainer a",
    ]);
  }

  jobTitle ||= document.title.split(/[|\-–]/)[0].trim();
  const selectedLinkedInJob = platform === "LinkedIn" && /^\/jobs\//i.test(location.pathname)
    ? new URLSearchParams(location.search).get("currentJobId")
    : null;
  const canonical = /^\d{1,24}$/.test(selectedLinkedInJob ?? "")
    ? `https://www.linkedin.com/jobs/view/${selectedLinkedInJob}`
    : document.querySelector('link[rel="canonical"]')?.href ?? location.href;

  return {
    jobTitle,
    companyName,
    platform,
    location: jsonLd.location || firstText(["[data-automation='job-detail-location']", ".location"]),
    employmentType: jsonLd.employmentType || findEmploymentType(),
    salary: jsonLd.salary || findSalaryText(),
    jobUrl: canonical,
    pageText: (
      jsonLd.description ||
      (platform !== "JobStreet" ? document.body?.innerText : "") ||
      ""
    ).slice(0, 8000),
    appliedAt: new Date().toISOString(),
  };
}

/* ----------------------------- apply detection ----------------------------
 * Two-phase capture: clicking "Apply/Lamar" usually only OPENS the
 * application flow (CV upload, questionnaires, skills steps). The capture is
 * sent only when a completion signal appears — the final submit click, a
 * success message, or navigation to a success URL. Job data is snapshotted
 * when the flow opens, while the job details are still on screen.
 */

const APPLY_FLOW_RE =
  /\b(apply|lamar|melamar|quick apply|easy apply|apply now|apply for this job)\b/i;
const SUBMIT_RE = /\b(kirim|submit|send|selesai|finish|done)\b/i;
const SUCCESS_TEXT_RE =
  /(lamaran(?!.{0,10}akan).{0,30}(terkirim|dikirim|diterima)|berhasil melamar|application.{0,30}(submitted|sent|received)|successfully (applied|submitted)|thanks for applying)/i;
const SUCCESS_URL_RE = /applied|application[-_]?(sent|submitted|success)|successfully|success|thanks/i;
const APPLIED_LIST_RE = /my-activity|applied-jobs/i;
const LINKEDIN_EASY_APPLY_RE =
  /\b(?:(?:easy|quick)[\s_-]*apply|(?:lamar|melamar|lamaran)\s+(?:mudah|cepat))\b/i;
const LINKEDIN_EXTERNAL_APPLY_RE =
  /^(?:apply(?: now| for this job)?|lamar(?: sekarang| pekerjaan ini)?|melamar|ajukan lamaran)$|^(?:apply (?:to|for|on|at)|lamar (?:untuk|ke|di|posisi))\s/i;
const LINKEDIN_EXTERNAL_HINT_RE = /\b(?:company (?:site|website)|external (?:site|website)|apply off[ -]?site|situs (?:web )?(?:perusahaan|eksternal)|situs pihak ketiga)\b/i;
const LINKEDIN_TRACKER_QUESTION_RE = /anda sudah selesai melamar|(?:did you|have you) (?:finish(?:ed)? applying|apply|applied)|did you complete your application/i;
const LINKEDIN_SUBMIT_RE = /\b(?:submit\s+application|kirim\s+lamaran)\b/i;
const LINKEDIN_SUCCESS_RE =
  /^(?:lamaran (?:anda |kamu )?(?:(?:telah|sudah|berhasil) )?dikirim|(?:your )?application (?:(?:has been|was) )?(?:successfully )?(?:sent|submitted))[.!]?$/i;

const FLOW_TIMEOUT_MS = 10 * 60 * 1000; // user has 10 minutes to finish

let lastCapture = 0;
let flowActive = false;
let captured = false;
let flowDeadline = 0;
let pendingPayload = null;
let linkedinSubmitPending = false;
let linkedinSuccessWasVisible = false;

function labelOf(el) {
  if (!el) return "";
  return [
    el.getAttribute?.("aria-label"),
    el.getAttribute?.("title"),
    el.getAttribute?.("data-testid"),
    el.innerText,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Phase 1: an Apply-like interaction opens the flow — snapshot, don't send. */
function startFlow() {
  if (capturePlatform !== "LinkedIn" && captured && Date.now() - lastCapture < 30_000) return;
  flowActive = true;
  captured = false;
  flowDeadline = Date.now() + FLOW_TIMEOUT_MS;
  // The job details are on screen right now — success screens replace them.
  pendingPayload = scrapePage();
  linkedinSubmitPending = false;
}

async function sendCaptureMessage(message) {
  try {
    // A tab opened before an extension reload can still run this script.
    if (!chrome.runtime?.id) return;
    await chrome.runtime.sendMessage(message);
  } catch (error) {
    // Reloading between the check and the send can also invalidate the context.
    if (!/extension context invalidated/i.test(error?.message ?? "")) {
      console.warn("ApplyTrack could not send the capture.", error);
    }
  }
}

function sendCapture(payload, reason) {
  return sendCaptureMessage({ type: "APPLYTRACK_CAPTURE", payload, reason });
}

function confirmLinkedInExternalApplication(button) {
  const label = button.innerText?.trim() || button.getAttribute("aria-label")?.trim();
  if (!/^(?:yes|ya|sudah)$/i.test(label ?? "")) return;
  for (let node = button.parentElement, depth = 0; node && node !== document.body && depth < 4; node = node.parentElement, depth++) {
    const text = (node.innerText ?? "").replace(/\s+/g, " ");
    if (!LINKEDIN_TRACKER_QUESTION_RE.test(text)) continue;
    void sendCaptureMessage({ type: "APPLYTRACK_LINKEDIN_CONFIRM_EXTERNAL" });
    return;
  }
}

/** Phase 2: completion detected — send the (snapshotted) application. */
function capture(reason, delay = 2500) {
  const now = Date.now();
  if (capturePlatform !== "LinkedIn" && now - lastCapture < 30_000) return;
  lastCapture = now;
  captured = true;
  flowActive = false;
  const payload = pendingPayload;
  pendingPayload = null;
  const send = () => {
    const data = payload ?? scrapePage();
    void sendCapture(data, reason);
  };
  if (delay) setTimeout(send, delay);
  else send();
}

/** LinkedIn's regular Apply button often leaves LinkedIn for an employer site.
 * Record that event as a click; it does not prove the application was sent.
 */
function captureClickedApply() {
  flowActive = false;
  pendingPayload = null;
  const payload = scrapePage();
  payload.clickedApply = true;
  void sendCapture(payload, "linkedin-clicked-apply");
}

function isCompletionSignal(label) {
  if (label && label.length < 120 && SUBMIT_RE.test(label)) return true;
  const text = document.body.innerText || "";
  if (SUCCESS_TEXT_RE.test(text.slice(0, 30000))) return true;
  if (
    SUCCESS_URL_RE.test(location.pathname) &&
    !APPLIED_LIST_RE.test(location.pathname)
  ) {
    return true;
  }
  return false;
}

function linkedinSuccessVisible() {
  const text = document.body?.innerText ?? "";
  return text.split(/\r?\n/).some((line) =>
    LINKEDIN_SUCCESS_RE.test(line.trim().replace(/\s+/g, " ")),
  );
}

const capturePlatform = platformForHost();

if (capturePlatform === "LinkedIn") {
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest("button, a, [role='button'], input[type='submit']");
    if (!button) return;
    if (/^\/jobs-tracker\/?$/i.test(location.pathname) &&
      new URLSearchParams(location.search).get("stage") === "clicked_apply") {
      confirmLinkedInExternalApplication(button);
      return;
    }
    if (!/^\/jobs\/view\/(?:[^/]+-)?\d+\/?$/i.test(location.pathname) &&
      !(/^\/jobs\//i.test(location.pathname) &&
        /^\d{1,24}$/.test(new URLSearchParams(location.search).get("currentJobId") ?? ""))) return;
    const label = labelOf(button);
    if (!label || label.length >= 200) return;
    const externalApply = [button.innerText, button.getAttribute("aria-label"), button.getAttribute("title")]
      .some((value) => LINKEDIN_EXTERNAL_APPLY_RE.test(value?.trim().replace(/\s+/g, " ") ?? "")) ||
      LINKEDIN_EXTERNAL_HINT_RE.test(label);

    if (flowActive && LINKEDIN_SUBMIT_RE.test(label)) {
      linkedinSuccessWasVisible = linkedinSuccessVisible();
      linkedinSubmitPending = true;
    } else if (LINKEDIN_EASY_APPLY_RE.test(label)) {
      startFlow();
    } else if (externalApply && !button.closest("[role='dialog'], dialog")) {
      captureClickedApply();
    }
  }, true);

  setInterval(() => {
    if (!flowActive) return;
    if (Date.now() > flowDeadline) {
      flowActive = false;
      pendingPayload = null;
      linkedinSubmitPending = false;
      return;
    }
    if (!linkedinSubmitPending) return;
    const visible = linkedinSuccessVisible();
    if (visible && !linkedinSuccessWasVisible) {
      pendingPayload.appliedAt = new Date().toISOString();
      capture("linkedin-application-confirmed", 0);
    }
    linkedinSuccessWasVisible = visible;
  }, 500);
} else if (capturePlatform !== "JobStreet" && capturePlatform !== "Indeed") {
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const el = target?.closest("button, a, [role='button'], input[type='submit']");
      if (!el) return;
      const label = labelOf(el);
      if (flowActive && !captured && isCompletionSignal(label)) {
        capture("flow-complete");
      } else if (APPLY_FLOW_RE.test(label) && label.length < 120) {
        startFlow();
      }
    },
    true,
  );

  document.addEventListener(
    "submit",
    (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      const label = labelOf(event.submitter ?? null);
      if (flowActive && !captured && isCompletionSignal(label)) capture("form-submit");
    },
    true,
  );

  // Direct hit on an apply page (external ATS redirect, bookmark): watch for
  // completion without an initial "Apply" click.
  if (/\/apply(\/|$)/i.test(location.pathname)) startFlow();

  // Success page loaded directly (e.g. redirect after an external ATS form).
  if (
    SUCCESS_URL_RE.test(location.pathname) &&
    !APPLIED_LIST_RE.test(location.pathname) &&
    !/\/apply/i.test(location.pathname)
  ) {
    capture("success-page");
  }

  // Poll for success messages (SPAs often swap content without URL changes).
  setInterval(() => {
    if (!flowActive || captured) return;
    if (Date.now() > flowDeadline) {
      flowActive = false;
      pendingPayload = null;
      return;
    }
    if (isCompletionSignal(null)) capture("success-detected");
  }, 2000);
}

/* ---------------------------- Indeed Smart Apply -------------------------- */
const INDEED_SMART_APPLY_PATH = /^\/beta\/indeedapply\/applybyapplyablejobid\/?$/i;
const INDEED_SUBMITTED_RE =
  /^(?:your application has been submitted|your application was submitted to .+|lamaran (?:anda |kamu )?(?:(?:telah|sudah|berhasil) )?(?:dikirim|terkirim))[.!]?$/i;

function indeedApplicationSnapshot() {
  // Smart Apply opens a separate document. Its initial data carries the
  // posting identity even when the form and confirmation replace the UI.
  for (const script of document.scripts) {
    const initialData = script.textContent.match(/^\s*window\._initialData\s*=\s*(\{[^\r\n]*\});\s*$/m)?.[1];
    if (!initialData) continue;
    try {
      const job = JSON.parse(initialData).jobInfo;
      if (!/^[0-9a-f]{16}$/i.test(job?.jk ?? "") ||
        typeof job.jobTitle !== "string" || typeof job.jobCompany !== "string") continue;
      const jobTitle = job.jobTitle.trim().slice(0, 200);
      const companyName = job.jobCompany.trim().slice(0, 200);
      if (!jobTitle || !companyName) continue;
      return {
        platform: "Indeed",
        jobTitle,
        companyName,
        location: typeof job.jobLocation === "string" ? job.jobLocation.trim().slice(0, 200) : "",
        jobUrl: `https://www.indeed.com/viewjob?jk=${job.jk.toLowerCase()}`,
      };
    } catch {
      // Ignore unrecognized page data.
    }
  }
  return null;
}

function watchIndeedApplication() {
  const snapshot = indeedApplicationSnapshot();
  if (!snapshot) return;

  function checkConfirmation() {
    const messages = document.querySelectorAll("h1, h2, h3, [role='heading'], [role='status'], [role='alert']");
    const confirmed = [...messages].some((element) => element.getClientRects().length &&
      INDEED_SUBMITTED_RE.test((element.innerText ?? "").trim().replace(/\s+/g, " ")));
    if (!confirmed) return;
    observer.disconnect();
    void sendCapture({ ...snapshot, appliedAt: new Date().toISOString() }, "indeed-application-confirmed");
  }

  const observer = new MutationObserver(checkConfirmation);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class", "hidden", "style"] });
  checkConfirmation();
}

const isIndeedSmartApply = location.hostname === "smartapply.indeed.com" &&
  INDEED_SMART_APPLY_PATH.test(location.pathname);
if (isIndeedSmartApply) watchIndeedApplication();

// Manual capture from the popup
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "APPLYTRACK_SCRAPE") return;
  const payload = isIndeedSmartApply ? indeedApplicationSnapshot()
    : capturePlatform === "JobStreet" ? jobStreetSnapshot()
    : scrapePage();
  sendResponse({ payload });
  return true;
});
