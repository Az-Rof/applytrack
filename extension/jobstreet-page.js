// Observe responses JobStreet already loads in its signed-in tab.
(() => {
  const channel = "applytrack:jobstreet-applied-jobs";
  const origin = location.origin;

  function isAppliedJobsRequest(url) {
    try {
      const target = new URL(url, location.href);
      return /^\/(?:id\/)?my-activity\/applied-jobs\/?$/.test(location.pathname) &&
        target.origin === origin && target.pathname === "/graphql";
    } catch {
      return false;
    }
  }

  function publish(json) {
    if (json?.errors?.length) return;
    const edges = json?.data?.viewer?.appliedJobs?.edges;
    if (!Array.isArray(edges)) return;
    const jobs = edges.flatMap((edge) => {
      const node = edge?.node;
      // JobStreet may list an external application as soon as the user
      // clicks Apply. Only native applications count as verified here.
      if (node?.isExternal !== false || !/^\d+$/.test(node.job?.id ?? "")) return [];
      return [{
        applicationRequestId: node.applicationRequestId,
        isExternal: false,
        isActive: typeof node.isActive === "boolean" ? node.isActive : undefined,
        appliedAt: { dateTimeUtc: node.appliedAt?.dateTimeUtc },
        events: Array.isArray(node.events) ? node.events.map((event) => ({
          status: event?.status,
          timestamp: { dateTimeUtc: event?.timestamp?.dateTimeUtc },
        })) : [],
        job: {
          id: node.job.id,
          title: node.job.title,
          advertiser: { name: node.job.advertiser?.name },
          location: { label: node.job.location?.label },
          salary: { label: node.job.salary?.label },
        },
      }];
    });
    window.postMessage({ type: channel, jobs }, origin);
  }

  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    const result = originalFetch.apply(this, args);
    const input = args[0];
    if (isAppliedJobsRequest(input instanceof Request ? input.url : input)) {
      void result.then((response) => {
        if (response.ok) return response.clone().json().then(publish);
      }).catch(() => {});
    }
    return result;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (...args) {
    const result = originalOpen.apply(this, args);
    if (isAppliedJobsRequest(args[1])) {
      this.addEventListener("load", () => {
        if (this.status !== 200) return;
        try {
          publish(this.responseType === "json" ? this.response : JSON.parse(this.responseText));
        } catch {
          // A non-JSON response is irrelevant to application tracking.
        }
      }, { once: true });
    }
    return result;
  };
})();
