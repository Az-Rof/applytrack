const statusEl = document.getElementById("status");
const captureBtn = document.getElementById("capture");
const syncBtn = document.getElementById("sync");
const openBtn = document.getElementById("open");
const optionsBtn = document.getElementById("options");
const activityEl = document.getElementById("activity");
const clearActivityBtn = document.getElementById("clearActivity");
const themeToggleBtn = document.getElementById("themeToggle");
const autoCaptureToggle = document.getElementById("autoCaptureToggle");

const tabDot = document.getElementById("tabDot");
const tabName = document.getElementById("tabName");
const tabPill = document.getElementById("tabPill");

const authLoggedOut = document.getElementById("authLoggedOut");
const authLoggedIn = document.getElementById("authLoggedIn");
const authEmailInput = document.getElementById("authEmail");
const authPasswordInput = document.getElementById("authPassword");
const authLoginBtn = document.getElementById("authLogin");
const authLogoutBtn = document.getElementById("authLogout");
const authEmailText = document.getElementById("authEmailText");
const authAvatar = document.getElementById("authAvatar");
let jobStreetSyncPending = false;

function setStatus(message, kind = "") {
  statusEl.textContent = message;
  statusEl.className = `status ${kind}`;
}

async function getApiUrl() {
  const { apiUrl } = await chrome.storage.sync.get({ apiUrl: "http://localhost:3000" });
  return String(apiUrl || "http://localhost:3000").replace(/\/+$/, "") || "http://localhost:3000";
}

/* ------------------------------- theme --------------------------------- */
function applyTheme(theme) {
  const isDark = theme === "dark";
  document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
  themeToggleBtn.textContent = isDark ? "☀" : "☾";
  themeToggleBtn.title = isDark ? "Switch to light mode" : "Switch to dark mode";
}

async function initPreferences() {
  const { theme = "light", autoCapture = true } = await chrome.storage.sync.get({
    theme: "light",
    autoCapture: true,
  });
  applyTheme(theme);
  autoCaptureToggle.checked = Boolean(autoCapture);
}

themeToggleBtn.addEventListener("click", async () => {
  const current = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
  const next = current === "dark" ? "light" : "dark";
  applyTheme(next);
  await chrome.storage.sync.set({ theme: next });
});

autoCaptureToggle.addEventListener("change", async () => {
  await chrome.storage.sync.set({ autoCapture: autoCaptureToggle.checked });
  setStatus(
    autoCaptureToggle.checked ? "Auto-capture enabled." : "Auto-capture paused.",
    "ok",
  );
});

/* ------------------------------- auth ---------------------------------- */
async function getSession() {
  const res = await chrome.runtime.sendMessage({ type: "APPLYTRACK_GET_SESSION" });
  return res?.session ?? null;
}

