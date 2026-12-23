import { NextRequest } from "next/server";
import { ok, created, fail } from "@/server/api/response";
import { getPagination, paginateMeta } from "@/server/api/pagination";
import { requirePermission } from "@/server/auth/session";
import { teamRecordScope } from "@/server/auth/team-scope";
import { writeAuditLog } from "@/server/services/audit.service";
import {
  createDeal,
  createDealSchema,
  dealFiltersSchema,
  listDeals,
} from "@/server/services/deals.service";
import { ensureBoardDeals } from "@/server/services/sync.service";
import { getClientIp } from "@/server/api/rate-limit";
import { searchParamsObject } from "@/lib/validators/common";

export async function GET(request: NextRequest) {
  try {
    const session = await requirePermission("deals:read");
    const { searchParams } = request.nextUrl;
    const paged = getPagination(searchParams);
    // The Kanban board needs every deal of the pipeline, not one page.
    const pagination =
      searchParams.get("view") === "board"
        ? { ...paged, page: 1, pageSize: 2000 }
        : paged;
    const filters = dealFiltersSchema.parse(searchParamsObject(searchParams));
    const scope = await teamRecordScope(session);
    // Opening the board places every lead / customer that has never had a deal
    // into the matching column, so the board matches Leads and Customers.
    if (searchParams.get("view") === "board") {
      await ensureBoardDeals(session.user.id, scope, filters.pipelineId);
    }
    const { items, total } = await listDeals(pagination, filters, scope);
    return ok(items, paginateMeta(total, pagination.page, pagination.pageSize));
  } catch (error) {
    return fail(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await requirePermission("deals:write");
    const body = createDealSchema.parse(await request.json());
    const deal = await createDeal(body, session.user.id);

    await writeAuditLog({
      action: "DEAL_CREATE",
      entityType: "Deal",
      entityId: deal.id,
      userId: session.user.id,
      ipAddress: getClientIp(request),
      userAgent: request.headers.get("user-agent"),
      metadata: { title: deal.title, stageId: deal.stageId },
    });

    return created(deal);
  } catch (error) {
    return fail(error);
  }
}
