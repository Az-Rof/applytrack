import "server-only";
import { createHash, randomBytes } from "node:crypto";
import type { AuthEmailPurpose } from "@prisma/client";
import nodemailer from "nodemailer";
import { z } from "zod";
import { hashPassword, verifyPassword } from "@/lib/password";
import { prisma } from "@/lib/prisma";

export const accountEmailSchema = z.string().trim().toLowerCase().max(254).email();
export const newPasswordSchema = z.string().min(8, "Password must be at least 8 characters").max(1024);
const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const emailActions = {
  VERIFY_EMAIL: { mode: "verify", subject: "Verify your ApplyTrack email", minutes: 24 * 60 },
  RESET_PASSWORD: { mode: "reset", subject: "Reset your ApplyTrack password", minutes: 30 },
} satisfies Record<AuthEmailPurpose, { mode: string; subject: string; minutes: number }>;

function emailConfig() {
  const { APP_URL, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, EMAIL_FROM } = process.env;
  const port = Number(SMTP_PORT || 587);
  if (!APP_URL || !SMTP_HOST || !EMAIL_FROM || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (Boolean(SMTP_USER) !== Boolean(SMTP_PASS)) return null;

  try {
    const url = new URL(APP_URL);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return {
      appOrigin: url.origin,
      from: EMAIL_FROM,
      smtp: {
        host: SMTP_HOST,
        port,
        secure: port === 465,
        requireTLS: port !== 465 && !["localhost", "127.0.0.1", "::1"].includes(SMTP_HOST),
        auth: SMTP_USER && SMTP_PASS ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
        connectionTimeout: 8_000,
        greetingTimeout: 8_000,
        socketTimeout: 10_000,
      },
    };
  } catch {
    return null;
  }
}

export function isAccountEmailConfigured() {
  return Boolean(emailConfig());
}

function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function sendAccountEmail(email: string, purpose: AuthEmailPurpose) {
  const config = emailConfig();
  if (!config) return;
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, passwordHash: true, emailVerifiedAt: true },
  });
  if (!user?.passwordHash || (purpose === "VERIFY_EMAIL" && user.emailVerifiedAt)) return;

  const action = emailActions[purpose];
  const now = new Date();
  const token = randomBytes(32).toString("base64url");
  const data = {
    tokenHash: tokenHash(token),
    issuedAt: now,
    expiresAt: new Date(now.getTime() + action.minutes * 60_000),
  };
  const identity = { userId: user.id, purpose };
  // One active token per purpose. The update guard limits resends under concurrency.
  const inserted = await prisma.authEmailToken.createMany({
    data: { ...identity, ...data },
    skipDuplicates: true,
  });
  if (!inserted.count) {
    const replaced = await prisma.authEmailToken.updateMany({
      where: { ...identity, issuedAt: { lte: new Date(now.getTime() - 60_000) } },
      data,
    });
    if (!replaced.count) return;
  }

  const link = new URL("/login/action", config.appOrigin);
  link.searchParams.set("mode", action.mode);
  link.hash = token;
  try {
    await nodemailer.createTransport(config.smtp).sendMail({
      from: config.from,
      to: email,
      subject: action.subject,
      text: [
        action.subject + " using this link:",
        link.toString(),
        purpose === "VERIFY_EMAIL" ? "This link expires in 24 hours." : "This link expires in 30 minutes.",
        "If you did not request this, you can ignore this email.",
      ].join("\n\n"),
    });
  } catch {
    // Keep the cooldown after delivery errors too, so retries cannot flood SMTP.
    await prisma.authEmailToken.updateMany({
      where: { ...identity, tokenHash: data.tokenHash },
      data: { expiresAt: now },
    });
    console.error("[auth-email] SMTP delivery failed");
  }
}

export async function completeAccountEmailAction(
  purpose: AuthEmailPurpose,
  token: string,
  password: string,
): Promise<boolean> {
  if (!tokenSchema.safeParse(token).success) return false;
  const hash = tokenHash(token);
  const row = await prisma.authEmailToken.findUnique({
    where: { tokenHash: hash },
    include: { user: { select: { passwordHash: true } } },
  });
  if (!row || row.purpose !== purpose || row.expiresAt <= new Date() || !row.user.passwordHash) return false;

  const verifying = purpose === "VERIFY_EMAIL";
  if (verifying && !(await verifyPassword(password, row.user.passwordHash))) return false;
  const updatedPassword = verifying ? null : await hashPassword(password);

  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const claimed = await tx.authEmailToken.deleteMany({
      where: { tokenHash: hash, purpose, expiresAt: { gt: now } },
    });
    if (!claimed.count) return false;

    if (updatedPassword === null) {
      // Verification requires both inbox access and the account password.
      const marked = await tx.user.updateMany({
        where: { id: row.userId, passwordHash: row.user.passwordHash, emailVerifiedAt: null },
        data: { emailVerifiedAt: now },
      });
      return marked.count > 0;
    }

    await tx.user.update({ where: { id: row.userId }, data: { passwordHash: updatedPassword } });
    await tx.session.deleteMany({ where: { userId: row.userId } });
    return true;
  });
}
