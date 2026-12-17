import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import ejs from "ejs";

test("deadline labels and highlighting follow local dates across midnight and a new year", async () => {
  const html = await ejs.renderFile("views/index.ejs", {
    listTitle: "Today",
    listItems: [],
    deadlineItems: [],
    completedItems: [],
    user: { email: "test@example.test" },
    csrfToken: "test-token",
  });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  let now = new Date(2026, 11, 31, 23, 59);
  class ClockDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now.getTime()]));
    }
  }

  const items = ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"].map((date) => {
    const status = { textContent: "" };
    const item = { dataset: { deadline: date }, status, urgent: false };
    item.classList = { toggle: (_, value) => { item.urgent = value; } };
    item.querySelector = () => status;
    return item;
  });
  const clock = { querySelector: () => ({ textContent: "" }) };
  const intervals = [];
  const document = {
    getElementById: () => clock,
    querySelectorAll: (selector) => selector === ".deadline-item" ? items : [],
  };
  vm.runInNewContext(script, {
    document,
    Date: ClockDate,
    Intl,
    setInterval: (callback, delay) => intervals.push({ callback, delay }),
  });

  assert.deepEqual(items.map((item) => item.status.textContent), ["Overdue", "Due today", "Due tomorrow", ""]);
  assert.deepEqual(items.map((item) => item.urgent), [true, true, true, false]);
  now = new Date(2027, 0, 1, 0, 0);
  intervals.find((interval) => interval.delay === 60000).callback();
  assert.deepEqual(items.map((item) => item.status.textContent), ["Overdue", "Overdue", "Due today", "Due tomorrow"]);
  assert.deepEqual(items.map((item) => item.urgent), [true, true, true, true]);
});
