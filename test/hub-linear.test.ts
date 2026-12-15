// Linear intake for the supervisor: which sessions route, the hub's app token, the activities, and the diversion in ingest.
import { codeRef } from "../../../test/fake-github";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../../src/env";
import { parse } from "../../../src/conf";
import { LinearApp, SCOPES } from "../client.ts";
import { channel } from "../../../src/channels";
import type { ChannelEvent } from "../../../src/channel-contract";
import { routeOf } from "../../../src/ingest";
import { reopenEvent } from "../reopen.ts";
import linearChannel from "../index.ts";
import { sweepCheck } from "../sweep.ts";
import { queuedOfflineLine } from "../../../src/chat";
import { makeHub } from "../../../test/fakes";
import { type Call, calls, hmacHex, linearApi, LINEAR_GRAPHQL, LINEAR_TOKEN_URL, linearBody, mockFetch, rig, sendLinear, TENANT, type Rig } from "../../../test/helpers";

const OFFLINE = (route: string) => queuedOfflineLine(route);
let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(String(s)));
});
afterEach(() => vi.restoreAllMocks());

// The two workspaces as the hub's config holds them: routes only (a repo or hcproject line still parses, and routes nowhere)
const SPACE = "00000000-0000-4000-8000-000000000001";
const P = (n: number) => `0f000000-0000-4000-8000-00000000000${n}`;
const CONF = `max-threads 1\n\nworkspace alpha\nlinear ${TENANT} slug=alpha\nroute kittu=DEV fake acme/kittu workspace=${SPACE} project=${P(1)}\nroute alpha=OPS fake acme/alpha workspace=${SPACE} project=${P(2)}\n\nworkspace beta\nlinear org-g\nroute gamma=GAM fake acme/gamma workspace=${SPACE} project=${P(3)}\n`;
const STATE = parse(CONF).state!;
const context = (o: { id?: string; description?: string } = {}) => `<issue identifier="${o.id ?? "DEV-7"}">\n<title>Fix it</title>\n<description>${o.description ?? "do the thing"}</description>\n<team name="Engineering"/>\n</issue>`;
const created = (o: { session?: string; issue?: string; id?: string; labels?: string[]; description?: string; org?: string; context?: string | null; action?: string } = {}) => {
  return {
    type: "AgentSessionEvent",
    action: o.action ?? "created",
    organizationId: o.org ?? TENANT,
    webhookTimestamp: Date.now(),
    agentSession: { id: o.session ?? "sess-1", issue: { id: o.issue ?? "issue-1", identifier: o.id ?? "DEV-7", title: "Fix it", labels: { nodes: (o.labels ?? ["kittu"]).map((name) => ({ name })) } } },
    ...(o.context === null ? {} : { promptContext: o.context ?? context(o) }),
  };
};
/** A created session's webhook through the Linear channel's normalize, then the core's route (src/ingest.ts routeOf). */
const routed = async (j: object, state = STATE, ws = "alpha") => {
  const e = await channel("linear")!.normalize({}, JSON.stringify(j), j as never);
  if (e.type !== "ask") return { e, x: { reason: "not-an-ask" } as const };
  return { e, x: routeOf("linear", ws, e, state, false) };
};
const route = async (j: object, state = STATE, ws = "alpha") => {
  const { e, x } = await routed(j, state, ws);
  return "route" in x ? { title: e.title, text: e.text, route: x.route.name, runner: x.route.kind, ws: x.route.workspace, team: e.routeKey, ident: e.origin?.ref } : null;
};
describe("routing a created session", () => {
  it("routes a created session to the route of its team, whatever labels the issue carries", async () => {
    expect(await route(created({ id: "OPS-7" }))).toEqual({ title: "OPS-7 Fix it", text: context({ id: "OPS-7" }), route: "alpha", runner: "fake", ws: "alpha", team: "OPS", ident: "OPS-7" });
    expect(await route(created({ id: "OPS-7" }))).not.toBeNull();
    expect(await route(created({ id: "OPS-7", labels: ["bug", "other"] }))).not.toBeNull();
  });
  it("clips the text to 20 000 characters", async () => {
    expect((await route(created({ id: "OPS-7", description: "x".repeat(30_000) })))!.text).toHaveLength(20_000);
  });
  it("anything else, or any doubt, is not routable", async () => {
    const no = async (j: object) => expect(await route(j)).toBeNull();
    await no(created({ id: "ENG-7" }));
    await no(created({ id: "OPSX-7" }));
    await no(created({ id: "OPS-7", action: "prompted" }));
    await no(created({ id: "OPS-7", context: null }));
    await no(created({ id: "OPS-7", context: "" }));
    await no({ ...created({ id: "OPS-7" }), agentSession: { id: "s", issue: { id: "i", identifier: "OPS-7" } } }); // no title
    await no({ ...created({ id: "OPS-7" }), agentSession: { id: "s", issue: { identifier: "OPS-7", title: "T" } } }); // no issue id
    await no({ ...created({ id: "OPS-7" }), type: "Issue" });
  });
});

describe("a route", () => {
  const state = parse(`workspace alpha\nlinear alpha\nroute alpha=SV fake acme/alpha\n`).state!;
  const of = (identifier: string, ws: string) => routeOf("linear", ws, reopenEvent("s", "i1", { identifier, title: "Add it", text: "do it" }), state, false);
  it("routes its team's ticket to the route; a team with no route line routes nowhere; another workspace has no route for the team", () => {
    const x = of("SV-12", "alpha");
    expect("route" in x && [x.route.name, x.route.kind]).toEqual(["alpha", "fake"]);
    expect(reopenEvent("s", "i1", { identifier: "SV-12", title: "Add it", text: "do it" })).toMatchObject({ title: "SV-12 Add it", text: "do it", routeKey: "SV", origin: { ref: "SV-12" } });
    expect(of("DEV-1", "alpha")).toEqual({ reason: "no-team-route", team: "DEV" });
    expect(of("SV-12", "beta")).toEqual({ reason: "no-team-route", team: "SV" });
  });
});

