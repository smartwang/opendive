const names = {
  chatgpt: "ChatGPT",
  api: "OpenAI",
  gemini: "Google Gemini",
  routerlive: "OpenRouter",
  openrouter: "OpenRouter",
  trustedrouter: "TrustedRouter",
  vercel: "Vercel AI Gateway",
  deepseek: "DeepSeek",
  custom: "OpenAI-compatible API",
  ollama: "Ollama",
  studio: "MonstarX Studio",
  minicpm: "Local live",
};
const descriptions = {
  chatgpt:
    "Uses your Codex sign-in and ChatGPT plan limits. Selected screen images and voice clips go to ChatGPT.",
  api: "OpenAI bills Realtime separately from ChatGPT. While listening, audio streams to OpenAI along with selected screen images.",
  gemini:
    "While listening, Google receives mic audio and your primary screen at up to 1 frame/sec, even during silence. Free-tier data may be used to improve Google products.",
  routerlive:
    "While listening, OpenRouter and Google receive mic audio and your primary screen at up to 1 frame/sec, even during silence. Uses your OpenRouter key and credits. Realtime is in alpha.",
  vercel:
    "Gemini 4 Neon Fast uses Vercel’s higher-priced Fast tier. Vercel and the model provider receive prompts and screenshots on demand. Voice uses local Whisper.",
  deepseek:
    "DeepSeek receives prompts and screenshots on demand. Thinking is off for faster, steadier clicks. Voice uses local Whisper.",
  custom:
    "Choose a model that accepts images and tool calls. Your server receives prompts and screenshots on demand. Whisper keeps microphone audio on this computer.",
  openrouter:
    "OpenRouter bills your API account. Your prompts, screen images and voice clips may go to third-party model providers.",
  trustedrouter:
    "TrustedRouter and the model provider receive prompts and screenshots on demand. Voice uses local Whisper.",
  ollama:
    "Choose a local vision model. Turn off Ollama cloud features. Whisper runs on this computer for voice commands.",
  studio:
    "Load a vision model in MonstarX Studio, then refresh. Whisper handles spoken commands locally. No API key needed.",
  minicpm:
    "While listening, MiniCPM receives your mic and a screen image every second, even in silence. It writes temporary files on this computer. Replies are read-only. Type built-in commands to act.",
};
const localProviders = ["studio", "minicpm", "ollama"];
let localSpeech = false;
let prefs,
  page,
  generation = 0,
  choices = [],
  remove = false,
  first = false,
  checking = false,
  pendingProviderLoad = false;
const tested = new Set();
const attempted = new Set();
const selected = () => $("provider").value;
const modelId = () =>
  $("model").hidden ? $("modelList").value : $("model").value.trim();
const chatWhisper = () => selected() === "chatgpt" && $("localVoice").checked;
const gatewayProviders = ["trustedrouter", "vercel", "deepseek", "custom"];
const usesWhisper = () =>
  chatWhisper() ||
  ["studio", "ollama", ...gatewayProviders].includes(selected());
const languageEntry = () =>
  prefs.languages.find(({ id }) => id === $("language").value);
const speechBlocked = () => usesWhisper() && languageEntry()?.whisper === false;
const canSpeak = () =>
  !speechBlocked() &&
  (chatWhisper()
    ? localSpeech && choices.some((m) => m.id === modelId())
    : choices.some((m) => m.id === modelId() && m.audio) ||
      selected() === "api" ||
      (["ollama", ...gatewayProviders].includes(selected()) && localSpeech));

let languageNames;
function loadLanguages() {
  languageNames = uiLanguage.startsWith("zh-")
    ? new Intl.DisplayNames(uiLanguage, { type: "language", fallback: "none" })
    : null;
  $("language").replaceChildren(
    new Option(tr("Automatic · Match my request"), "auto"),
    ...prefs.languages.map(({ id, label, native }) => {
      const name = languageNames?.of(id) || label;
      const text = !native || name === native ? name : name + " · " + native;
      return new Option(text, id);
    }),
  );
  $("language").value = prefs.language;
}

function updateLanguage() {
  const entry = languageEntry();
  $("languageHint").hidden = !entry && !usesWhisper();
  $("languageHint").textContent =
    selected() === "minicpm"
      ? tr(
          "MiniCPM handles spoken language itself. This setting applies to built-in text commands.",
        )
      : speechBlocked()
        ? tr(
            "Text only. Whisper can’t transcribe {language}. To speak, choose a connection that supports it.",
            { language: languageNames?.of(entry.id) || entry.label },
          )
        : usesWhisper()
          ? tr(
              "Use multilingual Whisper for speech. Older base.en installs only recognize English.",
            )
          : tr(
              "Applies to commands and replies. Voice support depends on the model.",
            );
  const examples = $("languageExamples");
  examples.hidden = !entry?.examples;
  examples.replaceChildren();
  if (entry?.examples) {
    examples.append(tr("Try "));
    for (const text of entry.examples.slice(0, 2)) {
      const example = document.createElement("bdi");
      example.lang = entry.id;
      example.textContent = "“" + text + "”";
      if (examples.childElementCount) examples.append(tr(" or "));
      examples.append(example);
    }
  }
}
const message = (e) =>
  e.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
