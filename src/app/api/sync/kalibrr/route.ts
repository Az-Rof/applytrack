import { z } from "zod";
import { extensionApiKeyError, getUserForRequest } from "@/lib/auth";
import { fail, handleError, ok } from "@/lib/api";
import type { PlatformApplicationCandidate } from "@/lib/import/platform";
import { syncApplications } from "@/lib/services/sync";

const segment = z.string().min(1).max(200).regex(/^[^/\\]+$/).refine(
  (value) => value !== "." && value !== "..",
);
const inputSchema = z.object({
  trigger: z.enum(["sync", "auto-capture"]).default("sync"),
  jobs: z.array(z.object({
    id: z.string().regex(/^\d{1,24}$/),
    jobTitle: z.string().trim().min(1).max(200),
    companyName: z.string().trim().min(1).max(200),
    companyCode: segment,
    slug: segment,
    appliedAt: z.iso.datetime(),
    platformStatus: z.string().trim().min(1).max(100),
    jobClosed: z.boolean().optional(),
  })).max(100),
});

export async function POST(request: Request) {
  try {
    const keyError = extensionApiKeyError(request);
    if (keyError) return keyError;
    const user = await getUserForRequest(request);
    if (!user) return fail("Not logged in", 401);

    const { jobs, trigger } = inputSchema.parse(await request.json().catch(() => null));
    const candidates: PlatformApplicationCandidate[] = jobs.map((job) => ({
      platform: "Kalibrr",
      externalId: job.id,
      jobExternalId: job.id,
      jobTitle: job.jobTitle,
      companyName: job.companyName,
      appliedAt: new Date(job.appliedAt),
      jobUrl: `https://www.kalibrr.id/c/${encodeURIComponent(job.companyCode)}/jobs/${job.id}/${encodeURIComponent(job.slug)}`,
      platformStatus: job.platformStatus,
      jobClosed: job.jobClosed,
    }));
    const source = trigger === "auto-capture" ? "EXTENSION" : "IMPORT";
    return ok({ summary: await syncApplications(user.id, candidates, source) });
  } catch (error) {
    return handleError(error);
  }
}
