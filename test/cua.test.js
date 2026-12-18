const test = require("node:test");
const assert = require("node:assert/strict");
const { nativeStep, makeInput, modelTool } = require("../app/cua-actions");
const { validate } = require("../app/commands");
const { appArgs, appsFrom, embeddedEntry } = require("../app/cua");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const ReplyAudio = require("../app/speaker");
const { google, router } = require("../app/gemini-wire");
const Live = require("../app/realtime");
const { EventEmitter } = require("node:events");
test("the packaged embedded SDK imports from physically unpacked dependencies", () => {
  const resources = path.resolve("Resources with spaces");
  assert.equal(
    embeddedEntry(path.resolve("opendive")),
    "@trycua/cua-driver/embedded",
  );
  assert.equal(
    fileURLToPath(embeddedEntry(path.join(resources, "app.asar"))),
    path.join(
      resources,
      "app.asar.unpacked",
      "node_modules",
      "@trycua",
      "cua-driver",
      "dist",
      "embedded.js",
    ),
  );
  const { mac } = require("../package.json").build;
  assert.ok(mac.asarUnpack.includes("node_modules/@trycua/**"));
  assert.ok(mac.asarUnpack.includes("node_modules/@ubjs/**"));
});
test("launch resolution uses only a driver-supplied native target across systems", () => {
  for (const key of [
    "path",
    "launch_path",
    "bundle_id",
    "desktop_id",
    "aumid",
  ]) {
    const item = { name: "My app", [key]: "osIdentifier" };
    assert.deepEqual(appArgs(item, { [key]: {}, name: {} }), {
      [key]: "osIdentifier",
    });
    assert.deepEqual(appsFrom({ apps: [item, { name: "not launchable" }] }), [
      item,
    ]);
  }
  for (const text of [
    "cmd.exe",
    "/bin/sh",
    "hello && start",
    "https://example.org",
    "a\nb",
  ])
    assert.throws(() => validate([{ action: "launch", text }]));
});
test("desktop coordinates map to physical pixels and always stay inside the display", () => {
  for (const size of [
    { width: 3840, height: 1080 },
    { width: 2560, height: 1600 },
    { width: 1920, height: 1080 },
  ]) {
    for (const a of ["click", "right_click", "double_click", "move"]) {
      const [tool, args] = makeInput(
        { action: a },
        { x: 0.999999, y: 0.5 },
        size,
      );
      assert.equal(tool, a === "move" ? "move_cursor" : a);
      assert.deepEqual(args, {
        scope: "desktop",
        x: size.width - 1,
        y: size.height / 2,
      });
    }
  }
  assert.throws(() =>
    makeInput(
      { action: "click" },
      { x: -0.01, y: 0.1 },
      { width: 1080, height: 720 },
    ),
  );
});
test("shortcut translation and Unicode are handed to Cua without shell expansion", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    const [, args] = makeInput(
      { action: "press", text: "primary+shift+v" },
      null,
      null,
      platform,
    );
    assert.deepEqual(args.keys, [
      platform === "darwin" ? "cmd" : "ctrl",
      "shift",
      "v",
    ]);
  }
  assert.equal(
    makeInput({ action: "type", text: "été 你好 🌊" })[1].text,
    "été 你好 🌊",
  );
  assert.equal(makeInput({ action: "press", text: "end" })[0], "press_key");
});
test("cancellation during driver warm-up prevents input and refusals never retry", async () => {
  const events = [];
  const driver = {
    connect: async () => {},
    cursor: async () => {},
    call: async (name) => {
      events.push(name);
      throw Error("refused");
    },
  };
  const run = (fn) =>
    nativeStep(
      driver,
      { action: "type", text: "hello" },
      null,
      null,
      undefined,
      fn,
    );
  await assert.rejects(
    run(() => {
      throw Error("cancelled");
    }),
    /cancelled/,
  );
  assert.equal(events.length, 0);
  await assert.rejects(
    run(() => {}),
    /refused/,
  );
  assert.deepEqual(events, ["type_text"]);
});
test("native model tools require review and administrative tools stay manual", async () => {
  const calls = [];
  const tools = new Map([
    ["list_windows", {}],
    ["run_script", {}],
    ["launch_app", {}],
  ]);
  const c = { connect: async () => tools, call: async (n) => calls.push(n) };
  const run = (tool, review = assert.fail) =>
    modelTool(
      c,
      { text: JSON.stringify({ tool }) },
      new AbortController().signal,
      review,
    );
  assert(!JSON.parse(await run("tools")).includes("run_script"));
  await assert.rejects(run("run_script"), /Apps & tools/);
  await assert.rejects(
    run("list_windows", () => {
      throw Error("cancelled");
    }),
    /cancelled/,
  );
  assert.equal(calls.length, 0);
  await run("list_windows", () => {});
  assert.deepEqual(calls, ["list_windows"]);
});
test("Live wires extract 24 kHz voice separately from the transcript and ignore images", () => {
  const data = "AAACAA==";
  const g = google("", "").read({
    serverContent: {
      outputTranscription: { text: "Hello" },
      modelTurn: {
        parts: [
          { inlineData: { mimeType: "audio/pcm;rate=24000", data } },
          { inlineData: { mimeType: "image/jpeg", data: "bad" } },
        ],
      },
    },
  });
  assert.deepEqual(g.pcm, [data]);
  assert.equal(g.delta, "Hello");
  assert.deepEqual(
    router("", "").read({ type: "response.output_audio.delta", delta: data })
      .pcm,
    [data],
  );
});
test("PCM chunks are contiguous and Stop immediately disconnects every node", () => {
  const starts = [],
    nodes = [];
  const ctx = {
    currentTime: 1,
    createBuffer(ch, n, hz) {
      assert.equal(hz, 24000);
      assert.equal(ch, 1);
      return { duration: n / hz, getChannelData: () => new Float32Array(n) };
    },
    createBufferSource() {
      let s = {
        connect() {},
        start(t) {
          starts.push(t);
        },
        stop() {
          s.stopped = true;
        },
        disconnect() {},
      };
      nodes.push(s);
      return s;
    },
  };
  const audio = new ReplyAudio(() => ctx);
  audio.play(Buffer.alloc(4800).toString("base64"));
  audio.play(Buffer.alloc(4800).toString("base64"));
  assert.equal(starts[1], starts[0] + 0.1);
  audio.stop();
  assert(nodes.every((n) => n.stopped));
  assert.equal(audio.nodes.size, 0);
});
test("voice settings are provider-specific and the Gemini default stays implicit", () => {
  const { replyVoice } = require("../app/providers");
  assert.equal(replyVoice({ apiVoice: "Kore" }, "api"), "marin");
  assert.equal(replyVoice({ geminiVoice: "Kore" }, "gemini"), "Kore");
  assert.equal(replyVoice({ geminiVoice: "Kore" }, "routerlive"), undefined);
  assert.equal(
    google("", "").setup().setup.generationConfig.speechConfig,
    undefined,
  );
  assert.equal(
    google("", "", "", "Kore").setup().setup.generationConfig.speechConfig
      .voiceConfig.prebuiltVoiceConfig.voiceName,
    "Kore",
  );
});
test("OpenAI Realtime uses voice only on request and ignores stale audio", async () => {
  class Socket extends EventEmitter {
    send(m) {
      this.sent = JSON.parse(m);
    }
  }
  const audio = [];
  const client = new Live(
    "test",
    { speaker: (d) => audio.push(d), replyVoice: "cedar", status: () => {} },
    Socket,
  );
  client.ws.emit("open");
  assert.deepEqual(client.ws.sent.session.output_modalities, ["audio"]);
  assert.equal(client.ws.sent.session.audio.output.voice, "cedar");
  client.id = "current";
  client.pending = true;
  for (const response_id of ["old", "current"])
    client.ws.emit(
      "message",
      JSON.stringify({
        type: "response.output_audio.delta",
        response_id,
        delta: "AAACAA==",
      }),
    );
  assert.deepEqual(audio, ["AAACAA=="]);
});

