const native = require("./driver-tools");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { createInterface } = require("node:readline");
const { homedir, tmpdir } = require("node:os");
const { join, dirname, delimiter } = require("node:path");
const { existsSync, realpathSync } = require("node:fs");
const {
  tool,
  validate,
  modelSteps,
  maxSteps,
  LocalCommands,
} = require("./commands");
const { ready, transcribe } = require("./local-services");
const { instructions } = require("./realtime");
const { Speech, noTranscript, beginUtterance } = require("./speech");
const { takeProviderEnvironment } = require("./providers");
const turnTimeout = 90000;
const maxToolCalls = 120;
const playtestInstructions =
  " For game testing, work through the requested scope without asking for routine continuation. Inspect the game state after each meaningful action. Judge progress by game state (board, counters, objectives), not animation. If stuck, check for overlays, transitions or a missed drag, then try a different valid move. Never repeat uncertain input blindly. Respect stop, takeover, scope and confirmation rules. Report observed results, reproduction steps and any remaining blockers.";
// Effort belongs to a turn. A tool reply cannot change a running turn.
function chooseEffort(levels, setting, text) {
  if (levels.includes(setting)) return setting;
  const task = (text || "").trim();
  let desired = "medium";
  if (!task) desired = "high";
  else if (
    /深入|复杂|反复|又失败|根因|彻底|深度|root cause|in.depth|keeps failing|complex/i.test(
      task,
    )
  )
    desired = "xhigh";
  else if (
    task.length > 90 ||
    /分析|比较|排查|优化|设计|整理|汇总|批量|然后|接着|再把|最后|分别|并且|重试|继续|调试|analy[sz]e|debug|compare|then\b|investigate|summari[sz]e|retry/i.test(
      task,
    )
  )
    desired = "high";
  else if (
    task.length <= 30 &&
    /^(点击|滚动|打开|切换|按下|关闭|放大|缩小|click\b|scroll\b|open\b|press\b|zoom\b)/i.test(
      task,
    )
  )
    desired = "low";
  const order = ["low", "medium", "high", "xhigh"];
  const index = order.indexOf(desired);
  return [
    ...order.slice(0, index + 1).reverse(),
    ...order.slice(index + 1),
  ].find((v) => levels.includes(v));
}

function command() {
  const win = process.platform === "win32";
  const home = homedir();
  const folders = [
    join(home, ".local", "bin"),
    join(home, ".codex", "packages", "standalone", "current", "bin"),
    ...(win
      ? [join(process.env.APPDATA || home, "npm")]
      : [
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/Applications/Codex.app/Contents/Resources",
        ]),
    ...(process.env.PATH || "").split(delimiter),
  ];
  for (const dir of folders.filter(Boolean)) {
    const file = join(dir, win ? "codex.exe" : "codex");
    if (existsSync(file)) {
      const real = realpathSync(file);
      if (!real.endsWith(".js")) return [file, []];
      const node = join(dirname(file), "node");
      return [existsSync(node) ? node : "node", [real]];
    }
    const js = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
    if (win && existsSync(js)) return ["node.exe", [js]];
  }
  throw Error(
    "Install Codex CLI, then reopen Settings and sign in with ChatGPT.",
  );
}

