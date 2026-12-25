// The Linear channel's client: the app token per workspace and the activities, queries and mutations the channel posts.
// The token is the same production Kittu app's of that workspace, minted with the client-credentials grant. Its scopes are those of Kittu's Linear apps plus `read`: an
// authorization-code grant always carries read, client credentials do not (without it every read answered FORBIDDEN).
// Nothing here logs a token, a secret or Linear's text: logs carry steps and HTTP statuses.
import type { Env, Host, Notice } from "./channel-contract.ts";
import type { ReopenIssue, Session } from "./reopen.ts";
import type { SweepSession, SweepSource } from "./sweep.ts";

export const DAY_MS = 24 * 3600 * 1000;
/** A configured value: a non-empty string that is not a `REPLACE...` placeholder of the secrets template. */
const ok = (v: unknown): v is string => typeof v === "string" && v !== "" && !v.startsWith("REPLACE");
/** The secret-name suffix of a workspace name: upper-cased, '-' as '_'. */
const suffixOf = (name: string): string => name.toUpperCase().replace(/-/g, "_");

export type ActivityType = "thought" | "elicitation" | "action" | "response" | "error";
/** The content of one activity: only thought and action may be ephemeral (not used yet). */
export type ActivityContent = { type: "thought" | "elicitation" | "response" | "error"; body: string } | { type: "action"; action: string; parameter: string; result?: string };

/** The apps' scope plus `read` (an authorization-code grant gets it implicitly, client credentials do not). Linear replaces an app's
 * app-actor credentials in a workspace when the scopes change; a change here needs a migration that drops the cached tokens. */
export const SCOPES = "read,write,app:assignable,app:mentionable";
const OAUTH_URL = "https://api.linear.app/oauth/token";
const GRAPHQL_URL = "https://api.linear.app/graphql";
/** The marker of Linear's authentication failure in a 400 body ("type": "authentication error", code AUTHENTICATION_ERROR). */
const AUTH_ERROR_RE = /authentication error|AUTHENTICATION_ERROR/i;
/** Linear's "not allowed" in a 400 body. A token minted before the app was given a team keeps answering it for that team's issues, so it also mints anew, on its own daily allowance. */
const FORBIDDEN_RE = /"code":\s*"FORBIDDEN"/;

/** A workspace's Linear app credentials: LINEAR_CLIENT_ID__<WS> and LINEAR_CLIENT_SECRET__<WS> (<WS> = the name upper-cased, '-' as '_'). */
export function linearSecrets(env: Env, ws: string): { id: string; secret: string } | null {
  const sfx = suffixOf(ws);
  const e = env as Record<string, unknown>;
  const id = e[`LINEAR_CLIENT_ID__${sfx}`];
  const secret = e[`LINEAR_CLIENT_SECRET__${sfx}`];
  return ok(id) && ok(secret) ? { id, secret } : null;
}

/** One client per database and workspace, shared by the outbound, the admission and the watches (one token row, one cached app user); null without the workspace's credentials. */
const apps = new WeakMap<object, Map<string, LinearApp>>();
export function linearApp(st: Storage, env: Env, ws: string): LinearApp | null {
  const c = linearSecrets(env, ws);
  if (!c) return null;
  let m = apps.get(st.sql);
  if (!m) apps.set(st.sql, (m = new Map()));
  if (!m.has(ws)) m.set(ws, new LinearApp(st, ws, c.id, c.secret));
  return m.get(ws)!;
}

class LinearError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, code?: string) {
    super(`linear ${status}`);
    this.status = status;
    this.code = code;
  }
}

