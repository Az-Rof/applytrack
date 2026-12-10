import "server-only";
import { prisma } from "@/lib/prisma";
import { getAppliedDatePrecision } from "@/lib/application-dates";
import { knownAppliedDateWhere } from "@/lib/services/applications";
import {
  INTERVIEW_STAGE_STATUSES,
  OFFER_STAGE_STATUSES,
  STATUS_LABEL,
  STATUS_PIPELINE,
  isSubmitted,
  type ApplicationStatus,
} from "@/lib/status";

export type DashboardMetrics = {
  totalApplications: number;
  totalInterviews: number;
  totalTechnicalTests: number;
  totalOffers: number;
  totalRejections: number;
  interviewRate: number;
  offerRate: number;
  responseRate: number;
  activeApplications: number;
  thisMonthApplications: number;
  lastMonthApplications: number;
};

export async function getMetrics(userId: string): Promise<DashboardMetrics> {
  const apps = await prisma.application.findMany({
    where: { userId, archived: false },
    select: { status: true, appliedAt: true, appliedAtPrecision: true, platform: true, source: true, externalId: true },
  });

  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);

  // A LinkedIn external-apply click is not proof that an application was sent.
  const submittedApps = apps.filter((a) => isSubmitted(a.status));
  const datedApps = submittedApps.filter((app) => getAppliedDatePrecision(app) !== "UNKNOWN");
  const total = submittedApps.length;
  const interviews = apps.filter((a) =>
    INTERVIEW_STAGE_STATUSES.includes(a.status),
  ).length;
  const tests = apps.filter((a) => a.status === "TECHNICAL_TEST").length;
  const offers = apps.filter((a) => OFFER_STAGE_STATUSES.includes(a.status)).length;
  const rejections = apps.filter((a) => a.status === "REJECTED").length;
  const responded = submittedApps.filter((a) => a.status !== "APPLIED" && a.status !== "NO_INFO").length;

  return {
    totalApplications: total,
    totalInterviews: interviews,
    totalTechnicalTests: tests,
    totalOffers: offers,
    totalRejections: rejections,
    interviewRate: total ? interviews / total : 0,
    offerRate: total ? offers / total : 0,
    responseRate: total ? responded / total : 0,
    activeApplications: submittedApps.filter(
      (a) => !["ACCEPTED", "REJECTED", "WITHDRAWN"].includes(a.status),
    ).length,
    thisMonthApplications: datedApps.filter((a) => a.appliedAt >= monthStart).length,
    lastMonthApplications: datedApps.filter(
      (a) => a.appliedAt >= lastMonthStart && a.appliedAt < monthStart,
    ).length,
  };
}

export type PlatformPerformance = {
  platform: string;
  applications: number;
  interviews: number;
  offers: number;
  rejections: number;
  interviewRate: number;
  offerRate: number;
};

export async function getPlatformPerformance(
  userId: string,
): Promise<PlatformPerformance[]> {
  const grouped = await prisma.application.groupBy({
    by: ["platform", "status"],
    where: { userId, archived: false },
    _count: true,
  });

  const map = new Map<string, PlatformPerformance>();
  for (const row of grouped) {
    if (!isSubmitted(row.status)) continue;
    const entry =
      map.get(row.platform) ??
      ({
        platform: row.platform,
        applications: 0,
        interviews: 0,
        offers: 0,
        rejections: 0,
        interviewRate: 0,
        offerRate: 0,
      } satisfies PlatformPerformance);

    entry.applications += row._count;
    if (INTERVIEW_STAGE_STATUSES.includes(row.status as ApplicationStatus))
      entry.interviews += row._count;
    if (OFFER_STAGE_STATUSES.includes(row.status as ApplicationStatus))
      entry.offers += row._count;
    if (row.status === "REJECTED") entry.rejections += row._count;
    map.set(row.platform, entry);
  }

  return [...map.values()]
    .map((p) => ({
      ...p,
      interviewRate: p.applications ? p.interviews / p.applications : 0,
      offerRate: p.applications ? p.offers / p.applications : 0,
    }))
    .sort((a, b) => b.applications - a.applications);
}

