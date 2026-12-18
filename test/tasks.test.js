const test = require("node:test");
const assert = require("node:assert/strict");
const {
  Journal,
  Recovery,
  revise,
  preview,
  beforeInput,
  sameForeground,
  waitForIdle,
} = require("../app/tasks");
const { Guard } = require("../app/controls/guard");
const { launch, nativeStep } = require("../app/cua-actions");
const { readMessage } = require("../app/chat-stream");
const sleep = async () => {};
const signal = new AbortController().signal;
const idle = {
  sample: () => ({ x: 12, y: 27 }),
  signal,
  check() {},
  notify() {},
  sleep,
  sent: [],
};
test("no pointer movement: an approval popup or temporary null foreground must resolve to the original window", async () => {
  for (const initial of [null, 12n]) {
    let view = initial;
    const ok = await sameForeground(
      () => view,
      20n,
      signal,
      async () => {
        view = 20n;
      },
    );
    assert.equal(ok, true);
    assert.equal(
      await sameForeground(() => initial, 20n, signal, sleep),
      false,
    );
  }
});
test("focus changes without mouse movement: discard old click and dispatch only from a new observation", async () => {
  let hwnd = 1n,
    frame = "A";
  const guard = new Guard({
    active: () => hwnd,
    bounds: () => null,
    access: { close() {} },
    read: async () => frame,
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    delay: sleep,
  });
  const recovery = new Recovery();
  const clicks = [];
  const cua = {
    connect: sleep,
    cursor: sleep,
    call: async (name, args) => {
      if (name === "get_screen_size") return { width: 1000, height: 1000 };
      clicks.push(args);
    },
  };
  const check = async () => {};
  const send = async (step) => {
    const proposal = await guard.before(step, check, { checkAtDispatch: true });
    await nativeStep(
      cua,
      step,
      {},
      { width: 1000, height: 1000 },
      signal,
      () => guard.recheck(proposal, step, { check }),
      proposal.item,
    );
  };
  await guard.observe(frame);
  hwnd = 2n;
  const feedback = await send({ action: "click", x: 100, y: 100 }).catch((e) =>
    recovery.replan(e, idle),
  );
  assert.match(feedback, /Inspect the new screen/);
  assert.deepEqual(clicks, []);
  frame = "B";
  await guard.observe(frame);
  await send({ action: "click", x: 200, y: 300 });
  assert.equal(clicks.length, 1);
});
test("an adjacent animation can change the preview but not the verified button", async () => {
  let same = true,
    approved = 0;
  const guard = new Guard({
    access: { close() {}, run: async () => same },
    read: async () => "animated",
    delay: sleep,
    approve: async () => {
      approved++;
      return false;
    },
    patchMatches: (a, b, step, area) => area?.width === 0.08,
  });
  const item = {
    role: "button",
    x: 140,
    y: 125,
    w: 80,
    h: 50,
    left: 100,
    top: 100,
    target: {},
  };
  const proposal = { item, target: item.target, frame: "initial" };
  const step = { action: "click", x: 140, y: 125 };
  await guard.recheck(proposal, step, { check: sleep });
  assert.equal(approved, 0);
  same = false;
  await assert.rejects(guard.recheck(proposal, step, { check: sleep }), {
    beforeInput: true,
  });
});
test("unidentified replacement requests a new screen and never reuses prior approval", async () => {
  const guard = new Guard({
    access: { close() {} },
    read: async () => "different",
    patchMatches: () => false,
    delay: sleep,
    approve: assert.fail,
  });
  await assert.rejects(
    guard.recheck(
      { frame: "prior" },
      { action: "click", x: 250, y: 200 },
      { check: sleep },
    ),
    { beforeInput: true },
  );
});
test("after a partial batch, protect the first click and never resend the second from stale coordinates", async () => {
  const recovery = new Recovery();
  const first = { action: "click", x: 100, y: 200 };
  recovery.protect([first]);
  let samples = 0;
  const feedback = await recovery.replan(beforeInput("moved"), {
    ...idle,
    sent: ["click"],
    sample: () => ({ x: ++samples < 4 ? 0 : 100, y: 12 }),
  });
  assert.match(feedback, /Already dispatched: click/);
  assert.ok(samples >= 10);
  assert.throws(
    () => recovery.assertFresh({ ...first, x: 101 }),
    /already sent/,
  );
  recovery.assertFresh({ ...first, x: 300 });
  for (let i = 1; i < 8; i++)
    await recovery.replan(beforeInput("repaint"), idle);
  await assert.rejects(recovery.replan(beforeInput("repaint"), idle));
});
test("recovery never retries uncertain dispatch, cancellation, input takeover or endless movement", async () => {
  const r = new Recovery();
  await assert.rejects(
    r.replan(beforeInput("uncertain"), { ...idle, dispatched: true }),
  );
  await assert.rejects(r.replan(Error("Action cancelled"), idle));
  await assert.rejects(
    waitForIdle({
      ...idle,
      check() {
        throw Error("typing");
      },
    }),
    /typing/,
  );
  await assert.rejects(waitForIdle({ ...idle, signal: AbortSignal.abort() }));
  let x = 0;
  assert.equal(
    await waitForIdle({ ...idle, sample: () => ({ x: (x += 5), y: 1 }) }),
    false,
  );
});
test("only confirmed unique catalog matches launch, with the original native object", async () => {
  const app = { name: "Adobe Photoshop 2026", launch_path: "native-id" };
  const apps = [
    app,
    { name: "WhatsApp" },
    { name: "Notepad++" },
    { name: "Uninstall Demo" },
  ];
  const calls = [];
  const cua = {
    apps: async () => apps,
    launch: async (a) => calls.push(a),
    call: assert.fail,
  };
  const run = (text, check = assert.fail) =>
    launch(cua, text, signal, false, null, check);
  await run("photoshop", (name) => assert.equal(name, app.name));
  await run("Whats app", (name) => assert.equal(name, "WhatsApp"));
  await assert.rejects(run("notepad"), /No exact/);
  await assert.rejects(run("uninstall demo 2"), /No exact/);
  await assert.rejects(
    run("photoshop", () => {
      throw Error("Cancelled");
    }),
    /Cancelled/,
  );
  apps.push({ name: "Photoshop 2024" });
  await assert.rejects(run("photoshop"), /Multiple/);
  assert.deepEqual(calls, apps.slice(0, 2));
});
test("history is bounded and redacted, revisions preserve pending instructions without action arguments", () => {
  const j = new Journal();
  for (let i = 0; i < 55; i++) j.start("chatgpt");
  const step = { action: "type", text: "private data" };
  j.step(step).state = "Dispatching";
  j.usage({ cost: 0.013, total_tokens: 101 });
  j.usage({ totalTokens: 2, cost: "n/a" });
  j.end("Revised");
  assert.equal(j.entries.length, 50);
  const latest = j.entries[0];
  assert.equal(latest.tokens, 103);
  assert.equal(latest.usd, 0.013);
  assert.equal(latest.steps[0].state, "Unconfirmed");
  assert.equal(j.entries[1].usd, null);
  assert.doesNotMatch(JSON.stringify(j.entries), /private data/);
  const revised = revise("Draft a reply", "In French", latest.steps);
  assert.match(revised, /Draft a reply/);
  assert.match(revised, /In French/);
  assert.doesNotMatch(revised, /private data/);
  assert.doesNotMatch(
    preview([
      step,
      {
        action: "cua",
        text: JSON.stringify({
          tool: "click",
          arguments: { value: "private data" },
        }),
      },
    ]),
    /private data/,
  );
});
test("usage from both JSON and streamed replies remains separate from text", async () => {
  const journal = new Journal();
  journal.start("openrouter");
  const cb = (data) => journal.usage(data);
  await readMessage(
    Response.json({
      choices: [{ message: { content: "hi" } }],
      usage: { total_tokens: 12, cost: 0.05 },
    }),
    signal,
    null,
    "router",
    cb,
  );
  const data = {
    choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
    usage: { total_tokens: 8, cost: 0.02 },
  };
  const reply = await readMessage(
    new Response("data: " + JSON.stringify(data) + "\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    }),
    signal,
    null,
    "router",
    cb,
  );
  assert.equal(reply.content, "ok");
  assert.equal(journal.active.tokens, 20);
  assert.equal(journal.active.usd, 0.07);
});

test("correction context expires and cannot attach to unrelated requests", () => {
  const { voiceRevision } = require("../app/tasks");
  let now = 0;
  const make = () => voiceRevision("old goal", [], () => now);
  const update = make(),
    other = make(),
    expired = make();
  assert.match(update("Actually, the second one"), /old goal/);
  assert.equal(update("Non, annule"), "Non, annule");
  assert.equal(other("Open notes"), "Open notes");
  assert.equal(other("Non, annule"), "Non, annule");
  now = 30001;
  assert.equal(expired("Non, annule"), "Non, annule");
});

test("compact reads only reuse a complete reviewed snapshot for this window and request", async () => {
  const { modelTool } = require("../app/cua-actions");
  const tool = "get_window_state",
    seen = [];
  let truncated = false;
  const cua = {
    connect: async () =>
      new Map([[tool, { inputSchema: { properties: { since: {} } } }]]),
    call: async (_, args) => {
      seen.push(args.since);
      return {
        pid: args.pid,
        window_id: args.window_id,
        snapshot_id: "s" + seen.length,
        tree_markdown: "contents",
        truncated,
      };
    },
  };
  const read = (extra = {}, s = signal) =>
    modelTool(
      cua,
      {
        text: JSON.stringify({
          tool,
          arguments: {
            pid: 1,
            window_id: 2,
            include_screenshot: false,
            ...extra,
          },
        }),
      },
      s,
      async (preview) =>
        assert.equal(preview.includes('"since"'), seen.length === 1),
    );
  await read();
  await read();
  await read({ window_id: 3 });
  await read();
  await read({}, new AbortController().signal);
  await read({ full_output: true });
  truncated = true;
  await read();
  await read();
  assert.deepEqual(seen, [
    undefined,
    "s1",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});
test("only a precise driver refusal proves that a stale click did not run", async () => {
  const { Cua } = require("../app/cua");
  const c = new Cua(".");
  c.tools = new Map(
    ["click", "double_click"].map((n) => [n, { inputSchema: {} }]),
  );
  const msg =
    "click refused: the window's tree changed since ui_tree_revision 11 (now 22). Read it again with get_window_state (since: <snapshot_id>) and plan the action from that read.";
  let text = msg;
  c.client = {
    callTool: async () => ({
      isError: true,
      content: [{ type: "text", text }],
    }),
  };
  await assert.rejects(c.request("click", {}), { code: "CUA_NO_MOUSE_INPUT" });
  await assert.rejects(
    c.request("double_click", {}),
    (e) => e.code !== "CUA_NO_MOUSE_INPUT",
  );
  text = msg + " It may have been sent.";
  await assert.rejects(
    c.request("click", {}),
    (e) => e.code !== "CUA_NO_MOUSE_INPUT",
  );
});
test("catalogs exclude malformed, batch, text-only and tool-less entries", () => {
  const { codexModels, routerModels } = require("../app/providers");
  const data = {
    id: "live-one",
    architecture: {
      input_modalities: ["image", "audio"],
      output_modalities: ["text"],
    },
    supported_parameters: ["tools"],
  };
  assert.deepEqual(
    routerModels([
      null,
      data,
      { ...data, id: "offline-batch" },
      { ...data, supported_parameters: "tools" },
      {
        ...data,
        architecture: {
          input_modalities: ["image"],
          output_modalities: ["image"],
        },
      },
      { ...data, architecture: { input_modalities: ["text"] } },
    ]),
    [{ id: "live-one", audio: true }],
  );
  assert.deepEqual(
    codexModels([
      { model: "test", inputModalities: "image" },
      { model: "good", inputModalities: ["image"], serviceTiers: "invalid" },
    ]).map((m) => m.id),
    ["good"],
  );
});

test("progress resets consecutive failures but not duplicate protection", async () => {
  const r = new Recovery(),
    events = [];
  const step = { action: "type", text: "private" };
  r.protect([step]);
  for (let i = 0; i < 12; i++) {
    await r.replan(beforeInput("keyboard private"), {
      ...idle,
      log: (e) => events.push(e),
    });
    r.progress();
  }
  assert(events.every((e) => e.attempt === 1 && e.reason === "field"));
  assert(!JSON.stringify(events).includes("private"));
  assert.throws(() => r.assertFresh(step), /already sent/);
});
test("wait for repaint and focus stability while tolerating small animation", async () => {
  let count = 0;
  assert(
    await waitForIdle({
      ...idle,
      snapshot: () => {
        count++;
        const pixels = Buffer.alloc(400, count === 1 ? 255 : 0);
        pixels[0] = (count % 2) * 255;
        return { focus: count < 3 ? 1 : 2, pixels, size: "same" };
      },
    }),
  );
  assert.equal(count, 5);
});
test("no frames cannot authorize replanning and ongoing animation is bounded", async () => {
  assert.equal(await waitForIdle({ ...idle, snapshot: () => null }), false);
  let n = 0;
  assert(
    await waitForIdle({
      ...idle,
      snapshot: () => ({ pixels: Buffer.alloc(400, (++n % 2) * 255) }),
    }),
  );
  assert.equal(n, 10);
});