test("Windows click errors distinguish preflight from dispatch without retrying or leaking handles", async () => {
  const { Cua } = require("../app/cua");
  const post =
    "foreground_unavailable: exact target HWND 0x40162 or a verified same-process post-action window was not foreground after the click (actual foreground HWND 0xe0d26)";
  for (const text of [
    post,
    "foreground_unavailable: Windows did not activate exact target HWND 0x1234 (actual foreground HWND 0x5678); no mouse input was sent",
    "foreground_unavailable: exact target HWND 0x1234 disappeared before mouse input could be sent",
    "foreground_unavailable: other 0x1234",
  ]) {
    const c = new Cua(".");
    let calls = 0;
    c.tools = new Map(
      ["click", "get_screen_size"].map((name) => [name, { inputSchema: {} }]),
    );
    c.connect = c.cursor = async () => {};
    const bounds = { width: 3840, height: 1080 };
    c.client = {
      callTool: async ({ name }) => {
        if (name === "get_screen_size") return { structuredContent: bounds };
        calls++;
        return { isError: true, content: [{ type: "text", text }] };
      },
    };
    const run = () =>
      nativeStep(
        c,
        { action: "click", x: 500, y: 500 },
        null,
        bounds,
        new AbortController().signal,
        async () => {},
      );
    if (text === post)
      assert.deepEqual(await run(), {
        focusChanged: true,
        effect: "unverifiable",
      });
    else
      await assert.rejects(
        run(),
        (e) =>
          !e.message.includes("0x") &&
          (text.includes("other")
            ? /could not confirm focus/
            : /No click was sent/
          ).test(e.message),
      );
    assert.equal(calls, 1);
  }
});

