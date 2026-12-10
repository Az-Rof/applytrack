const DEFAULTS = {
  apiUrl: "http://localhost:3000",
  apiKey: "change-me",
  autoCapture: true,
  ...Object.fromEntries(Object.values(JOB_BOARDS).map(({ key }) => [key, true])),
  theme: "light",
};

const apiUrl = document.getElementById("apiUrl");
const apiKey = document.getElementById("apiKey");
const autoCapture = document.getElementById("autoCapture");
const saved = document.getElementById("saved");
const themeToggle = document.getElementById("themeToggle");
const testConnBtn = document.getElementById("testConn");
const connStatus = document.getElementById("connStatus");
const boardList = document.getElementById("job-boards");
const boardToggles = new Map();

for (const [platform, { key, origins }] of Object.entries(JOB_BOARDS)) {
  const row = document.createElement("div");
  row.className = "checkbox";
  const enabled = document.createElement("input");
  enabled.type = "checkbox";
  enabled.id = key;
  const label = document.createElement("label");
  label.htmlFor = key;
  label.textContent = `${platform} auto-capture`;
  label.style.cssText = "margin: 0; text-transform: none; font-size: 13.5px; color: var(--text)";
  const access = document.createElement("button");
  access.type = "button";
  access.className = "secondary";
  access.disabled = true;
  row.append(enabled, label, access);
  boardList.append(row);
  boardToggles.set(key, enabled);
  let granted = false;
  function showAccess() {
    access.textContent = granted ? "Remove access" : "Grant access";
    access.setAttribute("aria-label", `${access.textContent} for ${platform}`);
    access.disabled = false;
  }
  hasBoardAccess(platform).then((allowed) => {
    granted = allowed;
    showAccess();
  }).catch(() => {
    access.textContent = "Access unavailable";
  });
  access.addEventListener("click", async () => {
    access.disabled = true;
    try {
      const changed = await (granted ? chrome.permissions.remove({ origins }) : chrome.permissions.request({ origins }));
      if (!changed) return;
      granted = await hasBoardAccess(platform);
      const response = await chrome.runtime.sendMessage({ type: "APPLYTRACK_REFRESH_BOARD_SCRIPTS" });
      if (!response?.ok) throw new Error(response?.error || "Could not refresh the job board.");
      saved.className = "msg ok";
      saved.textContent = granted ? `Access granted. Refresh the ${platform} tab.` : `Access removed for ${platform}.`;
    } catch (error) {
      saved.className = "msg err";
      saved.textContent = error.message;
    } finally {
      showAccess();
    }
  });
}

function applyTheme(theme) {
  const isDark = theme === "dark";
  document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
  themeToggle.textContent = isDark ? "Light mode" : "Dark mode";
}

chrome.storage.sync.get(DEFAULTS, (settings) => {
  apiUrl.value = settings.apiUrl;
  apiKey.value = settings.apiKey;
  autoCapture.checked = settings.autoCapture;
  for (const [key, toggle] of boardToggles) toggle.checked = settings[key];
  applyTheme(settings.theme);
});

themeToggle.addEventListener("click", async () => {
  const current =
    document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
  const next = current === "dark" ? "light" : "dark";
  applyTheme(next);
  await chrome.storage.sync.set({ theme: next });
});

/* ------------------------------- account ------------------------------- */
const accountLoggedOut = document.getElementById("accountLoggedOut");
const accountLoggedIn = document.getElementById("accountLoggedIn");
const accEmail = document.getElementById("accEmail");
const accPassword = document.getElementById("accPassword");
const accLoginBtn = document.getElementById("accLogin");
const accLogoutBtn = document.getElementById("accLogout");
const accEmailText = document.getElementById("accEmailText");

async function refreshAccount() {
  const res = await chrome.runtime
    .sendMessage({ type: "APPLYTRACK_GET_SESSION" })
    .catch(() => null);
  const session = res?.session ?? null;
  accountLoggedOut.hidden = Boolean(session);
  accountLoggedIn.hidden = !session;
  if (session) accEmailText.textContent = session.email ?? "Logged in";
}
void refreshAccount();

for (const button of document.querySelectorAll("[data-email-mode]")) {
  button.addEventListener("click", async () => {
    const url = new URL("/login", apiUrl.value.trim() || DEFAULTS.apiUrl);
    url.searchParams.set("mode", button.dataset.emailMode);
    await chrome.tabs.create({ url: url.href });
  });
}

accLoginBtn.addEventListener("click", async () => {
  const email = accEmail.value.trim();
  const password = accPassword.value;
  if (!email || !password) {
    saved.className = "msg err";
    saved.textContent = "Enter your email and password.";
    return;
  }
  accLoginBtn.disabled = true;
  try {
    const base = apiUrl.value.trim().replace(/\/+$/, "") || DEFAULTS.apiUrl;
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.token) {
      throw new Error(data.error || `Login failed (HTTP ${res.status})`);
    }
    await chrome.storage.local.set({
      sessionToken: data.token,
      sessionEmail: data.user?.email ?? email,
      sessionApiUrl: base,
    });
    accPassword.value = "";
    saved.className = "msg ok";
    saved.textContent = "Logged in ✓";
    await refreshAccount();
    setTimeout(() => (saved.textContent = ""), 2500);
  } catch (err) {
    saved.className = "msg err";
    saved.textContent = String(err.message || err);
  } finally {
    accLoginBtn.disabled = false;
  }
});

accLogoutBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "APPLYTRACK_LOGOUT" }).catch(() => undefined);
  saved.className = "msg ok";
  saved.textContent = "Logged out.";
  await refreshAccount();
  setTimeout(() => (saved.textContent = ""), 2500);
});

testConnBtn.addEventListener("click", async () => {
  const base = apiUrl.value.trim().replace(/\/+$/, "") || DEFAULTS.apiUrl;
  testConnBtn.disabled = true;
  connStatus.className = "msg";
  connStatus.textContent = "Checking…";
  try {
    const sessionRes = await chrome.runtime
      .sendMessage({ type: "APPLYTRACK_GET_SESSION" })
      .catch(() => null);
    const headers = sessionRes?.session?.token
      ? { "X-ApplyTrack-Session": sessionRes.session.token }
      : {};
    const res = await fetch(`${base}/api/auth/me`, { headers });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      connStatus.className = "msg ok";
      connStatus.textContent = `Connected ✓ (${data.user?.email ?? "authenticated"})`;
    } else if (res.status === 401) {
      connStatus.className = "msg ok";
      connStatus.textContent = "Server reachable ✓ (not signed in yet)";
    } else {
      throw new Error(`HTTP ${res.status}`);
    }
  } catch (err) {
    connStatus.className = "msg err";
    connStatus.textContent = `Unreachable (${String(err.message || err)})`;
  } finally {
    testConnBtn.disabled = false;
  }
});

document.getElementById("save").addEventListener("click", () => {
  const apiUrlValue = apiUrl.value.trim().replace(/\/+$/, "") || DEFAULTS.apiUrl;
  chrome.storage.sync.set(
    {
      apiUrl: apiUrlValue,
      apiKey: apiKey.value.trim(),
      autoCapture: autoCapture.checked,
      ...Object.fromEntries([...boardToggles].map(([key, toggle]) => [key, toggle.checked])),
    },
    () => {
      saved.className = "msg ok";
      saved.textContent = "Saved ✓";
      setTimeout(() => (saved.textContent = ""), 2500);
    },
  );
});
