import { NextRequest } from "next/server";
import { ok, fail } from "@/server/api/response";
import { requireSession } from "@/server/auth/session";
import { teamRecordScope } from "@/server/auth/team-scope";
import {
  contactHistoryQuerySchema,
  followUpSchema,
  getContactHistory,
  updateFollowUp,
} from "@/server/services/communications.service";
import { searchParamsObject } from "@/lib/validators/common";

export async function GET(request: NextRequest) {
  try {
    const session = await requireSession();
    const query = contactHistoryQuerySchema.parse(
      searchParamsObject(request.nextUrl.searchParams),
    );
    const data = await getContactHistory(query, await teamRecordScope(session));
    return ok(data);
  } catch (error) {
    return fail(error);
  }
}

/** Set or clear the next follow-up without logging a conversation. */
export async function PATCH(request: NextRequest) {
  try {
    const session = await requireSession();
    const body = followUpSchema.parse(await request.json());
    const data = await updateFollowUp(
      body,
      session.user.id,
      await teamRecordScope(session),
    );
    return ok(data);
  } catch (error) {
    return fail(error);
  }
}
