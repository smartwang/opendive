// Only a direct model action may inherit the user's reduced review setting.
async function reviewModelAction({ mode, forced, approve, checkFocus, delay }) {
  if (!forced && mode === "never") return checkFocus(false);
  if (!(await approve())) throw Error("Action cancelled");
  await delay(85);
  await checkFocus(true);
}
module.exports = { reviewModelAction };