function detectSupportedBoard(url) {
  if (/glints\.com/i.test(url ?? "")) return "Glints";
  if (/id\.jobstreet\.com/i.test(url ?? "")) return "JobStreet";
  if (/linkedin\.com/i.test(url ?? "")) return "LinkedIn";
  if (/indeed\.com/i.test(url ?? "")) return "Indeed";
  if (/^https?:\/\/(?:[^./]+\.)*kalibrr\.(?:com|id)(?:[/?#]|$)/i.test(url ?? "")) return "Kalibrr";
  return null;
}

function renderTabBanner(tabUrl, syncPlatform) {
  if (syncPlatform) {
    tabDot.className = "tab-dot ready";
    tabName.textContent = syncPlatform === "Indeed" ? "Indeed My jobs" : syncPlatform;
    tabPill.textContent = "Ready to sync";
    tabPill.className = "tab-pill ready";
    return;
  }
  const board = detectSupportedBoard(tabUrl);
  if (board) {
    tabDot.className = "tab-dot ready";
    tabName.textContent = board;
    tabPill.textContent = "Capture ready";
    tabPill.className = "tab-pill";
    return;
  }
  tabDot.className = "tab-dot";
  tabName.textContent = "Unsupported page";
  tabPill.textContent = "No job board";
  tabPill.className = "tab-pill";
}

async function renderAuth() {
  const session = await getSession().catch(() => null);
  const loggedIn = Boolean(session);
  authLoggedOut.hidden = loggedIn;
  authLoggedIn.hidden = !loggedIn;
  if (loggedIn) {
    const email = session.email ?? "Logged in";
    authEmailText.textContent = email;
    authAvatar.textContent = email.slice(0, 2).toUpperCase();
  }
  captureBtn.disabled = !loggedIn;
  syncBtn.disabled = true;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const target =
    tab?.id &&
    (await chrome.runtime
      .sendMessage({ type: "APPLYTRACK_GET_SYNC_TARGET", tabId: tab.id })
      .catch(() => null));
  const platform = target?.platform ?? null;
  renderTabBanner(tab?.url, platform);

  if (!loggedIn) {
    syncBtn.textContent = "Sync applications";
    setStatus("Log in above to sync and capture.");
    return;
  }

  syncBtn.textContent = platform ? "Sync " + platform : "Sync applications";
  syncBtn.disabled = !platform || jobStreetSyncPending;
  if (!platform) {
    setStatus("Open a Glints, JobStreet, LinkedIn, Indeed My jobs, or Kalibrr tab to sync.");
  } else {
    setStatus("");
  }
}

authLoginBtn.addEventListener("click", async () => {
  const email = authEmailInput.value.trim();
  const password = authPasswordInput.value;
  if (!email || !password) {
    setStatus("Enter your email and password.", "err");
    return;
  }
  authLoginBtn.disabled = true;
  setStatus("Logging in…");
  let apiUrl = "";
  try {
    apiUrl = await getApiUrl();
    const res = await fetch(`${apiUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 500) {
      throw new Error(
        "Server error — the database still needs the migration. In the project folder run: npm run db:migrate-auth",
      );
    }
    if (!res.ok || !data.token) {
      throw new Error(data.error || `Login failed (HTTP ${res.status})`);
    }
    await chrome.storage.local.set({
      sessionToken: data.token,
      sessionEmail: data.user?.email ?? email,
      sessionApiUrl: apiUrl,
    });
    authPasswordInput.value = "";
    await renderAuth();
    setStatus(`Logged in as ${data.user?.email ?? email} ✓`, "ok");
  } catch (err) {
    const raw = String(err.message || err);
    const msg = /failed to fetch|networkerror|load failed/i.test(raw)
      ? `Can't reach the ApplyTrack server at ${apiUrl || "http://localhost:3000"} — is \`npm run dev\` running?`
      : raw;
    setStatus(msg, "err");
  } finally {
    authLoginBtn.disabled = false;
  }
});

authLogoutBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "APPLYTRACK_LOGOUT" }).catch(() => undefined);
  setStatus("Logged out.");
  await renderAuth();
});

for (const button of document.querySelectorAll("[data-email-mode]")) {
  button.addEventListener("click", async () => {
    const url = new URL("/login", await getApiUrl());
    url.searchParams.set("mode", button.dataset.emailMode);
    await chrome.tabs.create({ url: url.href });
  });
}

function badgeForActivity(status) {
  switch (status) {
    case "error":
      return { text: "Error", cls: "err" };
    case "duplicate":
      return { text: "Duplicate", cls: "dup" };
    case "clicked_apply":
      return { text: "Clicked Apply", cls: "dup" };
    case "synced":
      return { text: "Synced", cls: "ok" };
    default:
      return { text: "Captured", cls: "ok" };
  }
}

async function renderActivity() {
  const [{ activity = [] }, apiUrl] = await Promise.all([
    chrome.storage.local.get({ activity: [] }),
    getApiUrl(),
  ]);
  activityEl.innerHTML = "";
  clearActivityBtn.hidden = activity.length === 0;

  if (!activity.length) {
    activityEl.innerHTML =
      '<li style="color:var(--text-muted);text-align:center;">No recent activity yet.</li>';
    return;
  }

  for (const item of activity) {
    const li = document.createElement("li");
    const badge = badgeForActivity(item.status);
    if (item.id) {
      li.className = "clickable";
      li.title = "Open in ApplyTrack dashboard";
      li.addEventListener("click", () => {
        chrome.tabs.create({ url: `${apiUrl}/applications/${item.id}` });
      });
    }
    li.innerHTML = `
      <div class="act-top">
        <span class="act-label">${escapeHtml(item.label)}</span>
        <span class="act-badge ${badge.cls}">${escapeHtml(badge.text)}</span>
      </div>
      <small>${escapeHtml(item.platform || "ApplyTrack")} · ${new Date(item.at).toLocaleString()}${
        item.error ? ` · ${escapeHtml(item.error)}` : ""
      }</small>
    `;
    activityEl.appendChild(li);
  }
}

