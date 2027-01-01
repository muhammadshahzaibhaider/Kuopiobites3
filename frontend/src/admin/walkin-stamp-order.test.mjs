import assert from "node:assert/strict";
import test from "node:test";
import { sortWalkInClaims } from "./walkin-stamp-order.ts";

const claim = (id, createdAt, status = "approved", decidedAt) => ({ id, createdAt, status, decidedAt });
test("latest request and approval land on page one; older entries move to later pages", () => {
  const rows = Array.from({length: 25}, (_, i) => claim("old-" + i, i + 1));
  const pending = claim("new", 30, "pending");
  let sorted = sortWalkInClaims([...rows, pending]);
  assert.equal(sorted[0].id, "new");
  assert.equal(sorted.slice(0, 12).length, 12);
  assert.equal(sorted[12].id, "old-13");
  assert.equal(sorted.length, 26);
  const delayed = {...rows[0], status: "approved", decidedAt: 31};
  sorted = sortWalkInClaims([...rows.slice(1), pending, delayed]);
  assert.deepEqual(sorted.slice(0,2).map(r=>r.id), ["old-0","new"]);
  assert.equal(new Set(sorted.map(r=>r.id)).size, 26);
  assert.deepEqual(sortWalkInClaims(JSON.parse(JSON.stringify(sorted))).map(r=>r.id), sorted.map(r=>r.id));
});
test("legacy rows use request time, decisions use actual time; ties are stable and input is unchanged", () => {
  const rows = [claim("b", 10), claim("a", 10), claim("pending", 20, "pending", 999), claim("rejected", 1, "rejected", 30)];
  assert.deepEqual(sortWalkInClaims(rows).map(r=>r.id), ["rejected","pending","a","b"]);
  assert.deepEqual(rows.map(r=>r.id), ["b","a","pending","rejected"]);
});
