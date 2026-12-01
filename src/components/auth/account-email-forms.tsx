"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState, type FormEvent } from "react";

type EmailMode = "verify" | "reset";
type Result = { error?: string; message?: string };

async function postAccountEmail(
  action: "request" | "complete",
  body: Record<string, string>,
) {
  const res = await fetch(`/api/auth/email/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Try again.");
}

async function requestEmail(email: string, mode: EmailMode): Promise<Result> {
  try {
    await postAccountEmail("request", { email, mode });
    return {
      message:
        "If this address is eligible, you'll receive an email with a link shortly.",
    };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : "Could not request an email.",
    };
  }
}

function ResultMessage({ result }: { result: Result }) {
  if (result.error) {
    return (
      <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
        {result.error}
      </p>
    );
  }
  if (result.message) {
    return (
      <p role="status" className="text-xs text-indigo-700 dark:text-indigo-300">
        {result.message}
      </p>
    );
  }
  return null;
}

export function AccountEmailRequestForm({
  mode,
  initialEmail,
}: {
  mode: EmailMode;
  initialEmail: string;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>({});
  const verify = mode === "verify";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setResult(await requestEmail(email, mode));
    setBusy(false);
  }

  return (
    <form onSubmit={submit} className="card w-full max-w-sm space-y-4 p-6 sm:p-8">
      <h1 className="text-lg font-bold text-[#1C1C1C] dark:text-white">
        {verify ? "Verify your email" : "Forgot your password?"}
      </h1>
      <p className="text-sm text-slate-600 dark:text-zinc-400">
        Enter the email address you use for ApplyTrack.
      </p>
      <div>
        <label className="label" htmlFor="account-email-input">
          Email
        </label>
        <input
          id="account-email-input"
          className="input"
          type="email"
          autoComplete="email"
          required
          maxLength={254}
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
      </div>
      <ResultMessage result={result} />
      <button type="submit" className="btn-primary w-full" disabled={busy}>
        {busy
          ? "Sending…"
          : verify
            ? "Send verification link"
            : "Send reset link"}
      </button>
      <Link
        className="block text-center text-sm text-indigo-600 hover:underline dark:text-indigo-400"
        href="/login"
      >
        Back to login
      </Link>
    </form>
  );
}

export function AccountEmailActionForm() {
  const params = useSearchParams();
  const mode = params.get("mode");
  const verify = mode === "verify";
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>({});
  const [completed, setCompleted] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode !== "verify" && mode !== "reset") return;
    if (!verify && password !== confirmation) {
      setResult({ error: "The passwords don't match." });
      return;
    }
    setBusy(true);
    setResult({});
    try {
      const token = window.location.hash.slice(1);
      if (!token) {
        throw new Error(
          "This link is missing a token. Request a new link below.",
        );
      }
      await postAccountEmail("complete", { mode, token, password });
      window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.search,
      );
      setPassword("");
      setConfirmation("");
      setCompleted(true);
    } catch (err) {
      setResult({
        error:
          err instanceof Error
            ? err.message
            : "Something went wrong. Try again.",
      });
    } finally {
      setBusy(false);
    }
  }

  const validMode = mode === "verify" || mode === "reset";
  return (
    <div className="card w-full max-w-sm space-y-4 p-6 sm:p-8">
      <h1 className="text-lg font-bold text-[#1C1C1C] dark:text-white">
        {completed
          ? verify
            ? "Email verified"
            : "Password updated"
          : validMode
            ? verify
              ? "Verify your email"
              : "Reset your password"
            : "Invalid link"}
      </h1>
      {completed ? (
        <Link href="/login" className="btn-primary w-full">
          Continue to login
        </Link>
      ) : validMode ? (
        <form onSubmit={submit} className="space-y-4">
          {verify && (
            <p className="text-sm text-slate-600 dark:text-zinc-400">
              Enter your existing ApplyTrack password to confirm this address.
            </p>
          )}
          <div>
            <label className="label" htmlFor="action-password">
              {verify ? "Current password" : "New password"}
            </label>
            <input
              id="action-password"
              className="input"
              type="password"
              autoComplete={verify ? "current-password" : "new-password"}
              minLength={verify ? undefined : 8}
              maxLength={1024}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          {!verify && (
            <div>
              <label className="label" htmlFor="action-confirm">
                Confirm new password
              </label>
              <input
                id="action-confirm"
                className="input"
                type="password"
                autoComplete="new-password"
                required
                maxLength={1024}
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
              />
            </div>
          )}
          <ResultMessage result={result} />
          <button type="submit" className="btn-primary w-full" disabled={busy}>
            {busy ? "Saving…" : verify ? "Verify email" : "Save new password"}
          </button>
          <Link
            className="block text-center text-sm text-indigo-600 hover:underline dark:text-indigo-400"
            href={`/login?mode=${mode}`}
          >
            Request a new link
          </Link>
        </form>
      ) : (
        <Link
          href="/login"
          className="text-sm text-indigo-600 hover:underline dark:text-indigo-400"
        >
          Back to login
        </Link>
      )}
    </div>
  );
}

export function EmailVerificationNotice({ email }: { email: string }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>({});

  async function send() {
    setBusy(true);
    setResult(await requestEmail(email, "verify"));
    setBusy(false);
  }

  return (
    <section className="card flex flex-col gap-3 border-amber-200/80 bg-amber-50/50 p-4 text-sm text-slate-700 sm:flex-row sm:items-center sm:justify-between dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-zinc-200">
      <div>
        <h2 className="font-semibold text-[#1C1C1C] dark:text-white">
          Verify your email address
        </h2>
        <p className="text-xs text-slate-600 dark:text-zinc-300">
          Confirm {email} is your ApplyTrack account address.
        </p>
        <ResultMessage result={result} />
      </div>
      <button
        type="button"
        className="btn-secondary shrink-0 !px-3.5 !py-1.5 !text-xs"
        onClick={() => void send()}
        disabled={busy}
      >
        {busy ? "Sending…" : "Send verification link"}
      </button>
    </section>
  );
}