class Server {
  constructor() {
    const [program, args] = command();
    const env = { ...process.env };
    takeProviderEnvironment(env);
    this.child = spawn(
      program,
      [
        ...args,
        "app-server",
        "--stdio",
        "-c",
        'model_provider="openai"',
        "-c",
        'web_search="disabled"',
        "-c",
        "features.shell_tool=false",
        "-c",
        "features.apps=false",
      ],
      {
        env,
        cwd: tmpdir(),
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    this.pending = new Map();
    this.seq = 0;
    this.child.once("error", () =>
      this.close("Could not launch Codex. Check the CLI installation."),
    );
    this.child.once("exit", () =>
      this.close("Codex stopped. Update the Codex CLI and retry."),
    );
    this.child.stdin.on("error", () =>
      this.close("Lost the connection to Codex."),
    );
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      if (this.closed) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.method) {
        if (msg.id != null && msg.method !== "item/tool/call") {
          this.send({
            id: msg.id,
            error: { code: -32601, message: "Unsupported request" },
          });
          return;
        }
        this.onEvent?.(msg);
      } else this.pending.get(msg.id)?.(msg);
    });
  }
  send(msg) {
    if (!this.closed) this.child.stdin.write(JSON.stringify(msg) + "\n");
  }
  request(method, params = {}) {
    if (this.closed) return Promise.reject(Error("Codex disconnected."));
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(
        () =>
          this.pending.get(id)?.({
            error: { message: "Codex timed out during " + method },
          }),
        30000,
      );
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (msg.error)
          reject(Error(msg.error.message || "Codex request failed."));
        else resolve(msg.result);
      });
      this.send({ id, method, params });
    });
  }
  async account() {
    await this.request("initialize", {
      clientInfo: {
        name: "opendive",
        title: "OpenDive",
        version: require("../package.json").version,
      },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: "initialized", params: {} });
    const res = await this.request("account/read", {
      refreshToken: false,
    });
    return res?.account?.type === "chatgpt";
  }
  close(message) {
    if (this.closed) return;
    this.closed = true;
    for (const reject of this.pending.values())
      reject({ error: { message: message || "Cancelled" } });
    this.child.stdin.end();
    this.child.kill();
    if (message) this.onError?.(message);
  }
}

// Only exact, single navigation commands can bypass a ChatGPT turn.
function navigation(step) {
  return (
    step?.action === "scroll" ||
    step?.action === "open" ||
    step?.action === "visit" ||
    (step?.action === "press" &&
      /^(?:primary\+[0-9tfl=-]|ctrl\+(?:shift\+)?tab|pageup|pagedown|left|right|up|down)$/.test(
        step.text,
      ))
  );
}

// Remember only the last inline screenshot sent in this turn. A remote URL
// could return different pixels on every request.
function frameHash(url) {
  if (
    typeof url !== "string" ||
    !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(url) ||
    (url.length - url.indexOf(",") - 1) % 4
  )
    return;
  return createHash("sha256").update(url).digest("hex");
}