function warning(text = "") {
  $("setupError").hidden = !text;
  $("setupError").textContent = text;
  if (text) $("setupError").scrollIntoView({ block: "nearest" });
}
function displayModel(provider, id) {
  $("activeModel").title = $("activeModel").textContent =
    tr(names[provider]) + " · " + (id || tr("Automatic model"));
  $("identity").hidden = !$("settings").hidden;
}
function buttons() {
  const next = first && page !== "Permissions";
  const access = prefs?.permissions;
  const needsAccess =
    access &&
    ["input", "screen", "mic"].some((name) => !isReady(name, access[name]));
  $("save").textContent = next
    ? tr("Continue")
    : first && canSpeak()
      ? tr(needsAccess ? "Check access & start" : "Start listening")
      : tr("Save changes");
  $("secondary").textContent = pendingProviderLoad
    ? tr("Done")
    : next
      ? tr("Skip for now")
      : first && canSpeak()
        ? tr("Use text only")
        : tr("Cancel");
  $("save").disabled =
    checking ||
    pendingProviderLoad ||
    (!choices.length &&
      [
        "chatgpt",
        "openrouter",
        "trustedrouter",
        "vercel",
        "deepseek",
        "studio",
        "minicpm",
      ].includes(selected()));
  $("secondary").disabled = checking;
}
function tabs(name) {
  page = name;
  $("guidePage").hidden = name !== "Guide";
  $("settingsTabs").hidden = $("settingsActions").hidden = name === "Guide";
  for (const tab of ["Connection", "Permissions", "Options"]) {
    $(
      tab === "Connection"
        ? "connectionPage"
        : tab === "Permissions"
          ? "permissionPage"
          : "optionsPage",
    ).hidden = name !== tab;
    $("tab" + tab).setAttribute("aria-pressed", String(name === tab));
  }
  $("settings").scrollTop = 0;
  warning();
  buttons();
  if (page === "Permissions")
    refreshPermissions().catch((e) => warning(tr(message(e))));
  if (page === "Connection" && pendingProviderLoad) {
    pendingProviderLoad = false;
    loadProvider(false, first).catch((e) => warning(tr(message(e))));
  }
}
for (const tab of ["Connection", "Permissions", "Options"])
  $("tab" + tab).onclick = () => tabs(tab);