/** Linear's machine-readable error code in a failed answer (the OAuth "error", or the first GraphQL error's extensions code or type): a short word, never a message, so it is safe to log. */
const errorInfo = (text: string): { code?: string; why?: string } => {
  let j: { error?: unknown; errors?: { message?: unknown; extensions?: { code?: unknown; type?: unknown } }[] } | null = null;
  try {
    j = JSON.parse(text);
  } catch {
    return {};
  }
  const c = j?.error ?? j?.errors?.[0]?.extensions?.code ?? j?.errors?.[0]?.extensions?.type;
  // Linear's own wording of a GraphQL error (why a read was refused); only a short plain sentence, so no ticket text or token can ride along
  const m = j?.errors?.[0]?.message;
  return {
    code: typeof c === "string" && /^[A-Za-z_ ]{1,40}$/.test(c) ? c : undefined,
    why: typeof m === "string" && /^[A-Za-z0-9 .,:;'`()_-]{1,120}$/.test(m) ? m : undefined,
  };
};

/** One failure line: the status, where it failed (the token mint, the API call, or unknown for a thrown fetch or timeout) and Linear's error code and message when it gave them. */
const logFailure = (linear: string, status: number, at?: "mint" | "api", info: { code?: string; why?: string } = {}) => console.log(JSON.stringify({ linear, status, at, code: info.code, why: info.why }));
const logThrown = (linear: string, e: unknown) => (e instanceof LinearError ? logFailure(linear, e.status, "mint", { code: e.code }) : logFailure(linear, 0));

type Storage = Pick<Host, "sql">;
interface TokenRow {
  token: string;
  expires_at: number;
}

const CHAT_TIMEOUT_MS = 10_000;
/** The reopen watcher lists agent sessions workspace-wide (Issue has no sessions field): 5 pages of the 100 most recently updated; more = truncated. */
const SESSION_PAGES = 5;

const Q_REOPEN_ISSUES = `query($filter: IssueFilter, $first: Int) {
  issues(filter: $filter, first: $first, orderBy: updatedAt) {
    nodes {
      id identifier updatedAt state { type name } delegate { id }
      history(first: 25) { nodes { id createdAt actor { id } fromState { type } toState { type } } }
    }
  }
}`;
const Q_BRIEF = `query($id: String!) {
  issue(id: $id) { id identifier title description comments(last: 10) { nodes { body createdAt user { name } } } }
}`;
const Q_SESSIONS = `query($after: String) {
  agentSessions(first: 100, after: $after, orderBy: updatedAt, includeArchived: false) {
    nodes { id status updatedAt createdAt issue { id } appUser { id } }
    pageInfo { hasNextPage endCursor }
  }
}`;
/** The catch-up sweep (./sweep.ts): sessions by last update, newest first, each with its prompt activities of the last 3 days (`type` is the activity content's type; prompts carry `promptAuthor`
 * and `user`, the person who sent them, and `signal` stop on a cancel). Fields checked against Linear's published schema (packages/sdk/src/schema.graphql, 2026-12-03). */
const Q_SWEEP = `query($after: String) {
  agentSessions(first: 25, after: $after, orderBy: updatedAt) {
    nodes {
      id createdAt updatedAt creator { id } issue { id identifier }
      activities(first: 25, filter: { type: { eq: "prompt" }, createdAt: { gt: "-P3D" } }) {
        nodes { id createdAt signal user { id } content { ... on AgentActivityPromptContent { body } } }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;
/** At most this many pages of 25 sessions per sweep (the listing stops earlier at the first session older than the window). */
const SWEEP_PAGES = 8;
const SWEEP_WINDOW_MS = 3 * DAY_MS;
/** A failed sweep listing logs one line per workspace at most this often (query-failed says why on each try; this says the sweep found nothing because of it). */
const SWEEP_FAIL_LOG_MS = 3600_000;

export class LinearApp implements SweepSource {
  private minting?: Promise<string>;

  private st: Storage;
  private ws: string;
  private clientId: string;
  private clientSecret: string;
  private now: () => number;

  constructor(st: Storage, ws: string, clientId: string, clientSecret: string, now: () => number = Date.now) {
    this.st = st;
    this.ws = ws;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.now = now;
  }

  private row(): TokenRow | undefined {
    return this.st.sql.exec("SELECT token, expires_at FROM channel_token WHERE kind = 'linear' AND ws = ?", this.ws).toArray()[0] as unknown as TokenRow | undefined;
  }

  /** The cached token; a new one when none is cached or it expires within a day (the old one is used if the mint fails). */
  async token(force = false): Promise<string> {
    const row = this.row();
    if (!force && row && row.expires_at - this.now() > DAY_MS) return row.token;
    try {
      return await (this.minting ??= this.mint().finally(() => (this.minting = undefined)));
    } catch (e) {
      if (!force && row && row.expires_at > this.now()) return row.token;
      throw e;
    }
  }

  private async mint(): Promise<string> {
    const res = await fetch(OAUTH_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: SCOPES, client_id: this.clientId, client_secret: this.clientSecret }),
    });
    if (!res.ok) throw new LinearError(res.status, errorInfo(await res.text().catch(() => "")).code);
    const j = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
    if (typeof j?.access_token !== "string" || !j.access_token || typeof j.expires_in !== "number" || !(j.expires_in > 0)) throw new LinearError(0);
    // Plaintext in the DO's own SQLite; it never leaves the DO and is never logged.
    this.st.sql.exec(
      "INSERT INTO channel_token (kind, ws, token, expires_at) VALUES ('linear', ?, ?, ?) ON CONFLICT (kind, ws) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at",
      this.ws, j.access_token, this.now() + j.expires_in * 1000,
    );
    return j.access_token;
  }

  /** Linear answers a revoked or expired token with HTTP 400 and an "authentication error" in the GraphQL errors, not 401; that answer is returned as a 401 so every caller mints anew. */
  private async gql(token: string, query: string, variables?: unknown, signal?: AbortSignal): Promise<Response> {
    const res = await fetch(GRAPHQL_URL, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query, variables }), signal });
    if (res.status !== 400) return res;
    const text = await res.text();
    return new Response(text, { status: AUTH_ERROR_RE.test(text) ? 401 : FORBIDDEN_RE.test(text) ? 403 : 400 });
  }

  /** One mint after a 401 (auth error) or a 403 (FORBIDDEN), each at most once a day per workspace, on separate allowances (activity and query share them). */
  private remintAllowed(status: number | undefined): boolean {
    const col = status === 401 ? "reminted_at" : status === 403 ? "forbidden_reminted_at" : null;
    if (!col) return false;
    const at = this.st.sql.exec(`SELECT ${col} AS at FROM channel_token WHERE kind = 'linear' AND ws = ?`, this.ws).toArray()[0]?.at as number | null | undefined;
    if (at != null && this.now() - at <= DAY_MS) return false;
    this.st.sql.exec(`UPDATE channel_token SET ${col} = ? WHERE kind = 'linear' AND ws = ?`, this.now(), this.ws);
    return true;
  }

  /** Post one activity to a session: true when Linear took it. Never throws; a failure is logged by status. A 401 or 403 mints a new token, at most once a day. */
  async activity(sessionId: string, content: ActivityContent): Promise<boolean> {
    const mutation = "mutation($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }";
    const variables = { input: { agentSessionId: sessionId, content } };
    let status = 0;
    try {
      let res = await this.gql(await this.token(), mutation, variables);
      if (this.remintAllowed(res.status)) {
        res = await this.gql(await this.token(true), mutation, variables);
      }
      status = res.status;
      const j = res.ok ? ((await res.json().catch(() => null)) as { errors?: unknown; data?: { agentActivityCreate?: { success?: boolean } } } | null) : null;
      if (res.ok && (j?.errors || j?.data?.agentActivityCreate?.success !== true)) status = 422;
      if (status !== 200) logFailure("activity-failed", status, "api", res.ok ? undefined : errorInfo(await res.text().catch(() => "")));
    } catch (e) {
      logThrown("activity-failed", e);
    }
    return status === 200;
  }

  /** One GraphQL query or mutation with the app token; a 401 or 403 mints once a day, like activity(). The data, or null on any failure (logged by status). */
  private async query(q: string, variables: unknown, limit: number | AbortSignal = CHAT_TIMEOUT_MS): Promise<Record<string, any> | null> { // eslint-disable-line @typescript-eslint/no-explicit-any
    let status = 0;
    const signal = () => (typeof limit === "number" ? AbortSignal.timeout(limit) : limit);
    try {
      let res = await this.gql(await this.token(), q, variables, signal());
      if (this.remintAllowed(res.status)) {
        res = await this.gql(await this.token(true), q, variables, signal());
      }
      status = res.status;
      const j = res.ok ? ((await res.json().catch(() => null)) as { errors?: unknown; data?: Record<string, any> | null } | null) : null; // eslint-disable-line @typescript-eslint/no-explicit-any
      if (j && !j.errors && j.data) return j.data;
      if (res.ok) status = 422;
      logFailure("query-failed", status, "api", res.ok ? undefined : errorInfo(await res.text().catch(() => "")));
    } catch (e) {
      logThrown("query-failed", e);
    }
    return null;
  }

  private viewerFailedAt = 0;
  /** `limit`: the cap of the call, a time or a signal (a webhook's admission passes the core's deadline, D21). */
  async appUserId(limit?: number | AbortSignal): Promise<string | null> {
    const key = `linear_viewer:${this.ws}`;
    const hit = this.st.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0] as { value: string } | undefined;
    if (hit) return hit.value;
    if (this.now() - this.viewerFailedAt < 60_000) return null; // a failed lookup is not repeated for each stranger's event
    const id = (await this.query("query { viewer { id } }", {}, limit))?.viewer?.id;
    if (typeof id !== "string" || !id) {
      this.viewerFailedAt = this.now();
      return null;
    }
    this.st.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, id);
    return id;
  }

  /** Whether Linear user `user` is an active, non-guest person (not an app) who is a member of the team with key `key`. null when Linear cannot say. */
  async teamMember(user: string, key: string, limit?: number | AbortSignal): Promise<boolean | null> {
    const data = await this.query(
      "query($id: String!, $key: String!) { user(id: $id) { id active guest app teams(filter: { key: { eq: $key } }, first: 1) { nodes { key } } } }",
      { id: user, key },
      limit,
    );
    const u = data?.user;
    if (!u || u.id !== user || typeof u.active !== "boolean" || typeof u.guest !== "boolean" || typeof u.app !== "boolean" || !Array.isArray(u.teams?.nodes)) return null;
    return u.active && !u.guest && !u.app && u.teams.nodes.some((t: { key?: unknown }) => t?.key === key);
  }

  // ---- the reopen watch (./reopen.ts): each returns null on any failure (logged by status), so the caller fails the workspace and never acts on a partial read ----

  /** Started/unstarted issues of these teams delegated to `me`, with their last state changes (the 50 most recently updated). */
  async reopenIssues(teamKeys: string[], me: string): Promise<ReopenIssue[] | null> {
    const filter = { team: { key: { in: teamKeys } }, state: { type: { in: ["started", "unstarted"] } }, delegate: { id: { eq: me } } };
    const nodes = (await this.query(Q_REOPEN_ISSUES, { filter, first: 50 }))?.issues?.nodes;
    return Array.isArray(nodes) ? nodes : null;
  }

  /** The workspace's agent sessions, most recently updated first; truncated = more than SESSION_PAGES pages exist. */
  async sessions(): Promise<{ nodes: Session[]; truncated: boolean } | null> {
    const nodes: Session[] = [];
    let after: string | null = null;
    for (let p = 0; p < SESSION_PAGES; p++) {
      const page: { nodes?: Session[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string } } | undefined = (await this.query(Q_SESSIONS, { after }))?.agentSessions;
      if (!Array.isArray(page?.nodes)) return null;
      nodes.push(...page.nodes);
      if (!page.pageInfo?.hasNextPage) return { nodes, truncated: false };
      after = page.pageInfo.endCursor ?? null;
    }
    return { nodes, truncated: true };
  }

  /** The catch-up sweep's listing: sessions updated since `now` - 3 days, newest first, with their prompts (./sweep.ts). null on any failure, so the sweep never acts on a partial read. */
  async promptSweep(now: number): Promise<SweepSession[] | null> {
    const out = await this.sweepListing(now);
    const key = `sweep_fail_log:${this.ws}`; // in meta, so a restart does not log again within the hour
    const last = Number(this.st.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value ?? -Infinity);
    if (!out && !(now - last < SWEEP_FAIL_LOG_MS)) {
      this.st.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, String(now));
      console.log(JSON.stringify({ sweep: "listing-failed", ws: this.ws })); // no body: the query-failed line before it has the status
    }
    return out;
  }

  private async sweepListing(now: number): Promise<SweepSession[] | null> {
    const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
    const out: SweepSession[] = [];
    let after: string | null = null;
    for (let p = 0; p < SWEEP_PAGES; p++) {
      const page: { nodes?: any[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string } } | undefined = (await this.query(Q_SWEEP, { after }))?.agentSessions; // eslint-disable-line @typescript-eslint/no-explicit-any
      if (!Array.isArray(page?.nodes)) return null;
      for (const n of page.nodes) {
        const id = str(n?.id);
        const updatedAt = str(n?.updatedAt);
        const createdAt = str(n?.createdAt);
        if (!id || !updatedAt || !createdAt) return null;
        if (Date.parse(updatedAt) < now - SWEEP_WINDOW_MS) return out; // newest first: the rest is older
        const acts = n.activities?.nodes;
        if (!Array.isArray(acts)) return null;
        out.push({
          id, updatedAt, createdAt,
          issue: str(n.issue?.id) && str(n.issue?.identifier) ? { id: n.issue.id, identifier: n.issue.identifier } : null,
          creator: str(n.creator?.id),
          prompts: acts.flatMap((a) => (str(a?.id) && str(a?.createdAt) ? [{ id: a.id, createdAt: a.createdAt, user: str(a.user?.id), body: typeof a.content?.body === "string" ? a.content.body : "", signal: str(a.signal) }] : [])),
        });
      }
      if (!page.pageInfo?.hasNextPage) return out;
      after = page.pageInfo.endCursor ?? null;
    }
    return out;
  }

  /** Starts an active session of this app on the issue (and its comment thread): the id, or null on any failure. Linear creates no session for the app delegating an issue to itself. */
  async createSession(issueId: string): Promise<string | null> {
    const d = await this.query("mutation($input: AgentSessionCreateOnIssue!) { agentSessionCreateOnIssue(input: $input) { success agentSession { id } } }", { input: { issueId } });
    const id = d?.agentSessionCreateOnIssue?.agentSession?.id;
    return d?.agentSessionCreateOnIssue?.success === true && typeof id === "string" && id ? id : null;
  }

  // ---- the tracker (the core's signals watch): one issue per firing check, one comment when Kittu stops following it ----

  /** A new issue in the team with key `teamKey` (the team is looked up by key first; Linear's issueCreate takes its id): the issue's id, or null on any failure. Title and description are the
   * hub's fixed words. */
  async issueCreate(teamKey: string, title: string, description: string): Promise<string | null> {
    const team = (await this.query("query($key: String!) { teams(filter: { key: { eq: $key } }, first: 1) { nodes { id } } }", { key: teamKey }))?.teams?.nodes?.[0]?.id;
    if (typeof team !== "string" || !team) return null;
    const d = await this.query("mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id } } }", { input: { teamId: team, title, description } });
    const id = d?.issueCreate?.issue?.id;
    return d?.issueCreate?.success === true && typeof id === "string" && id ? id : null;
  }

  /** One comment on an issue; false on any failure. The body is the hub's fixed words. */
  async commentCreate(issueId: string, body: string): Promise<boolean> {
    const d = await this.query("mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }", { input: { issueId, body } });
    return d?.commentCreate?.success === true;
  }

  /** The issue as the reopen watch's start wants it: the description (else the title) and its last 10 comments, oldest first, as `<name>: <body>` (a comment without a user, an app or bot, is "someone").
   * null on any failure or when Linear does not know the issue. The text is the same trust level as a webhook's promptContext. */
  async issueBrief(id: string): Promise<{ id: string; identifier: string; title: string; text: string } | null> {
    const i = (await this.query(Q_BRIEF, { id }))?.issue;
    if (!i || typeof i.id !== "string" || typeof i.identifier !== "string" || typeof i.title !== "string") return null;
    const comments = (Array.isArray(i.comments?.nodes) ? i.comments.nodes : [])
      .filter((c: { body?: unknown }) => typeof c?.body === "string")
      .sort((a: { createdAt?: unknown }, b: { createdAt?: unknown }) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map((c: { body: string; user?: { name?: unknown } | null }) => `${typeof c.user?.name === "string" && c.user.name ? c.user.name : "someone"}: ${c.body}`);
    const text = `${typeof i.description === "string" && i.description.trim() ? i.description : i.title}${comments.length ? `\n\nComments (newest last):\n${comments.join("\n")}` : ""}`;
    return { id: i.id, identifier: i.identifier, title: i.title, text: text.slice(0, 20_000) };
  }
}

// ---- text going to Linear ----

export const LINEAR_ANSWER_MAX = 4000;
const CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const clean = (s: string): string => s.replace(CTRL, "").replace(/\r\n?/g, "\n");

type Link = NonNullable<Notice["links"]>[number];

/** The core's links that have the contract's shape; any other pair is ignored. */
const vouched = (links: Link[]): Link[] => links.filter((l) => /^[^\[\]()\n\r]+$/.test(l.label) && /^https:\/\/[^\s|<>()\[\]]+$/.test(l.url));
/** The exact text that renders as a link: matched whole, so the label is always the core's. */
const literal = (l: Link): string => `[${l.label}](${l.url})`;
/** A vouched link as posted: no `@` in its label mentions, and no `_` at a word's edge (`__init__.py`) reads as emphasis. */
const posted = (l: Link): string => literal({ label: l.label.replace(/@/g, "@\u200d").replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, "\\_"), url: l.url });

/** The only text that reaches Linear. Control characters out; every tag-like `<x` (tags, comments, autolinks) broken with a zero-width space and shown as text; Markdown images become their alt
 * text (and any `![` left, as in reference-style images, is broken so nothing renders as an image); links show their URL as text (`[t](u)` -> `t (u)`) and reference definitions are broken, so no
 * link hides its target; `@` mentions are neutralised with a zero-width joiner; cut to LINEAR_ANSWER_MAX. The one exception: the exact `[label](url)` of a link the core built
 * (`links`) stays a link. */
export function linearText(s: string, max = LINEAR_ANSWER_MAX, links: Link[] = []): string {
  const kept = vouched(links);
  // set aside before every pass; clean() left no NUL, so no text can forge a placeholder
  const t = kept
    .reduce((held, l, i) => held.replaceAll(literal(l), `\0${i}\0`), clean(s))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\(([^)\s]*)[^)]*\)/g, "$1 ($2)")
    .replace(/!\[/g, "!\u200b[")
    .replace(/^([ \t>*+\-\d.)]*)(\[(?:\\[\s\S]|[^\]\\])+\]:)/gm, "$1\u200b$2") // also inside a quote or list item, and with `\]` in its label
    .replace(/\]\(/g, "]\u200b(") // what the passes above left (nested brackets): break it, do not pattern-match it again
    .replace(/<(?=[A-Za-z/!])/g, "<\u200b") // every tag-like `<x` is shown as text, never rendered: `<issue>` stays visible, `<img ...>` cannot render
    .replace(/@/g, "@\u200d")
    .trim()
    .replace(/(!?)\0(\d+)\0/g, (_, bang: string, i: string) => {
      const l = kept[Number(i)]!;
      return `${bang && "!\u200b"}${posted(l)}`; // never an image
    });
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
