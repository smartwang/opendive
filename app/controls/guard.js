const { cost } = require("./cost");
const { frontApp } = require("./front");
const { setTimeout: wait } = require("node:timers/promises");
const { controlMap, hints, hit, pointTarget, findLabel } = require("./map");

const uncertain =
  "No visible change. Inspect the next image. Do not repeat this input or assume it worked.";
const uncertainClick =
  "No visible change near the click. Inspect the new image for effects elsewhere. Do not repeat the click or assume it worked.";
const changed =
  "The screen changed. Check the result in the new image before continuing.";
const safeKey =
  /^(?:tab|shift\+tab|escape|left|right|up|down|home|end|pageup|pagedown|primary\+[lfta=\-1-9]|ctrl\+(?:shift\+)?tab)$/i;

// A model cannot grant itself permission with a "confirmed" flag or a reply.
// Unknown targets get the same review as explicitly sensitive ones.
function centerButton(step, item) {
  return (
    step.action === "click" &&
    item?.role === "button" &&
    Math.abs(step.x - item.x) <= 1 &&
    Math.abs(step.y - item.y) <= 1
  );
}
function needsReview(step) {
  // A control's name comes from the active app and cannot establish intent.
  if (step.action.includes("click")) return true;
  if (step.action === "press") return !safeKey.test(step.text);
  return ["drag", "record", "copy_region", "type"].includes(step.action);
}
const mutates = (s) =>
  s.action.includes("click") ||
  ["drag", "type", "press", "scroll", "open"].includes(s.action);
function signature({ action, x, y, toX, toY, dy, text }, item) {
  if (action === "drag") return JSON.stringify([action, x, y, toX, toY]);
  if (action.includes("click")) {
    if (!item) return { action, x, y };
    return JSON.stringify([action, item.target.window, item.target.control.id]);
  }
  if (action === "scroll") return JSON.stringify([action, dy]);
  return JSON.stringify([action, text]);
}
function repeats(attempt, retry) {
  if (!retry || typeof retry !== "object" || typeof attempt !== "object")
    return attempt === retry;
  return (
    attempt.action === retry.action &&
    Math.abs(attempt.x - retry.x) < 5 &&
    Math.abs(attempt.y - retry.y) < 5
  );
}
const { beforeInput } = require("../tasks");
const stale = (reason = "Paused · The target changed. Ask again.") => {
  throw Error(reason);
};
function shifted(reason = "Paused · The target changed. Ask again.") {
  throw beforeInput(reason);
}

