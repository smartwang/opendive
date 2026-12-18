const test = require("node:test");
const assert = require("node:assert/strict");
const { reviewModelAction } = require("../app/model-review");
for (const mode of ["never", "all", "matters", "clicks", undefined]) {
  for (const forced of [false, true]) {
    test("model action " + mode + " forced=" + forced, async () => {
      const events = [];
      await reviewModelAction({
        mode,
        forced,
        approve: () => events.push("ask"),
        delay: () => events.push("wait"),
        checkFocus: (v) => events.push(v),
      });
      assert.deepEqual(
        events,
        mode === "never" && !forced ? [false] : ["ask", "wait", true],
      );
    });
  }
}
test("a cancelled approval stops dispatch", async () => {
  await assert.rejects(
    reviewModelAction({ mode: "all", approve: () => false }),
    /cancelled/,
  );
});
test("never still stops on focus change", async () => {
  await assert.rejects(
    reviewModelAction({
      mode: "never",
      checkFocus: () => {
        throw Error("changed");
      },
    }),
    /changed/,
  );
});
