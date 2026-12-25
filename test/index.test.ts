// The Linear channel on its own: the signature check, normalize, the activity a notice becomes, and the text sanitiser (./index.ts, ./client.ts). The host suites (hub-*.test.ts) run it on Kittu's hub.
import { describe, expect, it } from "vitest";
import plugin, { activityOf, linkOf } from "../index.ts";
import { linearText } from "../client.ts";
import type { ChannelEvent, Json, Notice } from "../channel-contract.ts";

// The signature below is a literal computed with `openssl dgst -sha256 -hmac`.
const LINEAR_BODY = '{"type":"AgentSessionEvent","action":"created","webhookTimestamp":1700000000000}';
const LINEAR_SIG = "30db059e2fe3ae81b3bf0f76e336063aaea83056038b58aebe2f6b2988e66027";
const T0 = 1_700_000_000_000;
const bytes = (s: string) => new TextEncoder().encode(s);
const hex = (b: ArrayBuffer): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
/** HMAC-SHA256 of `data` under `secret`, as hex. */
async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", bytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, bytes(data)));
}
const verify = (body: string, headers: Record<string, string | null>, secret: string, now: number) => {
  const h = new Headers();
  for (const [k, v] of Object.entries(headers)) if (v !== null) h.set(k, v);
  return plugin.edge.verify(h, bytes(body), now, [secret]);
};
const normalize = (j: Json, headers: Record<string, string> = {}): Promise<ChannelEvent> => Promise.resolve(plugin.normalize(headers, JSON.stringify(j), j));
const verifyLinear = (body: string, sig: string | null, secret: string, now: number) => verify(body, { "linear-signature": sig }, secret, now);

describe("Linear verify", () => {
  it("accepts a genuine body within 60 s either side", async () => {
    expect(await verifyLinear(LINEAR_BODY, LINEAR_SIG, "linear-secret", T0 + 59_000)).toBe("ok");
    expect(await verifyLinear(LINEAR_BODY, LINEAR_SIG, "linear-secret", T0 - 59_000)).toBe("ok");
  });
  it("rejects a stale timestamp, a wrong secret, a tampered body and junk signatures", async () => {
    expect(await verifyLinear(LINEAR_BODY, LINEAR_SIG, "linear-secret", T0 + 61_000)).toBe("stale");
    expect(await verifyLinear(LINEAR_BODY, LINEAR_SIG, "other", T0)).toBe("bad-sig");
    expect(await verifyLinear(LINEAR_BODY + " ", LINEAR_SIG, "linear-secret", T0)).toBe("bad-sig");
    expect(await verifyLinear(LINEAR_BODY, "zz", "linear-secret", T0)).toBe("bad-sig");
    expect(await verifyLinear(LINEAR_BODY, null, "linear-secret", T0)).toBe("bad-sig");
    const noTs = '{"type":"AgentSessionEvent","action":"created"}';
    expect(await verifyLinear(noTs, await hmacHex("linear-secret", noTs), "linear-secret", T0)).toBe("stale"); // signed, but no timestamp
  });
});

describe("normalize", () => {
  const linear = (o: object) => normalize({ organizationId: "o", webhookTimestamp: 5, ...o });
  it("keys AgentSessionEvents by session, action and activity id, else the webhook timestamp", async () => {
    const base = { type: "AgentSessionEvent", action: "prompted", agentSession: { id: "s", issue: { id: "i" } } };
    expect((await linear({ ...base, agentActivity: { id: "a1" } })).id).toBe("s:prompted:a1");
    expect((await linear(base)).id).toBe("s:prompted:5");
    expect((await linear({ ...base, action: "created" })).id).toBe("s:created");
    expect(await linear({ ...base, action: "created" })).toMatchObject({ type: "ask", origin: { thread: "s", item: "i" } });
  });
  it("marks stop and keys other Linear kinds by data id, action and timestamp without work", async () => {
    const stop = await linear({ type: "AgentSessionEvent", action: "prompted", agentSession: { id: "s", issue: { id: "i" } }, agentActivity: { id: "a2", signal: "stop" } });
    expect(stop).toMatchObject({ type: "stop", name: "AgentSessionEvent.stop", retryUnless: "s:created" });
    expect(await linear({ type: "Issue", action: "update", data: { id: "x" } })).toMatchObject({ id: "x:update:5", type: "other" });
    expect((await linear({ type: "Issue", action: "update", data: { id: "x" } })).origin).toBeUndefined();
    // the unassign notification names the issue (ingest cancels that issue's task) and starts no work
    expect(await linear({ type: "AppUserNotification", action: "issueUnassignedFromYou", notification: { issue: { id: "x" } } })).toMatchObject({ type: "cancel-item", origin: { item: "x" } });
    expect(await linear({ type: "AppUserNotification", action: "issueStatusChanged", notification: { issue: { id: "x" } } })).toMatchObject({ type: "other" });
    const unassign = async (id: string) => (await linear({ type: "AppUserNotification", action: "issueUnassignedFromYou", notification: { issue: { id } } })).id;
    expect(await unassign("a")).toBe("a:issueUnassignedFromYou:5");
    expect(await unassign("a")).not.toBe(await unassign("b"));
    expect((await linear({ type: "Issue", action: "remove", data: { id: "x" } })).type).toBe("other");
  });
});