describe("the reopen watcher's event (reopen.ts reopenEvent)", () => {
  const of = async (c: { identifier?: string; title?: string; description?: string; context?: string | null }) => {
    const j = { type: "AgentSessionEvent", action: "created", webhookTimestamp: 5, agentSession: { id: "s", issue: { id: "i1", identifier: c.identifier ?? "OPS-7", title: c.title ?? "Fix  it" } }, ...(c.context === null ? {} : { promptContext: c.context ?? c.description ?? "do it" }) };
    const fromWebhook = await routed(j);
    const fromIssue = reopenEvent("s", "i1", { identifier: j.agentSession.issue.identifier, title: j.agentSession.issue.title, text: j.promptContext ?? "" });
    const what = (e: ChannelEvent, x: ReturnType<typeof routeOf>) => ({ x, title: e.title, text: e.text, team: e.routeKey, ident: e.origin?.ref });
    return [what(fromWebhook.e, fromWebhook.x as never), what(fromIssue, routeOf("linear", "alpha", fromIssue, STATE, false))];
  };
  // (a webhook without an issue id is not an ask at all: the normalize tests in test/verify.test.ts; the watcher always has the issue's id)
  it("gives the same answer as the webhook on the same issue: title normalisation, identifier prefix, the 20 000 cut, no-description", async () => {
    for (const c of [{}, { title: "  a\n b\t\tc  " }, { title: "x".repeat(500) }, { description: "y".repeat(30_000) }, { identifier: "ENG-7" }, { identifier: "nope" }, { title: "  " }, { context: null }, { context: "  " }]) {
      const [a, b] = await of(c);
      expect(b, JSON.stringify(c).slice(0, 60)).toEqual(a);
    }
    expect((await of({ title: "  a\n b\t\tc  " }))[1]).toMatchObject({ title: "OPS-7 a b c", team: "OPS", ident: "OPS-7" });
    expect((await of({ context: null }))[1].x).toEqual({ reason: "no-description" });
  });
});

describe("routing: the config's routes", () => {
  const reasonOf = async (j: object, state = STATE) => { const { x } = await routed(j, state); return "reason" in x ? [x.reason, "team" in x ? x.team : undefined] : null; };

  it("a team has one route: its route", async () => {
    expect(await route(created())).toMatchObject({ route: "kittu", runner: "fake" });
  });
  it("the reasons: no route for the team, no description", async () => {
    expect(await reasonOf(created({ id: "ENG-1" }))).toEqual(["no-team-route", "ENG"]);
    expect(await reasonOf(created({ context: null }))).toEqual(["no-description", undefined]);
  });
  it("other teams and workspaces have their own routes", async () => {
    expect(await route(created({ id: "GAM-1" }))).toBeNull(); // GAM is the beta workspace's, this is alpha's
    expect(await route(created({ id: "GAM-1" }), STATE, "beta")).toMatchObject({ route: "gamma", runner: "fake" });
  });
});