test("Cua binds a verified center button to a local window snapshot and never falls back after input", async () => {
  const nativeWindow = { pid: 123, window_id: 456 };
  const item = {
    role: "button",
    x: 500,
    y: 500,
    nativeWindow,
    target: {
      control: { x: 400, y: 380, width: 200, height: 40, name: "Test" },
    },
  };
  const button = {
    label: "Test",
    role: "Button",
    frame: { x: 400, y: 380, w: 200, h: 40 },
    enabled: true,
    actions: ["invoke"],
    element_token: "s00000001:1",
  };
  const bounds = { width: 1000, height: 800 };
  for (const scenario of [
    "exact",
    "unavailable",
    "stale",
    "moved",
    "ambiguous",
    "disabled",
    "cancel",
    "off-center",
    "right_click",
  ]) {
    const calls = [];
    const c = {
      connect: async () => {},
      cursor: async () => {},
      call: async (name, args) => {
        calls.push([name, args]);
        if (name === "get_screen_size") return bounds;
        if (name === "get_window_state") {
          assert.equal(args.include_screenshot, false);
          assert.equal(args.window_id, nativeWindow.window_id);
          return {
            ...nativeWindow,
            pid: scenario === "stale" ? 124 : 123,
            ui_tree_revision: 777,
            elements:
              scenario === "ambiguous"
                ? [button, button]
                : scenario === "moved"
                  ? [{ ...button, frame: { ...button.frame, x: 10 } }]
                  : [{ ...button, enabled: scenario !== "disabled" }],
          };
        }
        if (scenario === "unavailable") throw Error("background_unavailable");
      },
    };
    const run = () =>
      nativeStep(
        c,
        {
          action: scenario === "right_click" ? scenario : "click",
          x: scenario === "off-center" ? 525 : 500,
          y: 500,
        },
        null,
        bounds,
        new AbortController().signal,
        async () => {
          if (scenario === "cancel") throw Error("cancelled");
        },
        item,
      );
    if (["stale", "disabled", "cancel", "unavailable"].includes(scenario))
      await assert.rejects(run(), /changed|cancelled|background_unavailable/);
    else await run();
    const clicks = calls.filter(([n]) => n.includes("click"));
    if (["stale", "disabled", "cancel"].includes(scenario)) {
      assert.equal(clicks.length, 0);
      continue;
    }
    assert.equal(clicks.length, 1);
    if (["exact", "unavailable"].includes(scenario))
      assert.deepEqual(clicks[0][1], {
        element_token: button.element_token,
        ui_tree_revision: 777,
        delivery_mode: "background",
      });
    else assert.equal(clicks[0][1].scope, "desktop");
  }
});

