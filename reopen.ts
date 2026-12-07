// Reopen watcher, the pure part. Linear sends no AgentSessionCreated when a human moves a
// finished ticket back to Todo/In Progress, and a lost webhook leaves a delegated issue without a live session; the hub's cron finds both from Linear's
// agent sessions and issue history and re-triggers the issue once per cause: the hub opens an agent session on it itself (Linear's agentSessionCreateOnIssue; toggling the
// delegate was tried and Linear creates no session when the app delegates to itself) and starts the task from that. `decide` decides; `reopenCheck` (the channel's `reopen` watch) acts.

import type { ChannelEvent, Env, Host } from "./channel-contract.ts";
import { linearApp } from "./client.ts";

/** A Linear issue identifier (CYR-7); group 1 is the team key. */
const ISSUE_ID_RE = /^([A-Z][A-Z0-9]*)-[0-9]{1,9}$/;
const KIND = "linear";
export const REOPEN_EVERY_MS = 5 * 60_000;

/** The session the watcher opened, as the event the webhook's `created` would be (the same title, text, route key and 20 000 cut as the Linear channel's normalize). Kittu's own start: admitted,
 * so no actor rule. */
export function reopenEvent(sid: string, issueId: string, brief: { identifier: string; title: string; text: string }): ChannelEvent {
  const ident = ISSUE_ID_RE.exec(brief.identifier) ? brief.identifier : undefined;
  const title = ident && brief.title.trim() ? `${ident} ${brief.title}`.replace(/\s+/g, " ").trim().slice(0, 200) : undefined;
  return {
    id: `${sid}:reopen`, deliveryId: null, name: "reopen", tenant: "", type: "ask", actor: null, admitted: true,
    origin: { thread: sid, item: issueId, ...(ident ? { ref: ident } : {}) },
    ...(ident ? { routeKey: ISSUE_ID_RE.exec(ident)![1] } : {}),
    ...(title ? { title } : {}), ...(brief.text.trim() ? { text: brief.text.slice(0, 20_000) } : {}),
  };
}

/** "In Review" is a started-type state in Linear's default workflow that means "waiting for a human", not "reopened" (matched by name, case-insensitive). */
export const SKIP_STATES = ["in review"];
/** Age of a session-less (or only pending) delegated issue before the lost-delegation rule acts: a healthy delivery can still be pending. */
export const LOST_MS = 30 * 60_000;
/** Actions per run, over all workspaces. */
export const REOPEN_MAX = 5;
/** Markers kept (newest first). */
export const MARKERS_KEEP = 500;
/** The one fixed reply (a `response`: it ends the session) a reopened ticket whose pull request is still open gets (design retire-vm S1): no round, no new task. */
export const PR_OPEN_TEXT = "The pull request is still open: request changes there, or close it and move the ticket again.";
/** The same for a task on a runner (D4 of docs/kittu-coordinator-design.md): its PR is often opened from M's own account, where GitHub allows no "Request changes". */
export const PR_OPEN_RUNNER_TEXT = `${PR_OPEN_TEXT} On a pull request opened from your own account, review with a comment starting \`kittu:\`.`;

export interface Session {
  id: string;
  status: string;
  updatedAt: string;
  createdAt: string;
  issue?: { id?: string } | null;
  /** The app that owns the session (Linear: AgentSession.appUser). */
  appUser?: { id?: string } | null;
}
export interface Change {
  id: string;
  createdAt: string;
  actor?: { id?: string } | null;
  fromState?: { type?: string } | null;
  toState?: { type?: string } | null;
}
export interface ReopenIssue {
  id: string;
  identifier: string;
  updatedAt: string;
  state?: { type?: string; name?: string } | null;
  history?: { nodes?: Change[] } | null;
}

export type Decision = { act: "skip"; why: string } | { act: "reopen"; marker: string } | { act: "lost"; marker: string; /** the newest session when it is pending and this app's: the hub reuses it instead of creating one */ session?: string };

/** Agent sessions grouped by issue id, newest created first. */
export function groupSessions(nodes: Session[]): Map<string, Session[]> {
  const by = new Map<string, Session[]>();
  for (const s of nodes) {
    const id = s.issue?.id;
    if (!id) continue;
    if (!by.has(id)) by.set(id, []);
    by.get(id)!.push(s);
  }
  for (const list of by.values()) list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return by;
}

/** What to do with one started/unstarted issue delegated to the app. `sessions`: its sessions, newest created first. `marked`: the marker already recorded for the issue.
 * `truncated`: the workspace-wide session listing hit its page cap, so "no session" proves nothing. The per-run cap is the caller's. */
