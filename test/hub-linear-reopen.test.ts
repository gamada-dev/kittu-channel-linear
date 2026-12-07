// The reopen watcher on the hub (the Linear channel's reopen watch, reopen.ts). Ports boat/test/reopen.test.mjs case for case (the pure rules in reopen.ts, the actions on a real hub
// with a fake Linear), plus the open-pull-request branch, the truncation guard and the cap.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { channel } from "../../../src/channels";
import { reopenCheck, PR_OPEN_RUNNER_TEXT, type Change, type ReopenIssue, type Session } from "../reopen.ts";
import { FakeGitHub, codeRef } from "../../../test/fake-github";
import { makeHub, rows, seedConfig, chans } from "../../../test/fakes";
import { calls, LINEAR_GRAPHQL, LINEAR_TOKEN_URL, mockFetch, type Call } from "../../../test/helpers";
import { fakeRoute } from "../../../test/fake-runner";

const ME = "me";
const SESSION_END = "2026-10-20T10:00:00.000Z";
const AFTER = "2026-10-21T09:00:00.000Z"; // a state change after the session ended
const NOW = Date.parse("2026-11-12T12:00:00.000Z");

const change = (id: string, createdAt: string, toType = "started", actor = "human"): Change => ({ id, createdAt, actor: { id: actor }, fromState: { type: "started" }, toState: { type: toType } });
const issue = (n: number, o: { type?: string; name?: string; history?: Change[]; updatedAt?: string } = {}): ReopenIssue => ({
  id: `id${n}`, identifier: `CYR-${n}`, updatedAt: o.updatedAt ?? AFTER, state: { type: o.type ?? "started", name: o.name ?? "In Progress" }, history: { nodes: o.history ?? [change(`h${n}`, AFTER)] },
});
const session = (n: number, status: string, updatedAt = SESSION_END, createdAt = "2026-10-20T08:00:00.000Z", id = `s${n}`): Session => ({ id, status, updatedAt, createdAt, issue: { id: `id${n}` } });
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();


// ---- the hub with a fake Linear ----

interface World {
  viewer: string;
  issues: ReopenIssue[];
  sessions: Session[];
  /** Linear answers 500 */
  down?: boolean;
  /** every page of the listing has a next page (a listing past the page cap) */
  endless?: boolean;
  /** the delegated-issue query answers 500 (the viewer still answers) */
  issuesDown?: boolean;
  /** the issue brief read (description + comments) answers 500 */
  briefDown?: boolean;
  /** agentSessionCreateOnIssue answers 500 */
  createDown?: boolean;
  /** agentSessionCreateOnIssue waits for this before it answers (the cron is suspended in that await) */
  gate?: Promise<void>;
  /** per issue id: the comments the brief returns */
  comments?: Record<string, object[]>;
  /** the issue ids agentSessionCreateOnIssue was called with */
  creates: string[];
}
const world = (_n: number, viewer = ME): World => ({ viewer, issues: [], sessions: [], creates: [] });

const CODE = "acme/kittu";
const ON = {
  GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "pem",
  LINEAR_CLIENT_ID__ALPHA: "cj", LINEAR_CLIENT_SECRET__ALPHA: "sj", LINEAR_CLIENT_ID__BETA: "cg", LINEAR_CLIENT_SECRET__BETA: "sg",
};
/** A route (since phase 3 the only route a ticket's team has). */
const route = (name: string, full: string, workspace: string, team: string) => fakeRoute(name, workspace, team, full, { required: [] });

let logs: string[];
let worlds: Record<string, World>;
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(String(s)));
  worlds = { alpha: world(1), beta: world(2, "me2") };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A Linear that tells the two workspaces apart by their token (the mint answers `tok-<client id>`). */