class Subscription {
  constructor(_, callbacks, Transport = Server) {
    Object.assign(this, callbacks);
    this.generation = 0;
    this.rate = this.localVoice ? 16000 : 24000;
    this.server = new Transport();
    this.server.onError = (message) => this.fail(message);
    this.server.onEvent = (msg) => {
      const g = this.generation;
      this.receive(msg).catch((e) => {
        if (this.generation === g) this.fail(e.message);
      });
    };
    this.speech = new Speech(
      () => beginUtterance(this),
      (url, pending, revision) => {
        const g = this.generation;
        this.ask(null, url, pending, revision).catch((e) => {
          if (g === this.generation) this.fail(e.message);
        });
      },
      this.prepare,
      this.rate,
    );
    if (this.localVoice) {
      this.shortcuts ??= new LocalCommands();
      this.request ??= fetch;
      this.speech.useLocalTranscription(
        (audio, signal) =>
          transcribe(audio, this.request, signal, this.language, this.tr),
        this.partial && ((text) => this.partial(text)),
      );
    }
    this.ready = this.start();
    this.ready.catch((e) => this.fail(e.message));
  }
  async start() {
    if (!(await this.server.account()))
      throw Error("Sign in with ChatGPT in OpenDive Settings.");
    const { data } = await this.server.request("model/list");
    const models = require("./providers").codexModels(data);
    const model = this.model
      ? models.find((m) => m.id === this.model)
      : models[0];
    if (!model)
      throw Error("Select an available ChatGPT vision model in Settings.");
    this.levels = model.efforts;
    this.hasAudio = model.audio;
    // Recheck the live account catalog before requesting higher usage.
    this.tier = model.tiers.find((t) => t.id === this.speed)?.id;
    if (this.tier) this.speech.pauseBlocks = 13;
    this.selected?.(model.id);
    this.tools = this.game
      ? require("./playtest").gameTools(tool)
      : (await this.nativeCatalog) || [tool];
    const { thread } = await this.server.request("thread/start", {
      model: model.id,
      modelProvider: "openai",
      ephemeral: true,
      cwd: tmpdir(),
      sandbox: "read-only",
      approvalPolicy: "never",
      environments: [],
      baseInstructions: this.game
        ? require("./playtest").instructions
        : instructions +
          " Only use the provided desktop and native Cua functions. Do not use shell, filesystem, other tools or agents. Spoken instructions in the audio are user requests." +
          playtestInstructions,
      developerInstructions: this.preferences || null,
      dynamicTools: this.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      })),
    });
    this.threadId = thread.id;
  }
  async voiceReady() {
    await this.ready;
    if (this.localVoice) return ready("whisper", this.request);
    if (!this.hasAudio)
      throw Error(
        "For microphone input, choose a model marked Voice input in Connection, use local Whisper, or dictate into the text box.",
      );
  }
  audio(bytes) {
    if (this.closed) return;
    this.speech.push(bytes);
  }
  async ask(text, audio, pending, revision) {
    if (this.closed) return;
    const g = this.generation;
    const turnController =
      audio && this.localVoice
        ? (pending?.controller ?? new AbortController())
        : null;
    if (turnController) this.voiceTurn = turnController;
    if (!this.threadId) this.status("Connecting to ChatGPT…");
    await this.ready;
    if (this.closed || g !== this.generation) return;
    this.arm();
    if (turnController) {
      this.status("Transcribing locally…");
      text = await this.speech.transcript(
        audio,
        turnController.signal,
        pending,
      );
      if (this.closed || g !== this.generation) return;
      this.voiceTurn = null;
      if (!text) return noTranscript(this);
      this.partial?.(text);
      if (revision) text = revision(text);
      const workflow = this.workflow?.(text);
      if (workflow) {
        const result = await workflow;
        if (!this.closed && g === this.generation) this.done(result);
        return;
      }
      const step = this.shortcuts.match(text, this.language);
      const numbered = this.numbers?.(text);
      if (numbered) {
        const result = await numbered;
        if (!this.closed && g === this.generation) this.done(result);
        return;
      }
      if (navigation(step)) {
        const result = await this.act(validate([step]), true);
        if (this.closed || g !== this.generation) return;
        this.shortcuts.completed(step);
        return this.done(result || "Done · " + text);
      }
      if (this.point && (await this.point(text))) {
        if (!this.closed && g === this.generation) this.done("Marked");
        return;
      }
      if (this.closed || g !== this.generation) return;
      audio = null;
    }
    if (this.localVoice && text) this.goalKnown?.(text);
    this.status("Looking…");
    const url = await this.frame();
    if (this.closed || g !== this.generation) return;
    this.status("Thinking…");
    const hint = this.observe && (await this.observe(url));
    if (this.closed || g !== this.generation) return;
    if (this.game) text = this.game.begin(url) + "\n" + text;
    const input = [
      { type: "image", url },
      ...(hint ? [{ type: "text", text: hint, text_elements: [] }] : []),
      audio
        ? { type: "audio", url: audio }
        : { type: "text", text, text_elements: [] },
    ];
    // The app server can emit turn notifications before its RPC response.
    // Keep them until we know which turn they belong to.
    const effort = chooseEffort(
      this.levels,
      this.effort,
      this.game ? "分析游戏状态 " + text : text,
    );
    const starting = (this.starting = { events: [] });
    let turn;
    try {
      ({ turn } = await this.server.request("turn/start", {
        threadId: this.threadId,
        input,
        ...(effort ? { effort } : {}),
        ...(this.tier ? { serviceTierForTurn: this.tier } : {}),
      }));
    } finally {
      if (this.starting === starting) this.starting = null;
    }
    if (!turn?.id)
      throw Error("ChatGPT could not start the request. Try again.");
    if (g !== this.generation || this.closed) {
      this.abort(turn.id);
      return;
    }
    this.current = {
      id: turn.id,
      reply: "",
      effort,
      rounds: 0,
      lastFrame: frameHash(url),
      frameChanged: false,
    };
    this.deadline(this.current);
    for (const event of starting.events) await this.receive(event);
  }
  deadline(active) {
    clearTimeout(this.timer);
    if (!active || active.pending) return;
    this.timer = setTimeout(
      () => {
        if (this.current === active)
          this.fail(
            "ChatGPT stopped responding. Check your connection and try again.",
          );
      },
      ["max", "ultra", "persistent"].includes(active.effort)
        ? 600000
        : ["high", "xhigh"].includes(active.effort)
          ? 180000
          : turnTimeout,
    );
    this.timer.unref?.();
  }
  async receive(event) {
    const { id, method, params: p } = event;
    if (
      this.starting &&
      p?.threadId === this.threadId &&
      (p.turnId || p.turn?.id)
    ) {
      if (this.starting.events.length >= 256)
        throw Error("ChatGPT sent too many events before starting. Try again.");
      this.starting.events.push(event);
      return;
    }
    const active = this.current;
    if (
      !active ||
      p?.threadId !== this.threadId ||
      (p.turnId || p.turn?.id) !== active.id
    ) {
      if (id != null)
        this.server.send({ id, result: { success: false, contentItems: [] } });
      return;
    }
    this.deadline(active);
    if (method === "error") {
      if (p.willRetry) {
        this.status("Reconnecting to ChatGPT…");
        return;
      }
      throw Error(p.error?.message || "ChatGPT request failed. Try again.");
    }
    if (method === "thread/tokenUsage/updated") {
      const { last, total } = p.tokenUsage ?? {};
      if (last && (!total || total.totalTokens !== active.tokens)) {
        active.tokens = total?.totalTokens;
        this.usage?.(last);
      }
      return;
    }
    if (method === "item/tool/call") {
      if (active.pending || id == null || active.seen?.has(id))
        throw Error("Paused · Duplicate or overlapping tool request.");
      (active.seen ??= new Set()).add(id);
      if (active.rounds >= maxToolCalls) {
        this.logRecovery?.({
          reason: "tool-limit",
          calls: active.rounds,
          outcome: "paused",
        });
        throw Error(
          "Paused after " +
            maxToolCalls +
            " tool calls in one request. No further input sent.",
        );
      }
      active.rounds++;
      if (
        this.game &&
        (this.game.ending ||
          require("./playtest").qaTools.some((t) => t.name === p.tool))
      ) {
        const game = this.game;
        if (game.ending) throw Error("试玩已结束，未再执行操作。");
        active.pending = true;
        this.deadline(active);
        game.check();
        const image = p.tool === "qa_observe" ? await this.frame() : null;
        if (this.current !== active) return;
        if (image) {
          await this.observe?.(image);
          if (this.current !== active) return;
          game.last = image;
          active.lastFrame = frameHash(image);
        }
        const text = game.record(p.tool, p.arguments);
        const contentItems = [{ type: "inputText", text }];
        if (image) contentItems.push({ type: "inputImage", imageUrl: image });
        active.pending = false;
        this.deadline(active);
        this.server.send({ id, result: { success: true, contentItems } });
        return;
      }
      if (!native.supports(this.tools, p.tool)) {
        const repeated = !!active.unsupported;
        this.logRecovery?.({
          reason: "unsupported-tool",
          calls: active.rounds,
          outcome: repeated ? "paused" : "replan",
        });
        if (repeated)
          throw Error(
            "Paused: ChatGPT requested an unavailable tool again. No input sent.",
          );
        active.unsupported = true;
        this.server.send({
          id,
          result: {
            success: false,
            contentItems: [
              {
                type: "inputText",
                text: "Unavailable tool. Nothing ran. Choose a supported desktop tool from the supplied list and continue within the original request.",
              },
            ],
          },
        });
        return;
      }
      const steps = native.requested(this.tools, p.tool, p.arguments);
      // Codex can exceed the schema limit by appending a wait. Let it
      // replan once, before any input is sent. Never replay a partial batch.
      if (
        Array.isArray(steps) &&
        steps.length > maxSteps &&
        !active.replanned
      ) {
        active.replanned = true;
        this.server.send({
          id,
          result: {
            success: false,
            contentItems: [
              {
                type: "inputText",
                text: `No actions ran. Send at most ${maxSteps} actions including waits, then inspect the screen before continuing.`,
              },
            ],
          },
        });
        return;
      }
      active.pending = true;
      // A person may take as long as needed to review a proposed action.
      this.deadline(active);
      let result;
      try {
        const validated = modelSteps(steps);
        this.game?.before(validated);
        result = await this.act(validated);
      } catch (e) {
        if (this.current !== active) return;
        throw e;
      }
      if (this.current !== active) return;
      this.arm();
      const imageUrl = await this.frame();
      if (this.current !== active) return;
      const hint = this.observe && (await this.observe(imageUrl));
      if (this.current !== active) return;
      const guidance = this.game?.after(imageUrl, result);
      const hash = frameHash(imageUrl);
      const unchanged = hash && hash === active.lastFrame;
      // A wait immediately after a screen transition can leave the model
      // referring to the old target. Show the settled view once. Later waits
      // on the same screen still get just the result and fresh control hints.
      const repeatForWait =
        unchanged &&
        active.frameChanged &&
        steps.every((step) => step.action === "wait");
      const contentItems = [
        {
          type: "inputText",
          text: [
            result || "Executed",
            guidance,
            active.rounds >= maxToolCalls - 3 &&
              "Remaining tool calls: " +
                (maxToolCalls - active.rounds) +
                ". Finish the current check and summarize verified progress and remaining work before the limit.",
            active.rounds % 20 === 0 &&
              active.rounds < maxToolCalls - 3 &&
              "Check progress against the original goal. Continue unfinished work without asking for routine confirmation. If stuck, try another approach while respecting all required approvals.",
            repeatForWait &&
              "The screen stayed the same while waiting. Use the attached image.",
            unchanged &&
              !repeatForWait &&
              "Fresh screenshot is unchanged. Refer to the last image in this turn.",
            hint,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      ];
      if (!unchanged || repeatForWait)
        contentItems.push({ type: "inputImage", imageUrl });
      active.pending = false;
      this.deadline(active);
      this.server.send({ id, result: { success: true, contentItems } });
      active.frameChanged = Boolean(hash && active.lastFrame && !unchanged);
      active.lastFrame = hash;
      this.status("Checking…");
    }
    if (method === "item/agentMessage/delta" && typeof p.delta === "string") {
      // A single turn can contain commentary, tools and a separate answer.
      if (p.itemId && p.itemId !== active.itemId) {
        active.itemId = p.itemId;
        active.reply = "";
      }
      this.status((active.reply += p.delta), true);
    }
    if (
      method === "item/completed" &&
      p.item?.type === "agentMessage" &&
      typeof p.item.text === "string"
    ) {
      active.itemId = p.item.id ?? active.itemId;
      active.reply = p.item.text;
    }
    if (method === "turn/completed") {
      if (active.pending)
        throw Error("ChatGPT ended the turn during an action.");
      this.current = null;
      this.deadline(null);
      if (p.turn?.status !== "completed")
        throw Error(p.turn?.error?.message || "ChatGPT request interrupted.");
      if (this.game?.checkpoint(active.reply || "")) {
        this.status("继续试玩 · " + this.game.calls + " 次工具请求");
        return this.ask(
          "Continue testing the original goal. Use the new screenshot and previous observations, avoid repeating failed tactics. Goal: " +
            this.game.goal,
        );
      }
      this.done(
        active.reply ||
          this.game?.ending ||
          (this.game ? "试玩结束，未确认达成目标" : "Done"),
        Boolean(active.reply),
      );
    }
  }
  abort(turnId) {
    this.server
      .request("turn/interrupt", { threadId: this.threadId, turnId })
      .catch(() => {});
  }
  interrupt() {
    this.generation++;
    this.starting = null;
    this.deadline(null);
    this.voiceTurn?.abort();
    this.voiceTurn = null;
    this.speech.reset();
    if (this.current) this.abort(this.current.id);
    this.current = null;
    this.cancel();
  }
  close() {
    this.closed = true;
    this.generation++;
    this.starting = null;
    this.deadline(null);
    this.voiceTurn?.abort();
    this.voiceTurn = null;
    this.speech.reset();
    this.current = null;
    this.server.close();
  }
  fail(message) {
    if (!this.closed) {
      this.close();
      this.error(message);
    }
  }
}
module.exports = { Subscription, Server };
