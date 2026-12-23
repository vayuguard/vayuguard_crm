import { NotificationType, type Prisma, TicketStatus } from "@prisma/client";
import { recordLastContact } from "@/server/services/sync.service";
import {
  createNotification,
  notifyAssignment,
} from "@/server/services/notifications.service";
import { prisma } from "@/server/db/client";
import { notFound } from "@/server/api/errors";
import type { PaginationInput } from "@/server/api/pagination";
import {
  applyMineScope,
  assertMine,
  canFilterByUser,
  type TeamRecordScope,
} from "@/server/auth/team-scope";
import type {
  CreateTicketInput,
  CreateTicketMessageInput,
  TicketFilters,
  UpdateTicketInput,
} from "@/lib/validators/ticket";

const TICKET_OWNER_KEYS = ["assignedToId", "createdById"] as const;

const ticketInclude = {
  customer: { select: { id: true, name: true, customerNumber: true } },
  assignedTo: { select: { id: true, name: true, email: true, image: true } },
  _count: { select: { messages: true, attachments: true } },
} satisfies Prisma.SupportTicketInclude;

async function nextTicketNumber() {
  const year = new Date().getFullYear();
  const prefix = `TK-${year}-`;
  const latest = await prisma.supportTicket.findFirst({
    where: { ticketNumber: { startsWith: prefix } },
    orderBy: { ticketNumber: "desc" },
    select: { ticketNumber: true },
  });
  const current = latest
    ? Number(latest.ticketNumber.slice(prefix.length))
    : 0;
  return `${prefix}${String(current + 1).padStart(4, "0")}`;
}

function buildWhere(
  filters: TicketFilters,
  q?: string,
  scope?: TeamRecordScope,
): Prisma.SupportTicketWhereInput {
  const where: Prisma.SupportTicketWhereInput = { deletedAt: null };
  if (filters.status) where.status = filters.status;
  if (filters.priority) where.priority = filters.priority;
  if (filters.department) {
    where.department = { contains: filters.department, mode: "insensitive" };
  }
  if (filters.customerId) where.customerId = filters.customerId;
  if (canFilterByUser(scope, filters.assignedToId)) {
    where.assignedToId = filters.assignedToId;
  }
  if (filters.from || filters.to) {
    where.createdAt = {};
    if (filters.from) where.createdAt.gte = filters.from;
    if (filters.to) where.createdAt.lte = filters.to;
  }
  if (q?.trim()) {
    const term = q.trim();
    where.AND = [
      {
        OR: [
          { ticketNumber: { contains: term, mode: "insensitive" } },
          { subject: { contains: term, mode: "insensitive" } },
          { description: { contains: term, mode: "insensitive" } },
        ],
      },
    ];
  }
  return applyMineScope(where, scope, [...TICKET_OWNER_KEYS]);
}

export async function listTickets(
  pagination: PaginationInput,
  filters: TicketFilters = {},
  scope?: TeamRecordScope,
) {
  const where = buildWhere(filters, pagination.q, scope);
  const [total, items] = await Promise.all([
    prisma.supportTicket.count({ where }),
    prisma.supportTicket.findMany({
      where,
      include: ticketInclude,
      orderBy: { createdAt: pagination.order === "asc" ? "asc" : "desc" },
      skip: (pagination.page - 1) * pagination.pageSize,
      take: pagination.pageSize,
    }),
  ]);
  return { items, total };
}

export async function getTicketById(id: string, scope?: TeamRecordScope) {
  const ticket = await prisma.supportTicket.findFirst({
    where: { id, deletedAt: null },
    include: {
      ...ticketInclude,
      messages: {
        orderBy: { createdAt: "asc" },
        include: {
          author: { select: { id: true, name: true, email: true, image: true } },
        },
      },
      attachments: { where: { deletedAt: null }, orderBy: { createdAt: "desc" } },
    },
  });
  if (!ticket) throw notFound("Ticket not found");
  assertMine(
    ticket,
    scope,
    [...TICKET_OWNER_KEYS],
    "You can only access your own tickets",
  );
  return ticket;
}

function ticketLink(id: string) {
  return `/support?id=${id}`;
}

/** Notify everyone on the ticket except the person who acted. */
async function notifyTicketPeople(
  ticket: { id: string; ticketNumber: string; assignedToId: string | null; createdById: string | null },
  actorId: string,
  title: string,
  body?: string | null,
) {
  const recipients = new Set(
    [ticket.assignedToId, ticket.createdById].filter(
      (id): id is string => !!id && id !== actorId,
    ),
  );
  for (const userId of recipients) {
    await createNotification({
      userId,
      type: NotificationType.SYSTEM,
      title,
      body: body?.slice(0, 200) ?? null,
      link: ticketLink(ticket.id),
      metadata: { ticketId: ticket.id },
    }).catch(() => undefined);
  }
}

export async function createTicket(input: CreateTicketInput, userId: string) {
  const ticketNumber = await nextTicketNumber();
  const ticket = await prisma.supportTicket.create({
    data: {
      ticketNumber,
      subject: input.subject,
      description: input.description,
      priority: input.priority,
      department: input.department,
      status: input.status ?? TicketStatus.OPEN,
      slaDueAt: input.slaDueAt,
      customerId: input.customerId,
      assignedToId: input.assignedToId,
      internalNotes: input.internalNotes,
      createdById: userId,
      updatedById: userId,
    },
    include: ticketInclude,
  });
  void notifyAssignment({
    assigneeId: ticket.assignedToId,
    actorId: userId,
    entity: "ticket",
    name: `${ticket.ticketNumber} · ${ticket.subject}`,
    link: ticketLink(ticket.id),
    extra: ticket.customer?.name ?? null,
  });
  return ticket;
}

