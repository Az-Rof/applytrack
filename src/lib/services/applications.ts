import "server-only";
import { Prisma, type Application, type ApplicationStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { CreateApplicationInput } from "@/lib/validation";
import { linkedInJobId, linkedInJobUrl } from "@/lib/import/linkedin";
import { isSubmitted } from "@/lib/status";

/** Normalize a URL for duplicate detection (drop tracking params & hash). */
export function normalizeUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const linkedInId = linkedInJobId(raw);
  if (linkedInId) return linkedInJobUrl(linkedInId);
  try {
    const url = new URL(raw.trim());
    const keep = new Set([
      "id",
      "jobid",
      "job_id",
      "jk",
      "jobid",
      "job",
      "positionid",
      "gh_jid",
      "currentjobid",
    ]);
    const clean = new URLSearchParams();
    url.searchParams.forEach((v, k) => {
      if (keep.has(k.toLowerCase()) || k.toLowerCase().startsWith("job")) {
        clean.set(k, v);
      }
    });
    const qs = clean.toString();
    return `${url.origin}${url.pathname}${qs ? `?${qs}` : ""}`.replace(/\/$/, "");
  } catch {
    return raw.trim();
  }
}

export type ApplicationSortField =
  | "appliedAt"
  | "jobTitle"
  | "companyName"
  | "platform"
  | "status"
  | "lastStatusChangeAt";

export type SortDirection = "asc" | "desc";

const SORT_FIELD_ALLOWLIST: Record<
  ApplicationSortField,
  keyof Prisma.ApplicationOrderByWithRelationInput
> = {
  appliedAt: "appliedAt",
  jobTitle: "jobTitle",
  companyName: "companyName",
  platform: "platform",
  status: "status",
  lastStatusChangeAt: "lastStatusChangeAt",
};

export type ListFilters = {
  platform?: string;
  status?: ApplicationStatus;
  company?: string;
  from?: string;
  to?: string;
  q?: string;
  take?: number;
  skip?: number;
  sortBy?: ApplicationSortField;
  sortDir?: SortDirection;
};

export const knownAppliedDateWhere: Prisma.ApplicationWhereInput = {
  OR: [
    { appliedAtPrecision: { in: ["EXACT", "APPROXIMATE"] } },
    {
      appliedAtPrecision: null,
      OR: [{ platform: { not: "LinkedIn" } }, { source: { not: "IMPORT" } }, { externalId: null }],
    },
  ],
};

export async function listApplications(userId: string, filters: ListFilters = {}) {
  const where: Prisma.ApplicationWhereInput = { userId, archived: false };

  if (filters.platform) where.platform = filters.platform;
  if (filters.status) where.status = filters.status;
  if (filters.company)
    where.companyName = { contains: filters.company, mode: "insensitive" };
  if (filters.q) {
    where.OR = [
      { jobTitle: { contains: filters.q, mode: "insensitive" } },
      { companyName: { contains: filters.q, mode: "insensitive" } },
    ];
  }
  if (filters.from || filters.to) {
    where.AND = [knownAppliedDateWhere];
    where.appliedAt = {
      ...(filters.from ? { gte: new Date(filters.from) } : {}),
      ...(filters.to ? { lte: new Date(`${filters.to}T23:59:59`) } : {}),
    };
  }

  const sortColumn = filters.sortBy ? SORT_FIELD_ALLOWLIST[filters.sortBy] : "appliedAt";
  const sortDir: Prisma.SortOrder = filters.sortDir === "asc" ? "asc" : "desc";
  const orderBy: Prisma.ApplicationOrderByWithRelationInput[] = [
    { [sortColumn ?? "appliedAt"]: sortDir },
    ...(sortColumn !== "appliedAt" ? [{ appliedAt: "desc" as const }] : []),
  ];

  const [items, total] = await Promise.all([
    prisma.application.findMany({
      where,
      orderBy,
      take: filters.take ?? 50,
      skip: filters.skip ?? 0,
    }),
    prisma.application.count({ where }),
  ]);

  return { items, total };
}

