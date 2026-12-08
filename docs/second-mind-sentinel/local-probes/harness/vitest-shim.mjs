// Minimal vitest-compatible surface over node:test for local verification only.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
// Added by worker SENTINEL2: partial deep match (vitest toMatchObject semantics for plain data).
function partialMatch(actual, expected) {
  if (expected === null || typeof expected !== "object") return Object.is(actual, expected);
  if (actual === null || typeof actual !== "object") return false;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => partialMatch(actual[i], e));
  }
  return Object.keys(expected).every((k) => k in actual && partialMatch(actual[k], expected[k]));
}
function matchers(actual, negate = false) {
  const check = (cond, msg) => assert.ok(negate ? !cond : cond, msg);
  return {
    toBe: (e) => (negate ? assert.notStrictEqual(actual, e) : assert.strictEqual(actual, e)),
    toEqual: (e) => (negate ? assert.notDeepEqual(actual, e) : assert.deepEqual(actual, e)),
    toContain: (e) => check(typeof actual === "string" ? actual.includes(e) : Array.from(actual).includes(e), `contain ${String(e)}`),
    toBeInstanceOf: (c) => check(actual instanceof c, "instanceof"),
    toBeDefined: () => check(actual !== undefined, "defined"),
    toBeNull: () => check(actual === null, "null"),
    toBeTruthy: () => check(Boolean(actual), "truthy"),
    toBeFalsy: () => check(!actual, "falsy"),
    toBeGreaterThan: (n) => check(actual > n, "gt"),
    toBeGreaterThanOrEqual: (n) => check(actual >= n, "gte"),
    toBeLessThan: (n) => check(actual < n, "lt"),
    toBeLessThanOrEqual: (n) => check(actual <= n, "lte"),
    toHaveLength: (n) => check(actual.length === n, "length"),
    toMatchObject: (e) => check(partialMatch(actual, e), "matchObject"),
    toMatch: (re) => check(re instanceof RegExp ? re.test(actual) : String(actual).includes(re), "match"),
    toThrow: (m) => {
      let threw = false;
      let err;
      try { actual(); } catch (e) { threw = true; err = e; }
      check(threw && (m === undefined || (m instanceof RegExp ? m.test(String(err?.message)) : typeof m === "function" ? err instanceof m : String(err?.message).includes(m))), "throw");
    },
  };
}
export function expect(actual) {
  const m = matchers(actual);
  m.not = matchers(actual, true);
  m.rejects = { toThrow: async (x) => { await assert.rejects(actual, x instanceof RegExp ? x : undefined); }, toBeInstanceOf: async (c) => { await assert.rejects(actual, (e) => e instanceof c); }, toMatchObject: async (o) => { await assert.rejects(actual, (e) => partialMatch(e, o)); } };
  return m;
}
export { describe, it };
export const test = it;
