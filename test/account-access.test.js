import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import net from "node:net";
import test from "node:test";
import pg from "pg";
import bcrypt from "bcryptjs";
import "dotenv/config";

test("accounts can only see and change their own tasks", async () => {
  if (process.env.DATABASE_URL || (process.env.DB_HOST && !["localhost", "127.0.0.1", "::1"].includes(process.env.DB_HOST))) {
    throw new Error("Run this test only with a local PostgreSQL database.");
  }
  const schema = `permalist_test_${crypto.randomBytes(8).toString("hex")}`;
  const db = new pg.Client({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
  });
  let server;
  let createdSchema = false;
  try {
    await db.connect();
    await db.query(`CREATE SCHEMA "${schema}"`);
    createdSchema = true;
    await db.query(`SET search_path TO "${schema}"`);
    await db.query("CREATE TABLE items (id SERIAL PRIMARY KEY, title VARCHAR(100) NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)");
    await db.query("INSERT INTO items (title) VALUES ('Old shared task')");
    const setup = await readFile("queries.sql", "utf8");
    await db.query(setup);
    await db.query(setup);

    const listener = net.createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const port = listener.address().port;
    await new Promise((resolve) => listener.close(resolve));
    const env = {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      PGOPTIONS: `-c search_path=${schema}`,
      SESSION_SECRET: crypto.randomBytes(32).toString("hex"),
    };
    server = spawn(process.execPath, ["index.js"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let errors = "";
    server.stderr.on("data", (chunk) => { errors += chunk; });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server did not start: ${errors}`)), 10000);
      server.stdout.on("data", (chunk) => {
        if (chunk.toString().includes("Server running")) {
          clearTimeout(timer);
          resolve();
        }
      });
      server.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited (${code}): ${errors}`));
      });
    });

    const base = `http://127.0.0.1:${port}`;
    async function request(path, { cookie, form } = {}) {
      const response = await fetch(base + path, {
        method: form ? "POST" : "GET",
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        },
        body: form ? new URLSearchParams(form) : undefined,
        redirect: "manual",
      });
      return {
        status: response.status,
        location: response.headers.get("location"),
        cookie: response.headers.get("set-cookie")?.split(";")[0] || cookie,
        body: await response.text(),
      };
    }

    function token(page) {
      const match = page.body.match(/name="_csrf" value="([^"]+)"/);
      assert.ok(match, "page includes a CSRF token");
      return match[1];
    }

    async function register(email, password = "example-password") {
      const page = await request("/register");
      const response = await request("/register", {
        cookie: page.cookie,
        form: { _csrf: token(page), email, password, confirmPassword: password },
      });
      assert.equal(response.status, 302);
      assert.notEqual(response.cookie, page.cookie);
      return response.cookie;
    }

    assert.equal((await request("/")).location, "/login");
    const shortRegistration = await request("/register");
    const shortPassword = "😀".repeat(4);
    const shortResult = await request("/register", {
      cookie: shortRegistration.cookie,
      form: { _csrf: token(shortRegistration), email: "short@example.test", password: shortPassword, confirmPassword: shortPassword },
    });
    assert.equal(shortResult.status, 400);
    assert.match(shortResult.body, /Use at least 8 characters/);
    const alice = await register("alice@example.test");
    const longPassword = `${"é".repeat(40)}-safe-password`;
    const bob = await register("bob@example.test", longPassword);
    let alicePage = await request("/", { cookie: alice });
    const bobPage = await request("/", { cookie: bob });
    assert.doesNotMatch(alicePage.body, /Old shared task/);
    assert.doesNotMatch(bobPage.body, /Old shared task/);
    assert.equal((await request("/add", { cookie: alice, form: { _csrf: "wrong", newItem: "Not saved" } })).status, 403);
    assert.equal((await request("/add", { cookie: alice, form: { _csrf: token(alicePage), newItem: "Alice task" } })).status, 302);
    assert.equal((await request("/add-deadline", {
      cookie: bob,
      form: { _csrf: token(bobPage), newItem: "Bob deadline", deadline: "2030-01-01" },
    })).status, 302);
    alicePage = await request("/", { cookie: alice });
    assert.match(alicePage.body, /Alice task/);
    assert.doesNotMatch(alicePage.body, /Bob deadline/);
    const bobUpdated = await request("/", { cookie: bob });
    assert.match(bobUpdated.body, /Bob deadline/);
    assert.doesNotMatch(bobUpdated.body, /Alice task/);

    const item = await db.query("SELECT id, user_id FROM items WHERE title = $1", ["Alice task"]);
    assert.equal(item.rowCount, 1);
    assert.ok(item.rows[0].user_id);
    const id = String(item.rows[0].id);
    for (const [path, form] of [
      ["/edit", { updatedItemId: id, updatedItemTitle: "Changed by Bob" }],
      ["/complete", { completeItemId: id }],
    ]) {
      assert.equal((await request(path, { cookie: bob, form: { _csrf: token(bobUpdated), ...form } })).status, 404);
    }
    assert.equal((await request("/complete", { cookie: alice, form: { _csrf: token(alicePage), completeItemId: id } })).status, 302);
    for (const [path, form] of [
      ["/undo", { undoItemId: id }],
      ["/delete", { deleteItemId: id }],
    ]) {
      assert.equal((await request(path, { cookie: bob, form: { _csrf: token(bobUpdated), ...form } })).status, 404);
    }
    assert.equal((await request("/undo", { cookie: alice, form: { _csrf: token(alicePage), undoItemId: id } })).status, 302);

    const account = await db.query("SELECT password_hash FROM users WHERE email = $1", ["alice@example.test"]);
    assert.match(account.rows[0].password_hash, /^scrypt-v1\$/);
    assert.equal((await request("/logout", { cookie: alice, form: { _csrf: token(alicePage) } })).status, 302);
    assert.equal((await request("/", { cookie: alice })).location, "/login");
    const login = await request("/login");
    const wrong = await request("/login", { cookie: login.cookie, form: { _csrf: token(login), email: "alice@example.test", password: "wrong-password" } });
    assert.equal(wrong.status, 401);
    const correct = await request("/login", { cookie: wrong.cookie, form: { _csrf: token(wrong), email: "alice@example.test", password: "example-password" } });
    assert.equal(correct.status, 302);
    assert.match((await request("/", { cookie: correct.cookie })).body, /Alice task/);

    assert.equal((await request("/logout", { cookie: bob, form: { _csrf: token(bobUpdated) } })).status, 302);
    const bobLogin = await request("/login");
    const incorrectLong = await request("/login", { cookie: bobLogin.cookie, form: { _csrf: token(bobLogin), email: "bob@example.test", password: `${"é".repeat(40)}-wrong` } });
    assert.equal(incorrectLong.status, 401);
    const correctLong = await request("/login", { cookie: incorrectLong.cookie, form: { _csrf: token(incorrectLong), email: "bob@example.test", password: longPassword } });
    assert.equal(correctLong.status, 302);
    assert.match((await request("/", { cookie: correctLong.cookie })).body, /Bob deadline/);

    const legacyPassword = "a".repeat(72);
    const legacyHash = await bcrypt.hash(legacyPassword, 12);
    await db.query("INSERT INTO users (email, password_hash) VALUES ($1, $2)", ["legacy@example.test", legacyHash]);
    const legacyLogin = await request("/login");
    const extraBytes = await request("/login", { cookie: legacyLogin.cookie, form: { _csrf: token(legacyLogin), email: "legacy@example.test", password: `${legacyPassword}extra` } });
    assert.equal(extraBytes.status, 401);
    const legacySuccess = await request("/login", { cookie: extraBytes.cookie, form: { _csrf: token(extraBytes), email: "legacy@example.test", password: legacyPassword } });
    assert.equal(legacySuccess.status, 302);
    const upgraded = await db.query("SELECT password_hash FROM users WHERE email = $1", ["legacy@example.test"]);
    assert.match(upgraded.rows[0].password_hash, /^scrypt-v1\$/);
    const legacyHome = await request("/", { cookie: legacySuccess.cookie });
    assert.equal((await request("/logout", { cookie: legacySuccess.cookie, form: { _csrf: token(legacyHome) } })).status, 302);
    const upgradedLogin = await request("/login");
    const upgradedSuccess = await request("/login", { cookie: upgradedLogin.cookie, form: { _csrf: token(upgradedLogin), email: "legacy@example.test", password: legacyPassword } });
    assert.equal(upgradedSuccess.status, 302);
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      await exited;
    }
    if (createdSchema) await db.query(`DROP SCHEMA "${schema}" CASCADE`);
    await db.end();
  }
});
