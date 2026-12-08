import assert from "node:assert/strict";
import test from "node:test";
import { checkFixFiles, checkFixStatement, checkReadQuery, fixTargetTable, redactRow } from "./supportSqlGuard";

test("the agent may run one plain read", () => {
  assert.deepEqual(checkReadQuery("SELECT id, status FROM events WHERE id = 5;"), { ok: true, sql: "SELECT id, status FROM events WHERE id = 5" });
  assert.equal(checkReadQuery("with x as (select 1) select * from x").ok, true);
  // updated_at isn't the UPDATE keyword
  assert.equal(checkReadQuery("select updated_at from users").ok, true);
});

test("anything that writes, chains or escapes is refused", () => {
  for (const sql of [
    "UPDATE events SET status = 'x' WHERE id = 1",
    "select 1; drop table users",
    "with d as (delete from riders returning *) select * from d",
    "select pg_sleep(30)",
    "select pg_read_file('/etc/passwd')",
    "select 1 -- comment",
    "select /* hi */ 1",
    "explain select 1",
    "select set_config('x','y',false)",
    "",
    42,
  ]) {
    assert.equal(checkReadQuery(sql).ok, false, String(sql));
  }
});

test("a data fix is one targeted write with an expected row count", () => {
  const ok = checkFixStatement("UPDATE registrations SET status = 'confirmed' WHERE id = 77", 1);
  assert.equal(ok.ok, true);
  assert.equal((ok as any).expectedRows, 1);
  assert.equal(checkFixStatement("delete from checkins", 3).ok, false, "DELETE needs WHERE");
  assert.equal(checkFixStatement("update riders set bib_number = null where id = 1; drop table riders", 1).ok, false);
  assert.equal(checkFixStatement("alter table riders add column x int", 1).ok, false);
  assert.equal(checkFixStatement("UPDATE riders SET x = 1 WHERE id = 1", 0).ok, false);
  assert.equal(checkFixStatement("UPDATE riders SET x = 1 WHERE id = 1", 501).ok, false);
  assert.equal(checkFixStatement("insert into rental_transponders (club_id, transponder_number) values (1, 'abc')", 1).ok, true);
});

test("a data fix can't touch accounts, tokens, roles or other protected tables", () => {
  for (const sql of [
    "UPDATE users SET name = 'x' WHERE id = 1",
    "update public.users set name = 'x' where id = 1",
    'UPDATE "users" SET name = \'x\' WHERE id = 1',
    "delete from session where sid = 'a'",
    "insert into rider_profile_managers (rider_id, rider_account_id) values (1, 2)",
    "update rider_accounts set email = 'a@b.c' where id = 1",
    "update support_tickets set fix_status = 'applied' where id = 1",
    "delete from liability_waiver_signatures where id = 1",
  ]) {
    assert.equal(checkFixStatement(sql, 1).ok, false, sql);
  }
  for (const sql of [
    "UPDATE riders SET role = 'x' WHERE id = 1",
    "update clubs set stripe_secret_key = null where id = 1",
    "update readers_x set token = 'a' where id = 1",
    "update clubs set offline_sync_token = 'a' where id = 1",
  ]) {
    assert.equal(checkFixStatement(sql, 1).ok, false, sql);
  }
  assert.equal(fixTargetTable("UPDATE ONLY public.\"Riders\" SET x = 1 WHERE id = 1"), "riders");
  assert.equal(fixTargetTable("delete from checkins where id = 1"), "checkins");
  assert.equal(checkFixStatement("update checkins set bib_number = '7' where id = 1", 1).ok, true);
});

test("read queries can't name secret columns, even under an alias", () => {
  for (const sql of [
    "select password_hash as x from users",
    "select offline_sync_token from users",
    "select approval_token_hash from support_tickets",
    "select api_key from clubs",
  ]) {
    assert.equal(checkReadQuery(sql).ok, false, sql);
  }
  assert.equal(checkReadQuery("select id, email, role from users where id = 1").ok, true);
});

test("secrets inside JSON and text are hidden too", () => {
  const bcrypt = "$2b$10$" + "a".repeat(53);
  const row = redactRow({ u: { id: 1, password_hash: bcrypt, nested: [{ token: "t" }] }, line: `x ${bcrypt} y`, key: "sk_live_abc123" });
  assert.equal((row.u as any).password_hash, "[hidden]");
  assert.equal((row.u as any).nested[0].token, "[hidden]");
  assert.equal(row.line, "x [hidden] y");
  assert.equal(row.key, "[hidden]");
});

test("secret columns are hidden and long values shortened", () => {
  const row = redactRow({ id: 1, password_hash: "x", token: "y", approval_token_hash: null, name: "a".repeat(600) });
  assert.equal(row.password_hash, "[hidden]");
  assert.equal(row.token, "[hidden]");
  assert.equal(row.approval_token_hash, null);
  assert.match(String(row.name), /… \(600 chars\)$/);
});

test("code fixes stay in the app's source folders", () => {
  assert.equal(checkFixFiles([{ path: "artifacts/api-server/src/routes/x.ts", content: "ok" }]).ok, true);
  for (const path of [".github/workflows/x.yml", "../etc/passwd", ".env", "scripts/x.mjs", "artifacts/race-platform/dist/a.js", "/abs.ts"]) {
    assert.equal(checkFixFiles([{ path, content: "x" }]).ok, false, path);
  }
  assert.equal(checkFixFiles(Array.from({ length: 6 }, (_, i) => ({ path: `lib/f${i}.ts`, content: "" }))).ok, false);
  assert.equal(checkFixFiles([]).ok, false);
});
