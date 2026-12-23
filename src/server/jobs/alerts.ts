import { NotificationType, TaskStatus, TaskType, TicketStatus } from "@prisma/client";
import { prisma } from "@/server/db/client";
import {
  createNotification,
  formatAlertDate,
} from "@/server/services/notifications.service";
import { processDueReminders } from "@/server/jobs/reminders";

const DUE_SOON_MINUTES = Number(process.env.ALERT_DUE_SOON_MINUTES ?? 15);
const ESCALATE_AFTER_HOURS = Number(process.env.ALERT_ESCALATE_AFTER_HOURS ?? 24);
/** Ignore very old items so the first run after deploy does not flood inboxes. */
const LOOKBACK_DAYS = 7;

const OPEN = [TaskStatus.TODO, TaskStatus.IN_PROGRESS];

const taskSelect = {
  id: true,
  title: true,
  type: true,
  dueAt: true,
  assignedToId: true,
  lead: { select: { id: true, name: true } },
  customer: { select: { id: true, name: true } },
} as const;

type AlertTask = {
  id: string;
  title: string;
  type: TaskType;
  dueAt: Date | null;
  assignedToId: string | null;
  lead: { id: string; name: string } | null;
  customer: { id: string; name: string } | null;
};

function taskLink(task: AlertTask) {
  if (task.lead) return `/leads/${task.lead.id}`;
  if (task.customer) return `/customers/${task.customer.id}`;
  return `/tasks?id=${task.id}`;
}

function regarding(task: AlertTask) {
  const name = task.lead?.name ?? task.customer?.name;
  return name ? ` · ${name}` : "";
}

async function sendDueSoon(now: Date) {
  const tasks = await prisma.task.findMany({
    where: {
      deletedAt: null,
      status: { in: OPEN },
      assignedToId: { not: null },
      dueAlertedAt: null,
      dueAt: {
        lte: new Date(now.getTime() + DUE_SOON_MINUTES * 60_000),
        gte: new Date(now.getTime() - ESCALATE_AFTER_HOURS * 3_600_000),
      },
    },
    select: taskSelect,
    take: 200,
    orderBy: { dueAt: "asc" },
  });

  let sent = 0;
  for (const task of tasks) {
    // Claim first so parallel workers never double-send.
    const claim = await prisma.task.updateMany({
      where: { id: task.id, dueAlertedAt: null },
      data: { dueAlertedAt: now },
    });
    if (claim.count !== 1 || !task.assignedToId || !task.dueAt) continue;

    const isFollowUp = task.type === TaskType.FOLLOW_UP;
    const late = task.dueAt.getTime() < now.getTime();
    await createNotification({
      userId: task.assignedToId,
      type: isFollowUp ? NotificationType.FOLLOW_UP : NotificationType.TASK_REMINDER,
      title: `${isFollowUp ? "Follow-up" : "Task"} ${late ? "is due now" : "due soon"}: ${task.title}`,
      body: `Due ${formatAlertDate(task.dueAt)}${regarding(task)}`,
      link: taskLink(task),
      metadata: { taskId: task.id, kind: "due_soon" },
    });
    sent += 1;
  }
  return sent;
}

async function sendOverdueEscalations(now: Date) {
  const tasks = await prisma.task.findMany({
    where: {
      deletedAt: null,
      status: { in: OPEN },
      assignedToId: { not: null },
      overdueAlertedAt: null,
      dueAt: {
        lte: new Date(now.getTime() - ESCALATE_AFTER_HOURS * 3_600_000),
        gte: new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000),
      },
    },
    select: {
      ...taskSelect,
      assignedTo: {
        select: {
          name: true,
          email: true,
          employeeProfile: { select: { managerId: true } },
        },
      },
    },
    take: 200,
    orderBy: { dueAt: "asc" },
  });

  let sent = 0;
  for (const task of tasks) {
    const claim = await prisma.task.updateMany({
      where: { id: task.id, overdueAlertedAt: null },
      data: { overdueAlertedAt: now },
    });
    if (claim.count !== 1 || !task.assignedToId || !task.dueAt) continue;

    const link = taskLink(task);
    const due = formatAlertDate(task.dueAt);
    await createNotification({
      userId: task.assignedToId,
      type: NotificationType.OVERDUE,
      title: `Overdue: ${task.title}`,
      body: `Was due ${due}${regarding(task)}. Please update or reschedule.`,
      link,
      metadata: { taskId: task.id, kind: "overdue" },
    });
    sent += 1;

    const managerId = task.assignedTo?.employeeProfile?.managerId;
    if (managerId && managerId !== task.assignedToId) {
      const who = task.assignedTo?.name?.trim() || task.assignedTo?.email || "A team member";
      await createNotification({
        userId: managerId,
        type: NotificationType.OVERDUE,
        title: `Team overdue: ${task.title}`,
        body: `${who} · was due ${due}${regarding(task)}`,
        link,
        metadata: { taskId: task.id, kind: "escalation" },
      });
      sent += 1;
    }
  }
  return sent;
}

