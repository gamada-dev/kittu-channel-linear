// The reopen watch's pure rules (./reopen.ts decide, groupSessions): which ticket is re-triggered, with which marker.
import { describe, expect, it } from "vitest";
import { decide, groupSessions, LOST_MS, type Change, type ReopenIssue, type Session } from "../reopen.ts";

const ME = "me";
const SESSION_END = "2026-10-20T10:00:00.000Z";
const AFTER = "2026-10-21T09:00:00.000Z"; // a state change after the session ended
const BEFORE = "2026-10-20T09:00:00.000Z"; // a state change before it ended
const NOW = Date.parse("2026-11-12T12:00:00.000Z");

const change = (id: string, createdAt: string, toType = "started", actor = "human"): Change => ({ id, createdAt, actor: { id: actor }, fromState: { type: "started" }, toState: { type: toType } });
const issue = (n: number, o: { type?: string; name?: string; history?: Change[]; updatedAt?: string } = {}): ReopenIssue => ({
  id: `id${n}`, identifier: `CYR-${n}`, updatedAt: o.updatedAt ?? AFTER, state: { type: o.type ?? "started", name: o.name ?? "In Progress" }, history: { nodes: o.history ?? [change(`h${n}`, AFTER)] },
});
const session = (n: number, status: string, updatedAt = SESSION_END, createdAt = "2026-10-20T08:00:00.000Z", id = `s${n}`): Session => ({ id, status, updatedAt, createdAt, issue: { id: `id${n}` } });
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

describe("decide (the rules of kittu-catchup.mjs)", () => {
  const d = (i: ReopenIssue, ss: Session[], o: { truncated?: boolean; marked?: string } = {}) => decide(i, groupSessions(ss).get(i.id) ?? [], { me: ME, now: NOW, truncated: false, ...o });
  const skip = (why: string) => ({ act: "skip", why });

  it("reopened after a complete / error / stale session: the marker is the history id", () => {
    for (const status of ["complete", "error", "stale"]) expect(d(issue(1), [session(1, status)])).toEqual({ act: "reopen", marker: "h1" });
  });
  it("a session that got only a no-task reply (a response, so complete) lets a later state change start again; an active one (a thought) does not", () => {
    expect(d(issue(1), [session(1, "active")])).toEqual(skip("session-active"));
    expect(d(issue(1), [session(1, "complete")])).toEqual({ act: "reopen", marker: "h1" });
  });
  it("the same state change is not reopened twice; a newer one is", () => {
    expect(d(issue(1), [session(1, "error")], { marked: "h1" })).toEqual(skip("already"));
    expect(d(issue(1, { history: [change("h2", "2026-10-22T09:00:00.000Z"), change("h1", AFTER)] }), [session(1, "error")], { marked: "h1" })).toEqual({ act: "reopen", marker: "h2" });
  });
  it("a new session after the re-trigger (it ended later than the change) is not reopened", () => {
    expect(d(issue(1), [session(1, "complete", "2026-10-21T12:00:00.000Z", "2026-10-21T09:05:00.000Z"), session(1, "complete")])).toEqual(skip("before-session"));
  });
  it("a fresh pending session and active / awaitingInput sessions are skipped", () => {
    expect(d(issue(1), [session(1, "active")])).toEqual(skip("session-active"));
    expect(d(issue(3), [session(3, "awaitingInput")])).toEqual(skip("session-awaitingInput"));
    expect(d(issue(2), [{ ...session(2, "pending"), createdAt: minutesAgo(0) }])).toEqual(skip("young"));
  });
  it("a state change before the session ended is skipped", () => {
    expect(d(issue(1, { history: [change("h1", BEFORE)] }), [session(1, "complete")])).toEqual(skip("before-session"));
  });
  it("the app's own state changes do not count", () => {
    expect(d(issue(1, { history: [change("h1", AFTER, "started", ME)] }), [session(1, "complete")])).toEqual(skip("no-change"));
  });
  it("completed / canceled / backlog are skipped even if returned", () => {
    for (const type of ["completed", "canceled", "backlog"]) expect(d(issue(1, { type }), [session(1, "complete")])).toEqual(skip("state-type"));
  });
  it("In Review is skipped by name (any case), another started state is not", () => {
    expect(d(issue(1, { name: "In Review" }), [session(1, "complete")])).toEqual(skip("skip-state"));
    expect(d(issue(1, { name: "IN REVIEW" }), [])).toEqual(skip("skip-state")); // also for the lost rule
    expect(d(issue(2, { name: "Blocked" }), [session(2, "complete")])).toEqual({ act: "reopen", marker: "h2" });
  });
  it("lost delegation: no session, older than 30 minutes (the issue's updatedAt stands in), marker lost:none, once", () => {
    expect(d(issue(1), [])).toEqual({ act: "lost", marker: "lost:none" });
    expect(d(issue(1), [], { marked: "lost:none" })).toEqual(skip("already"));
    expect(d(issue(1, { updatedAt: minutesAgo(3) }), [])).toEqual(skip("young"));
    expect(d(issue(1, { updatedAt: new Date(NOW - LOST_MS).toISOString() }), [])).toEqual({ act: "lost", marker: "lost:none" });
  });
  it("lost delegation: a pending session older than 30 minutes acts once per session id; a newer pending session acts again; a real session ends it", () => {
    const pend = (id: string, minutes: number) => ({ ...session(1, "pending"), id, createdAt: minutesAgo(minutes) });
    expect(d(issue(1), [pend("sA", 5)])).toEqual(skip("young"));
    expect(d(issue(1), [pend("sA", 45)])).toEqual({ act: "lost", marker: "lost:sA" });
    expect(d(issue(1), [pend("sA", 45)], { marked: "lost:sA" })).toEqual(skip("already"));
    expect(d(issue(1), [pend("sB", 40), pend("sA", 90)], { marked: "lost:sA" })).toEqual({ act: "lost", marker: "lost:sB" });
    expect(d(issue(1), [session(1, "active", AFTER, minutesAgo(1)), pend("sA", 90)])).toEqual(skip("session-active"));
  });
  it("truncated session listing: 'no session' proves nothing (the lost rule does not fire); a seen pending session still counts", () => {
    expect(d(issue(1), [], { truncated: true })).toEqual(skip("truncated"));
    expect(d(issue(1), [{ ...session(1, "pending"), id: "sA", createdAt: minutesAgo(45) }], { truncated: true })).toEqual({ act: "lost", marker: "lost:sA" });
  });
});