let draftEffort = "auto";
$("effort").onchange = () => {
  draftEffort = $("effort").value;
};
function capabilities() {
  const levels = choices.find((m) => m.id === modelId())?.efforts || [];
  $("gameHelp").hidden = selected() !== "chatgpt";
  $("effortOptions").hidden = selected() !== "chatgpt" || !levels.length;
  $("effort").replaceChildren(
    new Option(tr("Auto"), "auto"),
    ...levels.map(
      (level) =>
        new Option(
          tr(
            { xhigh: "Extra high", max: "Max" }[level] ||
              level[0].toUpperCase() + level.slice(1),
          ),
          level,
        ),
    ),
  );
  $("effort").value = levels.includes(draftEffort) ? draftEffort : "auto";

  const tiers =
    selected() === "chatgpt" && choices.find((m) => m.id === modelId())?.tiers;
  $("speedOptions").hidden = !tiers?.length;
  $("speed").replaceChildren(
    new Option(tr("Use Codex settings"), ""),
    ...(tiers || []).map((t) => new Option(t.name, t.id)),
  );
  if (tiers && tiers.some((t) => t.id === prefs.speed))
    $("speed").value = prefs.speed;
  refreshVoice();
}
let customRoot = "";
function updateCustomRoot() {
  const cred = prefs.credentials.custom;
  let root = "";
  let hint;
  try {
    root = normalizeBaseUrl($("baseUrl").value);
  } catch (error) {
    if ($("baseUrl").value.trim()) hint = tr(error.message);
  }
  // Never carry a freshly typed key across a change of destination either.
  if (customRoot !== root) $("key").value = "";
  customRoot = root;
  const changed = !!prefs.customBaseUrl && root !== prefs.customBaseUrl;
  const fromEnv = !!root && root === cred.envBaseUrl;
  const saved = cred.saved && !changed && !remove;
  if (changed && root)
    hint = tr(
      "Saving a new URL clears the previous key and turns off automatic listening.",
    );
  $("baseHint").textContent =
    hint ||
    tr("Use HTTPS or a local server. OpenDive adds {path}.", {
      path: chatCompletionsPath(root),
    });
  $("key").disabled = !root || fromEnv;
  $("key").placeholder = fromEnv
    ? tr("Using {variable}", { variable: "OPENDIVE_CUSTOM_API_KEY" })
    : saved
      ? tr("Saved in your key store")
      : remove
        ? tr("Key will be removed on save")
        : tr("Leave blank if no key is required");
  $("remove").hidden = !saved || fromEnv;
  $("autoListen").disabled = changed;
  if (changed) $("autoListen").checked = false;
}
$("baseUrl").oninput = () => {
  warning();
  updateCustomRoot();
  refreshVoice();
};
function refreshVoice() {
  updateLanguage();
  const live = prefs.liveModels[selected()] || selected() === "minicpm";
  $("modelPath").textContent = !modelId()
    ? ""
    : selected() === "minicpm"
      ? tr("Live screen · Read-only answers")
      : live
        ? tr("Live microphone and screen")
        : selected() === "api"
          ? tr("Live microphone · Screen snapshots")
          : usesWhisper()
            ? tr("Local Whisper · Screen snapshots")
            : canSpeak()
              ? tr("Voice clips · Screen snapshots")
              : selected() === "chatgpt"
                ? tr("Choose Voice input or enable local Whisper.")
                : tr("Text + screen");
  $("capability").textContent = live
    ? tr("Live audio + video")
    : canSpeak()
      ? tr("Voice + screen")
      : tr("Text + screen");
  $("voiceOptions").hidden = !canSpeak();
  $("micDetail").textContent = canSpeak()
    ? tr("Allow voice commands. Optional for typing.")
    : tr(
        "You can check access now. Choose a voice model or enable local speech to listen.",
      );
  $("voiceNote").textContent = $("autoListen").disabled
    ? tr(
        "Save the new API URL first. You can then turn on automatic listening here.",
      )
    : selected() === "minicpm"
      ? tr(
          "Starts streaming mic audio and screen images to the local MiniCPM server when OpenDive opens.",
        )
      : usesWhisper()
        ? tr(
            "Starts the microphone on launch. Whisper transcribes speech locally. Your selected vision model gets text and screen images as needed.",
          )
        : live
          ? tr(
              "Opening OpenDive will stream your mic and primary screen to {provider} until you stop. API charges may apply.",
              {
                provider:
                  selected() === "gemini"
                    ? "Google"
                    : tr("OpenRouter and Google"),
              },
            )
          : selected() === "api"
            ? tr(
                "Starts streaming microphone audio to OpenAI when OpenDive opens.",
              )
            : tr(
                "Starts the microphone when OpenDive opens. Spoken commands and screen images go to {provider}.",
                { provider: names[selected()] },
              );
  buttons();
}
let expandedModels = false;
let allowCustom = false;
// Curate only IDs returned by the connected provider. Never replace a
// compatible saved model or infer a model's audio support from its name.
function shortlist(list, saved) {
  if (list.length <= 6) return list;
  const index = new Map(list.map((m) => [m.id, m]));
  const ids = new Set([
    saved,
    prefs.defaults[selected()],
    list.find((m) => m.preferred)?.id,
    list.find((m) => m.audio)?.id,
    "google/gemini-3.5-flash",
    "openai/gpt-5.4-mini",
    "anthropic/claude-haiku-5.5",
    "qwen/qwen3-vl-8b-instruct",
    "qwen3-vl:2b-instruct",
    "qwen3-vl:4b-instruct",
    ...index.keys(),
  ]);
  return [...ids]
    .filter((id) => index.has(id))
    .slice(0, 6)
    .map((id) => index.get(id));
}
function populate(list, custom = false, saved = prefs.models[selected()]) {
  choices = list;
  allowCustom = custom;
  const more = $("moreModels");
  more.hidden = list.length <= 6;
  more.textContent = expandedModels
    ? tr("Suggested models")
    : tr("All compatible ({count})", { count: list.length });
  more.setAttribute("aria-expanded", String(expandedModels));
  const visible = expandedModels ? list : shortlist(list, saved);
  const menu = $("modelList");
  const manual = selected() === "custom";
  $("modelLabel").htmlFor = manual ? "model" : "modelList";
  menu.replaceChildren(
    ...visible.map(
      (m) =>
        new Option(
          m.id + (m.audio && !usesWhisper() ? tr(" · Voice input") : ""),
          m.id,
        ),
    ),
  );
  if (custom) menu.add(new Option(tr("Custom model…"), "custom"));
  menu.hidden = manual;
  if (list.some((m) => m.id === saved)) menu.value = saved;
  else if (
    custom &&
    saved &&
    (selected() !== "ollama" || !list.length || saved !== prefs.models.ollama)
  )
    menu.value = "custom";
  if (saved && list.length && menu.value !== saved && menu.value !== "custom")
    $("autoListen").checked = false;
  $("model").value = saved || "";
  $("model").hidden = !manual && menu.value !== "custom";
  capabilities();
}
$("moreModels").onclick = () => {
  const picked = modelId(),
    speed = $("speed").value;
  expandedModels = !expandedModels;
  populate(choices, allowCustom, picked);
  if ([...$("speed").options].some((o) => o.value === speed))
    $("speed").value = speed;
  $("modelList").focus();
};
$("modelList").onchange = () => {
  $("model").hidden = $("modelList").value !== "custom";
  if (!$("model").hidden) $("model").focus();
  capabilities();
};
$("model").oninput = capabilities;
$("language").onchange = refreshVoice;
let speechCheck = 0;
async function checkChatSpeech() {
  const ticket = ++speechCheck;
  const providerTicket = generation;
  localSpeech = false;
  $("localPanel").hidden = !chatWhisper();
  $("notice").textContent = chatWhisper()
    ? tr(
        "Audio stays on this computer. If Whisper stops, you can still type. ChatGPT plan limits apply to model requests.",
      )
    : tr(descriptions.chatgpt);
  refreshVoice();
  if (!chatWhisper()) return;
  $("localState").textContent = tr("Checking local Whisper…");
  const result = await dive
    .invoke("gatewayModels", "chatgpt")
    .catch(() => ({ speech: false }));
  if (ticket !== speechCheck || providerTicket !== generation) return;
  localSpeech = result.speech;
  $("localState").textContent = localSpeech
    ? tr("Whisper ready")
    : tr("Text only · Start Whisper to use voice");
  refreshVoice();
}
$("localVoice").onchange = () => {
  $("autoListen").checked = false;
  return checkChatSpeech();
};
function updateReplyVoices() {
  const id = selected();
  const live = ["api", "gemini", "routerlive"].includes(id);
  const enabled = $("speakReplies").checked;
  $("replyOptions").hidden = !!prefs.wayland;
  $("readerRow").hidden = live || !enabled;
  const engine = prefs.readers?.[id] || "system";
  $("reader").value = engine;
  const target = live
    ? id
    : engine === "system"
      ? "system"
      : engine.startsWith("gemini-")
        ? "gemini"
        : "api";
  $("systemVoiceRow").hidden = target !== "system" || !enabled;
  const voices =
    globalThis.speechSynthesis?.getVoices().filter((v) => v.localService) || [];
  $("systemVoice").replaceChildren(
    new Option("Automatic · Match language", ""),
    ...voices.map((v) => new Option(v.name + " · " + v.lang, v.voiceURI)),
  );
  $("systemVoice").value = voices.some((v) => v.voiceURI === prefs.systemVoice)
    ? prefs.systemVoice
    : "";
  const connected = (name) =>
    prefs.credentials?.[name]?.saved || prefs.credentials?.[name]?.env;
  for (const opt of Array.from($("reader").options || [])) {
    if (opt.value !== "system")
      opt.disabled = !connected(
        opt.value.startsWith("gemini-") ? "gemini" : "api",
      );
  }
  for (const [provider, choices] of Object.entries(prefs.replyVoices || {})) {
    const key = provider + "Voice";
    $(key + "Row").hidden = target !== provider || !enabled;
    if (provider !== target) continue;
    $(key).replaceChildren(
      ...choices.map(
        (name) =>
          new Option(
            name
              ? name[0].toUpperCase() + name.slice(1)
              : live
                ? "Provider default"
                : "Kore (default)",
            name,
          ),
      ),
    );
    $(key).value = prefs[key];
    $(key).disabled = !$("speakReplies").checked;
  }
  $("replyHint").textContent = !enabled
    ? "Replies stay on screen. Voice input is independent."
    : !live
      ? target === "system"
        ? voices.length
          ? "Reads answers locally. For cloud voices, first save a Gemini or OpenAI API key in Connection."
          : "No on-device voices detected. Install a system speech voice or select a connected engine."
        : "Sends final reply text to " +
          (target === "api" ? "OpenAI" : "Google") +
          " for AI speech. API charges may apply. No microphone or screenshot is sent to this reader."
      : id === "routerlive"
        ? "OpenRouter Live uses the provider’s default voice. Audio charges may apply."
        : "Play AI-generated audio from your selected Live model. Audio charges may apply. Local commands stay silent.";
}
globalThis.speechSynthesis?.addEventListener?.("voiceschanged", () => {
  if (prefs && !$("settings").hidden) updateReplyVoices();
});
async function loadProvider(login = false, detect = false, refresh = false) {
  if (!refresh) expandedModels = false;
  const ticket = ++generation;
  $("chooseSetup").disabled = login;
  const id = selected();
  updateReplyVoices();
  const cred = prefs.credentials[id];
  // Switching providers must never opt someone into sharing their screen on launch.
  if (!refresh)
    $("autoListen").checked =
      prefs.provider === id &&
      prefs.autoListen &&
      (id !== "chatgpt" || chatWhisper() === !!prefs.localVoice);
  $("controlOptions").hidden = id === "minicpm" || prefs.hypr || prefs.gnome;
  if (!refresh)
    $("shareControls").checked = prefs.provider === id && !!prefs.shareControls;
  $("getKey").hidden = !cred || !!cred.env || id === "custom";
  if (!refresh) {
    remove = false;
    $("key").value = "";
    $("autoListen").disabled = false;
    if (id === "custom") {
      $("baseUrl").value = prefs.customBaseUrl || cred.envBaseUrl;
      updateCustomRoot();
    }
  }
  warning();
  $("customBase").hidden = id !== "custom";
  $("api").hidden = !cred;
  $("plan").hidden = id !== "chatgpt";
  $("chatVoice").hidden = id !== "chatgpt";
  $("localPanel").hidden = !localProviders.includes(id) && !usesWhisper();
  localSpeech = false;
  $("notice").textContent = tr(descriptions[id]);
  $("fallback").hidden = true;
  $("login").hidden = true;
  $("account").textContent = login
    ? tr("Finish signing in in your browser…")
    : tr("Checking ChatGPT…");
  if (cred)
    $("keyLabel").textContent =
      id === "custom"
        ? tr("API key (optional)")
        : tr("{provider} API key", { provider: names[id] });
  if (cred && id !== "custom" && !refresh) {
    $("key").disabled = !!cred.env;
    $("key").placeholder = cred.env
      ? tr("Using {variable}", { variable: cred.env })
      : cred.saved
        ? tr("Saved in your key store")
        : id === "vercel"
          ? tr("Paste your AI Gateway key")
          : id === "gemini"
            ? tr("Paste your Google AI Studio key")
            : id === "openrouter" || id === "routerlive"
              ? "sk-or-…"
              : id === "trustedrouter"
                ? "sk-tr-v1-…"
                : "sk-…";
    $("remove").hidden = !cred.saved || !!cred.env;
  }
  if (prefs.liveModels[id]) {
    populate(prefs.liveModels[id].map((id) => ({ id, audio: true })));
    return;
  }
  if (id === "api") {
    populate(
      [
        { id: "gpt-realtime-2.1", audio: true },
        { id: "gpt-realtime-2.1-mini", audio: true },
        { id: "gpt-realtime", audio: true },
      ],
      true,
    );
    return;
  }
  if (gatewayProviders.includes(id)) {
    $("localState").textContent = tr("Checking local Whisper…");
    // A refresh keeps the menu, so an overlapping refresh still sees the pick.
    if (!refresh) {
      populate([]);
      if (id !== "custom")
        $("modelList").replaceChildren(
          new Option(tr("Loading vision models…"), ""),
        );
    }
    const result = await dive.invoke("gatewayModels", id);
    if (ticket !== generation) return;
    localSpeech = result.speech;
    $("localState").textContent = localSpeech
      ? tr("Whisper ready")
      : tr("Text only · Start Whisper to use voice");
    if (id === "custom") {
      refreshVoice();
      return;
    }
    // DeepSeek lists models only with a key, so a new user sees the default.
    const listed = id !== "deepseek" || cred.saved || cred.env;
    if (!result.models.length && listed) {
      warning(
        id === "deepseek"
          ? tr("Couldn’t load DeepSeek models. Check your key or refresh.")
          : id === "trustedrouter"
            ? tr(
                "Couldn’t load the TrustedRouter catalog. Check the model ID or refresh.",
              )
            : tr(
                "Couldn’t load the gateway catalog. Check the model ID or refresh.",
              ),
      );
    }
    // Read the pick after loading so edits made during Refresh survive.
    const picked = refresh && modelId();
    populate(
      result.models.length ? result.models : [{ id: prefs.models[id] }],
      true,
      picked || undefined,
    );
    return;
  }
  if (localProviders.includes(id)) {
    $("localState").textContent = tr("Checking local services…");
    const keepModel = refresh && id === "ollama";
    if (!keepModel) {
      populate([]);
      $("modelList").replaceChildren(new Option(tr("Looking for models…"), ""));
    }
    const result = await dive.invoke("localModels", id);
    if (ticket !== generation) return;
    localSpeech = result.speech;
    const mini = id === "minicpm";
    const models =
      mini && !result.error ? [prefs.models.minicpm] : result.models;
    $("localState").textContent =
      tr(result.error) ||
      (mini
        ? tr("Live server ready · On this computer")
        : result.speech
          ? tr("Whisper ready")
          : tr("Text only · Start Whisper to use voice"));
    // Read the draft after discovery so edits made during Refresh survive.
    const picked = keepModel && modelId();
    populate(
      models.map((id) => ({ id, audio: mini || localSpeech })),
      id === "ollama",
      picked || undefined,
    );
    if (!models.length && id !== "ollama")
      $("modelList").replaceChildren(new Option(tr("No model connected"), ""));
    return;
  }
  populate([]);
  $("modelList").add(new Option(tr("Checking available models…"), ""));
  if (id === "chatgpt") checkChatSpeech();
  let list = [],
    reason = "";
  try {
    list =
      id === "chatgpt"
        ? await dive.invoke("account", login)
        : await dive.invoke("routerModels");
  } catch (e) {
    reason = tr(message(e));
  }
  if (ticket !== generation) return;
  if (id === "chatgpt") {
    $("chooseSetup").disabled = false;
    if (!list.length && detect) {
      $("provider").value = prefs.fallbackProvider;
      const loading = loadProvider();
      $("fallback").hidden = false;
      $("fallback").textContent = tr(
        "No usable ChatGPT session detected. Enter a key above or select ChatGPT to sign in.",
      );
      await loading;
      return;
    }
    $("account").textContent = list.length
      ? tr("Connected to ChatGPT")
      : reason || tr("Sign in to load your models.");
    $("login").hidden = !!list.length;
    if (!list.length) {
      $("modelList").replaceChildren(new Option(tr("No available models"), ""));
      return;
    }
  }
  if (id === "openrouter" && !list.length) {
    list = [{ id: prefs.defaults.openrouter, audio: true }];
    warning(
      tr("Could not load the OpenRouter catalog. Showing the default model."),
    );
  }
  populate(list);
}
$("rescan").onclick = () =>
  chatWhisper() ? checkChatSpeech() : loadProvider(false, false, true);
