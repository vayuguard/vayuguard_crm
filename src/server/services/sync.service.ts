import {
  TaskStatus,
  TaskType,
  type LeadStatus,
  type PipelineStage,
  type Prisma,
} from "@prisma/client";
import { prisma } from "@/server/db/client";
import { mineWhere, type TeamRecordScope } from "@/server/auth/team-scope";

type Tx = Prisma.TransactionClient | typeof prisma;

const STATUS_TO_SLUG: Record<LeadStatus, string> = {
  NEW: "new_lead",
  CONTACTED: "contacted",
  QUALIFIED: "qualified",
  PROPOSAL: "proposal_sent",
  NEGOTIATION: "negotiation",
  WON: "won",
  LOST: "lost",
  HOLD: "hold",
};

const SLUG_TO_STATUS: Record<string, LeadStatus> = Object.fromEntries(
  Object.entries(STATUS_TO_SLUG).map(([status, slug]) => [slug, status]),
) as Record<string, LeadStatus>;

async function getDefaultPipeline(tx: Tx) {
  const pipeline =
    (await tx.pipeline.findFirst({
      where: { deletedAt: null, isDefault: true },
      include: { stages: { orderBy: { position: "asc" } } },
    })) ??
    (await tx.pipeline.findFirst({
      where: { deletedAt: null },
      orderBy: { createdAt: "asc" },
      include: { stages: { orderBy: { position: "asc" } } },
    }));
  if (!pipeline || pipeline.stages.length === 0) return null;
  return pipeline;
}

const STATUS_NAME_HINTS: Record<LeadStatus, string[]> = {
  NEW: ["new", "new lead", "new_lead"],
  CONTACTED: ["contacted", "contact", "contacted lead"],
  QUALIFIED: ["qualified", "interested"],
  PROPOSAL: ["proposal", "proposal sent", "quote sent", "proposal_sent"],
  NEGOTIATION: ["negotiation", "negotiating"],
  WON: ["won"],
  LOST: ["lost"],
  HOLD: ["hold", "on hold"],
};

function stageForStatus(stages: PipelineStage[], status: LeadStatus) {
  const slug = STATUS_TO_SLUG[status];
  const hints = STATUS_NAME_HINTS[status];
  const byName = stages.find((s) => {
    const name = s.name.trim().toLowerCase();
    const stageSlug = s.slug.trim().toLowerCase();
    return hints.includes(name) || hints.includes(stageSlug);
  });
  return (
    stages.find((s) => s.slug === slug) ??
    byName ??
    (status === "WON" ? stages.find((s) => s.isWon) : undefined) ??
    (status === "LOST" ? stages.find((s) => s.isLost) : undefined) ??
    null
  );
}

export function leadStatusForStage(stage: PipelineStage): LeadStatus | null {
  if (SLUG_TO_STATUS[stage.slug]) return SLUG_TO_STATUS[stage.slug]!;
  if (stage.isWon) return "WON";
  if (stage.isLost) return "LOST";
  return null;
}

async function moveDealToStage(
  tx: Tx,
  deal: { id: string; stageId: string; closedAt: Date | null },
  stage: PipelineStage,
  userId: string,
  note: string,
) {
  if (deal.stageId === stage.id) return;
  await tx.dealStageHistory.create({
    data: {
      dealId: deal.id,
      fromStageId: deal.stageId,
      toStageId: stage.id,
      changedById: userId,
      note,
    },
  });
  await tx.deal.update({
    where: { id: deal.id },
    data: {
      stageId: stage.id,
      probability: stage.probability,
      closedAt: stage.isWon || stage.isLost ? (deal.closedAt ?? new Date()) : null,
      updatedById: userId,
    },
  });
}

