import { NextRequest } from "next/server";
import { ok, fail } from "@/server/api/response";
import { requireSession } from "@/server/auth/session";
import { teamRecordScope } from "@/server/auth/team-scope";
import { syncExistingRecords } from "@/server/services/sync.service";
import { writeAuditLog } from "@/server/services/audit.service";
import { getClientIp } from "@/server/api/rate-limit";

/** Backfill deals + last-contact for existing leads / customers in the caller's scope. */
export async function POST(request: NextRequest) {
  try {
    const session = await requireSession();
    const pipelineId = request.nextUrl.searchParams.get("pipelineId") ?? undefined;
    const result = await syncExistingRecords(
      session.user.id,
      await teamRecordScope(session),
      pipelineId,
    );
    await writeAuditLog({
      action: "DATA_SYNC",
      entityType: "Deal",
      entityId: "bulk",
      userId: session.user.id,
      ipAddress: getClientIp(request),
      userAgent: request.headers.get("user-agent"),
      metadata: result,
    });
    return ok(result);
  } catch (error) {
    return fail(error);
  }
}