const OPEN_TICKET = [TicketStatus.OPEN, TicketStatus.IN_PROGRESS, TicketStatus.WAITING];

async function sendTicketSlaBreaches(now: Date) {
  const tickets = await prisma.supportTicket.findMany({
    where: {
      deletedAt: null,
      status: { in: OPEN_TICKET },
      slaAlertedAt: null,
      slaDueAt: {
        lte: now,
        gte: new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000),
      },
    },
    select: {
      id: true,
      ticketNumber: true,
      subject: true,
      slaDueAt: true,
      assignedToId: true,
      createdById: true,
      customer: { select: { name: true } },
      assignedTo: {
        select: { name: true, email: true, employeeProfile: { select: { managerId: true } } },
      },
    },
    take: 200,
  });

  let sent = 0;
  for (const t of tickets) {
    const claim = await prisma.supportTicket.updateMany({
      where: { id: t.id, slaAlertedAt: null },
      data: { slaAlertedAt: now },
    });
    if (claim.count !== 1 || !t.slaDueAt) continue;

    const recipients = new Set(
      [t.assignedToId, t.assignedTo?.employeeProfile?.managerId, t.assignedToId ? null : t.createdById]
        .filter((id): id is string => !!id),
    );
    const who = t.assignedTo?.name?.trim() || t.assignedTo?.email || "Unassigned";
    for (const userId of recipients) {
      await createNotification({
        userId,
        type: NotificationType.OVERDUE,
        title: `SLA breached: ${t.ticketNumber} · ${t.subject}`,
        body: `Was due ${formatAlertDate(t.slaDueAt)} · ${who}${t.customer ? ` · ${t.customer.name}` : ""}`,
        link: `/support?id=${t.id}`,
        metadata: { ticketId: t.id, kind: "sla" },
      });
      sent += 1;
    }
  }
  return sent;
}

/** One alert sweep: reminders, due-soon tasks / follow-ups, overdue escalation, ticket SLA. */
export async function processAlerts(now = new Date()) {
  const reminders = await processDueReminders(now);
  const dueSoon = await sendDueSoon(now);
  const overdue = (await sendOverdueEscalations(now)) + (await sendTicketSlaBreaches(now));
  return { reminders: reminders.notified, dueSoon, overdue, at: now.toISOString() };
}

/** Counts for the bell's "needs attention" strip. */
export async function getAlertSummary(userId: string, now = new Date()) {
  const mine = { deletedAt: null, status: { in: OPEN }, assignedToId: userId };
  const next24h = new Date(now.getTime() + 86_400_000);
  const [overdueTasks, dueSoon, overdueFollowUps, upcomingFollowUps, ticketsPastSla] = await Promise.all([
    prisma.task.count({
      where: { ...mine, type: { not: TaskType.FOLLOW_UP }, dueAt: { lt: now } },
    }),
    prisma.task.count({ where: { ...mine, dueAt: { gte: now, lte: next24h } } }),
    prisma.task.count({
      where: { ...mine, type: TaskType.FOLLOW_UP, dueAt: { lt: now } },
    }),
    prisma.task.count({
      where: { ...mine, type: TaskType.FOLLOW_UP, dueAt: { gte: now, lte: next24h } },
    }),
    prisma.supportTicket.count({
      where: {
        deletedAt: null,
        assignedToId: userId,
        status: { in: OPEN_TICKET },
        slaDueAt: { lt: now },
      },
    }),
  ]);
  return { overdueTasks, dueSoon, overdueFollowUps, upcomingFollowUps, ticketsPastSla };
}