export async function getApplication(userId: string, id: string) {
  return prisma.application.findFirst({
    where: { id, userId },
    include: {
      statusHistory: { orderBy: { changedAt: "desc" } },
      reminders: { orderBy: { dueAt: "asc" } },
    },
  });
}

type ApplicationInput = CreateApplicationInput & {
  source?: "MANUAL" | "EXTENSION" | "IMPORT";
  platformObservedAt?: Date;
  externalId?: string;
};

export function hasManualStatus(application: Pick<Application, "statusManual" | "source" | "status">): boolean {
  return application.statusManual ?? (application.source === "MANUAL" && application.status !== "SAVED");
}

export function newerPlatformObservation(observedAt: Date | undefined): Prisma.ApplicationWhereInput {
  return observedAt ? {
    OR: [{ platformObservedAt: null }, { platformObservedAt: { lt: observedAt } }],
  } : {};
}

function manuallySelectedStatus(previous: ApplicationStatus, next: ApplicationStatus) {
  return isSubmitted(previous) || next !== "APPLIED";
}

async function reuseApplication(existing: Application, input: ApplicationInput) {
  if (existing.status !== "SAVED" || hasManualStatus(existing) || input.source !== "EXTENSION" ||
    input.status !== "APPLIED" || existing.platform !== input.platform) {
    return { application: existing, duplicate: true as const };
  }
  const appliedAt = input.appliedAt ?? new Date();
  try {
    const application = await prisma.application.update({
      where: { id: existing.id, status: "SAVED", OR: [{ statusManual: false }, { statusManual: null }] },
      data: {
        status: "APPLIED",
        appliedAt,
        appliedAtPrecision: "EXACT",
        ...(existing.companyLocation ? {} : { companyLocation: input.companyLocation || undefined }),
        lastStatusChangeAt: new Date(),
        statusHistory: { create: { oldStatus: "SAVED", newStatus: "APPLIED", note: "Application captured" } },
      },
    });
    return { application, duplicate: true as const };
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2025") throw error;
    const application = await prisma.application.findUniqueOrThrow({ where: { id: existing.id } });
    return { application, duplicate: true as const };
  }
}

export async function createApplication(userId: string, input: ApplicationInput) {
  const normalized = normalizeUrl(input.jobUrl);
  const status = input.status ?? "APPLIED";
  const source = input.source ?? "MANUAL";

  // Duplicate guard (US-002): same user + same normalized URL.
  if (normalized) {
    const existing = await prisma.application.findFirst({
      where: { userId, jobUrl: normalized },
    });
    if (existing) {
      return reuseApplication(existing, input);
    }
  }

  try {
    const application = await prisma.application.create({
      data: {
        userId,
        jobTitle: input.jobTitle,
        companyName: input.companyName,
        platform: input.platform,
        location: input.location || null,
        companyLocation: input.companyLocation || null,
        jobUrl: normalized,
        employmentType: input.employmentType || null,
        salary: input.salary || null,
        notes: input.notes || null,
        appliedAt: input.appliedAt ?? new Date(),
        status,
        statusManual: source === "MANUAL" && isSubmitted(status) && status !== "APPLIED",
        platformObservedAt: input.platformObservedAt,
        externalId: input.externalId,
        source,
        statusHistory: {
          create: {
            oldStatus: null,
            newStatus: status,
            note: "Application created",
          },
        },
      },
    });

    return { application, duplicate: false as const };
  } catch (err) {
    if (normalized && err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const existing = await prisma.application.findUnique({
        where: { userId_jobUrl: { userId, jobUrl: normalized } },
      });
      if (existing) return reuseApplication(existing, input);
    }
    throw err;
  }
}

export async function updateApplication(
  userId: string,
  id: string,
  data: Prisma.ApplicationUpdateInput,
) {
  const existing = await prisma.application.findFirst({ where: { id, userId } });
  if (!existing) return null;
  const status = typeof data.status === "string" ? data.status : undefined;
  const now = new Date();
  const submittedNow = status && !isSubmitted(existing.status) && isSubmitted(status) && !data.appliedAt;
  const statusChange = status && status !== existing.status ? {
    lastStatusChangeAt: now,
    statusManual: hasManualStatus(existing) || manuallySelectedStatus(existing.status, status),
    statusHistory: { create: { oldStatus: existing.status, newStatus: status, changedAt: now } },
    ...(submittedNow ? { appliedAt: now } : {}),
  } : {};
  return prisma.application.update({
    where: { id, userId, ...(status ? { status: existing.status } : {}) },
    data: {
      ...data, ...statusChange,
      ...(data.appliedAt || submittedNow ? { appliedAtPrecision: "EXACT" } : {}),
    },
  });
}