export async function updateTicket(
  id: string,
  input: UpdateTicketInput,
  userId: string,
  scope?: TeamRecordScope,
) {
  const existing = await prisma.supportTicket.findFirst({
    where: { id, deletedAt: null },
  });
  if (!existing) throw notFound("Ticket not found");
  assertMine(
    existing,
    scope,
    [...TICKET_OWNER_KEYS],
    "You can only access your own tickets",
  );

  const resolved =
    input.status === TicketStatus.RESOLVED ||
    input.status === TicketStatus.CLOSED;

  const slaChanged =
    input.slaDueAt !== undefined &&
    (input.slaDueAt?.getTime() ?? null) !== (existing.slaDueAt?.getTime() ?? null);

  const ticket = await prisma.supportTicket.update({
    where: { id },
    data: {
      ...input,
      ...(slaChanged ? { slaAlertedAt: null } : {}),
      resolvedAt: resolved
        ? existing.resolvedAt ?? new Date()
        : input.status
          ? null
          : undefined,
      updatedById: userId,
    },
    include: ticketInclude,
  });

  void notifyAssignment({
    assigneeId: ticket.assignedToId,
    previousAssigneeId: existing.assignedToId,
    actorId: userId,
    entity: "ticket",
    name: `${ticket.ticketNumber} · ${ticket.subject}`,
    link: ticketLink(ticket.id),
    extra: ticket.customer?.name ?? null,
  });
  if (input.status && input.status !== existing.status) {
    void notifyTicketPeople(
      { ...ticket, createdById: existing.createdById },
      userId,
      `Ticket ${ticket.ticketNumber} is now ${input.status.replace(/_/g, " ").toLowerCase()}`,
      ticket.subject,
    );
  }
  return ticket;
}

export async function deleteTicket(
  id: string,
  userId: string,
  scope?: TeamRecordScope,
) {
  const existing = await prisma.supportTicket.findFirst({
    where: { id, deletedAt: null },
  });
  if (!existing) throw notFound("Ticket not found");
  assertMine(
    existing,
    scope,
    [...TICKET_OWNER_KEYS],
    "You can only access your own tickets",
  );

  return prisma.supportTicket.update({
    where: { id },
    data: { deletedAt: new Date(), updatedById: userId },
  });
}

export async function listTicketMessages(
  ticketId: string,
  pagination: PaginationInput,
  scope?: TeamRecordScope,
) {
  const ticket = await prisma.supportTicket.findFirst({
    where: { id: ticketId, deletedAt: null },
    select: { id: true, assignedToId: true, createdById: true },
  });
  if (!ticket) throw notFound("Ticket not found");
  assertMine(
    ticket,
    scope,
    [...TICKET_OWNER_KEYS],
    "You can only access your own tickets",
  );

  const where = { ticketId };
  const [total, items] = await Promise.all([
    prisma.ticketMessage.count({ where }),
    prisma.ticketMessage.findMany({
      where,
      include: {
        author: { select: { id: true, name: true, email: true, image: true } },
      },
      orderBy: { createdAt: pagination.order === "asc" ? "asc" : "desc" },
      skip: (pagination.page - 1) * pagination.pageSize,
      take: pagination.pageSize,
    }),
  ]);
  return { items, total };
}

export async function createTicketMessage(
  ticketId: string,
  input: CreateTicketMessageInput,
  userId: string,
  scope?: TeamRecordScope,
) {
  const ticket = await prisma.supportTicket.findFirst({
    where: { id: ticketId, deletedAt: null },
  });
  if (!ticket) throw notFound("Ticket not found");
  assertMine(
    ticket,
    scope,
    [...TICKET_OWNER_KEYS],
    "You can only access your own tickets",
  );

  const message = await prisma.$transaction(async (tx) => {
    const created = await tx.ticketMessage.create({
      data: {
        ticketId,
        body: input.body,
        isInternal: input.isInternal ?? false,
        authorId: userId,
      },
      include: {
        author: { select: { id: true, name: true, email: true, image: true } },
      },
    });

    if (ticket.status === TicketStatus.OPEN) {
      await tx.supportTicket.update({
        where: { id: ticketId },
        data: { status: TicketStatus.IN_PROGRESS, updatedById: userId },
      });
    } else {
      await tx.supportTicket.update({
        where: { id: ticketId },
        data: { updatedById: userId },
      });
    }

    // A customer-visible reply is a conversation with the customer.
    if (!created.isInternal && ticket.customerId) {
      await recordLastContact(
        tx,
        { customerId: ticket.customerId },
        {
          at: created.createdAt,
          type: "TICKET",
          summary: `${ticket.ticketNumber}: ${input.body}`,
        },
      );
    }

    return created;
  });

  void notifyTicketPeople(
    ticket,
    userId,
    `New ${message.isInternal ? "internal note" : "reply"} on ${ticket.ticketNumber}`,
    input.body,
  );

  return message;
}