/** Every lead has a deal on the board, placed in the stage matching its status. */
export async function ensureDealForLead(
  tx: Tx,
  lead: {
    id: string;
    name: string;
    company: string | null;
    status: LeadStatus;
    assignedToId: string | null;
    createdById?: string | null;
    customerId: string | null;
    estimatedDealValue: Prisma.Decimal | number | null;
    expectedClosingDate: Date | null;
  },
  userId: string,
  pipelineId?: string,
) {
  // Any deal row, including a deleted one, means this lead was already placed
  // on the board. Do not recreate a card the team removed on purpose.
  const existing = await tx.deal.findFirst({
    where: { leadId: lead.id },
    select: { id: true },
  });
  if (existing) return null;

  const pipeline = pipelineId
    ? await tx.pipeline.findFirst({
        where: { id: pipelineId, deletedAt: null },
        include: { stages: { orderBy: { position: "asc" } } },
      })
    : await getDefaultPipeline(tx);
  if (!pipeline || pipeline.stages.length === 0) return null;
  const stage = stageForStatus(pipeline.stages, lead.status) ?? pipeline.stages[0]!;

  const deal = await tx.deal.create({
    data: {
      title: lead.company ? `${lead.company} — ${lead.name}` : lead.name,
      pipelineId: pipeline.id,
      stageId: stage.id,
      leadId: lead.id,
      customerId: lead.customerId,
      assignedToId: lead.assignedToId ?? lead.createdById ?? userId,
      expectedRevenue: lead.estimatedDealValue ?? 0,
      probability: stage.probability,
      expectedCloseDate: lead.expectedClosingDate,
      closedAt: stage.isWon || stage.isLost ? new Date() : null,
      createdById: lead.createdById ?? userId,
      updatedById: userId,
    },
  });
  await tx.dealStageHistory.create({
    data: {
      dealId: deal.id,
      toStageId: stage.id,
      changedById: userId,
      note: "Created from lead",
    },
  });
  return deal;
}

/** Customers without any deal get one so they show on the Deals board. */
export async function ensureDealForCustomer(
  tx: Tx,
  customer: {
    id: string;
    name: string;
    assignedToId: string | null;
    createdById?: string | null;
  },
  userId: string,
  pipelineId?: string,
) {
  const existing = await tx.deal.findFirst({
    where: { customerId: customer.id },
    select: { id: true },
  });
  if (existing) return null;

  const pipeline = pipelineId
    ? await tx.pipeline.findFirst({
        where: { id: pipelineId, deletedAt: null },
        include: { stages: { orderBy: { position: "asc" } } },
      })
    : await getDefaultPipeline(tx);
  if (!pipeline || pipeline.stages.length === 0) return null;
  const stage = pipeline.stages.find((s) => !s.isWon && !s.isLost) ?? pipeline.stages[0]!;

  const deal = await tx.deal.create({
    data: {
      title: customer.name,
      pipelineId: pipeline.id,
      stageId: stage.id,
      customerId: customer.id,
      assignedToId: customer.assignedToId ?? customer.createdById ?? userId,
      expectedRevenue: 0,
      probability: stage.probability,
      createdById: customer.createdById ?? userId,
      updatedById: userId,
    },
  });
  await tx.dealStageHistory.create({
    data: {
      dealId: deal.id,
      toStageId: stage.id,
      changedById: userId,
      note: "Created from customer",
    },
  });
  return deal;
}

/** Lead status changed → move its deals to the matching stage. */
export async function syncLeadDeals(
  tx: Tx,
  leadId: string,
  status: LeadStatus,
  userId: string,
) {
  const deals = await tx.deal.findMany({
    where: { leadId, deletedAt: null },
    include: { pipeline: { include: { stages: true } } },
  });
  for (const deal of deals) {
    const stage = stageForStatus(deal.pipeline.stages, status);
    if (stage) {
      await moveDealToStage(tx, deal, stage, userId, "Synced from lead stage");
    }
  }
}

/** Deal moved on the board → keep the lead's stage in step. */
export async function syncLeadFromDeal(
  tx: Tx,
  deal: { leadId: string | null },
  stage: PipelineStage,
  userId: string,
) {
  if (!deal.leadId) return;
  const status = leadStatusForStage(stage);
  if (!status) return;
  const lead = await tx.lead.findFirst({
    where: { id: deal.leadId, deletedAt: null },
    select: { id: true, status: true },
  });
  if (!lead || lead.status === status) return;
  await tx.lead.update({
    where: { id: lead.id },
    data: { status, updatedById: userId },
  });
  await tx.leadActivity.create({
    data: {
      leadId: lead.id,
      type: "updated",
      title: "Stage synced from Deals board",
      description: `status → ${status}`,
      userId,
    },
  });
}

/**
 * Move the customer's most recent open deal forward (never backward) to the
 * stage with `slug`. Used when quotes / invoices are raised.
 */
