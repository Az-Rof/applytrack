import { z } from "zod";
import { extensionApiKeyError, getUserForRequest } from "@/lib/auth";
import { fail, handleError, ok } from "@/lib/api";
import { linkedInJobUrl } from "@/lib/import/linkedin";
import type { PlatformApplicationCandidate } from "@/lib/import/platform";
import { syncApplications } from "@/lib/services/sync";

const schema = z.object({
  stage: z.enum(["applied", "clicked_apply"]).default("applied"),
  jobs: z.array(z.object({
    id: z.string().regex(/^\d{1,24}$/),
    jobTitle: z.string().trim().min(1).max(200),
    companyName: z.string().trim().min(1).max(200),
    location: z.string().trim().max(200).optional(),
    appliedAt: z.iso.datetime({ offset: true }).optional(),
    appliedAtApproximate: z.boolean().optional(),
  })).max(100),
});

export async function POST(request: Request) {
  try {
    const keyError = extensionApiKeyError(request);
    if (keyError) return keyError;
    const user = await getUserForRequest(request);
    if (!user) return fail("Not logged in", 401);

    const { jobs, stage } = schema.parse(await request.json());
    const syncedAt = new Date();
    const uniqueJobs = new Map(jobs.map((job) => [job.id, job]));
    const candidates: PlatformApplicationCandidate[] = [...uniqueJobs.values()].map((job) => ({
      platform: "LinkedIn",
      externalId: job.id,
      jobExternalId: job.id,
      jobUrl: linkedInJobUrl(job.id),
      jobTitle: job.jobTitle,
      companyName: job.companyName,
      location: job.location,
      appliedAt: stage === "applied" && job.appliedAt ? new Date(job.appliedAt) : syncedAt,
      appliedAtPrecision: stage === "applied" && job.appliedAt
        ? job.appliedAtApproximate ? "APPROXIMATE" : "EXACT"
        : "UNKNOWN",
      platformStatus: stage === "clicked_apply" ? "CLICKED_APPLY" : "APPLIED",
    }));
    return ok({ summary: await syncApplications(user.id, candidates) });
  } catch (error) {
    return handleError(error);
  }
}
