import "server-only";

import { prisma } from "@/lib/prisma";
import { AUTO_STATUS_TARGETS, DEFAULT_AUTO_STATUS, STATUS_LABEL, type ApplicationStatus, type AutoStatusTarget } from "@/lib/status";

const LEGACY_AUTO_REJECT_NOTE = "Auto-rejected:";
const AUTO_STATUS_NOTE = "Automatic status rule:";
const ELIGIBLE_STATUSES: ApplicationStatus[] = [
  "APPLIED",
  "HR_SCREENING",
  "INTERVIEW",
  "TECHNICAL_TEST",
  "USER_INTERVIEW",
];
const DAY_MS = 24 * 60 * 60 * 1000;

export function isAutomaticStatusNote(note?: string | null): boolean {
  return Boolean(note?.startsWith(AUTO_STATUS_NOTE) || note?.startsWith(LEGACY_AUTO_REJECT_NOTE));
}

export async function getAutoStatusRule(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { autoRejectDays: true, autoStatusTarget: true },
  });
  const target = AUTO_STATUS_TARGETS.find((status) => status === user?.autoStatusTarget);
  return { autoRejectDays: user?.autoRejectDays ?? null, target: target ?? DEFAULT_AUTO_STATUS };
}

export async function setAutoStatusRule(userId: string, days: number | null, target?: AutoStatusTarget) {
  const user = await prisma.user.update({
    where: { id: userId },
    data: { autoRejectDays: days, ...(target ? { autoStatusTarget: target } : {}) },
    select: { autoRejectDays: true, autoStatusTarget: true },
  });
  return {
    autoRejectDays: user.autoRejectDays,
    target: AUTO_STATUS_TARGETS.find((status) => status === user.autoStatusTarget) ?? DEFAULT_AUTO_STATUS,
  };
}

export async function applyAutoStatusRule(userId: string, now: Date = new Date()) {
  const { autoRejectDays: days, target } = await getAutoStatusRule(userId);
  if (!days) return { days, target, updated: 0 };

  const cutoff = new Date(now.getTime() - days * DAY_MS);
  const stale = await prisma.application.findMany({
    where: { userId, archived: false, status: { in: ELIGIBLE_STATUSES }, lastStatusChangeAt: { lt: cutoff } },
    select: { id: true, status: true, lastStatusChangeAt: true },
  });

  let updated = 0;
  for (const row of stale) {
    const changed = await prisma.$transaction(async (tx) => {
      const write = await tx.application.updateMany({
        where: { id: row.id, userId, archived: false, status: row.status, lastStatusChangeAt: row.lastStatusChangeAt },
        data: { status: target, lastStatusChangeAt: now },
      });
      if (write.count === 0) return false;

      await tx.statusHistory.create({
        data: {
          applicationId: row.id,
          oldStatus: row.status,
          newStatus: target,
          changedAt: now,
          note: `${AUTO_STATUS_NOTE} marked ${STATUS_LABEL[target]} after ${days} days without a status change.`,
        },
      });
      return true;
    });
    if (changed) updated++;
  }

  return { days, target, updated };
}
