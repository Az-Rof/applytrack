import { Prisma } from "@prisma/client";
import { after } from "next/server";
import { z } from "zod";
import { accountEmailSchema, isAccountEmailConfigured, newPasswordSchema, sendAccountEmail } from "@/lib/auth-email";
import { hashPassword } from "@/lib/password";
import { prisma } from "@/lib/prisma";
import { fail, handleError, ok } from "@/lib/api";

const registerSchema = z.object({
  email: accountEmailSchema,
  password: newPasswordSchema,
  name: z.string().trim().max(100).optional(),
});

/**
 * POST /api/auth/register  { email, password, name? }
 * Creates an account that requires email verification before sign-in.
 */
export async function POST(request: Request) {
  try {
    const { email, password, name } = registerSchema.parse(await request.json().catch(() => null));
    if (!isAccountEmailConfigured()) return fail("Email delivery is unavailable. Ask the administrator to configure it.", 503);

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return fail("An account with this email already exists. Log in or request a verification email.", 409);
    }

    await prisma.user.create({
      data: {
        email,
        passwordHash: await hashPassword(password),
        name: name || null,
        emailVerificationRequired: true,
      },
    });

    after(() => sendAccountEmail(email, "VERIFY_EMAIL"));
    return ok({ requiresEmailVerification: true }, { status: 201 });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return fail("An account with this email already exists. Log in or request a verification email.", 409);
    }
    return handleError(err);
  }
}
