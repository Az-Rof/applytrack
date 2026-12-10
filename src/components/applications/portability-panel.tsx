"use client";

import { useState } from "react";
import { Download, FileSpreadsheet, Upload } from "lucide-react";

type PreviewRow = { rowNumber: number; valid?: boolean; duplicate?: boolean; error?: string };

async function saveDownload(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? "Download failed.");
  const blob = await response.blob();
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = response.headers.get("content-disposition")?.match(/filename="?([^";]+)"?/)?.[1] ?? "applytrack.xlsx";
  anchor.click();
  URL.revokeObjectURL(href);
}

export function PortabilityPanel() {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [summary, setSummary] = useState<{ valid: number; duplicates: number; errors: number } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(action: "preview" | "import") {
    if (!file) return;
    setBusy(true); setMessage("");
    try {
      const form = new FormData(); form.set("file", file); form.set("action", action);
      const response = await fetch("/api/portability/import", { method: "POST", body: form });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "The workbook could not be read.");
      if (action === "preview") {
        setPreview(result.rows); setSummary({ valid: result.valid, duplicates: result.duplicates, errors: result.errors });
        setMessage("Preview ready. Import adds valid applications and leaves existing records unchanged.");
      } else {
        setPreview(null); setSummary(null); setFile(null);
        setMessage(`Imported ${result.imported}. Skipped ${result.duplicates} duplicates and ${result.errors.length} invalid rows.`);
      }
    } catch (error) { setMessage(error instanceof Error ? error.message : "Something went wrong."); }
    finally { setBusy(false); }
  }

  async function download(url: string) {
    setBusy(true); setMessage("");
    try { await saveDownload(url); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Download failed."); }
    finally { setBusy(false); }
  }

  return <div className="space-y-6">
    <section className="card rounded-2xl p-6">
      <div className="flex items-start gap-3"><FileSpreadsheet className="mt-1 h-5 w-5 text-blue-600" /><div>
        <h2 className="text-base font-semibold">Export your data</h2>
        <p className="mt-1 text-sm text-slate-500 dark:text-zinc-400">Download a spreadsheet for editing or a JSON file compatible with the ApplyTrack browser extension.</p>
      </div></div>
      <div className="mt-5 flex flex-wrap gap-3">
        <button disabled={busy} className="btn-primary inline-flex items-center gap-2" onClick={() => void download("/api/portability/export?format=xlsx")}><Download className="h-4 w-4" />Excel workbook</button>
        <button disabled={busy} className="btn-secondary inline-flex items-center gap-2" onClick={() => void download("/api/portability/export?format=legacy")}><Download className="h-4 w-4" />Legacy extension JSON</button>
      </div>
    </section>
    <section className="card rounded-2xl p-6">
      <div className="flex items-start gap-3"><Upload className="mt-1 h-5 w-5 text-blue-600" /><div>
        <h2 className="text-base font-semibold">Import an Excel workbook</h2>
        <p className="mt-1 text-sm text-slate-500 dark:text-zinc-400">Preview valid rows, duplicates, and errors before adding anything. Imports are additive and never update existing applications.</p>
      </div></div>
      <div className="mt-5 flex flex-wrap items-center gap-3">
        <button className="btn-secondary" disabled={busy} onClick={() => void download("/api/portability/template")}>Download template</button>
        <input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={busy} onChange={(event) => { setFile(event.target.files?.[0] ?? null); setPreview(null); setSummary(null); setMessage(""); }} className="max-w-full text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-slate-100 file:px-3 file:py-2 file:font-medium dark:file:bg-white/10" />
        <button className="btn-primary" disabled={busy || !file} onClick={() => void submit("preview")}>{busy ? "Working…" : "Preview import"}</button>
      </div>
      {summary && <div className="mt-5 rounded-xl bg-slate-50 p-4 text-sm dark:bg-white/5">
        <p className="font-medium">{summary.valid} valid · {summary.duplicates} duplicates · {summary.errors} errors</p>
        <div className="mt-3 max-h-72 overflow-auto">
          <table className="w-full text-left text-xs"><thead><tr><th className="p-2">Row</th><th className="p-2">Result</th><th className="p-2">Details</th></tr></thead><tbody>
            {preview?.filter((row) => !row.valid).slice(0, 100).map((row) => <tr key={row.rowNumber} className="border-t border-slate-200 dark:border-white/10"><td className="p-2">{row.rowNumber}</td><td className="p-2">{row.duplicate ? "Duplicate" : "Error"}</td><td className="p-2">{row.error ?? "Already tracked"}</td></tr>)}
            {summary.valid > 0 && <tr className="border-t border-slate-200 dark:border-white/10"><td className="p-2">—</td><td className="p-2">{summary.valid} valid rows</td><td className="p-2">Ready to add</td></tr>}
          </tbody></table>
          {(preview?.filter((row) => !row.valid).length ?? 0) > 100 && <p className="p-2 text-slate-500">Showing the first 100 skipped rows.</p>}
        </div>
        <button disabled={busy || summary.valid === 0} className="btn-primary mt-3" onClick={() => void submit("import")}>Import {summary.valid} valid applications</button>
      </div>}
      {message && <p role="status" className="mt-4 text-sm text-slate-600 dark:text-zinc-300">{message}</p>}
    </section>
  </div>;
}