export type MonthlyPoint = { month: string; applications: number; interviews: number };

export async function getApplicationsPerMonth(
  userId: string,
  months = 6,
): Promise<MonthlyPoint[]> {
  const start = new Date();
  start.setMonth(start.getMonth() - (months - 1));
  start.setDate(1);
  start.setHours(0, 0, 0, 0);

  const apps = await prisma.application.findMany({
    where: {
      userId,
      archived: false,
      status: { notIn: ["SAVED", "CLICKED_APPLY"] },
      ...knownAppliedDateWhere,
      appliedAt: { gte: start },
    },
    select: { appliedAt: true, status: true },
  });

  const buckets: MonthlyPoint[] = [];
  for (let i = 0; i < months; i++) {
    const d = new Date(start.getFullYear(), start.getMonth() + i, 1);
    buckets.push({
      month: d.toLocaleString("en-GB", { month: "short", year: "2-digit" }),
      applications: 0,
      interviews: 0,
    });
  }

  for (const app of apps) {
    const diff =
      (app.appliedAt.getFullYear() - start.getFullYear()) * 12 +
      (app.appliedAt.getMonth() - start.getMonth());
    if (diff >= 0 && diff < months) {
      buckets[diff].applications += 1;
      if (INTERVIEW_STAGE_STATUSES.includes(app.status)) buckets[diff].interviews += 1;
    }
  }

  return buckets;
}

export type FunnelStage = {
  stage: string;
  label: string;
  count: number;
  rate: number;
};

/**
 * Counts how many applications have ever *reached* each pipeline stage,
 * using both current status and status history (so an application that
 * moved past a stage still counts for it).
 */
export async function getConversionFunnel(userId: string): Promise<FunnelStage[]> {
  const apps = await prisma.application.findMany({
    where: { userId, archived: false, status: { notIn: ["SAVED", "CLICKED_APPLY"] } },
    include: { statusHistory: { select: { newStatus: true } } },
  });

  const reached = new Map<ApplicationStatus, number>();
  for (const stage of STATUS_PIPELINE) reached.set(stage, 0);

  for (const app of apps) {
    const seen = new Set<ApplicationStatus>();
    for (const h of app.statusHistory) seen.add(h.newStatus as ApplicationStatus);
    seen.add(app.status);
    for (const s of seen) {
      if (reached.has(s)) reached.set(s, (reached.get(s) ?? 0) + 1);
    }
  }

  const total = apps.length || 1;
  return STATUS_PIPELINE.map((stage) => {
    const count = reached.get(stage) ?? 0;
    return {
      stage,
      label: STATUS_LABEL[stage],
      count,
      rate: count / total,
    };
  });
}

export async function getStatusDistribution(userId: string) {
  const grouped = await prisma.application.groupBy({
    by: ["status"],
    where: { userId, archived: false },
    _count: true,
  });
  return grouped.map((g) => ({
    status: g.status,
    label: STATUS_LABEL[g.status as ApplicationStatus],
    count: g._count,
  }));
}

export type DailyActivityPoint = {
  date: string;
  count: number;
};

/**
 * Dense daily count of submitted applications
 * over the past `days` days (default 168 = 24 weeks) for the Activity Heatmap.
 */
export async function getDailyActivity(
  userId: string,
  days = 168,
): Promise<DailyActivityPoint[]> {
  const today = new Date();
  today.setHours(23, 59, 59, 999);
  const start = new Date(today);
  start.setDate(start.getDate() - (days - 1));
  start.setHours(0, 0, 0, 0);

  const apps = await prisma.application.findMany({
    where: {
      userId,
      archived: false,
      status: { notIn: ["SAVED", "CLICKED_APPLY"] },
      ...knownAppliedDateWhere,
      appliedAt: { gte: start, lte: today },
    },
    select: { appliedAt: true },
  });

  const toDateKey = (d: Date) => {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  };

  const counts = new Map<string, number>();
  for (const app of apps) {
    const key = toDateKey(app.appliedAt);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const points: DailyActivityPoint[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    const key = toDateKey(d);
    points.push({ date: key, count: counts.get(key) ?? 0 });
  }

  return points;
}
