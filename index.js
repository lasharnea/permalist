import crypto from "node:crypto";
import { promisify } from "node:util";
import express from "express";
import bodyParser from "body-parser";
import pg from "pg";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import bcrypt from "bcryptjs";
import { rateLimit } from "express-rate-limit";
import "dotenv/config";

const app = express();
const port = process.env.PORT || 3000;
const sessionSecret = process.env.SESSION_SECRET;

if (!sessionSecret || sessionSecret.length < 32) {
  throw new Error("Set SESSION_SECRET to a random value of at least 32 characters.");
}

if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

if (process.env.DATABASE_URL) {
  const databaseUrl = new URL(process.env.DATABASE_URL);
  const sslMode = databaseUrl.searchParams.get("sslmode");
  const ssl = databaseUrl.searchParams.get("ssl");
  if ((sslMode !== null && sslMode !== "verify-full") || (ssl !== null && !["true", "1"].includes(ssl))) {
    throw new Error("DATABASE_URL must use verified TLS; remove insecure SSL options or use sslmode=verify-full.");
  }
}

// Railway's private network (*.railway.internal) is already isolated and its Postgres
// uses a self-signed certificate, so verified TLS only applies to other hosts.
const isPrivateDb = process.env.DATABASE_URL
  ? new URL(process.env.DATABASE_URL).hostname.endsWith(".railway.internal")
  : false;

const db = new pg.Pool({
  ...(process.env.DATABASE_URL
    ? {
        connectionString: process.env.DATABASE_URL,
        ssl: isPrivateDb ? false : { rejectUnauthorized: true },
      }
    : {
        user: process.env.DB_USER,
        host: process.env.DB_HOST,
        database: process.env.DB_NAME,
        password: process.env.DB_PASSWORD,
        port: process.env.DB_PORT,
      }),
  options: [process.env.PGOPTIONS, "-c timezone=UTC"].filter(Boolean).join(" "),
});

db.on("error", (err) => console.error("Unexpected database connection error:", err));

const PgSession = connectPgSimple(session);
const sessionStore = new PgSession({ pool: db });
sessionStore.on("error", (err) => console.error("Session store error:", err));

app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static("public"));
app.set("view engine", "ejs");
app.use(session({
  store: sessionStore,
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 24 * 60 * 60 * 1000,
  },
}));

app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString("hex");
  }
  res.locals.csrfToken = req.session.csrfToken;
  res.locals.user = req.session.user || null;

  if (req.method === "POST") {
    const token = typeof req.body?._csrf === "string" ? req.body._csrf : "";
    const expected = Buffer.from(req.session.csrfToken);
    const received = Buffer.from(token);
    if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
      return res.status(403).send("Your session has expired. Refresh the page and try again.");
    }
  }
  next();
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Too many login or registration attempts. Please try again later.",
});
const scrypt = promisify(crypto.scrypt);
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const key = await scrypt(password, salt, 64, scryptOptions);
  return `scrypt-v1$${salt}$${key.toString("hex")}`;
}

async function verifyPassword(password, hash) {
  if (hash.startsWith("$2")) {
    const matches = await bcrypt.compare(password, hash);
    return matches && Buffer.byteLength(password, "utf8") <= 72;
  }
  const match = /^scrypt-v1\$([0-9a-f]{32})\$([0-9a-f]{128})$/.exec(hash);
  if (!match) throw new Error("Unsupported or invalid password hash.");
  const expected = Buffer.from(match[2], "hex");
  const actual = await scrypt(password, match[1], expected.length, scryptOptions);
  return crypto.timingSafeEqual(expected, actual);
}

const dummyHash = await hashPassword(crypto.randomBytes(32).toString("hex"));

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function requireLogin(req, res, next) {
  if (!req.session.user) return res.redirect("/login");
  next();
}

function validId(value) {
  return typeof value === "string" && /^[1-9]\d*$/.test(value) && Number(value) <= 2147483647;
}

function taskTitle(value) {
  return typeof value === "string" ? value.trim() : "";
}

function credentials(body) {
  return {
    email: typeof body.email === "string" ? body.email.trim().toLowerCase() : "",
    password: typeof body.password === "string" ? body.password : "",
  };
}

function startSession(req, user) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.user = { id: user.id, email: user.email };
      resolve();
    });
  });
}

app.get("/register", (req, res) => {
  if (req.session.user) return res.redirect("/");
  res.render("account.ejs", { mode: "register", error: null, email: "" });
});

app.post("/register", authLimiter, asyncRoute(async (req, res) => {
  const { email, password } = credentials(req.body);
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).render("account.ejs", { mode: "register", error: "Please enter a valid email address.", email });
  }
  if (Array.from(password).length < 8) {
    return res.status(400).render("account.ejs", { mode: "register", error: "Use at least 8 characters for your password.", email });
  }
  if (password !== req.body.confirmPassword) {
    return res.status(400).render("account.ejs", { mode: "register", error: "Passwords do not match.", email });
  }
  const passwordHash = await hashPassword(password);
  const result = await db.query(
    "INSERT INTO users (email, password_hash) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING id, email",
    [email, passwordHash]
  );
  if (!result.rowCount) {
    return res.status(409).render("account.ejs", { mode: "register", error: "An account with this email already exists. Please log in.", email });
  }
  await startSession(req, result.rows[0]);
  res.redirect("/");
}));