describe("the app token", () => {
  const app = (now: () => number) => {
    const { state } = makeHub();
    return new LinearApp(state.storage as never, "alpha", "client-id", "client-secret", now);
  };

  it("is minted with the apps' scopes plus read by the client-credentials grant", async () => {
    expect(SCOPES).toBe("read,write,app:assignable,app:mentionable");
    mockFetch(linearApi().responder);
    expect(await app(Date.now).token()).toBe("lin_tok_1");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: LINEAR_TOKEN_URL, method: "POST" });
    expect(calls[0].headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ grant_type: "client_credentials", scope: "read,write,app:assignable,app:mentionable", client_id: "client-id", client_secret: "client-secret" });
  });

  it("is cached, minted again a day before it expires, and the old one serves if that mint fails", async () => {
    const api = linearApi();
    mockFetch(api.responder);
    const DAY = 24 * 3600_000;
    let now = 1_000_000;
    const a = app(() => now);
    await a.token();
    now += 28 * DAY; // two days left
    expect(await a.token()).toBe("lin_tok_1");
    expect(api.st.mints).toBe(1);
    now += DAY + 60_000; // under a day left
    expect(await a.token()).toBe("lin_tok_2");
    now += 29 * DAY + 60_000;
    mockFetch((c) => (c.url === LINEAR_TOKEN_URL ? new Response("no", { status: 503 }) : undefined));
    expect(await a.token()).toBe("lin_tok_2"); // the mint fails but the token has not expired
    now += DAY;
    await expect(a.token()).rejects.toThrow();
  });

  it("posts an activity with the exact GraphQL body and a bearer token", async () => {
    mockFetch(linearApi().responder);
    await app(Date.now).activity("sess-9", { type: "response", body: "done sv-3" });
    const post = calls.find((c) => c.url === LINEAR_GRAPHQL)!;
    expect(post.headers.get("authorization")).toBe("Bearer lin_tok_1");
    expect(JSON.parse(post.body)).toEqual({
      query: "mutation($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }",
      variables: { input: { agentSessionId: "sess-9", content: { type: "response", body: "done sv-3" } } },
    });
  });

  it("posts an elicitation with a body and an action with its action, parameter and result", async () => {
    mockFetch(linearApi().responder);
    const a = app(Date.now);
    await a.activity("s", { type: "elicitation", body: "which one?" });
    await a.activity("s", { type: "action", action: "Opened", parameter: "pull request", result: "https://x/pull/1" });
    const content = calls.filter((c) => c.url === LINEAR_GRAPHQL).map((c) => JSON.parse(c.body).variables.input.content);
    expect(content).toEqual([{ type: "elicitation", body: "which one?" }, { type: "action", action: "Opened", parameter: "pull request", result: "https://x/pull/1" }]);
  });

  it("Linear's 400 authentication error counts as a 401: an activity mints a new token and retries", async () => {
    // what Linear answers a revoked token with (seen live 2026-11-08: every alpha session fell back to the VM)
    const authError = () => Response.json({ errors: [{ message: "Authentication required, not authenticated", extensions: { type: "authentication error", code: "AUTHENTICATION_ERROR" } }] }, { status: 400 });
    const api = linearApi((c) => (c.headers.get("authorization") === "Bearer lin_tok_1" ? authError() : undefined));
    mockFetch(api.responder);
    await app(() => Date.now()).activity("s", { type: "thought", body: "one" });
    expect(api.st.mints).toBe(2);
    expect(api.posted()).toHaveLength(2);
    expect(logs).toEqual([]);
  });

  it("Linear's FORBIDDEN mints a new token once a day on its own allowance (a token minted before the app got the team), apart from the auth-error one", async () => {
    const forbidden = () => Response.json({ errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN", type: "forbidden" } }] }, { status: 400 });
    let now = 1_000_000;
    const api = linearApi((c) => (c.headers.get("authorization") === "Bearer lin_tok_1" || c.headers.get("authorization") === "Bearer lin_tok_2" && now > 2_000_000 ? forbidden() : undefined));
    mockFetch(api.responder);
    const a = app(() => now);
    await a.activity("s", { type: "thought", body: "one" }); // lin_tok_1 is forbidden, lin_tok_2 answers
    expect(api.st.mints).toBe(2);
    expect(logs).toEqual([]);
    now = 3_000_000; // lin_tok_2 is forbidden too, within the day: no third mint
    await a.activity("s", { type: "thought", body: "two" });
    expect(api.st.mints).toBe(2);
    expect(logs).toEqual(['{"linear":"activity-failed","status":403,"at":"api","code":"FORBIDDEN","why":"Forbidden"}']); // Linear's own message rides along
  });

  it("a 400 that is not an authentication error is a plain failure: no new token", async () => {
    const api = linearApi(() => Response.json({ errors: [{ message: "Variable $id got invalid value", extensions: { type: "graphql error" } }] }, { status: 400 }));
    mockFetch(api.responder);
    const a = app(() => Date.now());
    await a.activity("s", { type: "thought", body: "one" });
    expect(api.st.mints).toBe(1);
    expect(logs).toEqual(['{"linear":"activity-failed","status":400,"at":"api","code":"graphql error"}']); // a message outside the plain-sentence alphabet ($id) is never logged
  });

  it("a refused mint is logged as the mint's, with Linear's OAuth error code and nothing else from the answer", async () => {
    mockFetch((c) => (c.url === LINEAR_TOKEN_URL ? Response.json({ error: "invalid_client", error_description: "secret client-secret is wrong" }, { status: 400 }) : undefined));
    const a = app(() => Date.now());
    await a.activity("s", { type: "thought", body: "one" });
    expect(logs).toEqual(['{"linear":"activity-failed","status":400,"at":"mint","code":"invalid_client"}']);
  });

  it("a 401 mints a new token and retries once; a second 401 within a day is dropped without a new mint", async () => {
    let n = 0;
    const api = linearApi((c) => (c.headers.get("authorization") === "Bearer lin_tok_1" || n++ > 0 ? new Response(null, { status: 401 }) : undefined));
    mockFetch(api.responder);
    let now = Date.now();
    const a = app(() => now);
    await a.activity("s", { type: "thought", body: "one" });
    expect(api.st.mints).toBe(2);
    expect(api.posted()).toHaveLength(2);
    expect(logs).toEqual([]); // the retry went through
    // lin_tok_2 now gets a 401 too: within the day, nothing more is minted
    await a.activity("s", { type: "thought", body: "two" });
    await a.activity("s", { type: "thought", body: "three" });
    expect(api.st.mints).toBe(2);
    expect(logs).toEqual(['{"linear":"activity-failed","status":401,"at":"api"}', '{"linear":"activity-failed","status":401,"at":"api"}']);
    now += 25 * 3600_000;
    await a.activity("s", { type: "thought", body: "four" });
    expect(api.st.mints).toBe(3);
  });

  it("a failed post never throws and never logs a token, a secret or text", async () => {
    for (const bad of [() => new Response("x", { status: 500 }), () => Response.json({ errors: [{ message: "secret words" }] }), () => { throw new Error("offline lin_tok_1"); }]) {
      logs.length = 0;
      mockFetch(linearApi(bad as never).responder);
      await app(Date.now).activity("s", { type: "error", body: "body words" });
      expect(logs).toHaveLength(1);
      for (const w of ["lin_tok", "client-secret", "secret words", "body words", "offline"]) expect(logs[0]).not.toContain(w);
    }
    mockFetch((c) => (c.url === LINEAR_TOKEN_URL ? new Response("nope", { status: 400 }) : undefined));
    logs.length = 0;
    await app(Date.now).activity("s", { type: "thought", body: "x" });
    expect(logs).toEqual(['{"linear":"activity-failed","status":400,"at":"mint"}']);
  });
});

// ---- the diversion in ingest, through the Worker ----

// The served repos; the Linear orgs are CONF's `linear` lines (TENANT -> alpha, org-g -> beta)
const ON = {
  GITHUB_APP_ID: "1",
  GITHUB_APP_PRIVATE_KEY: "pem",
  LINEAR_CLIENT_ID__ALPHA: "cid", LINEAR_CLIENT_SECRET__ALPHA: "csecret",
} satisfies Partial<Env>;
/** A rig whose D1 holds the config above (routing is read from it). */
const seeded = (env: Partial<Env>, conf = CONF): Rig => {
  const x = rig(env, { seed: false });
  x.state.db.prepare("INSERT INTO version (id, created_at, by_email, note, rendered, sha256) VALUES (1, 't', 'e', 'n', ?, 'x')").run(conf);
  return x;
};

let r: Rig;
let api: ReturnType<typeof linearApi>;
beforeEach(() => {
  api = linearApi();
  mockFetch(api.responder);
  r = seeded(ON);
});
// each workspace's orgs verify only with its own suffixed secret; the default rig signs for alpha
const BETA_HOOK = "beta-hook";
const send = async (j: object, delivery = crypto.randomUUID()) => {
  const body = JSON.stringify(j);
  const beta = (j as { organizationId?: string }).organizationId !== TENANT && (j as { organizationId?: string }).organizationId !== "another-org";
  return beta ? r.call("/linear-webhook", { method: "POST", body, headers: { "linear-signature": await hmacHex(BETA_HOOK, body), "linear-delivery": delivery } }) : sendLinear(r, body, delivery);
};
const tasks = () => r.rows<Record<string, any>>("SELECT * FROM task ORDER BY seq"); // eslint-disable-line @typescript-eslint/no-explicit-any
const said = () => api.posted().map((p) => [p.agentSessionId, p.content.type, p.content.body]);

