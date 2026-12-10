import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { buildExport } from "@/lib/portability/excel";
import { getAppliedDatePrecision } from "@/lib/application-dates";
import { hasManualStatus } from "@/lib/services/applications";

export const runtime = "nodejs";

function download(bytes: Buffer, name: string, contentType: string) {
  return new Response(new Uint8Array(bytes), {
    headers: { "Content-Type": contentType, "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "private, no-store" },
  });
}

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const format = new URL(request.url).searchParams.get("format") ?? "xlsx";
  const applications = await prisma.application.findMany({
    where: { userId: user.id }, orderBy: { appliedAt: "desc" }, include: { statusHistory: { orderBy: { changedAt: "asc" } } },
  });
  if (format === "legacy") {
    const reminders = await prisma.reminder.findMany({
      where: { application: { userId: user.id } }, orderBy: { createdAt: "asc" },
    });
    const snapshot = {
      format: "applytrack-legacy", version: 1,
      applications: applications.map(({ statusHistory, ...app }) => ({
        id: app.id, jobTitle: app.jobTitle, companyName: app.companyName, platform: app.platform,
        status: app.status, source: app.source, location: app.location, jobUrl: app.jobUrl,
        companyLocation: app.companyLocation, statusManual: hasManualStatus(app),
        employmentType: app.employmentType, salary: app.salary, notes: app.notes,
        externalId: app.externalId, jobClosed: app.jobClosed, jobFlag: app.jobFlag, archived: app.archived,
        appliedAt: app.appliedAt.toISOString(), createdAt: app.createdAt.toISOString(), updatedAt: app.updatedAt.toISOString(),
        appliedAtUnknown: getAppliedDatePrecision(app) === "UNKNOWN",
        appliedAtApproximate: getAppliedDatePrecision(app) === "APPROXIMATE",
        jobClosedAt: app.jobClosedAt?.toISOString(), lastFollowUpAt: app.lastFollowUpAt?.toISOString(),
        lastStatusChangeAt: app.lastStatusChangeAt.toISOString(),
        platformObservedAt: app.platformObservedAt?.toISOString(),
        statusHistory: statusHistory.map((event) => ({
          id: event.id, oldStatus: event.oldStatus, newStatus: event.newStatus,
          changedAt: event.changedAt.toISOString(), note: event.note ?? "",
        })),
      })),
      reminders: reminders.map((item) => ({
        id: item.id, applicationId: item.applicationId, dueAt: item.dueAt.toISOString(),
        message: item.message, status: item.status, type: item.type,
        createdAt: item.createdAt.toISOString(), resolvedAt: item.resolvedAt?.toISOString(),
      })),
      settings: {
        lockMinutes: 15, notifications: false, autoRejectDays: user.autoRejectDays,
        autoStatusTarget: user.autoStatusTarget, autoCapture: {},
      },
    };
    return download(Buffer.from(JSON.stringify(snapshot, null, 2)), "applytrack-legacy.json", "application/json; charset=utf-8");
  }
  if (format !== "xlsx") return Response.json({ error: "Unsupported export format" }, { status: 400 });
  const bytes = await buildExport(applications.map((app) => ({
    ...app, appliedAtPrecision: getAppliedDatePrecision(app),
  })));
  return download(bytes, "applytrack-applications.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}
