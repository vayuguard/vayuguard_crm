import { Priority, TaskStatus, TaskType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/server/db/client";
import { notFound } from "@/server/api/errors";
import type { PaginationInput } from "@/server/api/pagination";
import {
  applyMineScope,
  assertMine,
  canFilterByUser,
  type TeamRecordScope,
} from "@/server/auth/team-scope";
import {
  emptyToNull,
  optionalCuid,
  optionalDate,
} from "@/lib/validators/common";
import { clearFollowUpForTask } from "@/server/services/sync.service";
import {
  formatAlertDate,
  notifyAssignment,
} from "@/server/services/notifications.service";

const TASK_OWNER_KEYS = ["assignedToId", "createdById"] as const;

export const createTaskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: emptyToNull,
  type: z.nativeEnum(TaskType).optional().default(TaskType.TASK),
  status: z.nativeEnum(TaskStatus).optional().default(TaskStatus.TODO),
  priority: z.nativeEnum(Priority).optional().default(Priority.MEDIUM),
  dueAt: optionalDate,
  assignedToId: optionalCuid,
  /** Optional message recorded on the assignment history event (not stored on Task). */
  assignmentNote: emptyToNull,
  leadId: optionalCuid,
  customerId: optionalCuid,
  recurrence: z
    .object({
      pattern: z.string().min(1),
      interval: z.coerce.number().int().min(1).default(1),
      until: optionalDate,
    })
    .optional()
    .nullable(),
  reminderAt: optionalDate,
});

export const updateTaskSchema = createTaskSchema.partial();

function buildAssignmentNote(
  action: string,
  userNote?: string | null,
): string {
  const trimmed = userNote?.trim();
  return trimmed ? `${action} — ${trimmed}` : action;
}

export const taskFiltersSchema = z.object({
  status: z.nativeEnum(TaskStatus).optional(),
  type: z.nativeEnum(TaskType).optional(),
  priority: z.nativeEnum(Priority).optional(),
  assignedToId: z.string().cuid().optional(),
  leadId: z.string().cuid().optional(),
  customerId: z.string().cuid().optional(),
  dueFrom: z.coerce.date().optional(),
  dueTo: z.coerce.date().optional(),
});

export type CreateTaskInput = z.infer<typeof createTaskSchema>;
export type UpdateTaskInput = z.infer<typeof updateTaskSchema>;
export type TaskFilters = z.infer<typeof taskFiltersSchema>;

const userLite = {
  select: { id: true, name: true, email: true, image: true },
} as const;

const taskListInclude = {
  assignedTo: userLite,
  createdBy: { select: { id: true, name: true, email: true } },
  lead: { select: { id: true, name: true, leadNumber: true } },
  customer: { select: { id: true, name: true, customerNumber: true } },
  recurrence: true,
  reminders: true,
} satisfies Prisma.TaskInclude;

const taskInclude = {
  ...taskListInclude,
  assignmentHistory: {
    orderBy: { createdAt: "asc" as const },
    include: {
      assignedBy: userLite,
      assignedTo: userLite,
      previousAssignee: userLite,
    },
  },
} satisfies Prisma.TaskInclude;

async function recordAssignmentEvent(
  tx: Prisma.TransactionClient | typeof prisma,
  input: {
    taskId: string;
    assignedById: string;
    assignedToId: string | null | undefined;
    previousAssigneeId: string | null | undefined;
    note?: string | null;
  },
) {
  await tx.taskAssignmentEvent.create({
    data: {
      taskId: input.taskId,
      assignedById: input.assignedById,
      assignedToId: input.assignedToId ?? null,
      previousAssigneeId: input.previousAssigneeId ?? null,
      note: input.note ?? null,
    },
  });
}

