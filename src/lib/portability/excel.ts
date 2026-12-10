import ExcelJS from "exceljs";
import { inflateRawSync } from "node:zlib";
import { z } from "zod";
import { STATUS_LABEL } from "@/lib/status";
import { createApplicationSchema } from "@/lib/validation";

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 20_000;
const MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 1_000;
export const EXCEL_COLUMNS = [
  "jobTitle", "companyName", "platform", "status", "appliedAt", "location",
  "companyLocation", "employmentType", "salary", "jobUrl", "notes", "jobClosed",
  "jobFlag", "archived", "appliedAtApproximate", "id",
] as const;
const importColumns = [...EXCEL_COLUMNS, "appliedAtPrecision"] as const;

const statusValues = Object.keys(STATUS_LABEL);
const rowSchema = createApplicationSchema.extend({
  appliedAtPrecision: z.enum(["EXACT", "APPROXIMATE", "UNKNOWN"]).optional(),
  archived: z.boolean().optional(),
  jobClosed: z.boolean().optional(),
  jobFlag: z.string().trim().max(200).optional(),
  id: z.string().trim().max(200).optional(),
}).refine(
  (row) => row.appliedAtPrecision !== "APPROXIMATE" || Boolean(row.appliedAt),
  { path: ["appliedAt"], message: "An approximate date requires an applied date." },
);
const columnLabels = {
  jobTitle: "Job Title", companyName: "Company", platform: "Platform",
  location: "Location", jobUrl: "Job URL", employmentType: "Employment Type",
  salary: "Salary", appliedAt: "Applied Date", status: "Status", notes: "Notes",
  appliedAtPrecision: "Date Precision",
  companyLocation: "Company Location", jobClosed: "Job Closed", jobFlag: "Job Flag",
  archived: "Archived", appliedAtApproximate: "Date Approximate", id: "Application ID",
};
const columnKey = (header: string) => header.toLowerCase().replace(/[^a-z0-9]/g, "");
const headerColumns = new Map(importColumns.flatMap((key) =>
  [[columnKey(key), key], [columnKey(columnLabels[key]), key]] as const,
));

function scalar(value: ExcelJS.CellValue): unknown {
  if (value instanceof Date) return value;
  if (value && typeof value === "object") {
    if ("formula" in value || "sharedFormula" in value) throw new Error("Formula cells are not allowed.");
    if ("text" in value) return value.text;
    if ("hyperlink" in value) return value.hyperlink;
    if ("richText" in value) return value.richText.map((part) => part.text).join("");
    if ("result" in value) return value.result;
  }
  return value;
}

function dateValue(value: unknown): unknown {
  if (value instanceof Date) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(Date.UTC(1899, 11, 30) + value * 86_400_000);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value.trim());
    return Number.isFinite(parsed.getTime()) ? parsed : value;
  }
  return value;
}

function boolValue(value: unknown) {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value === "boolean") return value;
  const key = String(value).trim().toLowerCase();
  if (["true", "yes", "1"].includes(key)) return true;
  if (["false", "no", "0"].includes(key)) return false;
  throw new Error("Use Yes or No for boolean columns.");
}

export type ImportRow = { rowNumber: number; data?: z.infer<typeof rowSchema>; error?: string };

/** Inspect and bounded-decompress every ZIP member before handing XLSX to ExcelJS. */
function validateZipExpansion(buffer: Buffer) {
  const signature = 0x06054b50;
  const min = Math.max(0, buffer.length - 65_557);
  let end = -1;
  for (let offset = buffer.length - 22; offset >= min; offset--) {
    if (buffer.readUInt32LE(offset) === signature) { end = offset; break; }
  }
  if (end < 0 || end + 22 > buffer.length) throw new Error("The file is not a valid .xlsx workbook.");
  if (buffer.readUInt16LE(end + 4) !== 0 || buffer.readUInt16LE(end + 6) !== 0) throw new Error("Multi-disk workbooks are not supported.");
  const count = buffer.readUInt16LE(end + 10);
  const directorySize = buffer.readUInt32LE(end + 12);
  const directoryOffset = buffer.readUInt32LE(end + 16);
  if (count > MAX_ZIP_ENTRIES || directoryOffset + directorySize > end) throw new Error("Workbook ZIP directory is invalid or too large.");
  let cursor = directoryOffset;
  let expanded = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > directoryOffset + directorySize || buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error("Workbook ZIP directory is invalid.");
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const filenameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const fileName = buffer.toString("utf8", cursor + 46, cursor + 46 + filenameLength);
    cursor += 46 + filenameLength + extraLength + commentLength;
    if (cursor > directoryOffset + directorySize) throw new Error("Workbook ZIP directory is invalid.");
    if (fileName.endsWith("/")) continue;
    if ((flags & 1) !== 0 || (method !== 0 && method !== 8) || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new Error("Encrypted, oversized, or unsupported workbook entries are not allowed.");
    }
    expanded += uncompressedSize;
    if (expanded > MAX_UNCOMPRESSED_BYTES || uncompressedSize > 32 * 1024 * 1024) throw new Error("Workbook expands beyond the 128 MB safety limit.");
    if (localOffset + 30 > directoryOffset || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("Workbook entry is invalid.");
    const dataOffset = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    if (dataOffset + compressedSize > directoryOffset) throw new Error("Workbook entry is invalid.");
    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
    let actualSize: number;
    try {
      actualSize = method === 0 ? compressed.length : inflateRawSync(compressed, { maxOutputLength: Math.min(32 * 1024 * 1024, uncompressedSize + 1) }).length;
    } catch {
      throw new Error("Workbook contains invalid or oversized compressed data.");
    }
    if (actualSize !== uncompressedSize) throw new Error("Workbook entry size does not match its ZIP directory.");
  }
}