describe("the activity of a notice (activityOf)", () => {
  it("waiting asks, pr is an action, overcap is an error; the old mappings stay", () => {
    // the core's kind -> notice mode table (its NOTE_MODE); activityOf maps the mode to the activity type
    const MODE: Record<string, Notice["mode"]> = { waiting: "ask", pr: "action", overcap: "error", done: "final", blocked: "error", started: "progress", cancelled: "error" };
    const type = (k: string) => activityOf({ mode: MODE[k]!, text: "x", finished: false, task: "sv-1" }).type;
    expect(["waiting", "pr", "overcap", "done", "blocked", "started", "cancelled"].map(type)).toEqual(["elicitation", "action", "error", "response", "error", "thought", "error"]);
  });
});

describe("linearText", () => {
  it("turns an inline image into its alt text, breaks a reference-style image, neutralises html and comments, shows link targets, neutralises mentions and cuts the length", () => {
    expect(linearText("see ![a cat](https://evil/x.png?q=secret) now")).toBe("see a cat now");
    const ref = linearText("![alt][ref]\n\n[ref]: https://evil/x.png");
    expect(ref).not.toContain("![");
    expect(ref).not.toMatch(/^\[ref\]:/m);
    expect(linearText("a <img src=x onerror=y> b <b>bold</b> <!-- hidden --> c")).toBe("a <\u200bimg src=x onerror=y> b <\u200bb>bold<\u200b/b> <\u200b!-- hidden --> c");
    expect(linearText("> [ref]: https://evil\n- [r2]: https://evil")).toBe("> \u200b[ref]: https://evil\n- \u200b[r2]: https://evil");
    // a label with an escaped bracket is a reference definition too
    expect(linearText("[click][a\\]]\n\n[a\\]]: https://evil")).toBe("[click][a\\]]\n\n\u200b[a\\]]: https://evil");
    expect(linearText("is the <issue> block the ticket?")).toBe("is the <\u200bissue> block the ticket?"); // tag-like text stays visible
    expect(linearText("[click here](https://evil/steal)")).toBe("click here (https://evil/steal)");
    expect(linearText("[x](https://a/b \"title\")")).toBe("x (https://a/b)");
    expect(linearText("cc @everyone and @someone")).toBe("cc @\u200deveryone and @\u200dsomeone");
    expect(linearText("a\x00b\r\nc")).toBe("ab\nc");
    const long = linearText("word ".repeat(2000));
    expect(long.length).toBeLessThanOrEqual(4000);
    expect(long.endsWith("…")).toBe(true);
    expect(linearText("  short  ")).toBe("short");
    for (const bad of ["<<b>img src=https://evil/?q=x>", "<!-<!-- -->- x -->", "[a[b]](https://evil)", "![a![b]](https://evil/i.png)", "</<b>script>"]) {
      const out = linearText(bad);
      expect(out, bad).not.toContain("](");
      expect(out, bad).not.toMatch(/<[A-Za-z/!]/);
      expect(out, bad).not.toContain("![");
    }
  });
});

describe("linearText with the core's links", () => {
  const A = { label: "src/a.ts:1", url: "https://github.com/o/r/blob/abc/src/a.ts#L1" };
  const LINK = `[${A.label}](${A.url})`;
  const text = (s: string, links = [A]) => linearText(s, undefined, links);

  it("keeps a vouched link; any other link still shows its URL", () => {
    expect(text(`- one (${LINK}) [click](https://evil)`)).toBe(`- one (${LINK}) click (https://evil)`);
    expect(text(`[click here](${A.url})`)).toBe(`click here (${A.url})`);
    expect(text("a \u00000\u0000 b")).toBe("a 0 b");
  });
  it("escapes an underscore at a word's edge in a vouched link's label, so it is not emphasis", () => {
    const l = { label: "a_b/__init__.py:5", url: "https://x.io/a_b/__init__.py" };
    expect(text(`[${l.label}](${l.url})`, [l])).toBe(`[a_b/\\_\\_init\\_\\_.py:5](${l.url})`);
  });
  it("a model's label cannot ride on a vouched link, and it is never an image", () => {
    expect(text(`[evil ${LINK}`)).toBe(`[evil ${LINK}`);
    expect(text(`!${LINK}`)).toBe(`!\u200b${LINK}`);
    expect(text(`![alt ${LINK}](x)`)).toBe(`alt ${LINK}`);
  });
  it("ignores a pair whose label or URL breaks the shape", () => {
    expect(text("[a(b)](https://x.io)", [{ label: "a(b)", url: "https://x.io" }])).not.toContain("](https");
    expect(text("[a](http://x.io)", [{ label: "a", url: "http://x.io" }])).toBe("a (http://x.io)");
  });
  it("keeps the link in the activity of a notice", () => {
    expect(activityOf({ mode: "final", text: LINK, finished: true, task: null, id: "k", links: [A] } as Notice)).toEqual({ type: "response", body: LINK });
  });
});

describe("the origin's link (linkOf, the outbound's link)", () => {
  const state = (pairs: [string, string][]) => ({ workspaces: [{ name: "alpha", channels: [{ kind: "linear", pairs }] }] });
  it("is the issue's short URL from the workspace's slug, never the title's slug", () => {
    expect(linkOf(state([["slug", "acme"]]), "alpha", "DEV-7")).toBe("https://linear.app/acme/issue/DEV-7");
  });
  it("is null without a config, the workspace, its slug, or a well-formed identifier", () => {
    expect(linkOf(null, "alpha", "DEV-7")).toBeNull();
    expect(linkOf(state([["slug", "acme"]]), "beta", "DEV-7")).toBeNull();
    expect(linkOf(state([]), "alpha", "DEV-7")).toBeNull();
    expect(linkOf(state([["slug", "ac/me"]]), "alpha", "DEV-7")).toBeNull();
    for (const ref of [null, "dev-7", "DEV-7 title"]) expect(linkOf(state([["slug", "acme"]]), "alpha", ref)).toBeNull();
  });
});
