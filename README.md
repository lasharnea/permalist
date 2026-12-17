# Permalist

LIVE WEBISTE: https://permalist-production-eae4.up.railway.app/

Simple to-do list app using Node.js, Express, EJS, and PostgreSQL.
Each account has its own private task list. New accounts start with no tasks.
Existing accounts keep working when password storage is updated at login.

## Railway Deploy Setup

### 1. Set Variables in Railway

In your web service Variables, add:

- `DATABASE_URL=${{Postgres.DATABASE_URL}}`
- `PORT=3000`
- `NODE_ENV=production`
- `SESSION_SECRET`: a private random value of at least 32 characters. Generate
  one with `openssl rand -hex 32` and keep it out of source control.

### 2. Set up Railway Postgres

Before starting the updated app, open Railway Postgres -> Query and run the
contents of `queries.sql`. It adds account and session tables and assigns new
tasks to their creator. Run it on existing installations as well as new ones.

Tasks created before accounts existed do not belong to an account and cannot
be seen in the app. If they were only test tasks, remove them after running the
setup SQL:

```sql
DELETE FROM items WHERE user_id IS NULL;
```

Make a backup first if those tasks contain anything you want to keep. This
deletion does not affect tasks belonging to an account.

Database connections using `DATABASE_URL` verify TLS certificates. If your
provider uses a private certificate authority, configure Node's
`NODE_EXTRA_CA_CERTS` with the path to its trusted CA certificate. Do not use
insecure SSL options in the database URL.

Ticking a task moves it to Completed Tasks with its completion date and time.
Use Undo to return it to Today, or the delete icon to remove it permanently.
Deadline tasks appear in their own section, ordered by date. Overdue tasks and
those due today or tomorrow are highlighted using the visitor's local date.
Undo returns a completed deadline task to the Deadline section.
Use the navigation bar to search task titles or filter the lists by section.

### 3. Local Development

1. Set your local `DB_USER`, `DB_HOST`, `DB_NAME`, `DB_PASSWORD` and `DB_PORT`
   values in `.env`, or set `DATABASE_URL`.
2. Set a private `SESSION_SECRET` of at least 32 characters in `.env`. Do not
   commit this file.
3. Run the contents of `queries.sql` against your local PostgreSQL database.
   For example, replace the placeholders in
   `psql -h localhost -U your_user -d your_database -f queries.sql`.
4. Run:

```bash
npm install
npm start
```

App runs on `http://localhost:3000` by default.
Leave `NODE_ENV` unset for local HTTP; production login cookies require HTTPS.
Password reset and email verification are not included.

To run the account and task checks locally, use
`node --test test/account-access.test.js test/deadline-status.test.js test/task-search.test.js`.
The PostgreSQL user needs permission to create and remove a temporary test schema.
