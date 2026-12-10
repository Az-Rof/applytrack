import { getCurrentUser } from "@/lib/auth";
import { buildTemplate } from "@/lib/portability/excel";

export const runtime = "nodejs";

export async function GET() {
  if (!(await getCurrentUser())) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const bytes = await buildTemplate();
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": 'attachment; filename="applytrack-import-template.xlsx"',
      "Cache-Control": "private, no-store",
    },
  });
}
