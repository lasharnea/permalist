import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import ejs from "ejs";

test("search and list filters work together and show an empty result message", async () => {
  const html = await ejs.renderFile("views/index.ejs", {
    listTitle: "Today",
    listItems: [],
    deadlineItems: [],
    completedItems: [],
    user: { email: "test@example.test" },
    csrfToken: "test-token",
  });
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const search = { value: "", addEventListener: (_, callback) => { search.update = callback; } };
  const filter = { value: "all", addEventListener: (_, callback) => { filter.update = callback; } };
  const summary = { textContent: "" };
  const lists = { dataset: {} };

  function section(name, titles, hasEmptyMessage = false) {
    const items = titles.map((title) => ({ dataset: { title }, hidden: false }));
    const searchEmpty = { hidden: true };
    const empty = hasEmptyMessage ? { hidden: false } : null;
    return {
      dataset: { list: name },
      items,
      searchEmpty,
      empty,
      hidden: false,
      querySelectorAll: () => items,
      querySelector: (selector) => selector === ".empty-completed" ? empty : searchEmpty,
    };
  }

  const sections = [
    section("deadline", ["Finish Project"]),
    section("today", ["Buy milk"]),
    section("completed", [], true),
  ];
  const elements = { "task-search": search, "task-filter": filter, "search-summary": summary };
  const document = {
    getElementById: (id) => elements[id],
    querySelector: () => lists,
    querySelectorAll: () => sections,
  };
  vm.runInNewContext(scripts[1][1], { document });

  search.value = "  PROJECT ";
  search.update();
  assert.equal(sections[0].items[0].hidden, false);
  assert.equal(sections[1].items[0].hidden, true);
  assert.equal(sections[1].searchEmpty.hidden, false);
  assert.equal(sections[2].empty.hidden, true);
  assert.equal(summary.textContent, "1 matching task.");

  filter.value = "today";
  filter.update();
  assert.equal(sections[0].hidden, true);
  assert.equal(sections[1].hidden, false);
  assert.equal(sections[2].hidden, true);
  assert.equal(lists.dataset.filtered, "true");
  assert.equal(summary.textContent, "0 matching tasks.");

  search.value = "";
  search.update();
  assert.equal(sections[1].items[0].hidden, false);
  assert.equal(sections[2].empty.hidden, false);
  assert.equal(sections[1].searchEmpty.hidden, true);
  assert.equal(summary.textContent, "");
});
