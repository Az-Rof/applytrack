import { z } from "zod";
import { extensionApiKeyError, getUserForRequest } from "@/lib/auth";
import { fail, handleError, ok } from "@/lib/api";
import { prisma } from "@/lib/prisma";
import { createApplication, hasManualStatus, newerPlatformObservation } from "@/lib/services/applications";
import type { ApplicationStatus } from "@/lib/status";

const inputSchema = z.object({
  jobKey: z.string().regex(/^[a-f0-9]{16}$/i).optional(),
  jobTitle: z.string().trim().min(1).max(200).optional(),
  companyName: z.string().trim().min(1).max(200).optional(),
  status: z.enum(["APPLIED", "INTERVIEW", "OFFER", "ACCEPTED", "REJECTED", "WITHDRAWN"]),
  importMissing: z.boolean().optional(),
  explicitReset: z.boolean().optional(),
  confirmedAt: z.number().int().positive().max(8.64e15).optional(),
  location: z.string().trim().max(200).optional(),
  companyLocation: z.string().trim().max(200).optional(),
  appliedAt: z.number().int().positive().max(8.64e15).optional(),
}).refine((value) => value.jobKey || (value.status !== "APPLIED" && value.jobTitle && value.companyName), {
  message: "An Indeed job key or a job title and company are required.",
});

export async function POST(request: Request) {
  try {
    const keyError = extensionApiKeyError(request);
    if (keyError) return keyError;
    const user = await getUserForRequest(request);
    if (!user) return fail("Not logged in", 401);

    const input = inputSchema.parse(await request.json());
    const where = { userId: user.id, platform: "Indeed" };
    const select = {
      id: true, jobTitle: true, companyName: true, status: true, jobUrl: true, lastStatusChangeAt: true,
      source: true, statusManual: true, platformObservedAt: true, companyLocation: true, externalId: true,
    } as const;
    const jobKey = input.jobKey?.toLowerCase();
    const observedAt = input.confirmedAt !== undefined ? new Date(input.confirmedAt) : undefined;
    const byKey = jobKey ? (await prisma.application.findMany({
      where: { ...where, jobUrl: { contains: jobKey, mode: "insensitive" } },
      select,
    })).filter(({ jobUrl }) => {
      try {
        const url = new URL(jobUrl ?? "");
        return /(^|\.)indeed\.com$/i.test(url.hostname) &&
          ["jk", "vjk"].some((key) => url.searchParams.get(key)?.toLowerCase() === jobKey);
      } catch {
        return false;
      }
    }) : [];

    const matches = byKey.length ? byKey : input.jobTitle && input.companyName
      ? await prisma.application.findMany({
        where: {
          ...where,
          jobTitle: { equals: input.jobTitle, mode: "insensitive" },
          companyName: { equals: input.companyName, mode: "insensitive" },
          ...(jobKey ? { jobUrl: null } : {}),
        },
        select,
        take: 2,
      })
      : [];
    if (matches.length > 1) return fail("Multiple Indeed applications match this job.", 409);

    let [match] = matches;
    if (!match) {
      if (!input.importMissing || !jobKey || !input.jobTitle || !input.companyName) {
        return fail("No matching Indeed application in ApplyTrack.", 404);
      }
      const { application, duplicate } = await createApplication(user.id, {
        platform: "Indeed",
        jobTitle: input.jobTitle,
        companyName: input.companyName,
        location: input.location,
        companyLocation: input.companyLocation,
        externalId: jobKey,
        platformObservedAt: observedAt,
        jobUrl: `https://www.indeed.com/viewjob?jk=${jobKey}`,
        appliedAt: input.appliedAt ? new Date(input.appliedAt) : undefined,
        status: input.status,
        source: "IMPORT",
      });
      if (application.platform !== "Indeed") return fail("A different application uses this Indeed job URL.", 409);
      if (!duplicate) {
        const { id, jobTitle, companyName } = application;
        return ok({ id, jobTitle, companyName, created: true, updated: false });
      }
      match = application;
    }

    const { id, jobTitle, companyName, status: previous } = match;
    const status: ApplicationStatus = input.status;
    const stale = observedAt && match.platformObservedAt && observedAt <= match.platformObservedAt;
    const metadata = {
      ...(!match.companyLocation && input.companyLocation ? { companyLocation: input.companyLocation } : {}),
      ...(!match.externalId && jobKey ? { externalId: jobKey } : {}),
    };
    if (hasManualStatus(match) || stale || previous === status ||
      (previous !== "SAVED" && status === "APPLIED" && (!input.explicitReset || !observedAt ||
        observedAt < match.lastStatusChangeAt))) {
      if (Object.keys(metadata).length) await prisma.application.updateMany({ where: { ...where, id }, data: metadata });
      if (observedAt && !stale) {
        await prisma.application.updateMany({
          where: { ...where, id, ...newerPlatformObservation(observedAt) },
          data: { platformObservedAt: observedAt },
        });
      }
      return ok({ id, jobTitle, companyName, updated: false });
    }

    const changedAt = new Date();
    // Update the row and its history atomically. The status predicate prevents
    // repeated events from writing duplicate history and stale updates.
    const updated = await prisma.$transaction(async (tx) => {
      const result = await tx.application.updateMany({
        where: {
          ...where, id, status: previous, lastStatusChangeAt: match.lastStatusChangeAt,
          AND: [{ OR: [{ statusManual: false }, { statusManual: null }] }, newerPlatformObservation(observedAt)],
        },
        data: {
          ...metadata,
          status,
          statusManual: false,
          platformObservedAt: observedAt,
          lastStatusChangeAt: changedAt,
          ...(previous === "SAVED" ? {
            appliedAt: input.appliedAt ? new Date(input.appliedAt) : changedAt,
            appliedAtPrecision: input.appliedAt ? "EXACT" : "UNKNOWN",
          } : {}),
        },
      });
      if (!result.count) return false;
      await tx.statusHistory.create({
        data: { applicationId: id, oldStatus: previous, newStatus: status, changedAt, note: "Updated in Indeed My jobs" },
      });
      return true;
    });
    if (!updated) {
      const current = await prisma.application.findFirst({ where: { ...where, id }, select: { status: true } });
      if (current?.status !== status) return fail("The application changed in ApplyTrack. Try updating its status again.", 409);
    }
    return ok({ id, jobTitle, companyName, updated });
  } catch (error) {
    return handleError(error);
  }
}