export async function advanceCustomerDeal(
  tx: Tx,
  customerId: string,
  slug: "proposal_sent" | "won",
  userId: string,
  note: string,
) {
  const deal = await tx.deal.findFirst({
    where: { customerId, deletedAt: null, closedAt: null },
    orderBy: { updatedAt: "desc" },
    include: { stage: true, pipeline: { include: { stages: true } } },
  });
  if (!deal) return null;
  const target =
    deal.pipeline.stages.find((s) => s.slug === slug) ??
    (slug === "won" ? deal.pipeline.stages.find((s) => s.isWon) : undefined);
  if (!target || target.position <= deal.stage.position) return deal.id;
  await moveDealToStage(tx, deal, target, userId, note);
  await syncLeadFromDeal(tx, deal, target, userId);
  return deal.id;
}

export type ContactTarget = { leadId?: string | null; customerId?: string | null };

/** Stamp the latest conversation on the lead / customer (only if newer). */
export async function recordLastContact(
  tx: Tx,
  target: ContactTarget,
  contact: { at: Date; type: string; summary?: string | null },
) {
  const data = {
    lastContactAt: contact.at,
    lastContactType: contact.type,
    lastContactSummary: contact.summary?.slice(0, 500) || null,
  };
  const newer = {
    OR: [{ lastContactAt: null }, { lastContactAt: { lte: contact.at } }],
  };
  if (target.leadId) {
    await tx.lead.updateMany({ where: { id: target.leadId, ...newer }, data });
  }
  if (target.customerId) {
    await tx.customer.updateMany({ where: { id: target.customerId, ...newer }, data });
  }
}

export type FollowUpInput = {
  at: Date | null;
  note?: string | null;
  by?: "US" | "THEM" | null;
};

/**
 * Set (or clear) the next follow-up on a lead / customer and keep exactly one
 * open FOLLOW_UP task in sync, so it shows in Tasks, Calendar, My Work and alerts.
 */
export async function setFollowUp(
  tx: Tx,
  target: ContactTarget,
  input: FollowUpInput,
  userId: string,
) {
  const leadId = target.leadId ?? null;
  const customerId = target.customerId ?? null;
  if (!leadId && !customerId) return null;

  const record = leadId
    ? await tx.lead.findFirst({
        where: { id: leadId },
        select: { name: true, assignedToId: true, customerId: true },
      })
    : await tx.customer.findFirst({
        where: { id: customerId! },
        select: { name: true, assignedToId: true },
      });
  if (!record) return null;
  const linkedCustomerId =
    "customerId" in record ? (record.customerId as string | null) : null;

  const fields = {
    nextFollowUpAt: input.at,
    nextFollowUpNote: input.at ? (input.note?.trim() || null) : null,
    nextFollowUpBy: input.at ? (input.by ?? "US") : null,
  };
  if (leadId) {
    await tx.lead.update({ where: { id: leadId }, data: fields });
    if (linkedCustomerId) {
      await tx.customer.updateMany({ where: { id: linkedCustomerId }, data: fields });
    }
  } else {
    await tx.customer.update({ where: { id: customerId! }, data: fields });
  }

  const openTask = await tx.task.findFirst({
    where: {
      deletedAt: null,
      type: TaskType.FOLLOW_UP,
      status: { in: [TaskStatus.TODO, TaskStatus.IN_PROGRESS] },
      ...(leadId ? { leadId } : { customerId }),
    },
    orderBy: { createdAt: "desc" },
  });

  if (!input.at) {
    if (openTask) {
      await tx.task.update({
        where: { id: openTask.id },
        data: { status: TaskStatus.CANCELLED, updatedById: userId },
      });
    }
    return null;
  }

  const waitingOnThem = fields.nextFollowUpBy === "THEM";
  const title = `${waitingOnThem ? "Expect contact from" : "Follow up with"} ${record.name}`;
  const description = fields.nextFollowUpNote;

  if (openTask) {
    return tx.task.update({
      where: { id: openTask.id },
      data: {
        title,
        description,
        dueAt: input.at,
        dueAlertedAt: null,
        overdueAlertedAt: null,
        updatedById: userId,
      },
    });
  }

  const assignedToId = record.assignedToId ?? userId;
  const task = await tx.task.create({
    data: {
      title,
      description,
      type: TaskType.FOLLOW_UP,
      priority: "HIGH",
      dueAt: input.at,
      assignedToId,
      leadId,
      customerId: customerId ?? linkedCustomerId,
      createdById: userId,
      updatedById: userId,
    },
  });
  await tx.taskAssignmentEvent.create({
    data: {
      taskId: task.id,
      assignedById: userId,
      assignedToId,
      note: "Follow-up scheduled",
    },
  });
  return task;
}

