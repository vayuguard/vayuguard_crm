"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CalendarClock, MessageSquareText, PhoneCall } from "lucide-react";
import { apiFetch } from "@/lib/api-client";
import { cn, formatDate } from "@/lib/utils";
import { CHANNEL_OPTIONS, FOLLOW_UP_BY_OPTIONS, talkTypeLabel } from "@/lib/labels";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export type ContactTarget = { leadId?: string; customerId?: string };

export type ContactFields = {
  lastContactAt?: string | null;
  lastContactType?: string | null;
  lastContactSummary?: string | null;
  nextFollowUpAt?: string | null;
  nextFollowUpNote?: string | null;
  nextFollowUpBy?: string | null;
};

type HistoryItem = {
  id: string;
  source: "communication" | "activity";
  type: string;
  direction: string | null;
  at: string;
  title: string | null;
  discussed: string | null;
  currentTopic: string | null;
  nextToDiscuss: string | null;
  author: { id: string; name: string | null; email: string } | null;
};

type HistoryPayload = {
  record: ContactFields & { id: string; name: string };
  items: HistoryItem[];
};

const DATE_TIME: Intl.DateTimeFormatOptions = {
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
};

function toLocalInput(value?: string | Date | null) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function relative(value: string) {
  const diff = new Date(value).getTime() - Date.now();
  const abs = Math.abs(diff);
  const mins = Math.round(abs / 60_000);
  const hours = Math.round(abs / 3_600_000);
  const days = Math.round(abs / 86_400_000);
  const text =
    mins < 60 ? `${Math.max(mins, 1)} min` : hours < 24 ? `${hours} h` : `${days} d`;
  return diff < 0 ? `${text} ago` : `in ${text}`;
}

export function followUpState(at?: string | null) {
  if (!at) return "none" as const;
  const t = new Date(at).getTime();
  const now = Date.now();
  if (t < now) return "overdue" as const;
  const end = new Date();
  end.setHours(23, 59, 59, 999);
  return t <= end.getTime() ? ("today" as const) : ("upcoming" as const);
}

const STATE_CLASS = {
  overdue: "text-destructive font-medium",
  today: "text-amber-600 dark:text-amber-400 font-medium",
  upcoming: "text-foreground",
  none: "text-muted-foreground",
} as const;

/** Compact table cell: latest conversation + next follow-up. Click opens history. */
export function ContactCell({
  target,
  name,
  fields,
}: {
  target: ContactTarget;
  name: string;
  fields: ContactFields;
}) {
  const [open, setOpen] = React.useState(false);
  const state = followUpState(fields.nextFollowUpAt);

  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
        className="group hover:bg-muted flex max-w-[240px] min-w-[170px] flex-col items-start gap-0.5 rounded-md px-1.5 py-1 text-left text-xs transition-colors"
        title="Open conversation history"
      >
        {fields.lastContactAt ? (
          <span className="flex w-full items-center gap-1">
            <MessageSquareText className="text-muted-foreground size-3 shrink-0" />
            <span className="font-medium">{talkTypeLabel(fields.lastContactType)}</span>
            <span className="text-muted-foreground">
              · {relative(fields.lastContactAt)}
            </span>
          </span>
        ) : (
          <span className="text-muted-foreground">No talk logged</span>
        )}
        {fields.lastContactSummary ? (
          <span className="text-muted-foreground line-clamp-1 w-full">
            {fields.lastContactSummary}
          </span>
        ) : null}
        <span className={cn("flex items-center gap-1", STATE_CLASS[state])}>
          <CalendarClock className="size-3 shrink-0" />
          {fields.nextFollowUpAt
            ? `${state === "overdue" ? "Overdue · " : "Next · "}${formatDate(fields.nextFollowUpAt, DATE_TIME)}`
            : "Set follow-up"}
        </span>
      </button>
      <ContactHistoryDialog
        open={open}
        onOpenChange={setOpen}
        target={target}
        name={name}
      />
    </>
  );
}