$("localGuide").onclick = () =>
  dive.invoke("localGuide").catch((e) => warning(message(e)));
$("login").onclick = () => loadProvider(true);
$("getKey").onclick = () =>
  dive.invoke("getKey", selected()).catch((e) => warning(message(e)));
$("provider").onchange = () => loadProvider();
$("remove").onclick = () => {
  remove = true;
  $("key").value = "";
  $("key").placeholder = tr("Key will be removed on save");
  $("remove").hidden = true;
};
function isReady(name, state) {
  // Never let an old successful media test mask a macOS grant that was revoked.
  return state === "ready" || (state === "test" && tested.has(name));
}
async function refreshPermissions() {
  const p = await dive.invoke("permissions");
  prefs.permissions = p;
  $("inputName").textContent =
    prefs.platform === "darwin" ? tr("Accessibility") : tr("Desktop control");
  $("inputDetail").textContent = tr(p.detail);
  $("screenDetail").textContent = tr(
    p.screenDetail || "Read your screen to locate controls.",
  );
  for (const name of ["input", "screen", "mic"]) {
    const ready = isReady(name, p[name]);
    const button = $(name + "Perm");
    button.disabled =
      checking || p[name] === "ready" || p[name] === "restricted";
    button.textContent = ready
      ? tr(p[name] === "test" ? "Retest ✓" : "✓ Ready")
      : p[name] === "settings"
        ? tr("Settings ↗")
        : p[name] === "restricted"
          ? tr("Restricted")
          : p[name] === "help"
            ? tr("Setup ↗")
            : p[name] === "allow"
              ? tr("Allow ↗")
              : tr("Test");
    const repair = $(name + "Repair");
    repair.hidden =
      !p.repairable?.includes(name) ||
      !attempted.has(name) ||
      !["allow", "settings"].includes(p[name]);
    repair.disabled = checking;
  }
  const desktopReady = isReady("input", p.input) && isReady("screen", p.screen);
  $("permissionStatus").textContent = checking
    ? tr("Checking access…")
    : desktopReady
      ? tr("Desktop access is ready.")
      : isReady("input", p.input)
        ? tr("Screen capture still needs access.")
        : isReady("screen", p.screen)
          ? tr("Desktop control still needs access.")
          : tr("Check both desktop permissions.");
  buttons();
}
async function checkPermission(name, repair = false) {
  attempted.add(name);
  if (repair) {
    await dive.invoke("permissions", "repair:" + name);
    return;
  }
  if (prefs.permissions[name] === "help") {
    await dive.invoke("permissions", "help");
    return;
  }
  if (
    name === "mic" &&
    (prefs.platform === "darwin" || prefs.permissions.mic === "settings")
  ) {
    await dive.invoke("permissions", "mic");
    return;
  }
  if (name === "input") {
    await dive.invoke("permissions", "input");
    // GNOME has no setting to read, so this opened a session and captured the
    // screen. One permission covers both. Don't ask twice.
    if (prefs.gnome) tested.add("input").add("screen");
    else if (prefs.permissions.input === "test") tested.add("input");
    return;
  }
  try {
    if (name === "screen") {
      await dive.invoke("testScreen");
      tested.add(name);
      if (prefs.gnome) tested.add("input");
      return;
    }
    const sample = await navigator.mediaDevices.getUserMedia({ audio: true });
    try {
      if (!sample.getAudioTracks().some((track) => track.readyState === "live"))
        throw Error("No microphone input is available.");
    } finally {
      sample.getTracks().forEach((t) => t.stop());
    }
    tested.add(name);
  } catch (e) {
    tested.delete(name);
    if (prefs.gnome && name === "screen") tested.delete("input");
    if (
      prefs.platform === "darwin" ||
      (name === "mic" &&
        prefs.platform === "win32" &&
        e.name === "NotAllowedError")
    )
      await dive.invoke("permissions", name);
    throw Error(
      tr("{permission} access failed. {error}", {
        permission: tr(name === "mic" ? "Microphone" : "Screen"),
        error: message(e),
      }) +
        (prefs.platform === "darwin"
          ? tr(" After granting access, quit and reopen OpenDive.")
          : ""),
    );
  }
}
async function checkAccess(names, recheck = false, repair = false) {
  if (checking) return false;
  checking = true;
  buttons();
  warning();
  $("checkAll").disabled = true;
  for (const tab of ["Connection", "Permissions", "Options"])
    $("tab" + tab).disabled = true;
  const errors = [];
  const checked = new Set();
  try {
    await refreshPermissions();
    for (const name of names) {
      if ($("settings").hidden) break;
      if (checked.has(name)) continue;
      if (
        isReady(name, prefs.permissions[name]) &&
        !(recheck && prefs.permissions[name] === "test")
      )
        continue;
      if (prefs.permissions[name] === "help" && names.length > 1) {
        errors.push(
          tr(
            name === "input"
              ? prefs.permissions.detail
              : prefs.permissions.screenDetail,
          ),
        );
        continue;
      }
      try {
        if (prefs.gnome && name !== "mic") checked.add("input").add("screen");
        if (prefs.permissions[name] === "restricted") {
          errors.push(tr("Access is restricted by your operating system."));
          continue;
        }
        tested.delete(name);
        if (prefs.gnome && name !== "mic")
          tested.delete(name === "input" ? "screen" : "input");
        await checkPermission(name, repair);
        // macOS may open System Settings and return before the person has
        // granted access. Let that step finish before asking for another one.
        if (prefs.platform === "darwin") {
          await refreshPermissions();
          if (!isReady(name, prefs.permissions[name])) break;
        }
      } catch (e) {
        errors.push(tr(message(e)));
        if (prefs.platform === "darwin") break;
      }
    }
  } catch (e) {
    errors.push(tr(message(e)));
  } finally {
    checking = false;
    $("checkAll").disabled = false;
    for (const tab of ["Connection", "Permissions", "Options"])
      $("tab" + tab).disabled = false;
    buttons();
    await refreshPermissions().catch((e) => errors.push(tr(message(e))));
  }
  const ready = names.every((name) => isReady(name, prefs.permissions[name]));
  if (!ready && prefs.platform === "darwin" && !errors.length)
    errors.push(
      tr(
        "Finish enabling access in System Settings, then return here. Screen capture may require quitting and reopening OpenDive.",
      ),
    );
  else if (
    !ready &&
    names.includes("mic") &&
    prefs.platform === "win32" &&
    !errors.length
  )
    errors.push(
      tr(
        "Turn on microphone access in Windows Settings, then return to OpenDive.",
      ),
    );
  if (errors.length) warning(errors.join(" "));
  return ready && errors.length === 0;
}
for (const name of ["input", "screen", "mic"]) {
  $(name + "Perm").onclick = () => checkAccess([name], true);
  $(name + "Repair").onclick = () => checkAccess([name], true, true);
}
$("checkAll").onclick = () => checkAccess(["input", "screen", "mic"], true);
window.addEventListener("focus", () => {
  if (page === "Permissions" && !$("settings").hidden && !checking) {
    refreshPermissions().catch((e) => warning(tr(message(e))));
  }
});
navigator.mediaDevices?.addEventListener?.("devicechange", () => {
  tested.delete("mic");
  if (page === "Permissions" && !$("settings").hidden && !checking)
    refreshPermissions().catch((e) => warning(tr(message(e))));
});
function closeSettings() {
  generation++;
  pendingProviderLoad = false;
  $("settings").hidden = true;
  $("command").hidden = false;
  taskStrip();
  $("identity").hidden = !prefs?.onboarded;
  $("key").value = "";
  resizeBar();
  input.focus();
}
async function openSettings(
  saved,
  reconnect = false,
  initialPage = "Connection",
) {
  dive.send("stop");
  prefs = saved || (await dive.invoke("settings"));
  draftEffort = prefs.effort || "auto";
  tested.clear();
  attempted.clear();
  first = !prefs.onboarded;
  $("title").textContent = first
    ? tr("Welcome to OpenDive")
    : tr("OpenDive settings");
  $("subtitle").textContent = first
    ? tr("Choose a connection, then check access.")
    : tr("Manage your connection and desktop access.");
  $("command").hidden = $("identity").hidden = true;
  $("settings").hidden = false;
  taskStrip();
  refreshActivity();
  $("quit").textContent = tr("Quit OpenDive");
  $("shortcut").textContent = prefs.shortcut;
  $("startAtLogin").checked = !!prefs.startAtLogin;
  $("startAtLogin").disabled =
    !prefs.startAtLoginAvailable || !!prefs.startAtLoginError;
  $("loginUnavailable").hidden = !!prefs.startAtLoginAvailable;
  $("loginError").hidden = !prefs.startAtLoginError;
  $("loginError").textContent = prefs.startAtLoginError || "";
  $("windowsBar").hidden = prefs.platform !== "win32";
  for (const key of ["barInTaskbar", "captureBar"])
    $(key).checked = prefs[key] === true;
  $("showCursor").checked = prefs.showCursor;
  $("cursorOptions").hidden = !prefs.showCursor;
  $("speakReplies").checked = prefs.speakReplies;
  $("cuaTheme").value = prefs.cuaTheme || "sunset";
  $("pointerMode").value = prefs.pointerMode;
  $("appVersion").textContent = "OpenDive " + prefs.version;
  $("updateRow").hidden = !prefs.packaged || prefs.windowsStore;
  if (prefs.windowsStore) {
    $("updateStatus").textContent = "Microsoft Store";
    $("startAtLogin").closest("label").hidden = true;
    $("loginHint").hidden = $("loginUnavailable").hidden = true;
  }
  $("automaticUpdates").checked = prefs.automaticUpdates;
  $("provider").value = prefs.provider;
  $("localVoice").checked = !!prefs.localVoice;
  loadLanguages();
  $("preferences").value = prefs.preferences;
  $("slow").checked = prefs.slow;
  $("voiceApproval").checked = !!prefs.voiceApproval;
  $("reviewMode").value = prefs.reviewMode;
  $("autoListen").checked = prefs.autoListen;
  pendingProviderLoad = initialPage !== "Connection";
  tabs(initialPage);
  resizeBar();
  if (!pendingProviderLoad) await loadProvider(false, first || reconnect);
}
$("back").onclick = closeSettings;
$("quit").onclick = () => dive.send("quit");
$("gear").onclick = () => openSettings();
async function save(listen) {
  if (page === "Guide" || checking || $("save").disabled) return;
  const id = selected();
  const cred = prefs.credentials[id];
  if (
    id !== "custom" &&
    cred &&
    !cred.env &&
    !cred.saved &&
    !$("key").value.trim()
  ) {
    tabs("Connection");
    warning(
      tr("Enter your {provider} API key or choose another connection.", {
        provider: names[id],
      }),
    );
    $("key").focus();
    return;
  }
  if (id === "custom") {
    updateCustomRoot();
    if (!customRoot) {
      tabs("Connection");
      $("baseUrl").focus();
      warning(
        $("baseUrl").value.trim()
          ? $("baseHint").textContent
          : tr("Enter the API base URL."),
      );
      return;
    }
  }
  if (!modelId()) {
    tabs("Connection");
    warning(tr("Choose a model first."));
    return;
  }
  if (first && page !== "Permissions") {
    tabs("Permissions");
    return;
  }
  const start = listen && canSpeak() && (!remove || !!$("key").value.trim());
  if (start) {
    const ready = await checkAccess(["input", "screen", "mic"]);
    if ($("settings").hidden || !ready) return;
  }
  try {
    $("save").disabled = true;
    const requestedReview = $("reviewMode").value;
    prefs = await dive.invoke("save", {
      provider: id,
      model: modelId(),
      baseUrl: id === "custom" ? customRoot : undefined,
      language: $("language").value,
      effort: $("effortOptions").hidden ? prefs.effort : $("effort").value,
      speed: $("speed").value,
      localVoice: chatWhisper(),
      key: cred ? $("key").value.trim() : "",
      remove,
      preferences: $("preferences").value,
      slow: $("slow").checked,
      reviewMode: requestedReview,
      voiceApproval: $("voiceApproval").checked,
      shareControls: !$("controlOptions").hidden && $("shareControls").checked,
      autoListen: canSpeak() && $("autoListen").checked && (!first || start),
    });
    applyLanguage(prefs);
    $("reviewMode").value = prefs.reviewMode;
    closeSettings();
    displayModel(id, prefs.models[id]);
    showApprovalReset(requestedReview, prefs.reviewMode);
    if (start) await beginVoice();
    else if (id === "chatgpt") dive.send("warm");
  } catch (e) {
    tabs("Connection");
    warning(tr(message(e)));
  } finally {
    buttons();
  }
}
$("settings").onsubmit = (e) => {
  e.preventDefault();
  save(first);
};
$("secondary").onclick = () =>
  !pendingProviderLoad && first && page === "Permissions" && canSpeak()
    ? save(false)
    : closeSettings();