function linear(): void {
  const byToken: Record<string, string> = { "tok-cj": "alpha", "tok-cg": "beta" };
  mockFetch(async (c: Call) => {
    if (c.url === LINEAR_TOKEN_URL) return Response.json({ access_token: `tok-${new URLSearchParams(c.body).get("client_id")}`, token_type: "Bearer", expires_in: 30 * 24 * 3600 });
    if (c.url !== LINEAR_GRAPHQL) return undefined;
    const w = worlds[byToken[c.headers.get("authorization")!.slice(7)]];
    if (w.down) return new Response("{}", { status: 500 });
    const { query, variables } = JSON.parse(c.body) as { query: string; variables: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    const data = (d: object) => Response.json({ data: d });
    if (query.includes("viewer")) return data({ viewer: { id: w.viewer } });
    if (query.includes("issues(")) return w.issuesDown ? new Response("{}", { status: 500 }) : data({ issues: { nodes: w.issues } });
    if (query.includes("agentSessions")) {
      const from = Number(variables.after ?? 0);
      const nodes = w.sessions.slice(from, from + 100);
      const more = w.endless || from + 100 < w.sessions.length;
      return data({ agentSessions: { nodes, pageInfo: { hasNextPage: more, endCursor: String(from + 100) } } });
    }
    if (query.includes("agentSessionCreateOnIssue")) {
      w.creates.push(variables.input.issueId);
      const n = worlds.alpha.creates.length + worlds.beta.creates.length;
      await w.gate;
      if (w.createDown) return new Response("{}", { status: 500 });
      return data({ agentSessionCreateOnIssue: { success: true, agentSession: { id: `new-${n}` } } });
    }
    if (query.includes("comments(")) {
      if (w.briefDown) return new Response("{}", { status: 500 });
      const i = w.issues.find((x) => x.id === variables.id);
      return data({ issue: i ? { id: i.id, identifier: i.identifier, title: "Fix it", description: "do the thing", comments: { nodes: w.comments?.[i.id] ?? [] } } : null });
    }
    if (query.includes("agentActivityCreate")) return data({ agentActivityCreate: { success: true } });
    return undefined;
  });
}

const creates = (): { token: string; issue: string }[] =>
  calls.filter((c) => c.url === LINEAR_GRAPHQL && c.body.includes("agentSessionCreateOnIssue")).map((c) => ({ token: c.headers.get("authorization")!.slice(7), issue: JSON.parse(c.body).variables.input.issueId }));
const posted = () => calls.filter((c) => c.url === LINEAR_GRAPHQL && c.body.includes("agentActivityCreate")).map((c) => JSON.parse(c.body).variables.input as { agentSessionId: string; content: { type: string; body: string } });

/** A task of the code repo the retired link ran (runner NULL): what is left of one from phase 3 on. */
const linkTask = (r: { state: { db: { exec: (q: string) => void } } }, title = "t") =>
  r.state.db.exec(`INSERT INTO task (seq, id, title, text, criteria, repo, base, phase, phase_at, created_at, kind) VALUES (1, 'sv-1', '${title}', 'x', '[]', '${CODE}', 'main', 'queued', 1, 1, 'code')`);

/** `learned`: the workspaces whose first pass already learned (§6.2 of docs/channel-plugins-design.md); both by default, so a run acts. */
function rig(env: Partial<typeof ON> & Record<string, string> = {}, learned = ["alpha", "beta"]) {
  const { hub, state, env: hubEnv } = makeHub({ ...ON, ...env });
  for (const ws of learned) state.db.prepare("INSERT INTO meta (key, value) VALUES (?, '1')").run(`reopen_learned:${ws}`);
  seedConfig(state, {
    workspaces: [{ name: "alpha", channels: chans("org-j", null), chat: null }, { name: "beta", channels: chans("org-g", null), chat: null }],
    routes: [route("kittu", CODE, "alpha", "CYR"), route("b", "acme/b", "beta", "GAM")],
  });
  const gh = new FakeGitHub();
  hub.svDeps = { code: codeRef(() => gh), dm: async () => {}, limits: async () => ({ maxThreads: 1, costCap: 10, proactive: false }) };
  linear();
  const q = <T = Record<string, any>>(sql: string, ...p: unknown[]) => rows(state, sql, ...p) as T[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  return {
    hub, state, gh, q, env: hubEnv, run: () => reopenCheck(hub.host("linear"), hubEnv, NOW), marker: (id: string) => q("SELECT marker, phase, ws FROM reopen WHERE issue_id = ?", id)[0],
    tasks: () => q<{ id: string; phase: string; src_thread: string; src_item: string; text: string }>("SELECT id, phase, src_thread, src_item, text FROM task ORDER BY seq"),
  };
}
type Rig = ReturnType<typeof rig>;
const J = () => worlds.alpha;
const pending = (id: string, minutes: number, appUser = ME): Session => ({ ...session(1, "pending"), id, createdAt: minutesAgo(minutes), appUser: { id: appUser } });

describe("the hub's reopen run", () => {
  it("reopened after a complete session: the hub opens a session itself (the delegate is not touched), starts the task on it, sets the alarm and posts the ack; marker with the history id", async () => {
    const r = rig();
    J().issues = [issue(1)];
    J().sessions = [session(1, "complete")];
    const counts = await r.run();
    expect(counts).toMatchObject({ issues: 1, reopened: 1, lost: 0, pr_open: 0, failed: 0 });
    expect(creates()).toEqual([{ token: "tok-cj", issue: "id1" }]);
    expect(r.marker("id1")).toEqual({ marker: "h1", phase: "done", ws: "alpha" });
    expect(r.tasks()).toMatchObject([{ id: "sv-1", phase: "queued", src_thread: "new-1", src_item: "id1" }]);
    expect(r.state.alarm).not.toBeNull();
    expect(posted()).toEqual([{ agentSessionId: "new-1", content: { type: "thought", body: "Kittu took this; task sv-1." } }]);
    const filter = JSON.parse(calls.find((c) => c.body.includes("issues("))!.body).variables.filter;
    expect(filter).toEqual({ team: { key: { in: ["CYR"] } }, state: { type: { in: ["started", "unstarted"] } }, delegate: { id: { eq: ME } } });
    // one log line, counts only
    expect(logs.filter((l) => l.includes('"reopen"'))).toEqual([JSON.stringify({ reopen: counts })]);
    for (const t of ["tok-cj", "tok-cg"]) expect(logs.join("\n")).not.toContain(t);
  });

  it("the task text is the issue description and its comments, oldest first; a comment without a user (an app or bot) is 'someone'", async () => {
    const r = rig();
    J().issues = [issue(1)];
    J().sessions = [session(1, "complete")];
    J().comments = { id1: [{ body: "second", createdAt: "2026-10-21T10:00:00.000Z", user: { name: "Ada" } }, { body: "first", createdAt: "2026-10-21T09:00:00.000Z", user: null }] };
    expect(await r.run()).toMatchObject({ reopened: 1, failed: 0 });
    expect(r.tasks()[0].text).toBe("do the thing\n\nComments (newest last):\nsomeone: first\nAda: second");
  });

  it("a second run with the same state change does nothing; a newer one, once the first task is finished, opens another session", async () => {
    const r = rig();
    J().issues = [issue(1)];
    J().sessions = [session(1, "error")];
    await r.run();
    await r.run();
    expect(creates()).toHaveLength(1);
    r.state.db.exec("UPDATE task SET phase = 'done', finished_at = 1");
    await r.run();
    expect(creates()).toHaveLength(1); // the same marker
    J().issues = [issue(1, { history: [change("h2", "2026-10-22T09:00:00.000Z"), change("h1", AFTER)] })];
    await r.run();
    expect(creates()).toHaveLength(2);
    expect(r.marker("id1").marker).toBe("h2");
    expect(r.tasks()).toHaveLength(2);
  });

  it("lost delegation: no session -> a session is created, once (lost:none)", async () => {
    const r = rig();
    J().issues = [issue(1)];
    expect(await r.run()).toMatchObject({ lost: 1, reopened: 0 });
    expect(r.marker("id1").marker).toBe("lost:none");
    expect(r.q("SELECT value FROM meta WHERE key = 'found:lost'")).toEqual([{ value: "1" }]); // the daily digest counts it (D15)
    r.state.db.exec("UPDATE task SET phase = 'done', finished_at = 1");
    await r.run();
    expect(creates()).toHaveLength(1);
    expect(r.tasks()).toHaveLength(1);
  });

  it("lost delegation with our own pending session older than 30 min: that session is reused, no new one is created", async () => {
    const r = rig();
    J().issues = [issue(1)];
    J().sessions = [pending("sA", 45)];
    expect(await r.run()).toMatchObject({ lost: 1 });
    expect(creates()).toEqual([]);
    expect(r.marker("id1").marker).toBe("lost:sA");
    expect(r.tasks()).toMatchObject([{ src_thread: "sA" }]);
    expect(posted()).toEqual([{ agentSessionId: "sA", content: { type: "thought", body: "Kittu took this; task sv-1." } }]);
  });

  it("lost delegation with another app's pending session: a new session is created", async () => {
    const r = rig();
    J().issues = [issue(1)];
    J().sessions = [pending("sA", 45, "other-app")];
    expect(await r.run()).toMatchObject({ lost: 1 });
    expect(creates()).toHaveLength(1);
    expect(r.marker("id1").marker).toBe("lost:sA");
    expect(r.tasks()).toMatchObject([{ src_thread: "new-1" }]);
  });

  it("lost delegation with our pending session whose `created` event the allow-list refused: skipped, no session, no task, no marker, no budget used", async () => {
    const r = rig();
    r.state.db.prepare("INSERT INTO event (id, received_at, source, kind, tenant, ignored, delivery_id) VALUES ('linear:sA:created', 1, 'linear', 'AgentSessionEvent.created', 'org-j', 'actor linear:u1', 'd')").run();
    J().issues = [issue(1), ...[2, 3, 4, 5, 6].map((n) => issue(n))];
    J().sessions = [pending("sA", 45), ...[2, 3, 4, 5, 6].map((n) => session(n, "complete"))];
    const counts = await r.run();
    expect(counts).toMatchObject({ reopened: 5, lost: 0, failed: 0 }); // the refused one cost none of the 5
    expect(creates().map((c) => c.issue)).toEqual(["id2", "id3", "id4", "id5", "id6"]);
    expect(r.marker("id1")).toBeUndefined();
    expect(r.tasks().map((t) => t.src_item)).not.toContain("id1");
  });

  it("a young issue without a session is left alone", async () => {
    const r = rig();
    J().issues = [issue(1, { updatedAt: new Date(NOW - 3 * 60_000).toISOString() })];
    expect(await r.run()).toMatchObject({ issues: 1, lost: 0 });
    expect(creates()).toEqual([]);
  });

  it("caps at 5 actions per run, over both rules", async () => {
    const r = rig();
    J().issues = Array.from({ length: 8 }, (_, i) => issue(i + 1));
    J().sessions = [1, 2, 3, 4, 5, 6].map((n) => session(n, "complete")); // issues 7 and 8 have no session: lost
    const counts = await r.run();
    expect(creates()).toHaveLength(5);
    expect(counts).toMatchObject({ reopened: 5, lost: 0 });
    expect(r.q("SELECT COUNT(*) AS n FROM reopen")[0].n).toBe(5);
  });

  it("the cap is one for the whole run: the second workspace gets what is left", async () => {
    const r = rig();
    J().issues = [issue(1), issue(2), issue(3), issue(4)];
    J().sessions = [1, 2, 3, 4].map((n) => session(n, "complete"));
    worlds.beta.issues = [{ ...issue(9), id: "idG1", identifier: "GAM-9" }, { ...issue(10), id: "idG2", identifier: "GAM-10" }];
    worlds.beta.sessions = [{ ...session(9, "complete"), issue: { id: "idG1" } }, { ...session(10, "complete"), issue: { id: "idG2" } }];
    await r.run();
    expect(creates().filter((u) => u.token === "tok-cg").map((u) => u.issue)).toEqual(["idG1"]);
    expect(creates()).toHaveLength(5);
  });

  it("the open-hub-task issue is the hub's own business and is skipped", async () => {
    const r = rig();
    linkTask(r);
    r.state.db.exec("UPDATE task SET src_kind = 'linear', src_item = 'id1', src_ws = 'alpha' WHERE id = 'sv-1'"); // queued = unfinished
    J().issues = [issue(1)];
    expect(await r.run()).toMatchObject({ issues: 1, lost: 0, reopened: 0 });
    expect(creates()).toEqual([]);
  });

  it("the issue read failing: no session, no marker, no task, failed+1; the next run asks again", async () => {
    const r = rig();
    J().issues = [issue(1)];
    J().sessions = [session(1, "complete")];
    J().briefDown = true;
    expect(await r.run()).toMatchObject({ reopened: 0, failed: 1 });
    expect(creates()).toEqual([]);
    expect(r.q("SELECT * FROM reopen")).toEqual([]);
    expect(r.tasks()).toEqual([]);
    J().briefDown = false;
    expect(await r.run()).toMatchObject({ reopened: 1, failed: 0 });
    expect(creates()).toHaveLength(1);
  });

  it("the session create failing: the marker stays (the cause is not retried), no task, failed+1", async () => {
    const r = rig();
    J().issues = [issue(1)];
    J().sessions = [session(1, "complete")];
    J().createDown = true;
    expect(await r.run()).toMatchObject({ reopened: 0, failed: 1 });
    expect(r.marker("id1")).toEqual({ marker: "h1", phase: "done", ws: "alpha" });
    expect(r.tasks()).toEqual([]);
    J().createDown = false;
    await r.run();
    expect(creates()).toHaveLength(1);
  });

  it("an issue whose team routes nowhere: the new session gets the reason as a thought, no task", async () => {
    const r = rig();
    worlds.beta.issues = [{ ...issue(2), identifier: "ENG-2" }];
    worlds.beta.sessions = [session(2, "complete")];
    expect(await r.run()).toMatchObject({ reopened: 1, failed: 0 });
    expect(r.tasks()).toEqual([]);
    expect(posted()).toEqual([{ agentSessionId: "new-1", content: { type: "response", body: "Kittu cannot take this ticket: no repository is configured for team ENG." } }]);
  });

  it("each workspace is queried with its own token, its own teams and its own app user", async () => {
    const r = rig();
    J().issues = [issue(1)];
    J().sessions = [session(1, "complete")];
    worlds.beta.issues = [{ ...issue(2), identifier: "ENG-2" }];
    worlds.beta.sessions = [session(2, "complete")];
    await r.run();
    const filters = calls.filter((c) => c.body.includes("issues(")).map((c) => [c.headers.get("authorization"), JSON.parse(c.body).variables.filter.team.key.in, JSON.parse(c.body).variables.filter.delegate.id.eq]);
    expect(filters).toEqual([["Bearer tok-cj", ["CYR"], ME], ["Bearer tok-cg", ["GAM"], "me2"]]);
    expect(creates()).toEqual([{ token: "tok-cj", issue: "id1" }, { token: "tok-cg", issue: "id2" }]);
  });

  it("one workspace failing does not stop the other", async () => {
    const r = rig();
    J().down = true;
    worlds.beta.issues = [{ ...issue(2), identifier: "ENG-2" }];
    worlds.beta.sessions = [session(2, "complete")];
    const counts = await r.run();
    expect(counts).toMatchObject({ failed: 1, reopened: 1 });
    expect(creates().map((u) => u.token)).toEqual(["tok-cg"]);
  });

  it("a session listing past its page cap: an issue with no session is not touched (truncation guard); a full listing under the cap is read to its end", async () => {
    const r = rig();
    J().issues = [issue(1), issue(2)];
    J().sessions = Array.from({ length: 500 }, (_, i) => session(100 + i, "complete"));
    J().endless = true;
    expect(await r.run()).toMatchObject({ issues: 2, lost: 0 });
    expect(calls.filter((c) => c.body.includes("agentSessions"))).toHaveLength(5);
    expect(creates()).toEqual([]);
    J().endless = false;
    J().sessions = Array.from({ length: 250 }, (_, i) => session(100 + i, "complete"));
    expect(await r.run()).toMatchObject({ lost: 2 });
  });

  it("teams come from the D1 config: a workspace without a route is not queried", async () => {
    const r = rig();
    // the beta workspace leaves the config: it has no team left, so it is not queried for issues
    r.state.db.exec("UPDATE version SET rendered = 'workspace alpha\nlinear alpha\nroute a=CYR fake acme/kittu\n'");
    J().issues = [];
    await r.run();
    expect(calls.filter((c) => c.body.includes("issues(")).map((c) => c.headers.get("authorization"))).toEqual(["Bearer tok-cj"]);
  });

  describe("a reopened ticket whose pull request is still open", () => {
    const withTask = async (r: ReturnType<typeof rig>, prNumber: number | null = 5) => {
      linkTask(r, "Add a test");
      r.state.db.prepare("UPDATE task SET phase = 'done', finished_at = 1, pr_number = ?, src_kind = 'linear', src_item = 'id1', src_thread = 'sess-7', src_ws = 'alpha' WHERE id = 'sv-1'").run(prNumber);
      J().issues = [issue(1)];
      J().sessions = [session(1, "complete")];
    };

    it("phase 3: an old link task's open pull request never holds a re-delegation: GitHub is not read and a new runner task starts, whatever its PR state", async () => {
      for (const prNumber of [5, null]) {
        calls.length = 0;
        const r = rig();
        await withTask(r, prNumber);
        expect(await r.run()).toMatchObject({ reopened: 1, pr_open: 0, failed: 0 });
        expect(r.gh.pulls).toBe(0);
        expect(creates()).toHaveLength(1);
        expect(posted().map((p) => p.content.body)).toEqual(["Kittu took this; task sv-2."]); // the ack of the new task, not the PR-open reply
        expect(r.q("SELECT id, runner, hc_project FROM task WHERE id = 'sv-2'")).toEqual([{ id: "sv-2", runner: "fake", hc_project: "kittu" }]);
      }
    });

    it("an issue with no hub task at all (it never ran on the hub) opens a session", async () => {
      const r = rig();
      J().issues = [issue(1)];
      J().sessions = [session(1, "complete")];
      expect(await r.run()).toMatchObject({ reopened: 1 });
    });

    it("a runner task: the PR watch's row decides (no GitHub read); open answers the fixed reply with the `kittu:` line, merged opens a new session (D4 of docs/kittu-coordinator-design.md)", async () => {
      for (const state of ["open", "no-access", "merged", "unread"]) {
        calls.length = 0;
        const r = rig();
        r.state.db.exec(`INSERT INTO task (seq, id, title, text, criteria, repo, base, phase, phase_at, created_at, finished_at, kind, hc_project, workflow, runner, pr_url, src_kind, src_item, src_thread, src_ws)
          VALUES (1, 'sv-1', 'SV-1 Add a filter', 't', '[]', '', '', 'done', 1, 1, 1, 'code', 'alpha-dev', 'feature', 'fake', 'https://github.com/alpha-dev/alpha/pull/7', 'linear', 'id1', 'sess-7', 'alpha')`);
        // a row not read yet (checked_at NULL) cannot say: no marker, the next run asks again; no-access counts as open
        r.state.db.prepare("INSERT INTO remote_pr (task_id, repo, number, state, checked_at) VALUES ('sv-1', 'alpha-dev/alpha', 7, ?, ?)").run(state === "unread" ? "open" : state, state === "unread" ? null : 1);
        J().issues = [issue(1)];
        J().sessions = [session(1, "complete")];
        if (state === "unread") {
          expect(await r.run()).toMatchObject({ failed: 1, pr_open: 0, reopened: 0 });
          expect(creates()).toEqual([]);
          expect(posted()).toEqual([]);
        } else if (state !== "merged") {
          expect(await r.run()).toMatchObject({ pr_open: 1, reopened: 0 });
          expect(creates()).toEqual([]);
          expect(posted()).toEqual([{ agentSessionId: "sess-7", content: { type: "response", body: PR_OPEN_RUNNER_TEXT } }]);
          expect(PR_OPEN_RUNNER_TEXT).toContain("review with a comment starting `kittu:`");
        } else {
          expect(await r.run()).toMatchObject({ reopened: 1, pr_open: 0 });
          expect(creates()).toHaveLength(1);
        }
        expect(r.gh.pulls).toBe(0);
      }
    });

    it("the lost rule never reads the pull request: a lost delegation opens a session even with an open pull request", async () => {
      const r = rig();
      await withTask(r);
      J().sessions = [];
      expect(await r.run()).toMatchObject({ lost: 1, pr_open: 0 });
    });
  });
});

// ---- the webhook of a session the watcher opened, racing the watcher ----

describe("the watcher and the webhook for its own session", () => {
  /** A `created` webhook, through the Linear channel's normalize and admit and the core's ingest, as the hook does it. */
  const hook = async (r: Rig, o: { session: string; context?: string | null; issue?: string }) => {
    const j = {
      type: "AgentSessionEvent", action: "created", organizationId: "org-j", webhookTimestamp: String(NOW),
      agentSession: { id: o.session, issue: { id: o.issue ?? "id1", identifier: "CYR-1", title: "Fix it" } },
      ...(o.context === null ? {} : { promptContext: o.context ?? "do the thing" }),
    };
    const body = JSON.stringify(j);
    const e = await channel("linear")!.normalize({}, body, j);
    return r.hub.ingestEvent("linear", "alpha", await r.hub.admit("linear", "alpha", e, j));
  };
  const ignored = (r: Rig, session: string) => r.q<{ ignored: string | null }>("SELECT ignored FROM event WHERE session_id = ?", session)[0]?.ignored;
  /** Runs the watcher and, while it waits for Linear to create the session, the `during` step. */
  async function racing<T>(r: Rig, during: () => Promise<T>): Promise<{ out: T; counts: Awaited<ReturnType<Rig["run"]>> }> {
    let release!: () => void;
    J().gate = new Promise<void>((res) => (release = res));
    const run = r.run();
    await vi.waitFor(() => expect(creates()).toHaveLength(1));
    const out = await during(); // the webhook is stored before the watcher goes on
    release();
    return { out, counts: await run };
  }
  const reopened = (r: Rig) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    J().issues = [issue(1)];
    J().sessions = [session(1, "complete")];
    return r;
  };

  it("the webhook for the same session is ingested while the watcher waits: one task, one ack, and the watcher's start stops", async () => {
    const r = reopened(rig());
    const { out, counts } = await racing(r, () => hook(r, { session: "new-1" }));
    expect(counts).toMatchObject({ reopened: 1, failed: 0 });
    expect(out.notes).toMatchObject([{ kind: "ack", origin: { thread: "new-1" } }]);
    await r.hub.sendNotes(out.notes);
    expect(r.tasks()).toMatchObject([{ src_thread: "new-1" }]);
    expect(posted().map((p) => p.agentSessionId)).toEqual(["new-1"]); // one ack
  });

  it("the webhook for a different session of the issue is ingested while the watcher waits: one task, and the watcher's session gets the duplicate note", async () => {
    const r = reopened(rig());
    const { out } = await racing(r, () => hook(r, { session: "other-session" }));
    expect(out.task).toBe("sv-1");
    expect(r.tasks()).toMatchObject([{ src_thread: "other-session" }]);
    expect(posted()).toEqual([{ agentSessionId: "new-1", content: { type: "response", body: "Kittu is already working on this as sv-1." } }]);
  });

  it("the webhook arrives first and routes nowhere (no description): stored without a reply; the watcher then routes the issue itself and starts the task", async () => {
    const r = reopened(rig());
    const { out } = await racing(r, () => hook(r, { session: "new-1", context: null }));
    expect(out.notes).toEqual([]);
    expect(ignored(r, "new-1")).toBe("reopen watcher");
    expect(r.tasks()).toMatchObject([{ src_thread: "new-1" }]);
    expect(posted()).toEqual([{ agentSessionId: "new-1", content: { type: "thought", body: "Kittu took this; task sv-1." } }]);
  });

  it("the webhook arrives after the watcher started: no new task, no note", async () => {
    const r = reopened(rig());
    await r.run();
    const out = await hook(r, { session: "new-1" });
    expect(out.task).toBe("sv-1");
    expect(out.notes).toEqual([]);
    expect(r.tasks()).toHaveLength(1);
  });

  describe("the 10-minute check keeps the no-task replies quiet", () => {
    const withMarker = (r: Rig, minutesAgoMarker: number | null) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
      if (minutesAgoMarker !== null) r.state.db.prepare("INSERT INTO reopen (issue_id, marker, phase, ws, at) VALUES ('id1','h1','done','alpha',?)").run(NOW - minutesAgoMarker * 60_000);
      return r;
    };
    // (noident went with the link runner in phase 3: a route takes no ident-pattern)
    it("no route", async () => {
      const quiet = withMarker(rig(), 1);
      expect((await hook(quiet, { session: "s1", context: null })).notes).toEqual([]);
      expect(ignored(quiet, "s1")).toBe("reopen watcher");
      expect((await hook(withMarker(rig(), null), { session: "s1", context: null })).notes).toMatchObject([{ kind: "noroute", reason: "no-description" }]);
    });
    it("a task is still created: the check does not touch a session that routes", async () => {
      const out = await hook(withMarker(rig(), 1), { session: "s1" });
      expect(out.notes).toMatchObject([{ kind: "ack" }]);
    });
  });
});

