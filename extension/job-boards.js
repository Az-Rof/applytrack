const JOB_BOARDS = {
  LinkedIn: {
    key: "autoCaptureLinkedIn", origins: ["*://*.linkedin.com/*"],
    scripts: [{ js: ["content.js"], runAt: "document_idle" }],
  },
  Glints: {
    key: "autoCaptureGlints", origins: ["*://*.glints.com/*"],
    scripts: [
      { js: ["content.js"], runAt: "document_idle" },
      { js: ["glints-page.js"], runAt: "document_start", world: "MAIN" },
    ],
  },
  JobStreet: {
    key: "autoCaptureJobStreet", origins: ["https://id.jobstreet.com/*"],
    scripts: [
      { js: ["jobstreet-page.js"], runAt: "document_start", world: "MAIN" },
      { js: ["content.js", "jobstreet.js"], runAt: "document_start" },
    ],
  },
  Kalibrr: {
    key: "autoCaptureKalibrr", origins: ["https://*.kalibrr.com/*", "https://*.kalibrr.id/*"],
    scripts: [
      { js: ["kalibrr-page.js"], runAt: "document_start", world: "MAIN" },
      { js: ["content.js"], runAt: "document_idle" },
    ],
  },
  Indeed: {
    key: "autoCaptureIndeed", origins: ["*://*.indeed.com/*"],
    scripts: [
      { js: ["indeed-myjobs-page.js"], matches: ["https://myjobs.indeed.com/*"], runAt: "document_start", world: "MAIN" },
      { js: ["indeed-myjobs.js"], matches: ["https://myjobs.indeed.com/*"], runAt: "document_start" },
      { js: ["content.js"], runAt: "document_idle" },
    ],
  },
};

function hasBoardAccess(platform) {
  return chrome.permissions.contains({ origins: JOB_BOARDS[platform].origins });
}

function boardForUrl(rawUrl) {
  try {
    const { hostname, protocol } = new URL(rawUrl);
    if (protocol !== "https:" && protocol !== "http:") return null;
    for (const [platform, { origins }] of Object.entries(JOB_BOARDS)) {
      for (const origin of origins) {
        const [scheme, pattern] = origin.split("://");
        if (scheme !== "*" && protocol !== `${scheme}:`) continue;
        const host = pattern.slice(0, -2);
        if (host.startsWith("*.")) {
          const domain = host.slice(2);
          if (hostname === domain || hostname.endsWith(`.${domain}`)) return platform;
        } else if (hostname === host) return platform;
      }
    }
  } catch {
    return null;
  }
  return null;
}
