const form = document.getElementById("job");
const readTab = document.getElementById("read-tab");
const feedback = document.getElementById("feedback");
const fields = ["jobTitle", "companyName", "platform", "location", "companyLocation", "employmentType", "salary", "jobUrl"];
const buttons = [...form.querySelectorAll("button[type='submit']")];

async function readActiveTab() {
  readTab.disabled = true;
  feedback.textContent = "Reading job details…";
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const platform = boardForUrl(tab?.url);
    if (platform && !await hasBoardAccess(platform)) {
      feedback.textContent = `Grant ${platform} access in extension Settings, then refresh the tab.`;
      return;
    }
    const response = tab?.id && await chrome.tabs.sendMessage(
      tab.id, { type: "APPLYTRACK_SCRAPE" }, { frameId: 0 },
    );
    if (!response?.payload) throw new Error("No job details");
    for (const field of fields) {
      form.elements.namedItem(field).value = response.payload[field] || (field === "platform" ? "Others" : "");
    }
    form.elements.namedItem("notes").value = "";
    feedback.textContent = "";
  } catch {
    feedback.textContent = "Open a job listing and read the tab again, or enter the details here.";
  } finally {
    readTab.disabled = false;
  }
}

readTab.addEventListener("click", readActiveTab);
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const status = event.submitter?.value === "APPLIED" ? "APPLIED" : "SAVED";
  const payload = Object.fromEntries(new FormData(form));
  payload.status = status;
  for (const button of buttons) button.disabled = true;
  readTab.disabled = true;
  feedback.textContent = "Saving…";
  try {
    const result = await chrome.runtime.sendMessage({ type: "APPLYTRACK_CAPTURE", reason: "manual", payload });
    if (!result?.ok) throw new Error(result?.error || "Could not save the job.");
    const { application, duplicate } = result.result;
    if (application.status !== status) {
      feedback.textContent = `${application.jobTitle} is already tracked as ${application.status.toLowerCase().replaceAll("_", " ")}.`;
    } else if (duplicate && status === "SAVED") {
      feedback.textContent = "This job is already saved.";
    } else {
      feedback.textContent = status === "SAVED" ? "Saved for later." : "Marked as applied.";
    }
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    for (const button of buttons) button.disabled = false;
    readTab.disabled = false;
  }
});

void readActiveTab();
