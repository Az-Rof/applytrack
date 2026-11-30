import { after } from "next/server";
import { z } from "zod";
import { fail, handleError, ok } from "@/lib/api";
import { accountEmailSchema, isAccountEmailConfigured, sendAccountEmail } from "@/lib/auth-email";

const schema = z.object({ email: accountEmailSchema, mode: z.enum(["verify", "reset"]) });

export async function POST(request: Request) {
  try {
    const { email, mode } = schema.parse(await request.json().catch(() => null));
    if (!isAccountEmailConfigured()) return fail("Email delivery is unavailable. Try again later.", 503);

    after(() => sendAccountEmail(email, mode === "verify" ? "VERIFY_EMAIL" : "RESET_PASSWORD"));
    return ok({ accepted: true }, { status: 202 });
  } catch (err) {
    return handleError(err);
  }
}
