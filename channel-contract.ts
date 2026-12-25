// The channel contract: what a channel plugin (a webhook source that is also where its tasks' lines go) gives the core, and what the core gives it.
// Self-contained (no imports), as connector/src/adapter.ts is for the runner plugins: a plugin imports only this and web-platform APIs. Nothing here names a channel.
// Inbound (S3a): edge, tenant, normalize, admit. Outbound and the capabilities (S3b): outbound, codeHost, tracker, ownerDm, watches; the config's chat homes (S4): homeCheck; the PR conversation
// (S6): the code host's listComments and comment, the outbound's link. Every member here has a caller in the core; the core suites
// reach each one through the fake channel (hub/test/fake-channel.ts), so a member nobody calls fails the build.

/** A parsed JSON object body. */
export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The instance's vars and secrets, by name: a plugin reads only the names it declares (`secrets`, `vars`, its `webhookSecret`). */
export type Env = object;

/** One verified webhook, in the core's neutral terms. The core decides what it does: dedup, the actor rule, the task it belongs to, routing. */
export interface ChannelEvent {
  /** The dedup key without the kind prefix; stored as `<kind>:<id>`. */
  id: string;
  deliveryId: string | null;
  /** event.kind as stored. */
  name: string;
  /** The tenant id the body names (an organization, a team, an installation); "" for none. */
  tenant: string;
  type: "ask" | "reply" | "stop" | "cancel-item" | "other";
  /** "change": the ask routes by `routeKey` to a `route` line; "question": it goes to the chat home `homeKey` names. Absent: a change. */
  shape?: "change" | "question";
  /** thread: where replies come from and lines go (a session, a chat thread); item: the ticket (one open task per item); ref: a short human ref (a ticket's identifier); meta: the plugin's own
   * JSON, kept on the task. */
  origin?: { thread: string; item?: string | null; ref?: string; meta?: unknown };
  actor: string | null;
  /** Set by admit(): the actor passes the actor rule although ALLOWED_ACTORS does not list it (Kittu's own app user, a team member). */
  admitted?: boolean;
  /** A change's route key (a `route NAME=KEY` line's KEY). */
  routeKey?: string;
  /** A question's chat home key (a `chat NAME HOME` line's HOME, else the workspace's default home). */
  homeKey?: string;
  title?: string;
  text?: string;
  /** The event id (without the kind prefix) that must already be stored when no task matches: else nothing is stored and the webhook answers 503, so the sender delivers it again. */
  retryUnless?: string;
  /** Stored with this reason and never acted on. */
  ignored?: string;
  /** A code-host wake: the watched changes it names are read at once. */
  change?: { repo: string; number?: number; sha?: string; numbers?: number[]; reopened?: boolean };
  /** A watch to wake after the commit. */
  runWatch?: string;
}

/** A signature check's answer: `bad-sig` and `stale` are a 401. */
export type Verdict = "ok" | "bad-sig" | "stale";

/** The config, as much of it as a plugin reads: the workspaces' channel lines and the routes. */
export interface HostState {
  workspaces: { name: string; channels: { kind: string; tenant: string; pairs: [string, string][] }[] }[];
  routes: { name: string; workspace: string; team: string; kind: string; repo: string }[];
}

/** Where a task came from and where its lines go: the `origin` of the event that made it (src_thread, src_item, src_ref, src_meta). */
export interface Origin {
  thread: string;
  item: string | null;
  ref: string | null;
  /** The plugin's own JSON, as its normalize gave it (null for none). */
  meta: unknown;
}

/** One line the core sends to a task's origin. The core writes every word; the plugin renders it for its product (sanitises it, picks the activity type, adds its own answer line). */
export interface Notice {
  /** The core's key of the notice (`s<seq>` for a gate or a question, `done:r<round>`), for a plugin that posts at most once per key. */
  id?: string;
  /** ack: a webhook's acknowledgement; progress: any other fixed line; ask: a gate or a question waiting for the person; final: the task's answer; error: it stopped or failed; action: a step
   * the task took (`action`). */
  mode: "ack" | "progress" | "ask" | "final" | "error" | "action";
  /** Markdown: fixed words, or the lead's text in them (untrusted: the plugin sanitises it). */
  text: string;
  /** Posted instead when `text` renders to nothing in the channel (the lead's answer was only markup). */
  fallback?: string;
  /** Links the core built (an answer's citations). A plugin renders a link only where `text` holds the exact literal `[label](url)` of one of these, never by pattern, and
   * every other link as it would without them; a pair whose label has `[`, `]`, `(`, `)` or a line break, or whose url is not `https://` without spaces, `|`, `<`, `>`, brackets
   * or parentheses, is ignored. */
  links?: { label: string; url: string }[];
  /** The task is finished: a progress line is the last word, not a sign of life. */
  finished: boolean;
  action?: { label: string; parameter: string };
  task: string | null;
}

