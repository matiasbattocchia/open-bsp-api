import { NextResponse } from "next/server";
import { authenticateApiRequest, buildRateLimitHeaders, recordActivityLog } from "@/lib/api-auth";
import { dispatchApiEmail } from "@/lib/email-service";
import { handleCorsPreflight, withCors } from "@/lib/cors";

export const OPTIONS = handleCorsPreflight;

export async function POST(req: Request) {
  const start = Date.now();
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null;

  const auth = await authenticateApiRequest(req, "mail:send");
  if (!auth.ok || !auth.context) {
    await recordActivityLog({
      endpoint: "/api/v1/emails/template",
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

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid JSON request body." },
      { status: 400 }
    );
  }

  if (!body.templateId && !body.templateSlug) {
    return NextResponse.json(
      { success: false, error: "Either templateId or templateSlug is required." },
      { status: 400 }
    );
  }

  const res = await dispatchApiEmail(req, auth.context, body);
  await recordActivityLog({
    applicationId: auth.context.application.id,
    apiKeyId: auth.context.apiKey.id,
    endpoint: "/api/v1/emails/template",
    method: "POST",
    statusCode: res.status,
    durationMs: Date.now() - start,
    ipAddress: ip,
    errorMessage: res.errorMessage,
    emailLogId: res.emailLogId,
  });

  return withCors(
    NextResponse.json(res.body, {
      status: res.status,
      headers: buildRateLimitHeaders(auth.rateLimit),
    })
  );
}
