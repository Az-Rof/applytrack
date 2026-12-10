import { getCurrentUser } from "@/lib/auth";
import { handleError } from "@/lib/api";
import { prisma } from "@/lib/prisma";
import { normalizeUrl } from "@/lib/services/applications";
import { MAX_IMPORT_BYTES, parseWorkbook, type ImportRow } from "@/lib/portability/excel";
import type { Application, Prisma } from "@prisma/client";
import { getAppliedDatePrecision } from "@/lib/application-dates";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_REQUEST_BYTES = MAX_IMPORT_BYTES + 64 * 1024;
const WORKBOOK_TOO_LARGE = "Workbook must be 10 MB or smaller.";

async function readForm(request: Request) {
  if (!request.body || !request.headers.get("content-type")?.startsWith("multipart/form-data;")) {
    throw new Error("Choose an .xlsx workbook.");
  }
  if (Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) throw new Error(WORKBOOK_TOO_LARGE);
  let read = 0;
  const body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      read += chunk.byteLength;
      if (read > MAX_REQUEST_BYTES) controller.error(new Error(WORKBOOK_TOO_LARGE));
      else controller.enqueue(chunk);
    },
  }));
  return new Response(body, { headers: request.headers }).formData();
}

function fingerprint(row: Pick<Application, "jobTitle" | "companyName" | "platform">, date: Date | null) {
  return JSON.stringify([
    row.jobTitle.trim().toLowerCase(), row.companyName.trim().toLowerCase(),
    row.platform.trim().toLowerCase(), date?.toISOString().slice(0, 10) ?? null,
  ]);
}

async function reviewRows(client: Prisma.TransactionClient, userId: string, rows: ImportRow[], now: Date) {
  const existing = await client.application.findMany({
    where: { userId },
    select: {
      id: true, jobUrl: true, jobTitle: true, companyName: true, platform: true, appliedAt: true,
      status: true, source: true, externalId: true, appliedAtPrecision: true,
    },
  });
  const ids = new Set(existing.map((row) => row.id));
  const urls = new Set(existing.map((row) => normalizeUrl(row.jobUrl)).filter(Boolean));
  const fingerprints = new Set(existing.map((row) => fingerprint(row,
    row.status === "SAVED" || getAppliedDatePrecision(row) === "UNKNOWN" ? null : row.appliedAt,
  )));
  return rows.map((row) => {
    if (!row.data) return { rowNumber: row.rowNumber, error: row.error };
    const { data } = row;
    const url = normalizeUrl(data.jobUrl);
    const day = data.status === "SAVED" || data.appliedAtPrecision === "UNKNOWN" ? null : data.appliedAt ?? now;
    const key = fingerprint(data, day);
    if ((data.id && ids.has(data.id)) || (url ? urls.has(url) : fingerprints.has(key))) {
      return { rowNumber: row.rowNumber, duplicate: true };
    }
    if (data.id) ids.add(data.id);
    if (url) urls.add(url);
    fingerprints.add(key);
    return { rowNumber: row.rowNumber, valid: true };
  });
}

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "Not authenticated" }, { status: 401 });

  let rows: ImportRow[];
  let action: FormDataEntryValue | null;
  try {
    const form = await readForm(request);
    const file = form.get("file");
    action = form.get("action");
    if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".xlsx")) {
      return Response.json({ error: "Choose an .xlsx workbook." }, { status: 400 });
    }
    if (file.size > MAX_IMPORT_BYTES) throw new Error(WORKBOOK_TOO_LARGE);
    rows = await parseWorkbook(Buffer.from(await file.arrayBuffer()));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not read workbook.";
    return Response.json({ error: message }, { status: message === WORKBOOK_TOO_LARGE ? 413 : 400 });
  }

  const now = new Date();
  try {
    if (action === "preview") {
      const reviewed = await reviewRows(prisma, user.id, rows, now);
      return Response.json({
        rows: reviewed,
        valid: reviewed.filter((row) => row.valid).length,
        duplicates: reviewed.filter((row) => row.duplicate).length,
        errors: reviewed.filter((row) => row.error).length,
      });
    }
    if (action !== "import") return Response.json({ error: "Choose preview or import." }, { status: 400 });

    const result = await prisma.$transaction(async (tx) => {
      // Recheck against committed data after serializing simultaneous imports for this account.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
      const reviewed = await reviewRows(tx, user.id, rows, now);
      const data: Prisma.ApplicationCreateManyInput[] = rows.flatMap((row, index) => {
        if (!reviewed[index].valid || !row.data) return [];
        const { jobUrl, appliedAt, ...fields } = row.data;
        delete fields.id;
        return [{
          ...fields, jobUrl: normalizeUrl(jobUrl), appliedAt: appliedAt ?? now,
          userId: user.id, source: "IMPORT", statusManual: false,
        }];
      });
      let imported = 0;
      for (let offset = 0; offset < data.length; offset += 500) {
        const created = await tx.application.createManyAndReturn({
          data: data.slice(offset, offset + 500), skipDuplicates: true, select: { id: true, status: true },
        });
        if (!created.length) continue;
        await tx.statusHistory.createMany({
          data: created.map(({ id, status }) => ({
            applicationId: id, newStatus: status, note: "Imported from Excel",
          })),
        });
        imported += created.length;
      }
      return {
        imported, duplicates: reviewed.filter((row) => row.duplicate).length + data.length - imported,
        errors: reviewed.flatMap((row) => row.error ? [{ rowNumber: row.rowNumber, error: row.error }] : []),
      };
    }, { timeout: 30_000 });
    return Response.json(result);
  } catch (error) {
    return handleError(error);
  }
}
