import { z } from "zod";
import { getUserForRequest } from "@/lib/auth";
import { fail, handleError, ok } from "@/lib/api";
import { AUTO_STATUS_TARGETS } from "@/lib/status";
import { applyAutoStatusRule, getAutoStatusRule, setAutoStatusRule } from "@/lib/services/auto-reject";

const ruleSchema = z.object({
  days: z.number().int().min(1).max(365).nullable(),
  target: z.enum(AUTO_STATUS_TARGETS).optional(),
});

export async function GET(request: Request) {
  try {
    const user = await getUserForRequest(request);
    if (!user) return fail("Not logged in", 401);
    return ok(await getAutoStatusRule(user.id));
  } catch (err) {
    return handleError(err);
  }
}

export async function PUT(request: Request) {
  try {
    const user = await getUserForRequest(request);
    if (!user) return fail("Not logged in", 401);
    const { days, target } = ruleSchema.parse(await request.json().catch(() => null));
    return ok(await setAutoStatusRule(user.id, days, target));
  } catch (err) {
    return handleError(err);
  }
}

export async function POST(request: Request) {
  try {
    const user = await getUserForRequest(request);
    if (!user) return fail("Not logged in", 401);
    return ok(await applyAutoStatusRule(user.id));
  } catch (err) {
    return handleError(err);
  }
}