/** How a channel talks back to an origin of its own. */
export interface Outbound {
  /** Never throws; one try. false = nothing was delivered (a failure, or a text that renders to nothing). */
  notify(ws: string, origin: Origin, n: Notice): Promise<boolean>;
  /** The origin's own marks: `seen` (the question was picked up), `unseen` (that mark taken back), `done` (answered). Never throws. */
  mark?(ws: string, origin: Origin, m: "seen" | "unseen" | "done"): Promise<void>;
  /** A URL of the origin that names nothing private (a ticket's short URL, no title), for the fixed line a public pull request gets; null when there is none. Never throws. */
  link?(ws: string, origin: Origin): Promise<string | null>;
}

/** A failed code-host read: `code` "no-access" when the instance cannot read the repository at all (asked again hourly), `status` 404 when the change itself is gone. */
export interface CodeHostError {
  code?: "no-access";
  status?: number;
}

/** A code host: the changes (pull requests) a task's runner opened, read by the core's change watch. Reads throw a CodeHostError, or anything else for a failure to retry. */
export interface CodeHost {
  /** A change URL as `{repo, number}` (repo lower-cased), or null when it is not one of this host's. */
  parseChange(url: string): { repo: string; number: number } | null;
  getChange(repo: string, n: number): Promise<{ open: boolean; merged: boolean; headSha: string; private: boolean | null }>;
  /** Oldest first, at most 300 (the newest ones when there are more). `trusted`: the author's standing on the repository lets them ask for changes; `submittedAt` null = not submitted yet. */
  listReviews(repo: string, n: number): Promise<{ id: number; verdict: "changes" | "comment" | "other"; body: string; author: string; trusted: boolean; submittedAt: string | null }[]>;
  /** One review's line comments; `inReplyTo` = the comment it answers in a thread (null: it starts one). */
  listReviewComments(repo: string, n: number, review: number): Promise<{ body: string; path: string; line: number | null; inReplyTo: number | null }[]>;
  /** The latest checks of a ref: `failed` only for a real failure. */
  listChecks(repo: string, ref: string): Promise<{ name: string; done: boolean; failed: boolean }[]>;
  /** The change's conversation comments last updated at or after `since` (ISO 8601), oldest (lowest id) first, at most 300. `trusted`: as a review's; `self`: posted by this instance (one of its
   * own comments, never a person's). */
  listComments(repo: string, n: number, since: string): Promise<{ id: number; createdAt: string; body: string; author: string; trusted: boolean; self: boolean }[]>;
  /** One conversation comment on the change, posted as this instance; the host breaks mentions in `body` and caps it. "refused": the instance may read the repository but not comment on it (the
   * permission is not granted, or not accepted on the installation); "failed": anything else (one try). Never throws. */
  comment(repo: string, n: number, body: string): Promise<"ok" | "refused" | "failed">;
}

/** A tracker the core's own checks raise items in (the signals watch). */
export interface Tracker {
  /** A new item in the space `key` names (a `route` line's key): its id, or null on any failure. */
  raise(key: string, title: string, body: string): Promise<string | null>;
  /** One comment on an item; false on any failure. */
  comment(item: string, body: string): Promise<boolean>;
}

/** A task as the core shows it to a plugin. */
export interface HostTask {
  id: string;
  kind: string;
  phase: string;
  runner: string | null;
}

/** A plugin's periodic check, run by the core's alarm every `everyMs` (and at once after a start with `afterStart`; at once after a commit when an event's `runWatch` names it). */
export interface Watch {
  name: string;
  everyMs: number;
  afterStart?: boolean;
  ready(host: Host, env: Env): boolean;
  run(host: Host, env: Env, now: number): Promise<void>;
}