describe("wiring", () => {
  it("nothing happens while the config cannot be read (no Linear call, no reopen log line)", async () => {
    const r = rig();
    r.hub.svDeps = undefined;
    r.state.db.exec("DROP TABLE version");
    J().issues = [issue(1)];
    expect(await r.run()).toBeNull();
    expect(calls.filter((c) => c.url === LINEAR_GRAPHQL || c.url === LINEAR_TOKEN_URL)).toEqual([]);
    expect(logs.filter((l) => l.includes('"reopen"'))).toEqual([]);
  });

  it("kicks at its end, so stored work starts without a webhook", async () => {
    const r = rig();
    J().issues = [issue(1)];
    J().sessions = [session(1, "complete")];
    const kick = vi.spyOn(r.hub as unknown as { kick: () => void }, "kick");
    await r.run(); // the check no longer kicks itself: the session it opens is ingested (host.ingest), and ingest kicks
    expect(kick).toHaveBeenCalledTimes(1);
  });

  it("a workspace without Linear secrets is not served", async () => {
    const r = rig({ LINEAR_CLIENT_SECRET__BETA: "" });
    worlds.beta.issues = [issue(2)];
    await r.run();
    expect(calls.filter((c) => c.headers.get("authorization") === "Bearer tok-cg")).toEqual([]);
  });

  it("the alarm's watch runs the hub's check, and only while the hub is configured", async () => {
    const on = rig();
    const ranAt = () => on.q<{ value: string }>("SELECT value FROM meta WHERE key = 'watch:linear:reopen'").map((m) => m.value); // written as the watch starts
    await on.hub.tick(Date.now());
    await Promise.all(on.state.pending);
    expect(ranAt()).toHaveLength(1);
    const first = ranAt();
    on.hub.env.GITHUB_APP_PRIVATE_KEY = "";
    await on.hub.tick(Date.now() + 10 * 60_000);
    await Promise.all(on.state.pending);
    expect(ranAt()).toEqual(first);
  });

  it("the markers table is in the baseline schema", () => {
    expect(rows(rig().state, "SELECT name FROM sqlite_master WHERE name = 'reopen'")).toEqual([{ name: "reopen" }]);
  });
});

