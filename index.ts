// The Linear channel. Linear's agent-session webhooks: the signature, the body as one ChannelEvent, and the admission of an actor the allow-list refuses
// (Kittu's own app user, an active non-guest member of the issue's configured team); a task's lines as activities on its session; the tracker the core's signals raise issues in; and two
// watches, reopen (./reopen.ts) and the catch-up sweep (./sweep.ts). Nothing here logs a body, a token or a secret.
import type { ActivityContent } from "./client.ts";
import type { ChannelEvent, ChannelModule, Env, Host, Json, Notice } from "./channel-contract.ts";
import { linearApp, linearText } from "./client.ts";
import { REOPEN_EVERY_MS, reopenCheck } from "./reopen.ts";
import { SWEEP_EVERY_MS, sweepCheck } from "./sweep.ts";

const KIND = "linear";
/** A delivery signed longer ago than this is stale. On the edge the age is judged at the time the Worker received it, so a delivery that waited in the queue is not. */
const SKEW_MS = 60_000;
/** A ticket identifier (DEV-7); group 1 is the team key, the route key. */
const IDENT_RE = /^([A-Z][A-Z0-9]*)-[0-9]{1,9}$/;
/** How long a team-membership answer is kept (a removed member keeps passing for at most this long). */
const MEMBER_MEMO_MS = 5 * 60_000;
/** The reopen watch acted on an issue this recently: a created session of it that routes nowhere is its own (the watch answers it). */
const REOPEN_QUIET_MS = 10 * 60_000;

const enc = new TextEncoder();
const str = (v: unknown): string | null => (typeof v === "string" || typeof v === "number" ? String(v) : null);

async function hmacOk(secret: string, data: Uint8Array, hexSig: string): Promise<boolean> {
  if (!/^([0-9a-f]{2})+$/i.test(hexSig)) return false;
  const sig = Uint8Array.from(hexSig.match(/../g)!, (h) => parseInt(h, 16));
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, sig, data); // constant time
}

/** The Linear user an event is judged by: for `prompted`, whoever wrote the activity, else the session's creator. */
function actorOf(j: Json): string | null {
  const creator = str(j.agentSession?.creator?.id) ?? str(j.agentSession?.creatorId);
  return j.action === "prompted" ? str(j.agentActivity?.userId) ?? creator : creator;
}