test("a mismatched desktop aspect ratio blocks pointer input", async () => {
  const driver = {
    connect: async () => {},
    cursor: async () => {},
    call: async (name) => {
      assert.equal(name, "get_screen_size");
      return { width: 1920, height: 1080 };
    },
  };
  await assert.rejects(
    nativeStep(
      driver,
      { action: "click", x: 500, y: 500 },
      null,
      { width: 3840, height: 1080 },
      null,
      assert.fail,
    ),
    /display changed/,
  );
});

test("native drag works in either direction and validates both endpoints before dispatch", async () => {
  const step = { action: "drag", x: 900, y: 25, toX: 0, toY: 1000 };
  assert.deepEqual(validate([step]), [step]);
  const props = Object.fromEntries(
    ["scope", "from_x", "from_y", "to_x", "to_y"].map((k) => [k, {}]),
  );
  const calls = [];
  const cua = {
    connect: async () =>
      new Map([["drag", { inputSchema: { properties: props } }]]),
    cursor: async () => {},
    call: async (name, args) => {
      if (name === "get_screen_size") return { width: 3840, height: 2160 };
      calls.push([name, args]);
    },
  };
  const send = () =>
    nativeStep(
      cua,
      step,
      null,
      { width: 1920, height: 1080 },
      new AbortController().signal,
      async () => calls.push("checked"),
    );
  await send();
  assert.deepEqual(calls, [
    "checked",
    [
      "drag",
      { scope: "desktop", from_x: 3456, from_y: 54, to_x: 0, to_y: 2159 },
    ],
  ]);
  delete props.scope;
  await assert.rejects(send, /unavailable/);
  assert.equal(calls.length, 2);
  for (const wrong of [
    { toX: NaN },
    { y: null },
    { toY: 1001 },
    { x: -1 },
    { toX: 900, toY: 25 },
    { toX: "15" },
  ])
    assert.throws(() => validate([{ ...step, ...wrong }]));
  const { Recovery } = require("../app/tasks");
  const r = new Recovery();
  r.protect([step]);
  assert.throws(() => r.assertFresh({ ...step, toX: 40 }), /already sent/);
});

test("desktop double/right clicks use one compatible dispatch, never window-local aliases", async () => {
  const props = {
    scope: { enum: ["window", "desktop"] },
    x: {},
    y: {},
    count: { maximum: 3 },
    button: { enum: ["left", "right"] },
  };
  const tools = new Map([["click", { inputSchema: { properties: props } }]]);
  const size = { width: 2000, height: 1000 };
  const calls = [];
  const cua = {
    connect: async () => tools,
    cursor: async () => {},
    call: async (n, a) => (n === "get_screen_size" ? size : calls.push([n, a])),
  };
  for (const action of ["double_click", "right_click"]) {
    const run = () =>
      nativeStep(
        cua,
        { action, x: 185, y: 600 },
        null,
        size,
        new AbortController().signal,
        async () => {},
      );
    tools.set(action, {
      inputSchema: { properties: { x: {}, y: {}, pid: {} } },
    });
    await run();
    assert.deepEqual(calls.shift(), [
      "click",
      {
        scope: "desktop",
        x: 370,
        y: 600,
        ...(action === "double_click" ? { count: 2 } : { button: "right" }),
      },
    ]);
    tools.delete("click");
    await assert.rejects(run(), /unavailable/);
    assert.equal(calls.length, 0);
    tools.set(action, { inputSchema: { properties: props } });
    await run();
    assert.equal(calls.shift()[0], action);
    tools.set("click", { inputSchema: { properties: props } });
  }
});