function buildWhere(
  filters: TaskFilters,
  q?: string,
  scope?: TeamRecordScope,
): Prisma.TaskWhereInput {
  const where: Prisma.TaskWhereInput = { deletedAt: null };
  if (filters.status) where.status = filters.status;
  if (filters.type) where.type = filters.type;
  if (filters.priority) where.priority = filters.priority;
  if (filters.leadId) where.leadId = filters.leadId;
  if (filters.customerId) where.customerId = filters.customerId;
  if (filters.dueFrom || filters.dueTo) {
    where.dueAt = {};
    if (filters.dueFrom) where.dueAt.gte = filters.dueFrom;
    if (filters.dueTo) where.dueAt.lte = filters.dueTo;
  }

  if (canFilterByUser(scope, filters.assignedToId)) {
    where.assignedToId = filters.assignedToId;
  }

  if (q?.trim()) {
    const term = q.trim();
    const searchOr = [
      { title: { contains: term, mode: "insensitive" as const } },
      { description: { contains: term, mode: "insensitive" as const } },
    ];
    where.AND = [
      ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
      { OR: searchOr },
    ];
  }
  return applyMineScope(where, scope, [...TASK_OWNER_KEYS]);
}

export type TaskListScope = TeamRecordScope;

export async function listTasks(
  pagination: PaginationInput,
  filters: TaskFilters = {},
  scope?: TaskListScope,
) {
  const where = buildWhere(filters, pagination.q, scope);
  const [total, items] = await Promise.all([
    prisma.task.count({ where }),
    prisma.task.findMany({
      where,
      include: taskListInclude,
      orderBy: {
        [pagination.sort &&
        ["dueAt", "createdAt", "priority", "status", "title"].includes(
          pagination.sort,
        )
          ? pagination.sort
          : "dueAt"]: pagination.order,
      },
      skip: (pagination.page - 1) * pagination.pageSize,
      take: pagination.pageSize,
    }),
  ]);
  return { items, total };
}

export async function getTaskById(id: string, scope?: TaskListScope) {
  const task = await prisma.task.findFirst({
    where: { id, deletedAt: null },
    include: taskInclude,
  });
  if (!task) throw notFound("Task not found");
  assertMine(task, scope, [...TASK_OWNER_KEYS], "You can only access your own tasks");
  return task;
}

export async function createTask(input: CreateTaskInput, userId: string) {
  const { recurrence, reminderAt, assignmentNote, ...data } = input;

  return prisma.$transaction(async (tx) => {
    const task = await tx.task.create({
      data: {
        ...data,
        completedAt: data.status === TaskStatus.DONE ? new Date() : null,
        createdById: userId,
        updatedById: userId,
        recurrence: recurrence
          ? {
              create: {
                pattern: recurrence.pattern,
                interval: recurrence.interval,
                until: recurrence.until ?? undefined,
              },
            }
          : undefined,
        reminders: reminderAt
          ? {
              create: {
                title: `Reminder: ${data.title}`,
                remindAt: reminderAt,
                userId: data.assignedToId ?? userId,
              },
            }
          : undefined,
      },
    });

    await recordAssignmentEvent(tx, {
      taskId: task.id,
      assignedById: userId,
      assignedToId: data.assignedToId ?? null,
      previousAssigneeId: null,
      note: buildAssignmentNote(
        data.assignedToId
          ? "Initial assignment"
          : "Task created (unassigned)",
        assignmentNote,
      ),
    });

    return tx.task.findFirstOrThrow({
      where: { id: task.id },
      include: taskInclude,
    });
  }).then((task) => {
    void notifyAssignment({
      assigneeId: task.assignedToId,
      actorId: userId,
      entity: "task",
      name: task.title,
      link: `/tasks?id=${task.id}`,
      extra: task.dueAt ? `Due ${formatAlertDate(task.dueAt)}` : null,
    });
    return task;
  });
}

