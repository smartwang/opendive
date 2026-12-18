// A task only survives a single request. Keep the audit trail in memory and
// never retain arguments, window identifiers, prompts, screenshots or replies.
const { InputPause } = require("./input-guard");
const { setTimeout: delay } = require("node:timers/promises");

function preview(steps) {
  return [
    "**Simulation · Nothing executed**",
    ...steps.map((s, i) => {
      const at =
        Number.isFinite(s.x) && Number.isFinite(s.y)
          ? " at " +
            (s.x / 10).toFixed(1) +
            "% across, " +
            (s.y / 10).toFixed(1) +
            "% down"
          : "";
      const detail =
        s.action === "drag"
          ? " to " + s.toX / 10 + "%, " + s.toY / 10 + "%"
          : s.action === "type"
            ? " · " + [...s.text].length + " characters"
            : s.action === "scroll"
              ? s.dy < 0
                ? " up"
                : " down"
              : ["open", "launch", "visit", "press"].includes(s.action)
                ? " · " +
                  s.text.replace(/[^\p{L}\p{N} .+-]/gu, " ").slice(0, 70)
                : s.action === "cua"
                  ? " · " + toolName(s)
                  : "";
      return i + 1 + ". " + s.action.replaceAll("_", " ") + at + detail;
    }),
  ].join("\n");
}
function toolName(step) {
  try {
    const name = JSON.parse(step.text)?.tool;
    return /^[a-z_]{1,60}$/.test(name) ? name : "native tool";
  } catch {
    return "native tool";
  }
}
// Never persist the raw provider or driver message. It can contain a
// transcript, a local path or the subject of a request.
function stopReason(message) {
  if (!message) return "Cancelled";
  if (
    /^(?:Unsupported app|No exact app match|Use an installed app name|Use a website homepage|Multiple matches)/i.test(
      message,
    )
  )
    return "Stopped · Destination";
  if (message === "Paused · Keyboard input detected")
    return "Stopped · Keyboard";
  if (message === "Paused · Release the shortcut and try again.")
    return "Stopped · Held key";
  if (/^Cua Driver/i.test(message)) return "Stopped · Driver";
  if (
    /^(?:Paused|The active window|The target|Waiting for a foreground|Focus the intended)/i.test(
      message,
    )
  )
    return "Stopped · Input check";
  if (
    /^(?:Google |Gemini Live|OpenRouter|ChatGPT|OpenAI|Connection)/i.test(
      message,
    )
  )
    return "Stopped · Provider";
  return "Stopped";
}
class Journal {
  entries = [];
  active = null;
  start(provider, simulation = false) {
    this.end("Interrupted");
    this.active = {
      provider,
      simulation,
      at: Date.now(),
      steps: [],
      status: "Running",
      tokens: null,
      usd: null,
    };
    this.entries.unshift(this.active);
    this.entries.length = Math.min(50, this.entries.length);
    return this.active;
  }
  step(s) {
    const task = this.active;
    if (!task) return;
    const entry = {
      action: s.action === "cua" ? toolName(s) : s.action,
      ms: Date.now() - task.at,
      state: "Checking",
    };
    task.steps.push(entry);
    return entry;
  }
  usage(value) {
    const task = this.active;
    if (!task || !value) return;
    const tokens =
      value.total_tokens ?? value.totalTokens ?? value.totalTokenCount;
    if (Number.isSafeInteger(tokens) && tokens >= 0)
      task.tokens = (task.tokens ?? 0) + tokens;
    if (Number.isFinite(value.cost) && value.cost >= 0)
      task.usd = (task.usd ?? 0) + value.cost;
  }
  end(status) {
    if (!this.active) return;
    for (const entry of this.active.steps) {
      if (entry.state === "Checking") entry.state = "Skipped";
      if (entry.state === "Dispatching") entry.state = "Unconfirmed";
    }
    this.active.status = status;
    this.active.elapsed = Date.now() - this.active.at;
    this.active = null;
  }
}
// Keep private context only for an explicit edit of the currently running goal.
function revise(goal, correction, steps) {
  const dispatched = steps
    .filter((s) => ["Sent", "Dispatching", "Unconfirmed"].includes(s.state))
    .map((s) => s.action);
  return [
    "Revise the current task. The latest instruction takes priority. Inspect the current screen before acting. Never repeat an input already sent. Ask if its outcome is uncertain.",
    "Original request: " + goal,
    "Previously dispatched actions: " + (dispatched.join(", ") || "none"),
    "Latest instruction: " + correction,
  ].join("\n");
}
// A spoken correction is scoped to the very next utterance of this session.
// Never infer continuation from a partial transcript, or from a new command.
function voiceRevision(goal, steps, now = Date.now) {
  if (!goal || goal.length > 4000) return;
  const expires = now() + 30000;
  const actions = steps.map(({ action, state }) => ({ action, state }));
  let used = false;
  return (text) => {
    if (used) return text;
    used = true;
    if (
      now() > expires ||
      !/^(?:non|plutôt|plutot|finalement|en fait|à la place|actually|instead|no|i meant|change that to)[,.:!\s–—-]+\S/iu.test(
        text.trim(),
      )
    )
      return text;
    return revise(goal, text, actions);
  };
}
// Compare small BGRA thumbnails only for timing. Input still requires a
// fresh model observation and the normal full-resolution target checks.
function settled(a, b) {
  if (
    !a ||
    !b ||
    a.focus !== b.focus ||
    a.size !== b.size ||
    !a.pixels.length ||
    a.pixels.length !== b.pixels.length
  )
    return false;
  let changed = 0;
  for (let i = 0; i < a.pixels.length; i += 4) {
    const delta =
      Math.abs(a.pixels[i] - b.pixels[i]) +
      Math.abs(a.pixels[i + 1] - b.pixels[i + 1]) +
      Math.abs(a.pixels[i + 2] - b.pixels[i + 2]);
    if (delta > 60 && ++changed > a.pixels.length / 400) return false;
  }
  return true;
}
async function waitForIdle({ sample, check, signal, sleep = delay, snapshot }) {
  let previous,
    stable = 0,
    frames = 0;
  let anchor = await sample(),
    still = 0;
  for (let i = 0; i < 32; i++) {
    signal.throwIfAborted();
    await sleep(125, undefined, { signal });
    signal.throwIfAborted();
    check();
    const p = await sample();
    if (Math.hypot(p.x - anchor.x, p.y - anchor.y) > 2) {
      still = 0;
      anchor = p;
      previous = undefined;
      stable = frames = 0;
    } else {
      still++;
      if (!snapshot && still >= 6) return true;
      if (snapshot && still >= 4) {
        const current = await snapshot();
        signal.throwIfAborted();
        check();
        stable = settled(previous, current) ? stable + 1 : 0;
        previous = current;
        // Bound animation delays. This only permits fresh observation, never dispatch.
        if (stable >= 2 || (++frames >= 10 && current)) return true;
      }
    }
  }
  return false;
}
const beforeInput = (message) =>
  Object.assign(Error(message), { beforeInput: true });