export async function changeStatus(
  userId: string,
  id: string,
  status: ApplicationStatus,
  note?: string,
) {
  const existing = await prisma.application.findFirst({ where: { id, userId } });
  if (!existing) return null;
  if (existing.status === status) return existing;

  const now = new Date();
  try {
    return await prisma.application.update({
      where: { id, userId, status: existing.status },
      data: {
        status,
        statusManual: hasManualStatus(existing) || manuallySelectedStatus(existing.status, status),
        lastStatusChangeAt: now,
        ...(!isSubmitted(existing.status) && isSubmitted(status) ? { appliedAt: now, appliedAtPrecision: "EXACT" } : {}),
        statusHistory: {
          create: { oldStatus: existing.status, newStatus: status, note: note || null, changedAt: now },
        },
      },
    });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2025") throw error;
    return prisma.application.findFirst({ where: { id, userId } });
  }
}

export async function deleteApplication(userId: string, id: string) {
  const existing = await prisma.application.findFirst({ where: { id, userId } });
  if (!existing) return false;
  await prisma.application.delete({ where: { id } });
  return true;
}

export async function bulkUpdateStatus(
  userId: string,
  ids: string[],
  status: ApplicationStatus,
  note?: string,
) {
  if (!ids.length) return { updated: 0 };
  return prisma.$transaction(async (tx) => {
    const existing = await tx.application.findMany({
      where: { userId, id: { in: ids } },
      select: { id: true, status: true },
    });
    const toUpdate = existing.filter((row) => row.status !== status);
    if (!toUpdate.length) return { updated: 0 };

    const now = new Date();
    const groups = new Map<ApplicationStatus, string[]>();
    for (const row of toUpdate) {
      const ids = groups.get(row.status) ?? [];
      ids.push(row.id);
      groups.set(row.status, ids);
    }
    let updated = 0;
    for (const [oldStatus, ids] of groups) {
      const changed = await tx.application.updateManyAndReturn({
        where: { userId, id: { in: ids }, status: oldStatus },
        data: {
          status,
          ...(manuallySelectedStatus(oldStatus, status) ? { statusManual: true } : {}),
          lastStatusChangeAt: now,
          ...(!isSubmitted(oldStatus) && isSubmitted(status) ? { appliedAt: now, appliedAtPrecision: "EXACT" } : {}),
        },
        select: { id: true },
      });
      if (!changed.length) continue;
      await tx.statusHistory.createMany({
        data: changed.map(({ id }) => ({
          applicationId: id, oldStatus, newStatus: status,
          note: note || "Bulk status update", changedAt: now,
        })),
      });
      updated += changed.length;
    }
    return { updated };
  });
}

export async function bulkDeleteApplications(userId: string, ids: string[]) {
  if (!ids.length) return { deleted: 0 };
  const result = await prisma.application.deleteMany({
    where: { userId, id: { in: ids } },
  });
  return { deleted: result.count };
}

export type PlatformSyncStat = {
  platform: string;
  count: number;
  lastAppliedAt: string | null;
  lastUpdatedAt: string | null;
};

export async function getPlatformSyncOverview(
  userId: string,
): Promise<PlatformSyncStat[]> {
  const grouped = await prisma.application.groupBy({
    by: ["platform"],
    where: { userId, archived: false },
    _count: true,
    _max: { appliedAt: true, updatedAt: true },
  });

  return grouped.map((row) => ({
    platform: row.platform,
    count: row._count,
    lastAppliedAt: row._max.appliedAt ? row._max.appliedAt.toISOString() : null,
    lastUpdatedAt: row._max.updatedAt ? row._max.updatedAt.toISOString() : null,
  }));
}
