import { describe, expect, it } from "vitest";
import { teamIssuer } from "../src/access";
import { AUD, accessToken, call, otherKey } from "./helpers";

// The Cloudflare Access gate on every API route. Fails closed: missing settings refuse everything.


const GATED: Array<[string, string]> = [
  ["GET", "/users"], ["GET", "/items"], ["GET", "/health"], ["GET", "/accounts"], ["GET", "/capacity"],
  ["GET", "/transactions"], ["GET", "/tags"], ["PUT", "/transactions/1/tags"],
  ["POST", "/link/token"], ["POST", "/link/exchange"], ["POST", "/link/token/update"],
  ["POST", "/link/reconnected"],
  ["GET", "/benefits"], ["PUT", "/benefits/cards/1"], ["PUT", "/benefits/marks"],
  ["GET", "/sync-request"], ["POST", "/sync-request"],
];

describe("Access gate", () => {
  it("leaves /healthz open without identity", async () => {
    const r = await call("/healthz", { token: null });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
  });

  it.each(GATED)("refuses %s %s without a token", async (method, path) => {
    expect((await call(path, { method, token: null })).status).toBe(403);
  });

  it("accepts a valid token", async () => {
    expect((await call("/users")).status).toBe(200);
  });

  it.each([
    ["wrong audience", { aud: "someone-else" }],
    ["wrong issuer", { iss: "https://evil.cloudflareaccess.com" }],
    ["expired", { exp: Math.floor(Date.now() / 1000) - 60 }],
    ["signed by another key", { key: otherKey }],
  ] as const)("refuses a token with %s", async (_, opts) => {
    const token = await accessToken({ email: "me@example.com" }, opts as any);
    expect((await call("/users", { token })).status).toBe(403);
  });

  it.each([
    ["no sign-in", null, {}, /no Cloudflare Access sign-in/],
    ["wrong audience", { aud: "someone-else" }, {}, /ACCESS_AUD/],
    ["wrong issuer", { iss: "https://evil.cloudflareaccess.com" }, {}, /ACCESS_TEAM_DOMAIN/],
    ["another key", { key: otherKey }, {}, /ACCESS_TEAM_DOMAIN/],
    ["expired", { exp: Math.floor(Date.now() / 1000) - 60 }, {}, /expired/],
    ["not allowed", {}, { ALLOWED_LOGINS: "spouse@example.com" }, /me@example\.com is not in ALLOWED_LOGINS/],
  ] as const)("says why it refused: %s", async (_, opts, envOverrides, why) => {
    const token = opts === null ? null : await accessToken({ email: "me@example.com" }, opts as any);
    const r = await call("/users", { token, envOverrides });
    expect(r.status).toBe(403);
    const { detail } = await r.json() as { detail: string };
    expect(detail).toMatch(/^forbidden: /);
    expect(detail).toMatch(why);
  });

  it("refuses state-changing requests started by another site, even when signed in", async () => {
    // Access adds the sign-in header to any request carrying its cookie, cross-site ones included.
    const put = { method: "PUT", body: JSON.stringify({ tags: ["x"] }) };
    const crossSite: Array<Record<string, string>> = [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }];
    for (const headers of crossSite) {
      const r = await call("/transactions/1/tags", { ...put, headers });
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ detail: "cross-site request refused" });
      expect((await call("/link/token", { method: "POST", headers, body: "{}" })).status).toBe(403);
    }
    // same-origin (or non-browser, no Origin) requests go through to the route
    const sameSite: Array<Record<string, string>> = [{ origin: "https://minty.example.workers.dev", "sec-fetch-site": "same-origin" }, {}];
    for (const headers of sameSite) {
      expect((await call("/transactions/999999/tags", { ...put, headers })).status).toBe(404);
    }
    // reads are unaffected (another site can't read the response anyway: no CORS headers)
    expect((await call("/users", { headers: { origin: "https://evil.example" } })).status).toBe(200);
  });

  it("refuses garbage and tokens without an email (e.g. service tokens)", async () => {
    expect((await call("/users", { token: "not.a.jwt" })).status).toBe(403);
    expect((await call("/users", { token: await accessToken({ common_name: "svc" }) })).status).toBe(403);
  });

  it("fails closed when Access isn't configured", async () => {
    for (const envOverrides of [{ ACCESS_TEAM_DOMAIN: "" }, { ACCESS_AUD: "" }, { ACCESS_TEAM_DOMAIN: " ", ACCESS_AUD: " " }]) {
      const r = await call("/users", { envOverrides });
      expect(r.status).toBe(403);
      expect((await r.json() as { detail: string }).detail).toMatch(/not configured/);
    }
  });

  it("applies the optional ALLOWED_LOGINS allow-list, case-insensitively", async () => {
    const envOverrides = { ALLOWED_LOGINS: " Me@Example.com , spouse@example.com " };
    expect((await call("/users", { envOverrides })).status).toBe(200);
    const stranger = await accessToken({ email: "stranger@example.com" });
    expect((await call("/users", { envOverrides, token: stranger })).status).toBe(403);
  });

  it("honours MINTY_DEV_NO_AUTH only on localhost", async () => {
    const envOverrides = { MINTY_DEV_NO_AUTH: "1", ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" };
    expect((await call("/users", { envOverrides, token: null, host: "http://localhost:8787" })).status).toBe(200);
    expect((await call("/users", { envOverrides, token: null, host: "http://127.0.0.1:8787" })).status).toBe(200);
    expect((await call("/users", { envOverrides, token: null })).status).toBe(403);   // workers.dev host
  });

  it("normalises the team domain", () => {
    expect(teamIssuer("minty")).toBe("https://minty.cloudflareaccess.com");
    expect(teamIssuer("minty.cloudflareaccess.com")).toBe("https://minty.cloudflareaccess.com");
    expect(teamIssuer("https://minty.cloudflareaccess.com/")).toBe("https://minty.cloudflareaccess.com");
    expect(teamIssuer("")).toBeNull();
    expect(AUD).toBe("test-aud");
  });

  it("has no HTTP sync endpoint", async () => {
    for (const path of ["/sync", "/internal/sync", "/api/sync"]) {
      for (const method of ["GET", "POST"]) {
        const r = await call(path, { method });
        expect(r.status).not.toBe(200);
      }
    }
  });
});