export function decide(issue: ReopenIssue, sessions: Session[], o: { me: string; now: number; truncated: boolean; marked?: string }): Decision {
  const skip = (why: string): Decision => ({ act: "skip", why });
  const type = issue.state?.type;
  if (type !== "started" && type !== "unstarted") return skip("state-type");
  if (SKIP_STATES.includes(String(issue.state?.name ?? "").toLowerCase())) return skip("skip-state");
  const last = sessions[0];
  if (!last || last.status === "pending") {
    // Lost delegation: Linear creates the session before it sends `created`, so a lost webhook leaves a pending session (or none).
    if (!last && o.truncated) return skip("truncated");
    const since = last ? last.createdAt : issue.updatedAt;
    if (!(o.now - Date.parse(since) >= LOST_MS)) return skip("young");
    const marker = `lost:${last ? last.id : "none"}`;
    if (o.marked === marker) return skip("already");
    return last && last.appUser?.id === o.me ? { act: "lost", marker, session: last.id } : { act: "lost", marker };
  }
  if (!["complete", "error", "stale"].includes(last.status)) return skip(`session-${last.status}`);
  const change = (issue.history?.nodes ?? [])
    .filter((h) => h.toState && h.actor?.id !== o.me)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  if (!change) return skip("no-change");
  if (Date.parse(change.createdAt) <= Date.parse(last.updatedAt)) return skip("before-session");
  return o.marked === change.id ? skip("already") : { act: "reopen", marker: change.id };
}

/** The workspaces of the config's `linear <org id>` lines: [organization id, workspace name]. */
export function linearSpaces(state: { workspaces: { name: string; channels: { kind: string; tenant: string }[] }[] }): [string, string][] {
  return state.workspaces.flatMap((w) => w.channels.filter((c) => c.kind === KIND).map((c): [string, string] => [c.tenant, w.name]));
}

const running = new WeakSet<object>();

function marker(host: Host, issue: string, mark: string, ws: string, now: number): void {
  host.sql.exec(
    "INSERT INTO reopen (issue_id, marker, phase, ws, at) VALUES (?,?,'done',?,?) ON CONFLICT (issue_id) DO UPDATE SET marker = excluded.marker, phase = 'done', ws = excluded.ws, at = excluded.at",
    issue, mark, ws, now,
  );
}
const one = (host: Host, q: string, ...p: unknown[]): Record<string, unknown> | undefined => host.sql.exec(q, ...p).toArray()[0];

/** One run of the watch: for each Linear workspace the hub serves, opens an agent session itself on the delegated issues a human moved back after Kittu finished, and the ones whose
 * delegation webhook was lost. Nothing while the hub has no good config. One workspace failing does not stop the other. One log line, counts only; the counts, or null when it did not run.
 * A workspace's first pass on a new store learns (docs/channel-plugins-design.md §6.2): the store starts empty, with no marker, so the lost-delegation rule would open a session on every issue
 * still delegated to Kittu. Learning writes the marker `decide` returns for each issue it would act on, and nothing else: no session, no post, no budget used (it makes no Linear write).
 * `reopen_learned:<ws>` (meta) is set once that workspace's pass succeeded; a pass that fails learns again next time. */
export async function reopenCheck(host: Host, env: Env, now = host.now()): Promise<Record<string, number> | null> {
  const state = await host.config();
  if (!state) return null;
  if (running.has(host.sql)) {
    console.log(JSON.stringify({ reopen: "busy" }));
    return null;
  }
  const wss = [...new Set(linearSpaces(state).map(([, ws]) => ws))].filter((ws) => linearApp(host, env, ws));
  if (wss.length === 0) return null;
  running.add(host.sql);
  const n = { issues: 0, reopened: 0, lost: 0, pr_open: 0, learned: 0, failed: 0 };
  try {
    const budget = { left: REOPEN_MAX };
    for (const ws of wss) {
      const learn = !one(host, "SELECT 1 FROM meta WHERE key = ?", `reopen_learned:${ws}`);
      try {
        await reopenWorkspace(host, env, ws, [...new Set(state.routes.filter((m) => m.workspace === ws).map((m) => m.team))], now, budget, n, learn);
        if (learn) host.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `reopen_learned:${ws}`, String(now));
      } catch {
        n.failed++;
      }
    }
    host.sql.exec("DELETE FROM reopen WHERE issue_id NOT IN (SELECT issue_id FROM reopen ORDER BY at DESC LIMIT ?)", MARKERS_KEEP);
    // the only sign of a disabled Linear webhook: the daily digest counts it (D15)
    if (n.lost > 0) host.sql.exec("INSERT INTO meta (key, value) VALUES ('found:lost', ?) ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + CAST(excluded.value AS INTEGER)", String(n.lost));
    console.log(JSON.stringify({ reopen: n }));
    return n;
  } finally {
    running.delete(host.sql);
  }
}