/** ALLOWED_ACTORS lists `linear:<actor>`, or is empty (everyone). */
function listed(env: Env, actor: string | null): boolean {
  const all = String((env as Record<string, unknown>).ALLOWED_ACTORS ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
  return all.length === 0 || all.includes(`${KIND}:${actor}`.toLowerCase());
}

/** A Linear workspace's URL key (the `slug=` pair of its channel line). */
const SLUG_RE = /^[a-z0-9-]{1,64}$/i;
/** An issue's short URL in workspace `ws`, or null without the workspace's slug or a well-formed identifier. */
export function linkOf(state: { workspaces: { name: string; channels: { kind: string; pairs: [string, string][] }[] }[] } | null, ws: string, ref: string | null): string | null {
  const slug = state?.workspaces.find((w) => w.name === ws)?.channels.find((c) => c.kind === KIND)?.pairs.find(([k]) => k === "slug")?.[1];
  return slug && SLUG_RE.test(slug) && ref && IDENT_RE.test(ref) ? `https://linear.app/${slug}/issue/${ref}` : null;
}

/** Thrown when Linear or the config cannot say: the webhook answers 500 and Linear delivers it again (D21). */
const unknown = (reason: string): Error => Object.assign(new Error(reason), { reason });

const members = new WeakMap<object, Map<string, { at: number; ok: boolean }>>();
/** Whether `user` may start or feed work on an issue of team `key` in workspace `ws`: the team is a route's, and the user an active, non-guest person (not an app) in it. false without the
 * workspace's credentials. Throws when the config or Linear cannot say. Answers are kept MEMBER_MEMO_MS. */
async function member(host: Host, env: Env, ws: string, user: string, key: string, signal: AbortSignal): Promise<boolean> {
  const state = await host.config();
  if (!state) throw unknown("member-unknown");
  if (!state.routes.some((r) => r.workspace === ws && r.team === key)) return false;
  const app = linearApp(host, env, ws);
  if (!app) return false;
  let memo = members.get(host.sql);
  if (!memo) members.set(host.sql, (memo = new Map()));
  const id = `${ws}\n${user}\n${key}`;
  const now = host.now();
  const hit = memo.get(id);
  if (hit && now - hit.at < MEMBER_MEMO_MS) return hit.ok;
  const ok = await app.teamMember(user, key, signal);
  if (ok === null) throw unknown("member-unknown");
  if (memo.size >= 1000) memo.clear();
  memo.set(id, { at: now, ok });
  return ok;
}

/** The fixed line a question or gate ends with on Linear: a reply on the session is the answer. */
export const REPLY_LINE = "Reply here to approve or answer.";

/** A notice as one activity: a progress line is a thought, or a response once the task is finished (a thought would reactivate the session); a question is an elicitation; the answer is a
 * response; an error and an action keep their own types. Every text goes through linearText. */
export function activityOf(n: Notice): ActivityContent {
  if (n.mode === "action") return { type: "action", action: n.action?.label ?? n.text, parameter: n.action?.parameter ?? "" };
  const body = linearText(n.text, undefined, n.links) || (n.fallback ? linearText(n.fallback) : "");
  if (n.mode === "ask") return { type: "elicitation", body: [body, REPLY_LINE].filter(Boolean).join("\n\n") };
  if (n.mode === "final") return { type: "response", body };
  if (n.mode === "error") return { type: "error", body };
  return { type: n.finished ? "response" : "thought", body };
}

/** The instance has a workspace's app credentials (the watches have something to call). */
const anyApp = (env: Env): boolean => Object.keys(env).some((k) => k.startsWith("LINEAR_CLIENT_ID__"));

const linear: ChannelModule = {
  kind: KIND,
  contract: 1,
  label: "Linear",
  webhookSecret: { name: "LINEAR_WEBHOOK_SECRET_JOBS", perWorkspace: true },
  secrets: ["LINEAR_WEBHOOK_SECRET_JOBS__<WS>", "LINEAR_CLIENT_ID__<WS>", "LINEAR_CLIENT_SECRET__<WS>"],
  vars: ["ALLOWED_ACTORS"], // admit reads it: a listed actor needs no Linear call
  ready: () => true, // everything it needs is per workspace
  edge: {
    signatureHeaders: ["linear-signature"],
    forward: ["linear-signature", "linear-delivery"],
    /** linear-signature = hex HMAC-SHA256 of the raw body; the body's webhookTimestamp (ms) within 60 s. */
    async verify(h, body, now, secrets) {
      const sig = h.get("linear-signature");
      let match = false;
      for (const s of secrets) if (sig && (match = await hmacOk(s, body, sig))) break;
      if (!match) return "bad-sig";
      let ts: unknown;
      try {
        ts = (JSON.parse(new TextDecoder().decode(body)) as Json | null)?.webhookTimestamp;
      } catch {
        // not JSON: no timestamp
      }
      return typeof ts === "number" && Math.abs(now - ts) <= SKEW_MS ? "ok" : "stale";
    },
  },
  tenant: (j) => String(j.organizationId ?? "").slice(0, 64),
  normalize(h, _body, j): ChannelEvent {
    const ts = str(j.webhookTimestamp);
    if (!ts) throw new Error("bad-event");
    const base = { deliveryId: h["linear-delivery"] ?? null, tenant: str(j.organizationId) ?? "" };
    const action = str(j.action) ?? "";
    if (j.type !== "AgentSessionEvent") {
      // the app's unassign notification (a delegated issue the user took back) cancels that issue's task; nothing else here does anything
      const issue = j.type === "AppUserNotification" && action === "issueUnassignedFromYou" ? str(j.notification?.issue?.id) : null;
      return {
        ...base,
        id: `${str(j.data?.id) ?? str(j.notification?.issue?.id) ?? ""}:${action}:${ts}`,
        name: `${str(j.type) ?? "unknown"}.${action}`,
        actor: null,
        ...(issue ? { type: "cancel-item" as const, origin: { thread: "", item: issue } } : { type: "other" as const }),
      };
    }
    const sid = str(j.agentSession?.id);
    if (!sid) throw new Error("bad-event");
    const issue = j.agentSession?.issue;
    const issueId = str(issue?.id) ?? str(j.agentSession?.issueId);
    const ident = typeof issue?.identifier === "string" && IDENT_RE.test(issue.identifier) ? (issue.identifier as string) : undefined;
    const actor = actorOf(j);
    const activity = str(j.agentActivity?.id) ?? ts;
    if (action === "created") {
      // keyed by session alone: a redelivery may carry a new webhookTimestamp
      if (!issueId) return { ...base, id: `${sid}:created`, name: "AgentSessionEvent.created", type: "other", actor };
      const title = ident && typeof issue?.title === "string" && issue.title.trim() ? `${ident} ${issue.title}`.replace(/\s+/g, " ").trim().slice(0, 200) : undefined;
      const text = typeof j.promptContext === "string" && j.promptContext.trim() ? j.promptContext.slice(0, 20_000) : undefined;
      return {
        ...base, id: `${sid}:created`, name: "AgentSessionEvent.created", type: "ask", actor,
        origin: { thread: sid, item: issueId, ...(ident ? { ref: ident } : {}) },
        ...(ident ? { routeKey: IDENT_RE.exec(ident)![1] } : {}), ...(title ? { title } : {}), ...(text ? { text } : {}),
      };
    }
    if (action === "prompted") {
      const stop = j.agentActivity?.signal === "stop";
      return {
        ...base, id: `${sid}:prompted:${activity}`, name: stop ? "AgentSessionEvent.stop" : "AgentSessionEvent.prompted", type: stop ? "stop" : "reply", actor,
        origin: { thread: sid, ...(ident ? { ref: ident } : {}) },
        ...(stop ? {} : { text: str(j.agentActivity?.body) ?? str(j.agentActivity?.content?.body) ?? "" }),
        retryUnless: `${sid}:created`, // retried events arrive out of order: a prompt before its session's `created` waits for it
      };
    }
    return { ...base, id: `${sid}:${action}:${activity}`, name: `AgentSessionEvent.${action}`, type: "other", actor };
  },
  async admit(host, env, ws, e, j, signal) {
    // a created session of an issue the reopen watch acted on in the last 10 min that routes nowhere: the watch answers it, so this one is stored quiet (two contradictory replies otherwise)
    if (e.type === "ask" && e.origin?.item) {
      const state = await host.config();
      if (!state) throw unknown("config-unread");
      const routed = !!e.routeKey && !!e.title && !!e.text && state.routes.some((r) => r.workspace === ws && r.team === e.routeKey);
      if (!routed && host.sql.exec("SELECT 1 FROM reopen WHERE issue_id = ? AND at > ?", e.origin.item, host.now() - REOPEN_QUIET_MS).toArray().length) e = { ...e, ignored: "reopen watcher" };
    }
    if (e.type === "other" || e.type === "cancel-item" || listed(env, e.actor)) return e;
    // the session's creator is Kittu's own app user: a session it started (a ticket it made from a chat)
    const app = linearApp(host, env, ws);
    if (e.type === "ask" && e.actor && app) {
      const me = await app.appUserId(signal);
      if (me === null) throw unknown("app-user-unknown");
      if (me === e.actor) return { ...e, admitted: true };
    }
    const team = IDENT_RE.exec(String(j.agentSession?.issue?.identifier ?? ""))?.[1];
    if (!e.actor || !team) return e;
    return (await member(host, env, ws, e.actor, team, signal)) ? { ...e, admitted: true } : e;
  },
  outbound: (host, env) => ({
    /** One activity on the task's session (the origin's thread). */
    async notify(ws, o, n) {
      const app = linearApp(host, env, ws);
      return app && o.thread ? app.activity(o.thread, activityOf(n)) : false;
    },
    /** The issue's short URL, without the title's slug (a public pull request's fixed line names the task's origin, never its title): the workspace's `slug=` pair and the issue's identifier. */
    async link(ws, o) {
      return linkOf(await host.config().catch(() => null), ws, o.ref);
    },
  }),
  tracker(host, env, ws) {
    const app = linearApp(host, env, ws);
    return app ? { raise: (key, title, body) => app.issueCreate(key, title, body), comment: (item, body) => app.commentCreate(item, body) } : null;
  },
  watches: [
    { name: "reopen", everyMs: REOPEN_EVERY_MS, ready: (_host, env) => anyApp(env), run: async (host, env, now) => void (await reopenCheck(host, env, now)) },
    // due at once after a start: a hub that was down missed the most
    { name: "sweep", everyMs: SWEEP_EVERY_MS, afterStart: true, ready: (_host, env) => anyApp(env), run: async (host, env, now) => void (await sweepCheck(linear, host, env, now)) },
  ],
};

export default linear;