export function ContactHistoryDialog({
  open,
  onOpenChange,
  target,
  name,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: ContactTarget;
  name: string;
}) {
  const queryClient = useQueryClient();
  const params = new URLSearchParams(
    target.leadId ? { leadId: target.leadId } : { customerId: target.customerId ?? "" },
  ).toString();
  const queryKey = ["contact-history", target.leadId ?? target.customerId];

  const historyQuery = useQuery({
    queryKey,
    enabled: open,
    queryFn: async () =>
      (await apiFetch<HistoryPayload>(`/api/contact-history?${params}`)).data,
  });

  const record = historyQuery.data?.record;
  const items = historyQuery.data?.items ?? [];

  const [followAt, setFollowAt] = React.useState("");
  const [followBy, setFollowBy] = React.useState<string>("US");
  const [followNote, setFollowNote] = React.useState("");

  React.useEffect(() => {
    if (!record) return;
    setFollowAt(toLocalInput(record.nextFollowUpAt));
    setFollowBy(record.nextFollowUpBy ?? "US");
    setFollowNote(record.nextFollowUpNote ?? "");
  }, [record]);

  const [channel, setChannel] = React.useState<string>("PHONE");
  const [direction, setDirection] = React.useState<string>("outbound");
  const [talkedAt, setTalkedAt] = React.useState(() => toLocalInput(new Date()));
  const [discussed, setDiscussed] = React.useState("");
  const [nextTopic, setNextTopic] = React.useState("");

  function refreshAll() {
    void queryClient.invalidateQueries({ queryKey });
    for (const key of [
      "leads",
      "customers",
      "tasks",
      "calendar",
      "my-work",
      "alerts-summary",
    ]) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  }

  const followUpMutation = useMutation({
    mutationFn: async (clear: boolean) =>
      apiFetch("/api/contact-history", {
        method: "PATCH",
        body: JSON.stringify({
          ...target,
          at: clear || !followAt ? null : new Date(followAt).toISOString(),
          note: clear ? null : followNote,
          by: followBy,
        }),
      }),
    onSuccess: (_res, clear) => {
      toast.success(
        clear ? "Follow-up cleared" : "Follow-up saved — added to Tasks & Calendar",
      );
      if (clear) {
        setFollowAt("");
        setFollowNote("");
      }
      refreshAll();
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const logMutation = useMutation({
    mutationFn: async () =>
      apiFetch("/api/communications", {
        method: "POST",
        body: JSON.stringify({
          type: channel,
          direction,
          subject: `${talkTypeLabel(channel)} with ${name}`,
          body: discussed,
          ...target,
          metadata: {
            discussed,
            nextToDiscuss: nextTopic || null,
            talkedAt: talkedAt ? new Date(talkedAt).toISOString() : null,
          },
          ...(followAt && followAt !== toLocalInput(record?.nextFollowUpAt)
            ? {
                followUpAt: new Date(followAt).toISOString(),
                followUpNote: followNote || nextTopic || null,
                followUpBy: followBy,
              }
            : {}),
        }),
      }),
    onSuccess: () => {
      toast.success("Conversation saved");
      setDiscussed("");
      setNextTopic("");
      setTalkedAt(toLocalInput(new Date()));
      refreshAll();
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const followState = followUpState(record?.nextFollowUpAt);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="space-y-4">
          <DialogHeader>
            <DialogTitle>Conversations · {name}</DialogTitle>
            <DialogDescription>
              Last talk, next follow-up and the full history in one place.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="bg-muted/30 rounded-lg border p-3">
              <p className="text-muted-foreground text-xs font-medium">Last contact</p>
              {record?.lastContactAt ? (
                <>
                  <p className="mt-1 text-sm font-medium">
                    {talkTypeLabel(record.lastContactType)} ·{" "}
                    {formatDate(record.lastContactAt, DATE_TIME)}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {relative(record.lastContactAt)}
                  </p>
                </>
              ) : (
                <p className="text-muted-foreground mt-1 text-sm">Nothing logged yet</p>
              )}
            </div>
            <div
              className={cn(
                "rounded-lg border p-3",
                followState === "overdue" && "border-destructive/40 bg-destructive/5",
                followState === "today" && "border-amber-500/40 bg-amber-500/5",
              )}
            >
              <p className="text-muted-foreground text-xs font-medium">Next follow-up</p>
              {record?.nextFollowUpAt ? (
                <>
                  <p className={cn("mt-1 text-sm", STATE_CLASS[followState])}>
                    {formatDate(record.nextFollowUpAt, DATE_TIME)} ·{" "}
                    {relative(record.nextFollowUpAt)}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {record.nextFollowUpBy === "THEM"
                      ? "They will contact us"
                      : "We contact them"}
                    {record.nextFollowUpNote ? ` · ${record.nextFollowUpNote}` : ""}
                  </p>
                </>
              ) : (
                <p className="text-muted-foreground mt-1 text-sm">Not scheduled</p>
              )}
            </div>
          </div>

          <section className="space-y-2 rounded-lg border p-3">
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <CalendarClock className="text-primary size-4" /> Plan next follow-up
            </p>
            <div className="grid gap-2 sm:grid-cols-[1fr_1fr]">
              <div className="space-y-1">
                <Label className="text-xs">When</Label>
                <Input
                  type="datetime-local"
                  value={followAt}
                  onChange={(e) => setFollowAt(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Who reaches out</Label>
                <Select
                  value={followBy}
                  onValueChange={(v) => setFollowBy((v as string) || "US")}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FOLLOW_UP_BY_OPTIONS.map((o) => (
                      <SelectItem key={o.value} value={o.value}>
                        {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <Input
              placeholder="What is the follow-up about? (optional)"
              value={followNote}
              onChange={(e) => setFollowNote(e.target.value)}
            />
            <div className="flex justify-end gap-2">
              {record?.nextFollowUpAt ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={followUpMutation.isPending}
                  onClick={() => followUpMutation.mutate(true)}
                >
                  Clear
                </Button>
              ) : null}
              <Button
                size="sm"
                disabled={!followAt || followUpMutation.isPending}
                onClick={() => followUpMutation.mutate(false)}
              >
                Save follow-up
              </Button>
            </div>
          </section>

          <section className="space-y-2 rounded-lg border p-3">
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <PhoneCall className="text-primary size-4" /> Log a conversation
            </p>
            <div className="grid gap-2 sm:grid-cols-3">
              <Select
                value={channel}
                onValueChange={(v) => setChannel((v as string) || "PHONE")}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CHANNEL_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={direction}
                onValueChange={(v) => setDirection((v as string) || "outbound")}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="outbound">We contacted them</SelectItem>
                  <SelectItem value="inbound">They contacted us</SelectItem>
                </SelectContent>
              </Select>
              <Input
                type="datetime-local"
                value={talkedAt}
                onChange={(e) => setTalkedAt(e.target.value)}
              />
            </div>
            <Textarea
              rows={3}
              placeholder="What did you talk about?"
              value={discussed}
              onChange={(e) => setDiscussed(e.target.value)}
            />
            <Input
              placeholder="What still needs to be discussed? (optional)"
              value={nextTopic}
              onChange={(e) => setNextTopic(e.target.value)}
            />
            <p className="text-muted-foreground text-xs">
              The follow-up planned above is saved together with this conversation.
            </p>
            <div className="flex justify-end">
              <Button
                size="sm"
                disabled={!discussed.trim() || logMutation.isPending}
                onClick={() => logMutation.mutate()}
              >
                Save conversation
              </Button>
            </div>
          </section>

          <section className="space-y-2">
            <p className="text-sm font-medium">History</p>
            {historyQuery.isLoading ? (
              <p className="text-muted-foreground text-xs">Loading…</p>
            ) : items.length === 0 ? (
              <p className="text-muted-foreground text-xs">
                No conversations logged yet.
              </p>
            ) : (
              <ol className="relative space-y-3 border-l pl-4">
                {items.map((item) => (
                  <li key={`${item.source}-${item.id}`} className="relative">
                    <span className="border-background bg-primary absolute top-1.5 -left-[21px] size-2.5 rounded-full border-2" />
                    <div className="text-muted-foreground flex flex-wrap items-baseline gap-x-2 text-xs">
                      <span className="text-foreground font-medium">
                        {talkTypeLabel(item.type)}
                      </span>
                      {item.direction ? (
                        <span>
                          {item.direction === "inbound"
                            ? "They contacted us"
                            : "We contacted them"}
                        </span>
                      ) : null}
                      <span>{formatDate(item.at, DATE_TIME)}</span>
                      {item.author ? (
                        <span>by {item.author.name?.trim() || item.author.email}</span>
                      ) : null}
                    </div>
                    {item.discussed ? (
                      <p className="mt-0.5 text-sm whitespace-pre-wrap">
                        {item.discussed}
                      </p>
                    ) : item.title ? (
                      <p className="mt-0.5 text-sm">{item.title}</p>
                    ) : null}
                    {item.currentTopic ? (
                      <p className="text-muted-foreground text-xs">
                        Now: {item.currentTopic}
                      </p>
                    ) : null}
                    {item.nextToDiscuss ? (
                      <p className="text-primary text-xs">Next: {item.nextToDiscuss}</p>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
