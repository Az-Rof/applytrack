import { NextResponse } from "next/server";
import { getUserForRequest, publicUser } from "@/lib/auth";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-ApplyTrack-Session",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

/** GET /api/auth/me — the currently logged-in user (cookie or X-ApplyTrack-Session), or 401. */
export async function GET(request: Request) {
  const user = await getUserForRequest(request);
  if (!user) {
    return NextResponse.json(
      { error: "Not logged in." },
      { status: 401, headers: CORS_HEADERS },
    );
  }
  return NextResponse.json(
    { user: publicUser(user) },
    { status: 200, headers: CORS_HEADERS },
  );
}