describe("a routable session", () => {
  it("becomes one task, and the session hears of it inside the request", async () => {
    expect((await send(created())).status).toBe(200);
    await r.done();
    expect(tasks()).toMatchObject([{ id: "sv-1", title: "DEV-7 Fix it", text: context(), criteria: "[]", repo: "", hc_project: "kittu", runner: "fake", src_kind: "linear", src_ws: "alpha", phase: "queued", src_thread: "sess-1", src_item: "issue-1", src_ref: "DEV-7" }]);
    expect(r.rows("SELECT kind FROM event")).toEqual([{ kind: "AgentSessionEvent.created" }]);
    // no connector granted the route's pool is online: the task waits, and its session hears so once (the Mac may sleep)
    expect(said()).toEqual([["sess-1", "thought", "Kittu took this; task sv-1."], ["sess-1", "thought", OFFLINE("kittu")]]);
    expect(r.state.alarm).not.toBeNull(); // the alarm starts it
  });

  it("a redelivery makes no second task and no second ack", async () => {
    await send(created(), "d1");
    await send(created(), "d2");
    await r.done();
    expect(tasks()).toHaveLength(1);
    expect(said().filter((x) => x[2].startsWith("Kittu took this"))).toHaveLength(1);
    expect(said()).toHaveLength(2); // the ack and the offline line, once each
  });

  it("another session on an issue with an unfinished task starts nothing and says so", async () => {
    await send(created({ session: "a" }));
    await send(created({ session: "b" }));
    await r.done();
    expect(tasks()).toHaveLength(1);
    expect(said()).toEqual([["a", "thought", "Kittu took this; task sv-1."], ["a", "thought", OFFLINE("kittu")], ["b", "response", "Kittu is already working on this as sv-1."]]);
    // once the task is over a new session is a new task
    r.state.db.exec("UPDATE task SET phase = 'done'");
    await send(created({ session: "c" }));
    expect(tasks().map((t) => t.id)).toEqual(["sv-1", "sv-2"]);
  });

  it("other teams and unparsable contexts get the reply, not a job; an org no `linear` line names is refused", async () => {
    await send(created({ session: "a", id: "ENG-1", issue: "i1" }));
    await send(created({ session: "c", context: null, issue: "i3" }));
    await send(created({ session: "d", org: "another-org", issue: "i4" }));
    await r.done();
    expect(tasks()).toEqual([]);
    expect(said().map((x) => x[0])).toEqual(["a", "c"]);
  });

  it("an actor the allowlist refuses and Linear says is no member is stored with the reason and no task is made", async () => {
    mockFetch(linearApi(user({})).responder);
    r = seeded({ ...ON, ALLOWED_ACTORS: "linear:someone-else" });
    await send({ ...created(), agentSession: { ...created().agentSession, creator: { id: "stranger" } } });
    await r.done();
    expect(tasks()).toEqual([]);
    expect(r.rows("SELECT ignored FROM event")).toEqual([{ ignored: "actor linear:stranger" }]);
  });

});

// Linear's answer to the membership query (hub.linearMember): `teams` are the keys the user is a member of
function user(o: { id?: string; active?: boolean; guest?: boolean; app?: boolean; teams?: readonly string[] }) {
  return (c: Call): Response | undefined => {
    if (!c.body.includes("teams(filter")) return undefined;
    const v = JSON.parse(c.body).variables as { id: string; key: string };
    const teams = (o.teams ?? []).filter((k) => k === v.key).map((key) => ({ key }));
    return Response.json({ data: { user: { id: o.id ?? v.id, active: o.active ?? true, guest: o.guest ?? false, app: o.app ?? false, teams: { nodes: teams } } } });
  };
}

