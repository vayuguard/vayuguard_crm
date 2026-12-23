import { CommunicationType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/server/db/client";
import type { PaginationInput } from "@/server/api/pagination";
import {
  applyMineScope,
  assertMine,
  type TeamRecordScope,
} from "@/server/auth/team-scope";
import {
  cuidSchema,
  emptyToNull,
  optionalCuid,
  optionalDate,
} from "@/lib/validators/common";
import { notFound } from "@/server/api/errors";
import {
  recordLastContact,
  setFollowUp,
  TALK_ACTIVITY_TYPES,
} from "@/server/services/sync.service";

const COMMUNICATION_OWNER_KEYS = ["authorId"] as const;

export const createCommunicationSchema = z.object({
  type: z.nativeEnum(CommunicationType),
  subject: emptyToNull,
  body: emptyToNull,
  direction: z.enum(["inbound", "outbound"]).optional().default("outbound"),
  leadId: optionalCuid,
  customerId: optionalCuid,
  attachments: z.array(z.string().url()).optional().default([]),
  metadata: z.record(z.unknown()).optional().nullable(),
  /** Optional next touch-point; creates / moves the record's follow-up task. */
  followUpAt: optionalDate,
  followUpNote: emptyToNull,
  followUpBy: z.enum(["US", "THEM"]).optional().nullable(),
});

export const followUpSchema = z
  .object({
    leadId: optionalCuid,
    customerId: optionalCuid,
    at: optionalDate,
    note: emptyToNull,
    by: z.enum(["US", "THEM"]).optional().nullable(),
  })
  .refine((v) => v.leadId || v.customerId, {
    message: "leadId or customerId is required",
  });

export const contactHistoryQuerySchema = z
  .object({
    leadId: cuidSchema.optional(),
    customerId: cuidSchema.optional(),
  })
  .refine((v) => v.leadId || v.customerId, {
    message: "leadId or customerId is required",
  });

export const communicationFiltersSchema = z.object({
  type: z.nativeEnum(CommunicationType).optional(),
  leadId: cuidSchema.optional(),
  customerId: cuidSchema.optional(),
  direction: z.enum(["inbound", "outbound"]).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

export type CreateCommunicationInput = z.infer<typeof createCommunicationSchema>;
export type CommunicationFilters = z.infer<typeof communicationFiltersSchema>;

const communicationInclude = {
  author: { select: { id: true, name: true, email: true, image: true } },
  lead: { select: { id: true, name: true, leadNumber: true } },
  customer: { select: { id: true, name: true, customerNumber: true } },
} satisfies Prisma.CommunicationInclude;

function buildWhere(
  filters: CommunicationFilters,
  q?: string,
  scope?: TeamRecordScope,
): Prisma.CommunicationWhereInput {
  const where: Prisma.CommunicationWhereInput = {};
  if (filters.type) where.type = filters.type;
  if (filters.leadId) where.leadId = filters.leadId;
  if (filters.customerId) where.customerId = filters.customerId;
  if (filters.direction) where.direction = filters.direction;
  if (filters.from || filters.to) {
    where.createdAt = {};
    if (filters.from) where.createdAt.gte = filters.from;
    if (filters.to) where.createdAt.lte = filters.to;
  }
  if (q?.trim()) {
    const term = q.trim();
    where.AND = [
      ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
      {
        OR: [
          { subject: { contains: term, mode: "insensitive" } },
          { body: { contains: term, mode: "insensitive" } },
        ],
      },
    ];
  }
  return applyMineScope(where, scope, [...COMMUNICATION_OWNER_KEYS]);
}

export async function listCommunications(
  pagination: PaginationInput,
  filters: CommunicationFilters = {},
  scope?: TeamRecordScope,
) {
  const where = buildWhere(filters, pagination.q, scope);
  const [total, items] = await Promise.all([
    prisma.communication.count({ where }),
    prisma.communication.findMany({
      where,
      include: communicationInclude,
      orderBy: { createdAt: pagination.order === "asc" ? "asc" : "desc" },
      skip: (pagination.page - 1) * pagination.pageSize,
      take: pagination.pageSize,
    }),
  ]);
  return { items, total };
}

export async function createCommunication(
  input: CreateCommunicationInput,
  userId: string,
) {
  const meta = (input.metadata ?? {}) as { talkedAt?: string; discussed?: string };
  const communication = await prisma.$transaction(async (tx) => {
    const created = await tx.communication.create({
      data: {
        type: input.type,
        subject: input.subject,
        body: input.body,
        direction: input.direction ?? "outbound",
        leadId: input.leadId,
        customerId: input.customerId,
        authorId: userId,
        attachments: input.attachments ?? [],
        metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
      },
      include: communicationInclude,
    });

    const target = { leadId: input.leadId, customerId: input.customerId };
    if (input.leadId || input.customerId) {
      const talkedAt = meta.talkedAt ? new Date(meta.talkedAt) : created.createdAt;
      await recordLastContact(tx, target, {
        at: Number.isNaN(talkedAt.getTime()) ? created.createdAt : talkedAt,
        type: input.type,
        summary: meta.discussed || input.subject || input.body,
      });
      if (input.followUpAt) {
        await setFollowUp(
          tx,
          target.leadId ? { leadId: target.leadId } : { customerId: target.customerId },
          { at: input.followUpAt, note: input.followUpNote, by: input.followUpBy },
          userId,
        );
      }
    }
    return created;
  });

  const { processMentions } = await import("@/server/services/mentions.service");
  const mentionSource = [input.subject, input.body].filter(Boolean).join("\n");
  await processMentions({
    text: mentionSource,
    authorId: userId,
    entityType: "Communication",
    entityId: communication.id,
    link: input.leadId
      ? `/leads/${input.leadId}`
      : input.customerId
        ? `/customers/${input.customerId}`
        : "/communications",
  });

  return communication;
}

async function assertRecordAccess(
  target: { leadId?: string | null; customerId?: string | null },
  scope?: TeamRecordScope,
) {
  const keys = ["assignedToId", "createdById"] as const;
  if (target.leadId) {
    const lead = await prisma.lead.findFirst({
      where: { id: target.leadId, deletedAt: null },
      select: { assignedToId: true, createdById: true },
    });
    if (!lead) throw notFound("Lead not found");
    assertMine(lead, scope, [...keys], "You can only access your own leads");
  }
  if (target.customerId) {
    const customer = await prisma.customer.findFirst({
      where: { id: target.customerId, deletedAt: null },
      select: { assignedToId: true, createdById: true },
    });
    if (!customer) throw notFound("Customer not found");
    assertMine(customer, scope, [...keys], "You can only access your own customers");
  }
}

export type FollowUpRequest = z.infer<typeof followUpSchema>;

export async function updateFollowUp(
  input: FollowUpRequest,
  userId: string,
  scope?: TeamRecordScope,
) {
  await assertRecordAccess(input, scope);
  const target = input.leadId ? { leadId: input.leadId } : { customerId: input.customerId };
  await prisma.$transaction((tx) =>
    setFollowUp(tx, target, { at: input.at ?? null, note: input.note, by: input.by }, userId),
  );
  return getContactHistory(target, scope);
}

export type ContactHistoryItem = {
  id: string;
  source: "communication" | "activity";
  type: string;
  direction: string | null;
  at: Date;
  title: string | null;
  discussed: string | null;
  currentTopic: string | null;
  nextToDiscuss: string | null;
  author: { id: string; name: string | null; email: string } | null;
};

/** Merged conversation history for a lead / customer, newest first. */
export async function getContactHistory(
  target: { leadId?: string | null; customerId?: string | null },
  scope?: TeamRecordScope,
) {
  await assertRecordAccess(target, scope);

  const record = target.leadId
    ? await prisma.lead.findFirst({
        where: { id: target.leadId },
        select: {
          id: true,
          name: true,
          customerId: true,
          lastContactAt: true,
          lastContactType: true,
          lastContactSummary: true,
          nextFollowUpAt: true,
          nextFollowUpNote: true,
          nextFollowUpBy: true,
        },
      })
    : await prisma.customer.findFirst({
        where: { id: target.customerId! },
        select: {
          id: true,
          name: true,
          lastContactAt: true,
          lastContactType: true,
          lastContactSummary: true,
          nextFollowUpAt: true,
          nextFollowUpNote: true,
          nextFollowUpBy: true,
          leads: { where: { deletedAt: null }, select: { id: true } },
        },
      });
  if (!record) throw notFound("Record not found");

  const leadIds = target.leadId
    ? [target.leadId]
    : "leads" in record
      ? record.leads.map((l) => l.id)
      : [];
  const customerId =
    target.customerId ?? ("customerId" in record ? record.customerId : null);

  const author = { select: { id: true, name: true, email: true } };
  const [comms, activities, ticketReplies] = await Promise.all([
    prisma.communication.findMany({
      where: {
        OR: [
          ...(leadIds.length ? [{ leadId: { in: leadIds } }] : []),
          ...(customerId ? [{ customerId }] : []),
        ],
      },
      include: { author },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    leadIds.length
      ? prisma.leadActivity.findMany({
          where: {
            leadId: { in: leadIds },
            type: { in: [...TALK_ACTIVITY_TYPES] },
          },
          include: { user: author },
          orderBy: { createdAt: "desc" },
          take: 200,
        })
      : Promise.resolve([]),
    customerId
      ? prisma.ticketMessage.findMany({
          where: {
            isInternal: false,
            ticket: { customerId, deletedAt: null },
          },
          include: {
            author,
            ticket: { select: { ticketNumber: true, subject: true } },
          },
          orderBy: { createdAt: "desc" },
          take: 100,
        })
      : Promise.resolve([]),
  ]);

  const items: ContactHistoryItem[] = [
    ...comms.map((c) => {
      const m = (c.metadata ?? {}) as Record<string, string | undefined>;
      const talked = m.talkedAt ? new Date(m.talkedAt) : null;
      return {
        id: c.id,
        source: "communication" as const,
        type: c.type,
        direction: c.direction,
        at: talked && !Number.isNaN(talked.getTime()) ? talked : c.createdAt,
        title: c.subject,
        discussed: m.discussed || c.body || null,
        currentTopic: m.currentTopic || null,
        nextToDiscuss: m.nextToDiscuss || null,
        author: c.author,
      };
    }),
    ...activities.map((a) => {
      const m = (a.metadata ?? {}) as Record<string, string | undefined>;
      return {
        id: a.id,
        source: "activity" as const,
        type: a.type,
        direction: null,
        at: a.createdAt,
        title: a.title,
        discussed: a.description,
        currentTopic: null,
        nextToDiscuss: m.nextAction || null,
        author: a.user,
      };
    }),
    ...ticketReplies.map((t) => ({
      id: t.id,
      source: "communication" as const,
      type: "TICKET",
      direction: null,
      at: t.createdAt,
      title: `${t.ticket.ticketNumber} · ${t.ticket.subject}`,
      discussed: `${t.ticket.ticketNumber} · ${t.body}`,
      currentTopic: null,
      nextToDiscuss: null,
      author: t.author,
    })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());

  return {
    record: {
      id: record.id,
      name: record.name,
      lastContactAt: record.lastContactAt,
      lastContactType: record.lastContactType,
      lastContactSummary: record.lastContactSummary,
      nextFollowUpAt: record.nextFollowUpAt,
      nextFollowUpNote: record.nextFollowUpNote,
      nextFollowUpBy: record.nextFollowUpBy,
    },
    items,
  };
}