describe("learn mode: a workspace's first pass on a new store (docs/channel-plugins-design.md §6.2)", () => {
  const learned = (r: Rig) => r.q<{ key: string }>("SELECT key FROM meta WHERE key LIKE 'reopen_learned:%' ORDER BY key").map((m) => m.key);

  it("with more than five delegated issues the first pass writes each issue's own marker (no cap), opens no session and posts nothing; the second pass acts only on a change made after it", async () => {
    const r = rig({}, []);
    J().issues = Array.from({ length: 8 }, (_, i) => issue(i + 1));
    J().sessions = [1, 2, 3, 4, 5, 6].map((n) => session(n, "complete")); // 1-6 would be reopened, 7 and 8 have no session: lost
    expect(await r.run()).toMatchObject({ issues: 8, learned: 8, reopened: 0, lost: 0, failed: 0 });
    expect(creates()).toEqual([]);
    expect(posted()).toEqual([]);
    expect(r.tasks()).toEqual([]);
    expect(r.q("SELECT issue_id, marker FROM reopen ORDER BY issue_id")).toEqual([
      ...[1, 2, 3, 4, 5, 6].map((n) => ({ issue_id: `id${n}`, marker: `h${n}` })),
      { issue_id: "id7", marker: "lost:none" },
      { issue_id: "id8", marker: "lost:none" },
    ]);
    expect(learned(r)).toEqual(["reopen_learned:alpha", "reopen_learned:beta"]);
    expect(r.q("SELECT value FROM meta WHERE key = 'found:lost'")).toEqual([]); // nothing was lost: the digest counts nothing

    // the second pass: issue 3 was moved again after the first pass; everything else is as it was
    J().issues[2] = issue(3, { history: [change("h3b", "2026-10-22T09:00:00.000Z"), change("h3", AFTER)] });
    expect(await r.run()).toMatchObject({ learned: 0, reopened: 1, lost: 0 });
    expect(creates()).toEqual([{ token: "tok-cj", issue: "id3" }]);
    expect(r.marker("id3").marker).toBe("h3b");
    expect(r.tasks()).toMatchObject([{ src_item: "id3" }]);
  });

  it("two workspaces where the first pass fails for one: only the other is learned, and the failed one learns at its next pass rather than acting", async () => {
    const r = rig({}, []);
    J().issues = [issue(1)];
    J().sessions = [session(1, "complete")];
    worlds.beta.issues = [{ ...issue(9), id: "idG1", identifier: "GAM-9" }];
    worlds.beta.sessions = [{ ...session(9, "complete"), issue: { id: "idG1" } }];
    worlds.beta.issuesDown = true;
    expect(await r.run()).toMatchObject({ learned: 1, failed: 1, reopened: 0 });
    expect(learned(r)).toEqual(["reopen_learned:alpha"]);
    expect(r.marker("idG1")).toBeUndefined();

    worlds.beta.issuesDown = false;
    expect(await r.run()).toMatchObject({ learned: 1, failed: 0, reopened: 0, lost: 0 });
    expect(creates()).toEqual([]);
    expect(posted()).toEqual([]);
    expect(r.marker("idG1")).toEqual({ marker: "h9", phase: "done", ws: "beta" });
    expect(learned(r)).toEqual(["reopen_learned:alpha", "reopen_learned:beta"]);
  });
});