describe("Linear team members pass the allowlist (a configured team, active, not a guest, not an app)", () => {
  const LIST = { ...ON, ALLOWED_ACTORS: "linear:U-listed,slack:UME" };
  const by = (creator: string, o: { session?: string; issue?: string; id?: string } = {}) => ({ ...created(o), agentSession: { ...created(o).agentSession, creator: { id: creator } } });
  const prompted = (u: string, activity: string) => ({ type: "AgentSessionEvent", action: "prompted", organizationId: TENANT, webhookTimestamp: Date.now(), agentSession: { id: "sess-1", creator: { id: "U-m" }, issue: { id: "issue-1", identifier: "DEV-7" } }, agentActivity: { id: activity, userId: u, body: "approve" } });
  const memberQueries = () => calls.filter((c) => c.url === LINEAR_GRAPHQL && c.body.includes("teams(filter")).length;
  const ignored = () => r.rows<{ ignored: string | null }>("SELECT ignored FROM event ORDER BY received_at").map((e) => e.ignored);

  it("a member of the issue's configured team starts a task and their prompt is let in, and the answer is read once for five minutes", async () => {
    mockFetch(linearApi(user({ teams: ["DEV"] })).responder);
    r = seeded(LIST);
    await send(by("U-m"));
    await send(prompted("U-m", "a1"));
    await r.done();
    expect(tasks()).toHaveLength(1);
    expect(ignored()).toEqual([null, null]);
    expect(r.rows("SELECT kind FROM event ORDER BY received_at")).toEqual([{ kind: "AgentSessionEvent.created" }, { kind: "AgentSessionEvent.prompted" }]);
    expect(memberQueries()).toBe(1);
    const q = JSON.parse(calls.find((c) => c.body.includes("teams(filter"))!.body).variables;
    expect(q).toEqual({ id: "U-m", key: "DEV" });
    const later = Date.now() + 5 * 60_000 + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await send(prompted("U-m", "a2"));
      expect(memberQueries()).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("a reply is judged by its writer: a non-member's prompt on a member's session is refused, a member's stop is honoured", async () => {
    mockFetch(linearApi((c) => user({ teams: JSON.parse(c.body || "{}").variables?.id === "U-m" ? ["DEV"] : [] })(c)).responder);
    r = seeded(LIST);
    await send(by("U-m"));
    await send(prompted("U-out", "a1"));
    await r.done();
    expect(ignored()).toEqual([null, "actor linear:U-out"]);
    expect(r.rows("SELECT COUNT(*) AS n FROM feedback")).toEqual([{ n: 0 }]);
    await send({ ...prompted("U-m", "a2"), agentActivity: { id: "a2", userId: "U-m", signal: "stop" } });
    await r.done();
    expect(r.rows("SELECT phase, blocker_reason FROM task")).toEqual([{ phase: "blocked", blocker_reason: "stopped" }]); // a stop pauses
  });

  it("a member of a team that only another workspace's config names is refused here without asking Linear (GAM is beta's; this org is alpha's)", async () => {
    mockFetch(linearApi(user({ teams: ["GAM"] })).responder);
    r = seeded(LIST);
    await send(by("U-m", { id: "GAM-1" }));
    await r.done();
    expect(tasks()).toEqual([]);
    expect(ignored()).toEqual(["actor linear:U-m"]);
    expect(memberQueries()).toBe(0);
  });

  it("a guest, an inactive user, an app, a member of another team and a member of an unconfigured team are refused", async () => {
    for (const [o, id] of [[{ guest: true, teams: ["DEV"] }, "DEV-7"], [{ active: false, teams: ["DEV"] }, "DEV-7"], [{ app: true, teams: ["DEV"] }, "DEV-7"], [{ teams: ["OPS"] }, "DEV-7"], [{ teams: ["ENG"] }, "ENG-1"]] as const) {
      mockFetch(linearApi(user(o)).responder);
      r = seeded(LIST);
      expect((await send(by("U-x", { id }))).status).toBe(200);
      await r.done();
      expect([tasks().length, ignored()]).toEqual([0, ["actor linear:U-x"]]);
    }
    expect(memberQueries()).toBe(0); // the unconfigured team (the last case) asks Linear nothing
  });

  it("a mismatched user in Linear's answer is no answer: 500, nothing stored", async () => {
    mockFetch(linearApi(user({ id: "U-other", teams: ["DEV"] })).responder);
    r = seeded(LIST);
    expect((await send(by("U-x"))).status).toBe(500);
    expect(r.rows("SELECT COUNT(*) AS n FROM event")).toEqual([{ n: 0 }]);
  });

  it("when Linear cannot say, the webhook answers 500 and stores nothing (Linear redelivers); a later answer lets the member in", async () => {
    mockFetch(linearApi((c) => (c.body.includes("teams(filter") ? new Response("down", { status: 500 }) : undefined)).responder);
    r = seeded(LIST);
    expect((await send(by("U-m"))).status).toBe(500);
    expect(r.rows("SELECT COUNT(*) AS n FROM event")).toEqual([{ n: 0 }]);
    mockFetch(linearApi(user({ teams: ["DEV"] })).responder);
    expect((await send(by("U-m"))).status).toBe(200);
    await r.done();
    expect(tasks()).toHaveLength(1);
  });

  it("without the workspace's Linear credentials nobody new is let in and Linear is not asked", async () => {
    mockFetch(linearApi(user({ teams: ["DEV"] })).responder);
    r = seeded({ ...LIST, LINEAR_CLIENT_ID__ALPHA: undefined, LINEAR_CLIENT_SECRET__ALPHA: undefined });
    expect((await send(by("U-m"))).status).toBe(200);
    expect([tasks().length, ignored(), memberQueries()]).toEqual([0, ["actor linear:U-m"], 0]);
  });

  it("a listed user needs no lookup, and with the list unset nobody is looked up", async () => {
    mockFetch(linearApi(user({})).responder);
    r = seeded(LIST);
    await send(by("U-listed"));
    r = seeded({ ...ON, ALLOWED_ACTORS: undefined });
    await send(by("anyone", { session: "s2", issue: "i2" }));
    await r.done();
    expect(memberQueries()).toBe(0);
  });
});

describe("several repositories and workspaces, through the Worker", () => {
  const MULTI = ON;

  it("each workspace has its own org, its own app credentials and its own token row", async () => {
    r = seeded({ ...MULTI, LINEAR_CLIENT_ID__BETA: "gid", LINEAR_CLIENT_SECRET__BETA: "gsecret", LINEAR_WEBHOOK_SECRET_JOBS__BETA: BETA_HOOK });
    await send(created({ session: "a", issue: "i1" }));
    await send(created({ session: "g", issue: "ig", org: "org-g", id: "GAM-1" }));
    await send(created({ session: "x", issue: "ix", org: "org-x", id: "GAM-2" }));
    await r.done();
    expect(tasks().map((t) => t.hc_project)).toEqual(["kittu", "gamma"]);
    expect(tasks().map((t) => t.src_ws)).toEqual(["alpha", "beta"]);
    const mints = calls.filter((c) => c.url === LINEAR_TOKEN_URL).map((c) => Object.fromEntries(new URLSearchParams(c.body)));
    expect(mints.map((m) => [m.client_id, m.client_secret])).toEqual([["cid", "csecret"], ["gid", "gsecret"]]);
    expect(r.rows("SELECT kind, ws FROM channel_token ORDER BY ws")).toEqual([{ kind: "linear", ws: "alpha" }, { kind: "linear", ws: "beta" }]);
    expect(said().filter((x) => !x[2].startsWith("Queued:")).map((x) => x[0])).toEqual(["a", "g"]);
  });

  it("an unreadable config fails the webhook (503, the sender retries): the workspace cannot be resolved, so nothing is accepted", async () => {
    r = seeded(MULTI);
    r.state.db.exec("DROP TABLE version");
    expect((await send(created())).status).toBe(503);
    await r.done();
    expect(tasks()).toEqual([]);
  });
});

describe("later events of a diverted session", () => {
  const prompted = (o: { signal?: string; session?: string } = {}) => ({ ...JSON.parse(linearBody({ action: "prompted", session: o.session ?? "sess-1", activity: "act-" + Math.random(), signal: o.signal })), organizationId: TENANT });

  it("a stop pauses the task (a queued one at once, and the session is told how to go on); a second stop changes nothing; the unassign cancels it", async () => {
    await send(created());
    await send(prompted({ signal: "stop" }));
    await r.done();
    expect(tasks()[0]).toMatchObject({ phase: "blocked", blocker_reason: "stopped" });
    const paused = ["sess-1", "response", 'sv-1 "DEV-7 Fix it" is paused. Reply here to continue it, or remove Kittu as the issue\'s delegate to cancel it.'];
    expect(said().at(-1)).toEqual(paused);
    await send(prompted({ signal: "stop" }));
    await r.done();
    expect(said().filter((x) => x[2] === paused[2])).toHaveLength(1);
    await send({ type: "AppUserNotification", action: "issueUnassignedFromYou", organizationId: TENANT, webhookTimestamp: Date.now(), notification: { issue: { id: "issue-1" } } });
    await r.done();
    expect(tasks()[0].phase).toBe("cancelled");
    expect(said().at(-1)).toEqual(["sess-1", "error", 'sv-1 "DEV-7 Fix it" was cancelled.']);
  });

  it("the issue's unassign notification cancels it at once, an active task too, and the session is told", async () => {
    await send(created());
    r.state.db.exec("UPDATE task SET phase = 'running'");
    await send({ type: "AppUserNotification", action: "issueUnassignedFromYou", organizationId: TENANT, webhookTimestamp: Date.now(), notification: { issue: { id: "issue-1" } } });
    await r.done();
    expect(tasks()[0]).toMatchObject({ phase: "cancelled" });
    expect(said()).toEqual([["sess-1", "thought", "Kittu took this; task sv-1."], ["sess-1", "error", 'sv-1 "DEV-7 Fix it" was cancelled.']]);
  });

  it("a prompt on a task that has no pull request to update is answered with a thought that says so, and stores no feedback", async () => {
    await send(created());
    await send(prompted());
    await send(prompted());
    await r.done();
    expect(said().slice(2)).toEqual([2, 3].map(() => ["sess-1", "thought", "Task sv-1 takes no reply yet: it has not started."])); // after the ack and the offline line
    expect(r.rows("SELECT COUNT(*) AS n FROM feedback")).toEqual([{ n: 0 }]);
  });

  it("with no feedback flag in the entry a prompt on a done task with a pull request is feedback (always on)", async () => {
    await send(created());
    r.state.db.exec("UPDATE task SET phase = 'done', pr_number = 4, pr_url = 'https://github.com/acme/kittu/pull/4'");
    await send(prompted());
    await r.done();
    expect(r.rows("SELECT task_id, source FROM feedback")).toEqual([{ task_id: "sv-1", source: "linear" }]);
    expect(said()).toEqual([["sess-1", "thought", "Kittu took this; task sv-1."]]);
  });

  it("an event of a session that is not a task's starts nothing", async () => {
    await send(created());
    await send(prompted({ session: "other" }));
    expect(tasks()).toHaveLength(1);
  });
});



// ---- no repository takes the ticket ----

describe("no repository takes the ticket", () => {
  let dms: string[];
  /** A rig whose hub records its DMs. `conf` is the D1 config. */
  const offRig = (env: Partial<Env> = {}, conf = CONF): Rig => {
    const x = rig({ ...ON, ...env }, { seed: false });
    x.state.db.prepare("INSERT INTO version (id, created_at, by_email, note, rendered, sha256) VALUES (1, 't', 'e', 'n', ?, 'x')").run(conf);
    dms = [];
    x.hub.svDeps = { code: codeRef(() => ({ listCheckRuns: async () => [] }) as never), dm: async (t) => void dms.push(t), hubUrl: "https://hub", limits: async () => ({ maxThreads: 1, costCap: 10, proactive: false }) };
    return x;
  };
  const cannot = () => dms.filter((d) => d.startsWith("Kittu cannot"));

  const reasons: [string, string, string, object, string, string][] = [
    ["no-team-route", "no-team-route", CONF, created({ id: "ENG-1", issue: "i-e" }), "no repository is configured for team ENG", "ENG-1"],
    ["no-description", "no-description", CONF, created({ id: "DEV-4", issue: "i-d", context: null }), "the ticket has no description Kittu can read", "DEV-4"],
  ];

  for (const [title, reason, conf, event, words, id] of reasons) {
    it(`${title}: the session gets the fixed reply and one DM, and no task is made`, async () => {
      r = offRig({}, conf);
      expect((await send(event)).status).toBe(200);
      await r.done();
      expect(tasks()).toEqual([]);
      expect(said()).toEqual([["sess-1", "response", `Kittu cannot take this ticket: ${words}.`]]);
      expect(cannot()).toEqual([`Kittu cannot take ${id}: ${words}. https://hub`]);
      expect(r.rows<{ ignored: string }>("SELECT ignored FROM event")[0].ignored).toMatch(new RegExp(`^no route ${reason}`));
      expect(logs.filter((l) => l.includes('"route":"/linear-webhook"')).map((l) => JSON.parse(l).noroute)).toEqual([reason]); // the reason is on the webhook line
      expect(JSON.stringify(said())).not.toMatch(/label|kittu"/i); // no label name is ever repeated
    });
  }

  it("a config that cannot be read answers 503 and stores nothing, so the webhook is retried", async () => {
    r = offRig();
    r.state.db.exec("DROP TABLE version");
    expect((await send(created({ id: "OPS-5", issue: "i-5" }))).status).toBe(503);
    await r.done();
    expect([tasks(), said(), cannot()]).toEqual([[], [], []]);
    expect(r.rows("SELECT id FROM event")).toEqual([]);
  });

  it("an unnamed org is refused; a workspace with no app secrets is still served, it only cannot be answered", async () => {
    r = offRig();
    expect((await send(created({ session: "x", issue: "ix", org: "another-org", id: "ENG-1" }))).status).toBe(401); // named by no `linear` line: an unknown workspace, refused
    await r.done();
    expect([tasks(), said(), cannot()]).toEqual([[], [], []]);
    r = offRig({ LINEAR_CLIENT_SECRET__ALPHA: undefined }); // no app secrets: the ticket still becomes a task, no activity can be posted
    expect((await send(created({ id: "DEV-9" }))).status).toBe(200);
    await r.done();
    expect(tasks()).toMatchObject([{ id: "sv-1" }]);
    expect(said()).toEqual([]);
  });

  it("a session routes by its team alone: the team's route takes it whatever labels the issue carries", async () => {
    r = offRig();
    await send(created({ labels: ["bug", "sandbox-two"] }));
    await r.done();
    expect(tasks()).toMatchObject([{ id: "sv-1", hc_project: "kittu", runner: "fake" }]);
    expect(said()).toEqual([["sess-1", "thought", "Kittu took this; task sv-1."]]);
    expect(cannot()).toEqual([]);
  });

  it("a redelivery of the same session answers once", async () => {
    r = offRig();
    const ev = created({ id: "ENG-3" });
    await send(ev, "d1");
    await send(ev, "d2");
    await r.done();
    expect(said()).toHaveLength(1);
    expect(cannot()).toHaveLength(1);
  });

  it("a prompt on a session that has no task gets the same reason (the one its created event got); join-only events and unknown sessions stay quiet", async () => {
    r = offRig();
    await send(created({ id: "ENG-3" }));
    await send({ ...JSON.parse(linearBody({ action: "prompted", session: "sess-1", activity: "act-1" })), organizationId: TENANT });
    await send({ ...JSON.parse(linearBody({ action: "prompted", session: "unknown-session", activity: "act-2" })), organizationId: TENANT });
    await send({ type: "Issue", action: "update", organizationId: TENANT, webhookTimestamp: Date.now(), data: { id: "issue-1" } });
    await r.done();
    expect(said().map((x) => x.slice(0, 2))).toEqual([["sess-1", "response"], ["sess-1", "response"]]);
    expect(new Set(said().map((x) => x[2]))).toEqual(new Set(["Kittu cannot take this ticket: no repository is configured for team ENG."]));
    expect(cannot()).toHaveLength(2);
  });

  it("a prompt on a session nothing is known about logs its id only", async () => {
    r = offRig();
    r.state.db.exec(`INSERT INTO event (id, received_at, source, kind, tenant) VALUES ('linear:ghost:created', 1, 'linear', 'AgentSessionEvent.created', '${TENANT}')`); // its `created` is stored, with no reason on record
    await send({ ...JSON.parse(linearBody({ action: "prompted", session: "ghost", activity: "act-1" })), organizationId: TENANT });
    await r.done();
    expect(logs.filter((l) => l.includes("noroute-unknown")).map((l) => JSON.parse(l))).toEqual([{ sv: "noroute-unknown", kind: "linear", thread: "ghost" }]);
    expect([said(), cannot()]).toEqual([[], []]);
  });
});

// ---- the catch-up sweep (sweep.ts) ----

describe("the catch-up sweep: Linear prompts no webhook delivered", () => {
  const MIN = 60_000;
  type Prompt = { id: string; at: number; user?: string; body?: string; signal?: string };
  /** Linear's answer to the sweep's listing: one session with these prompts (newest first, as Linear gives them). */
  const listing = (prompts: Prompt[], o: { session?: string; updatedAt?: number; createdAt?: number } = {}) => (c: Call): Response | undefined => {
    if (!c.body.includes("agentSessions(first: 25")) return undefined;
    return Response.json({ data: { agentSessions: {
      nodes: [{ id: o.session ?? "sess-1", createdAt: new Date(o.createdAt ?? Date.now() - 3600_000).toISOString(), updatedAt: new Date(o.updatedAt ?? Date.now()).toISOString(), creator: { id: "U-m" }, issue: { id: "issue-1", identifier: "DEV-7" },
        activities: { nodes: [...prompts].sort((a, b) => b.at - a.at).map((p) => ({ id: p.id, createdAt: new Date(p.at).toISOString(), signal: p.signal ?? null, user: { id: p.user ?? "U-m" }, content: { body: p.body ?? "please also do x" } })) } }],
      pageInfo: { hasNextPage: false, endCursor: null },
    } } });
  };
  const start = async (env: Partial<Env>, graphql: (c: Call) => Response | undefined, finish = true) => {
    api = linearApi(graphql);
    mockFetch(api.responder);
    r = seeded(env);
    await send({ ...created(), agentSession: { ...created().agentSession, creator: { id: "U-m" } } });
    await r.done();
    if (finish && tasks().length) r.state.db.exec("UPDATE task SET phase = 'done', phase_at = created_at + 1, finished_at = created_at + 1"); // a finished task takes a reply (a never-started one does not)
    return tasks()[0].created_at as number;
  };
  const sweep = (now: number) => sweepCheck(linearChannel, r.hub.host("linear"), r.env, now);
  const feedback = () => r.rows<{ source: string; ref: string; text: string }>("SELECT source, ref, body AS text FROM feedback ORDER BY rowid");

  it("a lost prompt older than 2 min is stored with the webhook's ref, so the late webhook is a duplicate; a younger one, and one from before the session, are left; one between the session and a later task is taken", async () => {
    let prompts: Prompt[] = [];
    let made = 0;
    const t0 = await start(ON, (c) => listing(prompts, { createdAt: made })(c));
    made = t0 - 10 * MIN; // the session is older than its task (the reopen watch re-created the task)
    const now = t0 + 30 * MIN;
    prompts = [{ id: "a00", at: made - MIN }, { id: "a0", at: t0 - MIN }, { id: "a1", at: t0 + MIN }, { id: "a2", at: now - MIN }];
    expect(await sweep(now)).toEqual({ sessions: 1, found: 2, failed: 0 });
    await r.done();
    expect(feedback()).toEqual([{ source: "linear", ref: "sess-1:prompted:a0", text: "please also do x" }, { source: "linear", ref: "sess-1:prompted:a1", text: "please also do x" }]);
    expect(r.rows("SELECT id, kind FROM event WHERE id LIKE '%prompted%' ORDER BY id")).toEqual([{ id: "linear:sess-1:prompted:a0", kind: "AgentSessionEvent.prompted" }, { id: "linear:sess-1:prompted:a1", kind: "AgentSessionEvent.prompted" }]);
    // the webhook arrives after all: a duplicate, nothing stored twice
    const late = { type: "AgentSessionEvent", action: "prompted", organizationId: TENANT, webhookTimestamp: Date.now(), agentSession: { id: "sess-1", creator: { id: "U-m" }, issue: { id: "issue-1", identifier: "DEV-7" } }, agentActivity: { id: "a1", userId: "U-m", body: "please also do x" } };
    expect((await send(late)).status).toBe(200);
    await r.done();
    expect(feedback()).toHaveLength(2);
    expect(logs.some((l) => l.includes('"duplicate":true'))).toBe(true);
    // the next run finds nothing new; the younger one is taken once it is 2 min old
    expect(await sweep(now)).toMatchObject({ found: 0 });
    expect(await sweep(now + 2 * MIN)).toMatchObject({ found: 1 });
    expect(feedback().map((f) => f.ref)).toEqual(["sess-1:prompted:a0", "sess-1:prompted:a1", "sess-1:prompted:a2"]);
    expect(r.rows("SELECT value FROM meta WHERE key = 'found:prompts'")).toEqual([{ value: "3" }]);
    // the listing asked Linear for prompts only, of the last 3 days
    expect(calls.find((c) => c.body.includes("agentSessions(first: 25"))!.body).toContain('filter: { type: { eq: \\"prompt\\" }, createdAt: { gt: \\"-P3D\\" } }');
  });

  it("the same actor rules as the webhook: a non-member's prompt is stored as ignored and feeds nothing (no find); a member's is let in", async () => {
    let prompts: Prompt[] = [];
    const member = (c: Call) => {
      if (!c.body.includes("teams(filter")) return undefined;
      const id = JSON.parse(c.body).variables.id as string;
      return Response.json({ data: { user: { id, active: true, guest: false, app: false, teams: { nodes: id === "U-m" ? [{ key: "DEV" }] : [] } } } });
    };
    const t0 = await start({ ...ON, ALLOWED_ACTORS: "linear:U-listed" }, (c) => listing(prompts)(c) ?? member(c));
    expect(tasks()).toHaveLength(1); // U-m is a member of DEV: the created session was let in
    prompts = [{ id: "a1", at: t0 + MIN, user: "U-out" }, { id: "a2", at: t0 + 2 * MIN, user: "U-m" }];
    expect(await sweep(t0 + 30 * MIN)).toMatchObject({ found: 1, failed: 0 });
    expect(r.rows("SELECT id, ignored FROM event WHERE id LIKE '%prompted%' ORDER BY id")).toEqual([{ id: "linear:sess-1:prompted:a1", ignored: "actor linear:U-out" }, { id: "linear:sess-1:prompted:a2", ignored: null }]);
    expect(feedback().map((f) => f.ref)).toEqual(["sess-1:prompted:a2"]);
  });

  it("a lost stop pauses the task", async () => {
    let prompts: Prompt[] = [];
    const t0 = await start(ON, (c) => listing(prompts)(c), false); // still queued
    prompts = [{ id: "a-stop", at: t0 + MIN, signal: "stop", body: "" }];
    expect(await sweep(t0 + 30 * MIN)).toMatchObject({ found: 1 });
    await r.done();
    expect(tasks()).toMatchObject([{ phase: "blocked", blocker_reason: "stopped" }]);
  });

  it("a failed listing stores nothing, counts the workspace as failed and logs one line an hour; a session with no hub task, or one updated over 3 days ago, is not read", async () => {
    let answer: (c: Call) => Response | undefined = (c) => (c.body.includes("agentSessions(first: 25") ? new Response("down", { status: 500 }) : undefined);
    const t0 = await start(ON, (c) => answer(c));
    const failLines = () => logs.filter((l) => l.includes('"listing-failed"'));
    expect(await sweep(t0 + 30 * MIN)).toEqual({ sessions: 0, found: 0, failed: 1 });
    expect(await sweep(t0 + 35 * MIN)).toEqual({ sessions: 0, found: 0, failed: 1 });
    expect(failLines()).toEqual(['{"sweep":"listing-failed","ws":"alpha"}']);
    await sweep(t0 + 91 * MIN);
    expect(failLines()).toHaveLength(2);
    answer = listing([{ id: "a1", at: t0 + MIN }], { session: "sess-other" });
    expect(await sweep(t0 + 30 * MIN)).toEqual({ sessions: 0, found: 0, failed: 0 });
    answer = listing([{ id: "a1", at: t0 + MIN }], { updatedAt: t0 - 4 * 24 * 60 * MIN });
    expect(await sweep(t0 + 30 * MIN)).toEqual({ sessions: 0, found: 0, failed: 0 });
    expect(feedback()).toEqual([]);
  });

  it("the daily digest counts the sweep's finds and the reopen watch's lost delegations once, then starts again from zero", async () => {
    let prompts: Prompt[] = [];
    const t0 = await start(ON, (c) => listing(prompts)(c));
    prompts = [{ id: "a1", at: t0 + MIN }];
    await sweep(t0 + 30 * MIN);
    r.state.db.exec("INSERT INTO meta (key, value) VALUES ('found:lost', '2')"); // what the reopen watch adds for its `lost` (test/reopen.test.ts)
    const dms: string[] = [];
    r.hub.svDeps = { code: codeRef(() => ({}) as never), dm: async (t) => void dms.push(t), limits: async () => ({ maxThreads: 1, costCap: 10, proactive: false }) };
    await r.hub.sv.digest(t0 + 31 * MIN);
    await r.hub.sv.digest(t0 + 32 * MIN);
    expect(dms).toEqual(["Kittu daily digest. 3 events Kittu found that no webhook delivered (1 replies, 2 lost delegations)."]);
  });

  it("the sweep is a watch: due at once after a start, then every 5 minutes", async () => {
    const t0 = await start(ON, listing([]));
    const listings = () => calls.filter((c) => c.body.includes("agentSessions(first: 25")).length; // one listing per run per workspace
    const ranAt = () => r.rows<{ value: string }>("SELECT value FROM meta WHERE key = 'watch:linear:sweep'").map((m) => m.value);
    r.state.db.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('watch:linear:sweep', '${r.hub.startedAt - 1}')`); // a run of the process before
    const before = listings();
    await r.hub.tick(t0 + 1000);
    await Promise.all(r.state.pending);
    await r.hub.tick(t0 + 2000);
    await Promise.all(r.state.pending);
    expect(ranAt()).toEqual([String(t0 + 1000)]);
    expect(listings() - before).toBe(1);
    await r.hub.tick(t0 + 1000 + 5 * MIN);
    await Promise.all(r.state.pending);
    expect(ranAt()).toEqual([String(t0 + 1000 + 5 * MIN)]);
    expect(listings() - before).toBe(2);
  });
});
