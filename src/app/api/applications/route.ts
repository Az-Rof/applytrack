import { getCurrentUser } from "@/lib/auth";
import {
  createApplication,
  listApplications,
  type ApplicationSortField,
  type ListFilters,
  type SortDirection,
} from "@/lib/services/applications";
import { createApplicationSchema } from "@/lib/validation";
import { handleError, ok, fail } from "@/lib/api";

const VALID_SORT_FIELDS = new Set<ApplicationSortField>([
  "appliedAt",
  "jobTitle",
  "companyName",
  "platform",
  "status",
  "lastStatusChangeAt",
]);

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return fail("Not authenticated — open /login", 401);
    const { searchParams } = new URL(request.url);
    const rawTake = Number(searchParams.get("take") ?? 50);
    const rawSkip = Number(searchParams.get("skip") ?? 0);
    const rawSortBy = searchParams.get("sortBy") as ApplicationSortField | null;
    const rawSortDir = searchParams.get("sortDir");

    const filters: ListFilters = {
      platform: searchParams.get("platform") ?? undefined,
      status: (searchParams.get("status") as ListFilters["status"]) ?? undefined,
      company: searchParams.get("company") ?? undefined,
      from: searchParams.get("from") ?? undefined,
      to: searchParams.get("to") ?? undefined,
      q: searchParams.get("q") ?? undefined,
      take: Number.isFinite(rawTake) ? Math.min(Math.max(Math.trunc(rawTake), 1), 200) : 50,
      skip: Number.isFinite(rawSkip) ? Math.max(Math.trunc(rawSkip), 0) : 0,
      sortBy: rawSortBy && VALID_SORT_FIELDS.has(rawSortBy) ? rawSortBy : undefined,
      sortDir: (rawSortDir === "asc" || rawSortDir === "desc" ? rawSortDir : undefined) as
        | SortDirection
        | undefined,
    };
    const result = await listApplications(user.id, filters);
    return ok(result);
  } catch (err) {
    return handleError(err);
  }
}

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return fail("Not authenticated — open /login", 401);
    const body = await request.json();
    const input = createApplicationSchema.parse(body);
    const { application, duplicate } = await createApplication(user.id, input);
    if (duplicate) {
      return ok({ application, duplicate: true }, { status: 409 });
    }
    return ok({ application, duplicate: false }, { status: 201 });
  } catch (err) {
    return handleError(err);
  }
}
