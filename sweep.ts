// The catch-up sweep (D15 of docs/kittu-coordinator-design.md): with no queue in front of the hub, a Linear prompt whose deliveries all failed (the hub down past Linear's retries, a 500, a
// SessionNotYet whose retries ran out) would be lost. Every SWEEP_EVERY_MS (and at once after a start) the hub lists, per Linear workspace, the agent sessions updated in the last 3 days with
// their prompt activities (one listing, paged), and stores each prompt of a session that has a hub task, made after the session was created (not after the task: a reopened
// ticket's task is made later than its session, and a prompt written in between is still the task's) and older than SWEEP_AGE_MS (a webhook still in flight is not
// lost), that no webhook stored: exactly as the webhook would have (the Linear channel's normalize: the same event id and feedback ref, so a late webhook is a duplicate; the same actor rules,
// ALLOWED_ACTORS or a member of the team; a `stop` cancels). Lost delegations stay the reopen watch's. No Slack sweep (D17: Delayed Events). What it found (prompts it stored and let in, not those stored `ignored`) is a count in the daily digest.
import type { ChannelEvent, Env, Host, HostTask, Json } from "./channel-contract.ts";
import { linearApp } from "./client.ts";
import { linearSpaces } from "./reopen.ts";

export const SWEEP_EVERY_MS = 5 * 60_000;
/** A prompt younger than this may still be on its way as a webhook. */
export const SWEEP_AGE_MS = 2 * 60_000;
/** Sessions updated longer ago than this are not listed. */
export const SWEEP_WINDOW_MS = 3 * 24 * 3600_000;

/** One session of the listing, with its prompt activities (newest first, at most the adapter's page). */
export interface SweepSession {
  id: string;
  updatedAt: string;
  createdAt: string;
  issue: { id: string; identifier: string } | null;
  creator: string | null;
  prompts: { id: string; createdAt: string; user: string | null; body: string; signal: string | null }[];
}

/** What the sweep needs of the Linear app (./client.ts promptSweep). */
export interface SweepSource {
  /** The sessions updated in the last SWEEP_WINDOW_MS, newest first; null on any failure (the workspace is tried again next run). */
  promptSweep(now: number): Promise<SweepSession[] | null>;
}

export interface SweepCtx {
  app: SweepSource;
  /** The Linear organization id (the webhook's `organizationId`) and its workspace name. */
  org: string;
  ws: string;
  now: number;
  n: { sessions: number; found: number; failed: number };
  task(session: string): HostTask | null;
  stored(eventId: string): boolean;
  /** The event is stored and not `ignored` (a writer the actor rules refuse is stored ignored: no find). */
  accepted(eventId: string): boolean;
  /** The channel's normalize, as for the webhook. */
  normalize(body: string, j: Json): Promise<ChannelEvent>;
  /** The channel's admission under its deadline: throws when Linear cannot say whether the writer may feed the task (the prompt is tried again next run). */
  admit(e: ChannelEvent, j: Json): Promise<ChannelEvent>;
  /** The core's one ingest; its lines are sent after the commit. */
  ingest(e: ChannelEvent): Promise<{ duplicate: boolean }>;
}

/** One workspace's pass. Throws when the listing fails. */
export async function sweepWorkspace(c: SweepCtx): Promise<void> {
  const listing = await c.app.promptSweep(c.now);
  if (!listing) throw new Error("sweep listing failed");
  for (const s of listing) {
    const made = Date.parse(s.createdAt);
    if (!c.task(s.id) || !s.issue || !Number.isFinite(made)) continue;
    c.n.sessions++;
    const due = s.prompts
      .map((p) => ({ ...p, at: Date.parse(p.createdAt) }))
      .filter((p) => Number.isFinite(p.at) && p.at > made && p.at <= c.now - SWEEP_AGE_MS && !c.stored(`linear:${s.id}:prompted:${p.id}`))
      .sort((a, b) => a.at - b.at); // oldest first: the round reads them in the order they were written
    for (const p of due) {
      // the webhook's own shape (AgentSessionEvent `prompted`), so the channel keys it, and the core gates it, as they would the delivery
      const j: Json = {
        type: "AgentSessionEvent", action: "prompted", organizationId: c.org, webhookTimestamp: p.at,
        agentSession: { id: s.id, issue: { id: s.issue.id, identifier: s.issue.identifier }, ...(s.creator ? { creator: { id: s.creator } } : {}) },
        agentActivity: { id: p.id, ...(p.user ? { userId: p.user } : {}), ...(p.signal ? { signal: p.signal } : {}), content: { type: "prompt", body: p.body } },
      };
      let parsed: ChannelEvent;
      try {
        parsed = await c.admit(await c.normalize(JSON.stringify(j), j), j);
      } catch {
        c.n.failed++; // Linear could not say whether the writer may: next run
        continue;
      }
      const id = `linear:${s.id}:prompted:${p.id}`;
      const r = await c.ingest(parsed);
      if (r.duplicate) continue; // a webhook landed meanwhile
      if (c.accepted(id)) c.n.found++;
    }
  }
}

/** How long the sweep's admission of a prompt may take (it answers no webhook). */
const SWEEP_ADMIT_MS = 10_000;
const running = new WeakSet<object>();

/** What the sweep needs of the channel itself: its normalize and its admission (the module, ./index.ts). */
export interface SweepChannel {
  normalize(h: Record<string, string>, body: string, j: Json): ChannelEvent | Promise<ChannelEvent>;
  admit?(host: Host, env: Env, ws: string, e: ChannelEvent, j: Json, signal: AbortSignal): Promise<ChannelEvent>;
}

/** One run of the catch-up sweep (D15, the channel's `sweep` watch): per Linear workspace one listing of the sessions updated in the last 3 days with their prompts, and each prompt no webhook
 * delivered stored as the webhook would have stored it. Single flight; one workspace failing does not stop the other. One log line, counts only; the counts, or null when it did not run. */
export async function sweepCheck(ch: SweepChannel, host: Host, env: Env, now = host.now()): Promise<Record<string, number> | null> {
  const state = await host.config();
  if (!state) return null;
  if (running.has(host.sql)) {
    console.log(JSON.stringify({ sweep: "busy" }));
    return null;
  }
  running.add(host.sql);
  const n = { sessions: 0, found: 0, failed: 0 };
  const one = (q: string, ...p: unknown[]) => host.sql.exec(q, ...p).toArray()[0];
  try {
    for (const [org, ws] of linearSpaces(state)) {
      const app = linearApp(host, env, ws);
      if (!app) continue;
      try {
        await sweepWorkspace({
          app, org, ws, now, n,
          task: (session) => host.tasks.byOrigin(ws, session),
          stored: (id) => !!one("SELECT 1 FROM event WHERE id = ?", id),
          accepted: (id) => !!one("SELECT 1 FROM event WHERE id = ? AND ignored IS NULL", id),
          normalize: async (body, j) => ch.normalize({}, body, j),
          admit: async (e, j) => {
            if (!ch.admit) return e;
            const stop = new AbortController();
            return host.deadline(ch.admit(host, env, ws, e, j, stop.signal), SWEEP_ADMIT_MS, () => stop.abort());
          },
          ingest: (e) => host.ingest(ws, e),
        });
      } catch {
        n.failed++;
      }
    }
    if (n.found > 0) host.sql.exec("INSERT INTO meta (key, value) VALUES ('found:prompts', ?) ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + CAST(excluded.value AS INTEGER)", String(n.found));
    console.log(JSON.stringify({ sweep: n }));
    return n;
  } finally {
    running.delete(host.sql);
  }
}
