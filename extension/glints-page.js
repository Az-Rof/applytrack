// Watch successful Glints submissions made by the page in this browser.
(() => {
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  const channel = "applytrack:glints-submitted";
  const recent = new Set();

  function submissionTarget(input, method) {
    try {
      const url = new URL(input, location.href);
      if (method.toUpperCase() !== "POST" || url.origin !== location.origin ||
        !/^\/api\//i.test(url.pathname) ||
        !/(?:apply|application|recommendation|\/jobs\/|graphql)/i.test(url.pathname)) return null;
      const explicit = url.searchParams.get("jobId") ?? url.searchParams.get("JobId");
      const fromPosting = url.pathname.match(/\/jobs\/([0-9a-f-]+)(?:\/|$)/i)?.[1];
      const fromRecommendation = url.pathname.match(/\/recommendations\/([0-9a-f-]+)(?:\/|$)/i)?.[1];
      const expected = explicit ?? fromPosting;
      const jobId = expected ?? fromRecommendation;
      return {
        jobId: uuid.test(jobId ?? "") ? jobId.toLowerCase() : null,
        expectedJobId: uuid.test(expected ?? "") ? expected.toLowerCase() : null,
      };
    } catch {
      return null;
    }
  }

  function publish(payload, target) {
    if (payload?.errors?.length) return;
    const data = payload?.data ?? payload;
    const application = data?.application ?? data?.applyForJob ?? data?.applyJob ?? data;
    const job = application?.job ?? application?.links?.job;
    const applicationId = application?.id;
    const rawJobId = application?.JobId ?? application?.jobId ?? job?.id ?? target.jobId;
    const appliedAt = typeof application?.createdAt === "string" ? Date.parse(application.createdAt) : NaN;
    if (typeof applicationId !== "string" || typeof rawJobId !== "string" ||
      !uuid.test(applicationId) || !uuid.test(rawJobId) ||
      applicationId.toLowerCase() === rawJobId.toLowerCase() ||
      (target.expectedJobId && rawJobId.toLowerCase() !== target.expectedJobId) ||
      !Number.isFinite(appliedAt) || Math.abs(Date.now() - appliedAt) > 5 * 60_000) return;
    const status = application.status;
    if (status != null && !/^(?:NEW|APPLIED|SUBMITTED)$/i.test(String(status))) return;

    const id = applicationId.toLowerCase();
    if (recent.has(id)) return;
    if (recent.size >= 50) recent.delete(recent.values().next().value);
    recent.add(id);
    const clean = (value) => typeof value === "string" ? value.trim().slice(0, 200) : "";
    const company = job?.company ?? job?.links?.company;
    window.postMessage({
      type: channel,
      application: {
        id, jobId: rawJobId.toLowerCase(), appliedAt: new Date(appliedAt).toISOString(),
        jobTitle: clean(job?.title), companyName: clean(company?.brandName) || clean(company?.name),
      },
    }, location.origin);
  }

  const fetch = window.fetch;
  window.fetch = function (input, init) {
    const request = input instanceof Request ? input : null;
    const target = submissionTarget(request?.url ?? input, init?.method ?? request?.method ?? "GET");
    const response = fetch.apply(this, arguments);
    if (target) void response.then((result) => {
      if (result.ok) return result.clone().json().then((body) => publish(body, target));
    }).catch(() => {});
    return response;
  };

  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  const targets = new WeakMap();
  XMLHttpRequest.prototype.open = function (method, url) {
    targets.set(this, submissionTarget(url, method));
    return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const target = targets.get(this);
    if (target) this.addEventListener("load", () => {
      if (this.status < 200 || this.status >= 300) return;
      try {
        publish(this.responseType === "json" ? this.response : JSON.parse(this.responseText), target);
      } catch {
        // The response did not contain a JSON application.
      }
    }, { once: true });
    return send.apply(this, arguments);
  };
})();
