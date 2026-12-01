import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { fail, handleError, ok } from "@/lib/api";
import {
  bulkDeleteApplications,
  bulkUpdateStatus,
} from "@/lib/services/applications";
import { STATUS_LABEL } from "@/lib/status";

const statusEnum = z.enum(
  Object.keys(STATUS_LABEL) as [keyof typeof STATUS_LABEL, ...(keyof typeof STATUS_LABEL)[]],
);

const bulkSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("status"),
    ids: z.array(z.string().min(1)).min(1).max(100),
    status: statusEnum,
    note: z.string().trim().max(500).optional(),
  }),
  z.object({
    action: z.literal("delete"),
    ids: z.array(z.string().min(1)).min(1).max(100),
  }),
]);

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return fail("Not authenticated — open /login", 401);

    const parsed = bulkSchema.parse(await request.json());
    if (parsed.action === "status") {
      const result = await bulkUpdateStatus(
        user.id,
        parsed.ids,
        parsed.status,
        parsed.note,
      );
      return ok(result);
    }

    const result = await bulkDeleteApplications(user.id, parsed.ids);
    return ok(result);
  } catch (err) {
    return handleError(err);
  }
}