export async function updateTask(
  id: string,
  input: UpdateTaskInput,
  userId: string,
  scope?: TaskListScope,
) {
  const existing = await prisma.task.findFirst({
    where: { id, deletedAt: null },
    include: { recurrence: true },
  });
  if (!existing) throw notFound("Task not found");
  assertMine(existing, scope, [...TASK_OWNER_KEYS], "You can only access your own tasks");

  const { recurrence, reminderAt, assignmentNote, ...data } = input;

  return prisma.$transaction(async (tx) => {
    if (recurrence === null && existing.recurrence) {
      await tx.taskRecurrence.delete({ where: { taskId: id } });
    } else if (recurrence) {
      await tx.taskRecurrence.upsert({
        where: { taskId: id },
        create: {
          taskId: id,
          pattern: recurrence.pattern,
          interval: recurrence.interval,
          until: recurrence.until ?? undefined,
        },
        update: {
          pattern: recurrence.pattern,
          interval: recurrence.interval,
          until: recurrence.until ?? undefined,
        },
      });
    }

    if (reminderAt) {
      await tx.reminder.create({
        data: {
          title: `Reminder: ${data.title ?? existing.title}`,
          remindAt: reminderAt,
          taskId: id,
          userId: data.assignedToId ?? existing.assignedToId ?? userId,
        },
      });
    }

    const nextStatus = data.status ?? existing.status;
    const assigneeChanging =
      data.assignedToId !== undefined &&
      (data.assignedToId ?? null) !== (existing.assignedToId ?? null);

    // Record when assignee changes, or when a note is added while (re)confirming assignee.
    const shouldRecordAssignment =
      assigneeChanging ||
      (!!assignmentNote?.trim() && data.assignedToId !== undefined);

    if (shouldRecordAssignment) {
      const action = !assigneeChanging
        ? "Note added"
        : data.assignedToId
          ? existing.assignedToId
            ? "Reassigned"
            : "Assigned"
          : "Unassigned";
      await recordAssignmentEvent(tx, {
        taskId: id,
        assignedById: userId,
        assignedToId:
          data.assignedToId !== undefined
            ? data.assignedToId
            : existing.assignedToId,
        previousAssigneeId: assigneeChanging
          ? existing.assignedToId
          : null,
        note: buildAssignmentNote(action, assignmentNote),
      });
    }

    const dueChanged =
      data.dueAt !== undefined &&
      (data.dueAt?.getTime() ?? null) !== (existing.dueAt?.getTime() ?? null);
    const closing =
      (nextStatus === TaskStatus.DONE || nextStatus === TaskStatus.CANCELLED) &&
      existing.status !== nextStatus;

    if (closing) {
      await clearFollowUpForTask(tx, existing);
    } else if (dueChanged && existing.type === TaskType.FOLLOW_UP && data.dueAt) {
      const patch = { nextFollowUpAt: data.dueAt };
      if (existing.leadId) {
        await tx.lead.updateMany({ where: { id: existing.leadId }, data: patch });
      }
      if (existing.customerId) {
        await tx.customer.updateMany({ where: { id: existing.customerId }, data: patch });
      }
    }

    return tx.task.update({
      where: { id },
      data: {
        ...data,
        ...(dueChanged ? { dueAlertedAt: null, overdueAlertedAt: null } : {}),
        completedAt:
          nextStatus === TaskStatus.DONE
            ? existing.completedAt ?? new Date()
            : nextStatus
              ? null
              : undefined,
        updatedById: userId,
      },
      include: taskInclude,
    });
  }).then((task) => {
    void notifyAssignment({
      assigneeId: task.assignedToId,
      previousAssigneeId: existing.assignedToId,
      actorId: userId,
      entity: "task",
      name: task.title,
      link: `/tasks?id=${task.id}`,
      extra: task.dueAt ? `Due ${formatAlertDate(task.dueAt)}` : null,
    });
    return task;
  });
}

export async function listTaskAssignmentHistory(
  taskId: string,
  scope?: TaskListScope,
) {
  const task = await prisma.task.findFirst({
    where: { id: taskId, deletedAt: null },
    select: { id: true, assignedToId: true, createdById: true },
  });
  if (!task) throw notFound("Task not found");
  assertMine(task, scope, [...TASK_OWNER_KEYS], "You can only access your own tasks");

  return prisma.taskAssignmentEvent.findMany({
    where: { taskId },
    orderBy: { createdAt: "asc" },
    include: {
      assignedBy: userLite,
      assignedTo: userLite,
      previousAssignee: userLite,
    },
  });
}

export async function deleteTask(
  id: string,
  userId: string,
  scope?: TaskListScope,
) {
  const existing = await prisma.task.findFirst({
    where: { id, deletedAt: null },
  });
  if (!existing) throw notFound("Task not found");
  assertMine(existing, scope, [...TASK_OWNER_KEYS], "You can only access your own tasks");

  return prisma.task.update({
    where: { id },
    data: { deletedAt: new Date(), updatedById: userId },
  });
}