/** Follow-up task completed → clear the follow-up on its lead / customer. */
export async function clearFollowUpForTask(
  tx: Tx,
  task: { type: TaskType; leadId: string | null; customerId: string | null },
) {
  if (task.type !== TaskType.FOLLOW_UP) return;
  const clear = { nextFollowUpAt: null, nextFollowUpNote: null, nextFollowUpBy: null };
  if (task.leadId) {
    await tx.lead.updateMany({ where: { id: task.leadId }, data: clear });
  }
  if (task.customerId) {
    await tx.customer.updateMany({ where: { id: task.customerId }, data: clear });
  }
}

/** Create board cards for leads and customers that have never had a deal. */
export async function ensureBoardDeals(
  userId: string,
  scope?: TeamRecordScope,
  pipelineId?: string,
) {
  const ownerWhere = mineWhere(scope, ["assignedToId", "createdById"]);

  const leads = await prisma.lead.findMany({
    where: { deletedAt: null, deals: { none: {} }, ...ownerWhere },
    select: {
      id: true,
      name: true,
      company: true,
      status: true,
      assignedToId: true,
      createdById: true,
      customerId: true,
      estimatedDealValue: true,
      expectedClosingDate: true,
    },
    take: 2000,
  });
  let leadDeals = 0;
  for (const lead of leads) {
    if (await ensureDealForLead(prisma, lead, userId, pipelineId)) leadDeals += 1;
  }

  const customers = await prisma.customer.findMany({
    where: { deletedAt: null, deals: { none: {} }, ...ownerWhere },
    select: { id: true, name: true, assignedToId: true, createdById: true },
    take: 2000,
  });
  let customerDeals = 0;
  for (const customer of customers) {
    if (await ensureDealForCustomer(prisma, customer, userId, pipelineId)) customerDeals += 1;
  }

  return { leadDeals, customerDeals };
}

export async function syncExistingRecords(
  userId: string,
  scope?: TeamRecordScope,
  pipelineId?: string,
) {
  const deals = await ensureBoardDeals(userId, scope, pipelineId);

  let contactsStamped = 0;
  const comms = await prisma.communication.findMany({
    where: {
      OR: [
        { lead: { lastContactAt: null } },
        { customer: { lastContactAt: null } },
      ],
    },
    orderBy: { createdAt: "asc" },
    select: {
      leadId: true,
      customerId: true,
      type: true,
      subject: true,
      body: true,
      createdAt: true,
      metadata: true,
    },
    take: 5000,
  });
  for (const c of comms) {
    const meta = (c.metadata ?? {}) as { talkedAt?: string; discussed?: string };
    const at = meta.talkedAt ? new Date(meta.talkedAt) : c.createdAt;
    await recordLastContact(
      prisma,
      { leadId: c.leadId, customerId: c.customerId },
      {
        at: Number.isNaN(at.getTime()) ? c.createdAt : at,
        type: c.type,
        summary: meta.discussed || c.subject || c.body,
      },
    );
    contactsStamped += 1;
  }

  const talks = await prisma.leadActivity.findMany({
    where: {
      type: { in: [...TALK_ACTIVITY_TYPES] },
      lead: { lastContactAt: null },
    },
    orderBy: { createdAt: "asc" },
    select: { leadId: true, type: true, title: true, description: true, createdAt: true },
    take: 5000,
  });
  for (const t of talks) {
    await recordLastContact(
      prisma,
      { leadId: t.leadId },
      { at: t.createdAt, type: t.type, summary: t.description || t.title },
    );
    contactsStamped += 1;
  }

  return { ...deals, contactsStamped };
}

/** LeadActivity types written by the "Log talk" form. */
export const TALK_ACTIVITY_TYPES = ["CALL", "VISIT", "WHATSAPP", "EMAIL", "NOTE", "MEETING"] as const;