class Recovery {
  attempts = 0;
  progress() {
    this.attempts = 0;
  }
  protectedSteps = [];
  protect(steps) {
    this.protectedSteps.push(
      ...steps.filter(
        (s) =>
          s.action.includes("click") ||
          s.action === "drag" ||
          [
            "type",
            "press",
            "cua",
            "launch",
            "visit",
            "open",
            "record",
            "copy_region",
          ].includes(s.action),
      ),
    );
  }
  assertFresh(step) {
    if (
      this.protectedSteps.some(
        (s) =>
          s.action === step.action &&
          (s.action.includes("click") || s.action === "drag"
            ? step.x == null ||
              s.x == null ||
              Math.hypot(step.x - s.x, step.y - s.y) < 5
            : s.text === step.text),
      )
    )
      throw Object.assign(
        new InputPause(
          "That input was already sent. Check the result before continuing.",
        ),
        { code: "ALREADY_SENT" },
      );
  }
  async replan(error, options) {
    // No resubmission, including partial tool batches. Only return control
    // to the model through the provider's normal fresh-observation loop.
    if (!error.beforeInput || options.dispatched) throw error;
    const reason = /pointer|mouse/i.test(error.message)
      ? "pointer"
      : /keyboard|field/i.test(error.message)
        ? "field"
        : /focus|window|foreground/i.test(error.message)
          ? "focus"
          : /drag/i.test(error.message)
            ? "drag"
            : /click/i.test(error.message)
              ? "click"
              : "target";
    const exhausted = this.attempts >= 8;
    options.log?.({
      reason,
      attempt: this.attempts + 1,
      outcome: exhausted ? "paused" : "replan",
    });
    if (exhausted)
      throw new InputPause(
        "Paused after 8 replans (" +
          reason +
          "). No further input sent. Check the window and ask again.",
      );
    this.attempts++;
    options.notify();
    if (!(await waitForIdle(options))) {
      options.log?.({
        reason: "not-settled",
        attempt: this.attempts,
        outcome: "paused",
      });
      throw Error("Waiting stopped. Check the active window and ask again.");
    }
    options.signal.throwIfAborted();
    options.check();
    return (
      (options.sent.length
        ? "Already dispatched: " +
          options.sent.join(", ") +
          ". Do not repeat these actions. "
        : "") +
      "Skipped the remaining inputs because the target changed. Inspect the new screen and plan again. Do not retry old coordinates. If the intended target is unclear, ask the user."
    );
  }
}
async function sameForeground(active, expected, signal, sleep = delay) {
  if (!expected || active() === expected) return true;
  // A transient popup may still own focus while the approval closes.
  // Never bring a different application forward or redirect input.
  for (const ms of [50, 100, 180]) {
    await sleep(ms, undefined, { signal });
    signal.throwIfAborted();
    if (active() === expected) return true;
  }
  return false;
}
module.exports = {
  beforeInput,
  Journal,
  stopReason,
  Recovery,
  preview,
  revise,
  voiceRevision,
  waitForIdle,
  sameForeground,
};
