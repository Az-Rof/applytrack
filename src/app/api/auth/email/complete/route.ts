import { z } from "zod";
import { fail, handleError, ok } from "@/lib/api";
import { completeAccountEmailAction, newPasswordSchema } from "@/lib/auth-email";

const schema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("verify"), token: z.string().max(43), password: z.string().min(1).max(1024) }),
  z.object({ mode: z.literal("reset"), token: z.string().max(43), password: newPasswordSchema }),
]);

export async function POST(request: Request) {
  try {
    const { mode, token, password } = schema.parse(await request.json().catch(() => null));
    const complete = await completeAccountEmailAction(mode === "verify" ? "VERIFY_EMAIL" : "RESET_PASSWORD", token, password);
    if (!complete) {
      return fail(mode === "verify"
        ? "The link is invalid, expired, or the password is incorrect."
        : "This reset link is invalid or expired.", 400);
    }
    return ok({ completed: true });
  } catch (err) {
    return handleError(err);
  }
}
