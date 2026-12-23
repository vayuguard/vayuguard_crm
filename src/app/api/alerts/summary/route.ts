import { ok, fail } from "@/server/api/response";
import { requireSession } from "@/server/auth/session";
import { getAlertSummary } from "@/server/jobs/alerts";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await requireSession();
    return ok(await getAlertSummary(session.user.id));
  } catch (error) {
    return fail(error);
  }
}