app.get("/login", (req, res) => {
  if (req.session.user) return res.redirect("/");
  res.render("account.ejs", { mode: "login", error: null, email: "" });
});

app.post("/login", authLimiter, asyncRoute(async (req, res) => {
  const { email, password } = credentials(req.body);
  if (email.length > 254) {
    return res.status(401).render("account.ejs", { mode: "login", error: "Incorrect email or password.", email: "" });
  }
  const result = await db.query("SELECT id, email, password_hash FROM users WHERE email = $1", [email]);
  const user = result.rows[0];
  const matches = await verifyPassword(password, user ? user.password_hash : dummyHash);
  if (!user || !matches) {
    return res.status(401).render("account.ejs", { mode: "login", error: "Incorrect email or password.", email });
  }
  if (user.password_hash.startsWith("$2")) {
    const upgradedHash = await hashPassword(password);
    await db.query("UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3", [upgradedHash, user.id, user.password_hash]);
  }
  await startSession(req, user);
  res.redirect("/");
}));

app.post("/logout", requireLogin, (req, res, next) => {
  req.session.destroy((err) => {
    if (err) return next(err);
    res.clearCookie("connect.sid");
    res.redirect("/login");
  });
});

app.get("/", requireLogin, asyncRoute(async (req, res) => {
  const result = await db.query(
    "SELECT id, title, created_at::timestamptz AS created_at, completed_at, deadline::text AS deadline FROM items WHERE user_id = $1 ORDER BY created_at ASC, id ASC",
    [req.session.user.id]
  );
  const items = result.rows;
  res.render("index.ejs", {
    listTitle: "Today",
    listItems: items.filter((item) => !item.completed_at && !item.deadline),
    deadlineItems: items.filter((item) => !item.completed_at && item.deadline)
      .sort((a, b) => a.deadline.localeCompare(b.deadline)),
    completedItems: items.filter((item) => item.completed_at),
  });
}));

app.post("/add", requireLogin, asyncRoute(async (req, res) => {
  const title = taskTitle(req.body.newItem);
  if (!title || title.length > 100) return res.status(400).send("Enter a task of up to 100 characters.");
  await db.query("INSERT INTO items (title, created_at, user_id) VALUES ($1, CURRENT_TIMESTAMP, $2)", [title, req.session.user.id]);
  res.redirect("/");
}));

app.post("/add-deadline", requireLogin, asyncRoute(async (req, res) => {
  const title = taskTitle(req.body.newItem);
  const deadline = req.body.deadline;
  const date = typeof deadline === "string" && /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(deadline)
    ? new Date(`${deadline}T00:00:00.000Z`)
    : new Date(NaN);
  if (!title || title.length > 100 || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== deadline) {
    return res.status(400).send("Enter a task of up to 100 characters and a valid deadline date.");
  }
  await db.query("INSERT INTO items (title, created_at, deadline, user_id) VALUES ($1, CURRENT_TIMESTAMP, $2::date, $3)", [title, deadline, req.session.user.id]);
  res.redirect("/");
}));

app.post("/edit", requireLogin, asyncRoute(async (req, res) => {
  const id = req.body.updatedItemId;
  const title = taskTitle(req.body.updatedItemTitle);
  if (!validId(id) || !title || title.length > 100) return res.status(400).send("Enter a valid task of up to 100 characters.");
  const result = await db.query("UPDATE items SET title = $1 WHERE id = $2 AND user_id = $3 AND completed_at IS NULL", [title, id, req.session.user.id]);
  if (!result.rowCount) return res.status(404).send("Task not found.");
  res.redirect("/");
}));

app.post("/complete", requireLogin, asyncRoute(async (req, res) => {
  const id = req.body.completeItemId;
  if (!validId(id)) return res.status(400).send("Invalid task.");
  const result = await db.query("UPDATE items SET completed_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2 AND completed_at IS NULL", [id, req.session.user.id]);
  if (!result.rowCount) return res.status(404).send("Task not found.");
  res.redirect("/");
}));

app.post("/undo", requireLogin, asyncRoute(async (req, res) => {
  const id = req.body.undoItemId;
  if (!validId(id)) return res.status(400).send("Invalid task.");
  const result = await db.query("UPDATE items SET completed_at = NULL WHERE id = $1 AND user_id = $2 AND completed_at IS NOT NULL", [id, req.session.user.id]);
  if (!result.rowCount) return res.status(404).send("Completed task not found.");
  res.redirect("/");
}));

app.post("/delete", requireLogin, asyncRoute(async (req, res) => {
  const id = req.body.deleteItemId;
  if (!validId(id)) return res.status(400).send("Invalid task.");
  const result = await db.query("DELETE FROM items WHERE id = $1 AND user_id = $2 AND completed_at IS NOT NULL", [id, req.session.user.id]);
  if (!result.rowCount) return res.status(404).send("Completed task not found.");
  res.redirect("/");
}));

app.use((err, req, res, next) => {
  console.error("Request failed:", err);
  if (res.headersSent) return next(err);
  res.status(500).send("Something went wrong. Please try again.");
});

try {
  await db.query("SELECT 1 FROM users LIMIT 1");
  await db.query("SELECT user_id FROM items LIMIT 1");
  await db.query('SELECT 1 FROM "session" LIMIT 1');
  app.listen(port, () => console.log(`Server running on port ${port}`));
} catch (err) {
  console.error("Database setup failed. Run the account setup SQL in queries.sql and check your connection:", err);
  await db.end();
  process.exit(1);
}