dive
  .invoke("settings")
  .then(async (saved) => {
    prefs = saved;
    setUiLanguage(saved.locale);
    applyLanguage(saved);
    if (saved.wayland) {
      $("gear").hidden = true;
      $("identity").hidden = false;
      $("activeModel").textContent = tr("Wayland · Local commands only");
      return;
    }
    if (!saved.onboarded) {
      await openSettings(saved);
      return;
    }
    displayModel(saved.provider, saved.models[saved.provider]);
    // A login launch stays quiet: no microphone, screen or Codex process until
    // the bar is opened and the person asks.
    if (saved.startedAtLogin) return;
    if (saved.autoListen) await beginVoice(true);
    else if (saved.provider === "chatgpt") dive.send("warm");
  })
  .catch(fail);

$("checkUpdates").onclick = async () => {
  try {
    await dive.invoke("checkUpdates");
  } catch (e) {
    warning(message(e));
  }
};
for (const key of ["barInTaskbar", "captureBar"]) {
  const toggle = $(key);
  toggle.onchange = async () => {
    toggle.disabled = true;
    try {
      await dive.invoke("windowsBar", key, toggle.checked);
      prefs[key] = toggle.checked;
    } catch (e) {
      toggle.checked = prefs[key] === true;
      warning(message(e));
    } finally {
      toggle.disabled = false;
    }
  };
}
$("showCursor").onchange = async () => {
  const toggle = $("showCursor");
  toggle.disabled = true;
  try {
    await dive.invoke("showCursor", toggle.checked);
    prefs.showCursor = toggle.checked;
    $("cursorOptions").hidden = !toggle.checked;
  } catch (e) {
    toggle.checked = prefs.showCursor;
    warning(message(e));
  } finally {
    toggle.disabled = false;
  }
};
$("pointerMode").onchange = async () => {
  const select = $("pointerMode");
  select.disabled = true;
  try {
    await dive.invoke("pointerMode", select.value);
    prefs.pointerMode = select.value;
  } catch (e) {
    select.value = prefs.pointerMode;
    warning(message(e));
  } finally {
    select.disabled = false;
  }
};
$("startAtLogin").onchange = async () => {
  const toggle = $("startAtLogin");
  toggle.disabled = true;
  try {
    toggle.checked = await dive.invoke("startAtLogin", toggle.checked);
    prefs.startAtLogin = toggle.checked;
  } catch (e) {
    toggle.checked = !toggle.checked;
    warning(message(e));
  } finally {
    toggle.disabled = false;
  }
};
$("automaticUpdates").onchange = async () => {
  const toggle = $("automaticUpdates");
  toggle.disabled = true;
  try {
    await dive.invoke("automaticUpdates", toggle.checked);
    prefs.automaticUpdates = toggle.checked;
  } catch (e) {
    toggle.checked = prefs.automaticUpdates;
    warning(message(e));
  } finally {
    toggle.disabled = false;
  }
};

$("studio").onclick = () => dive.invoke("studio").catch(fail);
for (const key of [
  "speakReplies",
  "cuaTheme",
  "geminiVoice",
  "apiVoice",
  "reader",
  "systemVoice",
]) {
  const el = $(key);
  el.onchange = async () => {
    const field = key === "speakReplies" ? "checked" : "value";
    el.disabled = true;
    try {
      if (key === "reader") {
        const provider = selected(),
          engine = el.value;
        await dive.invoke("driverSetting", key, { provider, engine });
        prefs.readers = { ...prefs.readers, [provider]: engine };
      } else {
        await dive.invoke("driverSetting", key, el[field]);
        prefs[key] = el[field];
      }
    } catch (e) {
      el[field] = prefs[key];
      fail(e);
    } finally {
      el.disabled = false;
      if (key !== "cuaTheme") updateReplyVoices();
    }
  };
}