async function reopenWorkspace(host: Host, env: Env, ws: string, teams: string[], now: number, budget: { left: number }, n: Record<string, number>, learn: boolean): Promise<void> {
  const app = linearApp(host, env, ws);
  const me = app ? await app.appUserId() : null;
  if (!app || !me) throw new Error("no app user");
  if (teams.length === 0) return;
  const issues = await app.reopenIssues(teams, me);
  if (!issues) throw new Error("issue query failed");
  n.issues += issues.length;
  if (issues.length === 0) return;
  const listing = await app.sessions();
  if (!listing) throw new Error("session query failed");
  const sessions = groupSessions(listing.nodes);
  for (const issue of issues) {
    if (host.tasks.openByItem(ws, issue.id)) continue; // the hub is on it
    const marked = one(host, "SELECT marker FROM reopen WHERE issue_id = ?", issue.id)?.marker as string | undefined;
    const d = decide(issue, sessions.get(issue.id) ?? [], { me, now, truncated: listing.truncated, marked });
    if (d.act === "skip") continue;
    if (learn) {
      marker(host, issue.id, d.marker, ws, now); // what is already so when the store starts: a later pass acts only on what changes after it
      n.learned++;
      continue;
    }
    if (budget.left <= 0) continue;
    const task = d.act === "reopen" ? (one(host, "SELECT id, runner, src_thread FROM task WHERE src_kind = ? AND src_ws = ? AND src_item = ? AND kind = 'code' ORDER BY seq DESC LIMIT 1", KIND, ws, issue.id) as { id: string; runner: string | null; src_thread: string | null } | undefined) : undefined;
    // only a runner task's PR holds a re-delegation: an old link task's (runner IS NULL) never does, and the code host is not read for it
    if (task && task.runner !== null) {
      // the change watch keeps its state (D4): no-access counts as open (the PR is not known to be closed); a row not read yet cannot say, so no marker and the next run asks again
      const w = one(host, "SELECT state, checked_at FROM remote_pr WHERE task_id = ?", task.id) as { state: string; checked_at: number | null } | undefined;
      if (w && w.checked_at === null && (w.state === "open" || w.state === "no-access")) {
        n.failed++;
        continue;
      }
      if (w && (w.state === "open" || w.state === "no-access")) {
        // the pull request is where changes are asked for: say so once, never a new task
        budget.left--;
        marker(host, issue.id, d.marker, ws, now);
        if (task.src_thread) await app.activity(task.src_thread, { type: "response", body: PR_OPEN_RUNNER_TEXT });
        n.pr_open++;
        continue;
      }
    }
    // a pending session of ours whose `created` event the allow-list refused: opening or reusing a session would only be refused again
    if (d.act === "lost" && d.session && one(host, "SELECT 1 FROM event WHERE id = ? AND ignored LIKE 'actor %'", `${KIND}:${d.session}:created`)) continue;
    // Reads before the marker: a failed read costs nothing and the next run asks again.
    const brief = await app.issueBrief(issue.id);
    if (!brief) {
      n.failed++;
      continue;
    }
    // The marker is written before the session is created, so a crash or a timeout never creates a second session for one cause.
    budget.left--;
    marker(host, issue.id, d.marker, ws, now);
    const sid = (d.act === "lost" ? d.session : undefined) ?? (await app.createSession(issue.id));
    if (!sid) {
      // Linear may have created the session although the answer did not come (a 10 s timeout): that session stays unanswered until the ticket is moved again. Accepted.
      n.failed++;
      console.log(JSON.stringify({ reopen: "no-session" }));
      continue;
    }
    // The session's start, as the webhook's `created` would be, through the core's one ingest: a webhook for this session (or for another on the same issue) that landed meanwhile makes it a
    // silent duplicate, or a dup line. Kittu's own start: no actor rule.
    await host.ingest(ws, reopenEvent(sid, issue.id, brief));
    n[d.act === "lost" ? "lost" : "reopened"]++;
  }
}
