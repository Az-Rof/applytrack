import type { Application, ApplicationDatePrecision } from "@prisma/client";
import { formatDate } from "@/lib/utils";

type ApplicationDateFields = Pick<Application, "appliedAtPrecision" | "platform" | "source" | "externalId">;

export function getAppliedDatePrecision(application: ApplicationDateFields): ApplicationDatePrecision {
  if (application.appliedAtPrecision) return application.appliedAtPrecision;
  // Older LinkedIn tracker imports stored the observation date as the application date.
  if (application.platform === "LinkedIn" && application.source === "IMPORT" && application.externalId) {
    return "UNKNOWN";
  }
  return "EXACT";
}

export function formatAppliedDate(date: string | Date, precision: ApplicationDatePrecision): string {
  if (precision === "UNKNOWN") return "Date unknown";
  return precision === "APPROXIMATE" ? `Approx. ${formatDate(date)}` : formatDate(date);
}
