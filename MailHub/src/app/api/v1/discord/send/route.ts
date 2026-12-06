import { NextResponse } from "next/server";
import { authenticateApiRequest, buildRateLimitHeaders, recordActivityLog } from "@/lib/api-auth";
import { dispatchApiDiscord } from "@/lib/discord/service";
import { handleCorsPreflight, withCors } from "@/lib/cors";

export const OPTIONS = handleCorsPreflight;

export async function POST(req: Request) {
  const start = Date.now();
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null;

  const auth = await authenticateApiRequest(req, "discord:send");
  if (!auth.ok || !auth.context) {
    await recordActivityLog({
      endpoint: "/api/v1/discord/send",
      method: "POST",
      statusCode: auth.status || 401,
      durationMs: Date.now() - start,
      ipAddress: ip,
      errorMessage: auth.error,
    });
    return withCors(
        NextResponse.json(
          { success: false, error: auth.error },
          { status: auth.status || 401, headers: buildRateLimitHeaders(auth.rateLimit) }
        )
      );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid JSON request body." },
      { status: 400, headers: buildRateLimitHeaders(auth.rateLimit) }
    );
  }

  const res = await dispatchApiDiscord(req, auth.context, body);
  await recordActivityLog({
    applicationId: auth.context.application.id,
    apiKeyId: auth.context.apiKey.id,
    endpoint: "/api/v1/discord/send",
    method: "POST",
    statusCode: res.status,
    durationMs: Date.now() - start,
    ipAddress: ip,
    errorMessage: res.errorMessage,
  });

  return withCors(
    NextResponse.json(res.body, {
      status: res.status,
      headers: buildRateLimitHeaders(auth.rateLimit),
    })
  );
}