clearActivityBtn.addEventListener("click", async () => {
  await chrome.storage.local.set({ activity: [] });
  await renderActivity();
});

function escapeHtml(value) {
  const div = document.createElement("div");
  div.textContent = String(value ?? "");
  return div.innerHTML;
}

function formatSummary(summary = {}) {
  const parts = [];
  if (summary.created) parts.push(`${summary.created} new`);
  if (summary.updated) parts.push(`${summary.updated} updated`);
  if (summary.unchanged) parts.push(`${summary.unchanged} unchanged`);
  if (summary.conflicts?.length) parts.push(`${summary.conflicts.length} conflicts`);
  return parts.join(" · ");
}

function confirmJobStreetCapture() {
  const dialog = document.getElementById("confirmJobStreet");
  dialog.returnValue = "cancel";
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "applied"), {
      once: true,
    });
    dialog.showModal();
  });
}

captureBtn.addEventListener("click", async () => {
  captureBtn.disabled = true;
  setStatus("Capturing…");
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("No active tab");

    const response = await chrome.tabs.sendMessage(tab.id, {
      type: "APPLYTRACK_SCRAPE",
    });
    if (!response?.payload) throw new Error("Could not read this page");
    if (response.payload.platform === "JobStreet") {
      if (!(await confirmJobStreetCapture())) {
        setStatus("");
        return;
      }
      response.payload.appliedAt = new Date().toISOString();
    }

    const result = await chrome.runtime.sendMessage({
      type: "APPLYTRACK_CAPTURE",
      payload: response.payload,
      reason: "manual",
    });

    if (result?.ok) {
      setStatus(
        result.result.duplicate
          ? "Already tracked ✓"
          : `Captured: ${result.result.application.jobTitle}`,
        "ok",
      );
    } else {
      throw new Error(result?.error || "Capture failed");
    }
    await renderActivity();
  } catch (err) {
    const raw = String(err.message || err);
    const msg = /could not extract required fields/i.test(raw)
      ? "Capture failed — open the job's detail page first (title & company visible), then press Capture"
      : raw;
    setStatus(msg, "err");
  } finally {
    captureBtn.disabled = false;
  }
});

syncBtn.addEventListener("click", async () => {
  syncBtn.disabled = true;
  setStatus("Starting sync…");
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("No active tab");
    jobStreetSyncPending = syncBtn.textContent === "Sync JobStreet";
    const res = await chrome.runtime.sendMessage({
      type: "APPLYTRACK_SYNC_PLATFORM",
      tabId: tab.id,
    });
    if (!res?.ok) throw new Error(res?.error || "Sync failed");
    if (res.pending) {
      if (jobStreetSyncPending) setStatus("Loading JobStreet Applied Jobs…");
      return;
    }
    jobStreetSyncPending = false;

    const summaryText = formatSummary(res.result?.summary);
    const conflicts = res.result?.summary?.conflicts?.length;
    setStatus(
      res.result?.message ??
        (summaryText
          ? `${res.platform} sync ✓ ${summaryText}`
          : `${res.platform} sync ✓ (nothing to change)`),
      conflicts ? "" : "ok",
    );
    await renderActivity();
  } catch (err) {
    jobStreetSyncPending = false;
    setStatus(String(err.message || err), "err");
  } finally {
    syncBtn.disabled = jobStreetSyncPending;
  }
});

openBtn.addEventListener("click", async () => {
  const apiUrl = await getApiUrl();
  chrome.tabs.create({ url: `${apiUrl}/` });
});

optionsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());

void initPreferences();
void renderActivity();
void renderAuth();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync") {
    if (changes.theme) applyTheme(changes.theme.newValue);
    if (changes.autoCapture) {
      autoCaptureToggle.checked = Boolean(changes.autoCapture.newValue);
    }
  }
  if (area !== "local" || !changes.activity) return;
  void renderActivity();
  const latest = changes.activity.newValue?.[0];
  if (!jobStreetSyncPending || latest?.platform !== "JobStreet") return;
  if (latest.status !== "synced" && latest.label !== "JobStreet sync") return;
  jobStreetSyncPending = false;
  syncBtn.disabled = authLoggedIn.hidden;
  setStatus(latest.error ?? latest.label, latest.error ? "err" : "ok");
});