/** What the core gives a plugin. `sql` is the whole database, the handle the core uses: a plugin writes only its own tables (and meta keys of its own), and writes events only through `ingest`.
 * The digest counts the meta counters `found:prompts` and `found:lost`, which a watch adds to. */
export interface Host {
  sql: { exec(q: string, ...p: unknown[]): { toArray(): Record<string, unknown>[] } };
  /** The config the core last read, read again when stale; null while none is readable. */
  config(): Promise<HostState | null>;
  now(): number;
  /** One message to the owner (the workspace's own target when it has one). Never throws. */
  dm(text: string, ws?: string): Promise<void>;
  /** An event of this plugin's channel in workspace `ws`, through the core's one ingest (dedup, the actor rule, routing), its lines sent after the commit. Throws when no good config can be
   * read, or (nothing stored) when its `retryUnless` event is not stored yet. */
  ingest(ws: string, e: ChannelEvent): Promise<{ duplicate: boolean; task?: string }>;
  tasks: {
    /** The newest task of this channel's thread, whatever its phase. */
    byOrigin(ws: string, thread: string): HostTask | null;
    /** The unfinished task of this channel's item. */
    openByItem(ws: string, item: string): HostTask | null;
  };
  /** `p`, or a throw once `ms` have passed (`onTimeout` runs first: it aborts the work). */
  deadline<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T>;
}

/** A plugin's default export. */
export interface ChannelModule {
  kind: string;
  contract: 1;
  /** The product name in the core's fixed wording ("no <label> actors allowed"). */
  label: string;
  /** The webhook secret: `<name>__<WS>` per workspace (the workspace's name upper-cased, '-' as '_'), or `<name>` alone. */
  webhookSecret: { name: string; perWorkspace: boolean };
  /** Names only, for the secrets check and readiness. */
  secrets: string[];
  vars: string[];
  /** The instance has what this channel needs to serve at all (the per-workspace secrets are judged per request). */
  ready(env: Env): boolean;
  edge: {
    /** A request missing one is refused at the Worker before its body is read. */
    signatureHeaders: string[];
    /** The headers the Worker passes on to the object (the signature's among them). */
    forward: string[];
    /** Genuine under any one of `secrets` (the core picks them), and fresh at `now`. */
    verify(h: Headers, body: Uint8Array, now: number, secrets: string[]): Promise<Verdict>;
    /** The source's handshake: its answer, or undefined when the body is not one. Called only after a signature check passed. */
    challenge?(body: Uint8Array, h: Headers, now: number): Response | undefined;
  };
  /** The tenant id the body names (bounded); absent when the channel has one secret for everyone. */
  tenant?(j: Json): string;
  /** The verified body as one event; throws when it is not one (400 `bad-event`). `h` holds the forwarded headers, lower-cased. */
  normalize(h: Record<string, string>, body: string, j: Json): ChannelEvent | Promise<ChannelEvent>;
  /** Judges an event the plain actor rule may refuse (sets `admitted`), or sets `ignored`. Throws when it cannot tell: the webhook answers 500 and nothing is stored (the sender delivers it again);
   * the thrown value's `reason` is logged. Runs under the core's deadline; `signal` aborts with it. */
  admit?(host: Host, env: Env, ws: string, e: ChannelEvent, j: Json, signal: AbortSignal): Promise<ChannelEvent>;
  /** Lines to the channel's own origins (a channel with no origins of its own answers nothing). */
  outbound(host: Host, env: Env): Outbound;
  /** The code host this channel is (the first installed channel that offers one is the core's). */
  codeHost?(host: Host, env: Env): CodeHost;
  /** The tracker of workspace `ws`, or null without its credentials (the first installed channel that offers one is the core's). */
  tracker?(host: Host, env: Env, ws: string): Tracker | null;
  /** The owner's messages (the first installed channel that offers this is the core's; with none, a DM is only logged). */
  ownerDm?(env: Env): (text: string, ws?: string) => Promise<void>;
  /** The format of a chat home key (a `chat NAME HOME` line's HOME, what this channel's questions carry as `homeKey`): null when `key` is one, else what it must be ("must be ..."). The first
   * installed channel that offers this checks every home; with none, a home is any 1-64 characters with no space. */
  homeCheck?(key: string): string | null;
  watches?: Watch[];
}
