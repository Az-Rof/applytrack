import { z } from "zod";
import { extensionApiKeyError, getUserForRequest } from "@/lib/auth";
import { fail, handleError, ok } from "@/lib/api";
import { normalizeAppliedJobNode } from "@/lib/import/jobstreet";
import { syncApplications } from "@/lib/services/sync";

const label = z.string().trim().max(500).nullish();
const dateTime = z.object({ dateTimeUtc: z.iso.datetime({ offset: true }).nullish() }).nullish();
const jobStreetSyncSchema = z.object({
  jobs: z.array(z.object({
    isExternal: z.boolean(),
    isActive: z.boolean().nullish(),
    applicationRequestId: z.string().max(200).nullish(),
    appliedAt: dateTime,
    events: z.array(z.object({
      status: z.string().max(100).nullish(),
      timestamp: dateTime,
    })).max(100).optional(),
    job: z.object({
      id: z.string().regex(/^\d{1,24}$/),
      title: label,
      advertiser: z.object({ name: label }).nullish(),
      location: z.object({ label }).nullish(),
      salary: z.object({ label }).nullish(),
    }),
  })).max(100),
});

export async function POST(request: Request) {
  try {
    const keyError = extensionApiKeyError(request);
    if (keyError) return keyError;
    const user = await getUserForRequest(request);
    if (!user) return fail("Not logged in", 401);

    const raw = await request.json().catch(() => null);
    const { jobs } = jobStreetSyncSchema.parse(raw);
    const candidates = jobs.flatMap((job) => {
      if (job.isExternal) return [];
      const candidate = normalizeAppliedJobNode(job);
      return candidate ? [candidate] : [];
    });
    return ok({ summary: await syncApplications(user.id, candidates) });
  } catch (err) {
    return handleError(err);
  }
}