class Guard {
  constructor({
    access,
    bounds,
    read,
    approve,
    patchMatches,
    showLabel,
    delay = wait,
    reviewMode = () => "all",
    active = () => undefined,
    diagnostic = () => {},
  }) {
    Object.assign(this, {
      access,
      bounds,
      read,
      approve,
      patchMatches,
      showLabel,
      delay,
      reviewMode,
      active,
      diagnostic,
    });
    this.reset();
  }
  get resultPending() {
    return this.awaitingScreen || this.unverifiedClick || this.unverified;
  }
  asks(step, item, kind) {
    // A numbered selection is chosen locally from a badge, so it always gets
    // the preview and one-time approval promised in SECURITY.md.
    if (item?.number != null) return true;
    const mode = this.reviewMode();
    if (mode === "matters") return !!kind;
    if (mode === "never") return false;
    if (mode === "clicks")
      return step.action.includes("click") || step.action === "drag";
    return true;
  }
  reset(keepAccess = false) {
    this.preparing = null;
    this.controller?.abort();
    this.controller = new AbortController();
    // A numbered selection spans two commands and needs the original AX references.
    if (!keepAccess) this.access.close();
    this.observation = this.retry = this.cached = this.attempt = null;
    this.unverified = false;
    this.unverifiedClick = false;
    this.observedFocus = this.focusClick = null;
    this.awaitingScreen = false;
  }
  get signal() {
    return this.controller.signal;
  }
  map(observation) {
    const bounds = this.bounds();
    if (!bounds) return Promise.resolve([]);
    return this.access.run("snapshot").then((s) => {
      if (observation) observation.keyboard = s?.keyboard;
      return controlMap(s, bounds);
    });
  }
  // Bind the review to the exact control shown, even when several have
  // the same name. Never replace it with a new snapshot at this position.
  async select(item) {
    const { signal } = this;
    if (!(await this.access.run("matches", item.target))) stale();
    signal.throwIfAborted();
    const frame = await this.read();
    signal.throwIfAborted();
    if (!frame || hit([item], item.x, item.y) !== item) stale();
    this.observation = { frame, map: [item] };
    this.observedFocus = this.active();
  }
  async point(text, language) {
    const target = pointTarget(text, language);
    if (!target) return false;
    const { signal } = this;
    const item = findLabel(await this.map(), target);
    if (
      !item ||
      signal.aborted ||
      !(await this.access.run("matches", item.target)) ||
      signal.aborted
    )
      return false;
    this.showLabel({
      action: "label",
      text: target.label,
      x: item.x,
      y: item.y,
    });
    return true;
  }
  // Capture and accessibility belong to one observation. Begin both before
  // waiting on either, and discard a read spanning a window transition.
  async capture(read) {
    const { signal } = this;
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const current = { focus: this.active() };
      this.preparing = current;
      current.map = this.map(current);
      // Capture can fail or be superseded before observe consumes this.
      current.map.catch(() => {});
      const frame = await read();
      signal.throwIfAborted();
      if (this.preparing !== current) return "";
      if (current.focus && current.focus !== this.active()) {
        this.preparing = null;
        if (attempt) throw Error("Paused · Focus changed.");
        continue;
      }
      current.frame = frame;
      return frame;
    }
  }
  // Start a read only for a command, never for idle live video. Without
  // permission to share labels, model inference starts without waiting for it.
  async observe(frame, share = false) {
    const prepared = this.preparing;
    this.preparing = null;
    if (!frame) {
      this.observation = null;
      this.access.close();
      return "";
    }
    const matching = prepared?.frame === frame;
    this.observedFocus = matching ? prepared.focus : this.active();
    this.awaitingScreen = false;
    const current = (this.observation = matching ? prepared : { frame });
    current.map ??= this.map(current);
    if (!share) return "";
    const controls = await current.map;
    return this.observation === current ? hints(controls) : "";
  }
  takeFrame() {
    const cached = this.cached;
    this.cached = null;
    return cached &&
      cached.focus === this.active() &&
      performance.now() - cached.at < 180
      ? cached.frame
      : null;
  }
  requireObservation() {
    this.observation = this.cached = this.preparing = null;
    this.awaitingScreen = true;
  }
  invalidate() {
    this.requireObservation();
    this.focusClick = this.retry = null;
    this.unverified = this.unverifiedClick = false;
  }
  websiteRequested() {
    this.invalidate();
    return "Website requested in the default browser. Remaining steps were skipped. Check the new screen before continuing the original task. If still loading, wait. Never open it twice.";
  }
  // A new foreground window invalidates every pending action, including
  // later tool calls already queued in the same model response.
  focusChanged(step) {
    this.invalidate();
    const click = step.action.includes("click");
    this.focusClick = click ? { x: step.x, y: step.y } : null;
    this.unverified = this.unverifiedClick = false;
    this.retry = click ? this.attempt : null;
    return (
      (click ? "Click sent. " : "") +
      "The foreground window changed. Remaining actions were skipped. Inspect the new screen. Do not repeat the input or assume it worked."
    );
  }
  async keyboardArea(keyboard, check, signal) {
    signal.throwIfAborted();
    const snapshot = await this.access.run("keyboard");
    signal.throwIfAborted();
    const field = snapshot?.keyboard;
    if (
      !field ||
      !["id", "x", "y", "width", "height"].every(
        (key) => field[key] === keyboard[key],
      )
    ) {
      this.diagnostic(
        !field
          ? "focus-missing"
          : field.id !== keyboard.id
            ? "identity-changed"
            : "bounds-changed",
      );
      shifted("Paused · Keyboard focus changed. Nothing was typed.");
    }
    await check();
    const display = this.bounds();
    if (
      !display ||
      field.x < display.x ||
      field.y < display.y ||
      field.x + field.width > display.x + display.width ||
      field.y + field.height > display.y + display.height
    )
      stale("Paused · The focused control is outside the shared screen.");
    return {
      x: (field.x - display.x) / display.width,
      y: (field.y - display.y) / display.height,
      width: field.width / display.width,
      height: field.height / display.height,
    };
  }
  async checkKeyboard(proposal, step, check) {
    const { signal } = this;
    const { keyboard } = proposal;
    const verify = async () => {
      const area = await this.keyboardArea(keyboard, check, signal);
      signal.throwIfAborted();
      if (
        proposal.area &&
        Object.keys(area).some((k) => area[k] !== proposal.area[k])
      )
        stale("Paused · The display changed. Check the primary screen.");
      return area;
    };
    // Let a closing review panel, caret blink or focus animation settle.
    // Retry only observations. The driver has not received any keys yet.
    const compare = async (frame) => {
      let current, area;
      for (const ms of [0, 130, 380]) {
        if (ms) await this.delay(ms);
        signal.throwIfAborted();
        await check();
        area = await verify();
        current = await this.read();
        signal.throwIfAborted();
        if (!current) stale("Paused · No screen image. Check screen sharing.");
        if (this.patchMatches(frame, current, step, area)) {
          await verify();
          if (ms) this.diagnostic("repaint-settled");
          return null;
        }
      }
      return { frame: current, area };
    };
    const fresh = await compare(proposal.frame);
    if (!fresh) return;
    this.diagnostic("field-preview-renewed");
    // A lasting visual change requires a new decision on the same field.
    // Never switch targets, retry a keystroke or loop approval dialogs.
    await verify();
    // A repaint alone does not change the original review policy.
    if (!proposal.automatic || this.reviewMode() !== "never") {
      if (!(await this.approve({ step, signal, ...fresh, changed: true })))
        throw Error("Action cancelled");
      signal.throwIfAborted();
      await this.delay(85);
      signal.throwIfAborted();
      await check(true);
    }
    if (await compare(fresh.frame)) {
      this.diagnostic("persistent-repaint");
      shifted("Paused · Wait for the field to settle before continuing.");
    }
    this.observation = { frame: fresh.frame, map: null };
  }
  async before(
    step,
    check,
    { requireReview = false, preflight = false, checkAtDispatch = false } = {},
  ) {
    const { signal, observation } = this;
    this.cached = null;
    signal.throwIfAborted();
    if (this.awaitingScreen) throw Error("Paused · Waiting for a new screen.");
    if (
      this.observedFocus &&
      this.active() !== this.observedFocus &&
      mutates(step)
    )
      shifted("Paused · Focus changed.");
    if (this.unverified && !observation?.map && mutates(step))
      throw Error("Paused · Waiting for a new screen.");
    const click = step.action.includes("click");
    if (
      click &&
      this.focusClick &&
      repeats({ x: step.x, y: step.y }, this.focusClick)
    )
      stale("Paused · Click already sent. Check the new window.");
    const item =
      click && step.x != null && observation
        ? hit(await (observation.map ??= this.map()), step.x, step.y)
        : null;
    signal.throwIfAborted();
    if (mutates(step)) {
      this.attempt = signature(step, item);
      if (repeats(this.attempt, this.retry))
        throw Error("Paused · That action had no visible effect.");
    }
    const review =
      needsReview(step) ||
      (this.reviewMode() === "matters" &&
        step.action === "press" &&
        step.effect &&
        step.effect !== "none");
    if (!click && !review) return {};
    await check();
    let frame = observation?.frame ?? (await this.read());
    signal.throwIfAborted();
    if (!frame) stale("Paused · No screen image. Check screen sharing.");
    if (!observation && !this.observation)
      this.observation = { frame, map: null };
    let keyboard;
    if (this.observedFocus && ["type", "press"].includes(step.action)) {
      // Reuse the local fingerprint taken alongside the model image. Within
      // a batch, read the field following the previous step before review.
      if (observation?.map) {
        await observation.map;
        keyboard = observation.keyboard;
      } else keyboard = (await this.access.run("keyboard"))?.keyboard;
      signal.throwIfAborted();
      await check();
    }
    // A saved sequence can outlive the connection for which someone
    // reduced model prompts. Always review its sensitive steps.
    let area;
    const kind =
      review && (requireReview || this.reviewMode() !== "never")
        ? cost(step, {
            item,
            app: ["press", "type"].includes(step.action) ? frontApp() : null,
          }) ||
          ((click && (!item?.name || step.action === "right_click")) ||
          ["drag", "copy_region"].includes(step.action)
            ? "unknown"
            : null)
        : null;
    const automatic =
      !requireReview && item?.number == null && this.reviewMode() === "never";
    if (review && (requireReview || this.asks(step, item, kind))) {
      if (keyboard) {
        // A previous click or shortcut can leave an older screen in the
        // batch. Show the actual destination before asking for consent.
        area = await this.keyboardArea(keyboard, check, signal);
        signal.throwIfAborted();
        frame = await this.read();
        signal.throwIfAborted();
        if (!frame) stale("Paused · No screen image. Check screen sharing.");
        await check();
      }
      if (
        !(await this.approve({
          step,
          item,
          frame,
          signal,
          area,
          kind,
          allowSpoken:
            !requireReview &&
            !kind &&
            item?.number == null &&
            ((step.action === "click" && !!item?.name) ||
              (step.action === "type" && !/[\r\n]/.test(step.text))),
        }))
      )
        throw Error("Action cancelled");
      signal.throwIfAborted();
      await this.delay(85);
      signal.throwIfAborted();
      await check(true);
    }
    // Validate the focused control immediately before dispatch, after the
    // driver has connected. A blinking video outside this field is irrelevant.
    if (keyboard) return { keyboard, frame, area, automatic };
    // Cua does not move the pointer before dispatch. Production checks the
    // approved target once, immediately before sending input.
    if ((preflight || checkAtDispatch) && (click || step.action === "drag")) {
      const proposal = { frame, target: item?.target, item, automatic };
      if (checkAtDispatch) return proposal;
      await this.recheck(proposal, step, { check }, true);
      await check();
      return proposal;
    }
    // A target must still look as it did in the proposal after confirmation.
    // This also protects unlabelled controls and apps with no accessibility API.
    {
      const now = await this.read();
      signal.throwIfAborted();
      if (!this.patchMatches(frame, now, step))
        shifted(
          step.action.includes("click")
            ? "Paused · The target changed near the click."
            : "Paused · The target changed on screen.",
        );
    }
    await check();
    return item ? { frame, target: item.target, item } : { frame };
  }
  async recheck(proposal, step, context, afterReview = false) {
    const { target, frame, item } = proposal;
    const { signal } = this;
    const verifyIdentity = async () => {
      signal.throwIfAborted();
      if (target && !(await this.access.run("matches", target))) shifted();
      signal.throwIfAborted();
    };
    const read = async (verify = true) => {
      if (verify) await verifyIdentity();
      signal.throwIfAborted();
      const image = await this.read();
      signal.throwIfAborted();
      if (!image) stale();
      return image;
    };
    const changed =
      step.action === "drag"
        ? "Paused · The drag target changed."
        : "Paused · The target changed near the click.";
    // Dispatch always verifies the native identity. The earlier post-dialog
    // check only needs to query accessibility if the preview changed.
    const now = await read(!afterReview);
    if (this.patchMatches(frame, now, step)) return;
    if (!context) shifted(changed);
    // A closing dialog, pointer or animation can appear in one video frame.
    // Retry the observation once, never the input, even without an AX label.
    await this.delay(125);
    signal.throwIfAborted();
    await context.check();
    const preview = await read();
    if (this.patchMatches(frame, preview, step)) return;
    // A verified, centered button can share the preview rectangle with
    // animated content. Compare the entire button plus its border instead,
    // only after revalidating its native identity in the original window.
    if (
      target &&
      item?.target === target &&
      centerButton(step, item) &&
      item.w >= 10 &&
      item.h >= 8 &&
      this.patchMatches(frame, preview, step, {
        x: item.left / 1000,
        y: item.top / 1000,
        width: item.w / 1000,
        height: item.h / 1000,
      })
    ) {
      await verifyIdentity();
      return;
    }
    // Never transfer an approval to a changed image. Only the original,
    // verified control may receive one fresh review for a single click.
    if (
      proposal.renewed ||
      !target ||
      item?.target !== target ||
      step.action !== "click"
    )
      shifted(changed);
    await context.check();
    signal.throwIfAborted();
    // A repaint alone does not change the original review policy.
    if (!proposal.automatic || this.reviewMode() !== "never") {
      if (
        !(await this.approve({
          step,
          item,
          frame: preview,
          signal,
          changed: true,
        }))
      )
        throw Error("Action cancelled");
      signal.throwIfAborted();
      await this.delay(85);
      signal.throwIfAborted();
      await context.check(true);
      if (context.restore) {
        await verifyIdentity();
        await context.restore();
      }
    }
    const fresh = await read();
    if (!this.patchMatches(preview, fresh, step)) shifted(changed);
    await context.check();
    signal.throwIfAborted();
    proposal.frame = preview;
    proposal.renewed = true;
    // Feedback must be measured from the confirmed hover state.
    this.observation = { frame: preview, map: null };
  }
  // Wait for a changed, settled desktop. The timeout bounds observation, never retries input.
  async settle(limit) {
    const { signal, observation } = this;
    if (!observation?.frame) {
      await this.delay(limit, undefined, { signal });
      return;
    }
    let last;
    const deadline = performance.now() + limit;
    for (const ms of [24, 42, 64, 92, 125, 155, 190]) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await this.delay(Math.min(ms, remaining), undefined, { signal });
      signal.throwIfAborted();
      const now = await this.read();
      signal.throwIfAborted();
      if (!now) continue;
      if (now !== observation.frame && last === now) return;
      last = now;
    }
  }
  async after(step, more, fresh = false) {
    if (!mutates(step)) return "";
    const { signal, observation } = this;
    if (!observation) return "";
    const next = async () => {
      signal.throwIfAborted();
      const frame = await this.read(fresh);
      signal.throwIfAborted();
      if (!frame) throw Error("No current screen. Paused.");
      return frame;
    };
    const local =
      (step.action.includes("click") || step.action === "drag") &&
      Number.isFinite(step.x) &&
      Number.isFinite(step.y);
    const unchanged = (frame) =>
      frame === observation.frame ||
      (local && this.patchMatches(observation.frame, frame, step));
    let frame = await next();
    let same = unchanged(frame);
    if (same) {
      await this.delay(120);
      frame = await next();
      same = unchanged(frame);
    }
    this.unverified = same;
    this.unverifiedClick = same && local && step.action.includes("click");
    this.retry = this.unverified ? this.attempt : null;
    this.focusClick = null;
    this.cached = { frame, at: performance.now(), focus: this.active() };
    // Another complete call can arrive in this same model response.
    // Keep its baseline, but never reuse the previous control identities.
    this.observation = { frame, map: null };
    return this.unverified
      ? (this.unverifiedClick ? uncertainClick : uncertain) +
          (more ? " Remaining actions were skipped." : "")
      : changed;
  }
}
module.exports = { Guard, needsReview, mutates };