export async function parseWorkbook(buffer: Buffer): Promise<ImportRow[]> {
  validateZipExpansion(buffer);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error("The workbook has no worksheet.");
  if (sheet.rowCount > MAX_IMPORT_ROWS + 1) throw new Error(`Choose a workbook with up to ${MAX_IMPORT_ROWS.toLocaleString()} applications.`);
  const header = sheet.getRow(1);
  const positions = new Map<typeof importColumns[number], number>();
  header.eachCell((cell, number) => {
    const name = typeof cell.value === "string" ? headerColumns.get(columnKey(cell.value)) : undefined;
    if (name && !positions.has(name)) positions.set(name, number);
  });
  if (!positions.has("jobTitle") || !positions.has("companyName") || !positions.has("platform")) {
    throw new Error("Missing required columns: Job Title, Company, and Platform.");
  }
  const output: ImportRow[] = [];
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
    const row = sheet.getRow(rowNumber);
    if (!row.hasValues) continue;
    try {
      const values: Record<string, unknown> = {};
      for (const name of importColumns) {
        const column = positions.get(name);
        if (!column) continue;
        let value = scalar(row.getCell(column).value as ExcelJS.CellValue);
        if ((name === "appliedAt" || name === "status" || name === "appliedAtPrecision") &&
          typeof value === "string" && !value.trim()) continue;
        if (name === "appliedAt") value = dateValue(value);
        if (name === "archived" || name === "jobClosed" || name === "appliedAtApproximate") {
          value = boolValue(typeof value === "string" ? value.trim() : value);
        }
        if (typeof value === "string" && value.length > (name === "notes" ? 5000 : 2000)) {
          throw new Error(`${name} is too long.`);
        }
        if (value !== null && value !== undefined) values[name] = value;
      }
      if (typeof values.jobUrl === "string" && values.jobUrl) {
        const jobUrl = new URL(values.jobUrl);
        if (!["http:", "https:"].includes(jobUrl.protocol) || jobUrl.username || jobUrl.password) {
          throw new Error("jobUrl must be an HTTP or HTTPS URL without embedded credentials.");
        }
      }
      const status = values.status;
      if (status && typeof status === "string") {
        const normalized = status.trim().toUpperCase().replace(/[\s-]+/g, "_");
        if (statusValues.includes(normalized)) values.status = normalized;
      }
      if (!values.appliedAtPrecision) {
        if (values.appliedAtApproximate === true) values.appliedAtPrecision = "APPROXIMATE";
        else if (!values.appliedAt && values.status !== "SAVED") values.appliedAtPrecision = "UNKNOWN";
      }
      const parsed = rowSchema.safeParse(values);
      if (!parsed.success) {
        output.push({ rowNumber, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "row"}: ${issue.message}`).join("; ") });
      } else {
        output.push({ rowNumber, data: parsed.data });
      }
    } catch (error) {
      output.push({ rowNumber, error: error instanceof Error ? error.message : "Invalid row." });
    }
  }
  return output;
}

export async function buildTemplate() {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Applications");
  sheet.addRow(EXCEL_COLUMNS.map((key) => columnLabels[key]));
  sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1D4ED8" } };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.columns = EXCEL_COLUMNS.map((key) => ({ key, width: key === "jobUrl" ? 48 : key === "notes" ? 40 : 22 }));
  const help = workbook.addWorksheet("Instructions");
  help.addRows([
    ["ApplyTrack Excel import template"],
    ["Required columns: Job Title, Company, Platform."],
    ["Location and Company Location are separate. Date Approximate, Job Closed, and Archived accept Yes or No."],
    [`Status values: ${statusValues.join(", ")}`],
    ["Dates can be Excel dates or ISO date strings. Invalid rows are skipped; duplicates are reported."],
  ]);
  help.getColumn(1).width = 110;
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export async function buildExport(applications: Array<Record<string, unknown>>) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Applications");
  sheet.addRow(EXCEL_COLUMNS.map((key) => columnLabels[key]));
  for (const app of applications) sheet.addRow(EXCEL_COLUMNS.map((key) => {
    if (key === "appliedAt" && (app.status === "SAVED" || app.appliedAtPrecision === "UNKNOWN")) return "";
    if (key === "appliedAtApproximate") return app.appliedAtPrecision === "APPROXIMATE";
    return key === "appliedAt" && app.appliedAt instanceof Date ? app.appliedAt.toISOString() : (app[key] ?? "");
  }));
  sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1D4ED8" } };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.columns = EXCEL_COLUMNS.map((key) => ({ key, width: key === "jobUrl" ? 48 : key === "notes" ? 40 : 22 }));
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
