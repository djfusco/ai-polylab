/* ============================================================
   mentor-widget.js
   Drop-in AI mentor panel for PolyLinux (polylinux4).

   INTEGRATION (for the site owner):
     Add these two lines to lab-template.html, anywhere after the
     existing script tags is fine (this file waits for everything
     it needs):

       <link rel="stylesheet" href="{{ASSET_BASE}}mentor/mentor-widget.css">
       <script src="{{ASSET_BASE}}mentor/mentor-widget.js" defer></script>

     No other changes are required. This file only reads globals
     that vm-init.js / terminal.js already expose (window.emulator,
     window.getPolyLinuxTerminal()) and the same per-lab config
     (window.POLYLINUX_LAB_CONFIG.md) that instructions.js already
     fetches. It never modifies the host page's own DOM outside of
     the elements it creates for itself, and never touches #main's
     grid layout.

   CONFIGURATION (optional, set before this script runs):
       window.MENTOR_CONFIG = {
         provider: 'ollama',                  // 'ollama' | 'openrouter' (default 'ollama')
         ollamaUrl: 'http://localhost:11434', // no trailing slash
         ollamaModel: 'llama3.1',             // must be pulled locally
         openrouterModel: 'openrouter/auto',  // OpenRouter's Auto Router by default;
                                               // set a specific slug to force one model
                                               // for everyone instead
         enabled: true,
         autoHints: false
       };
     The student can override the provider choice (and, for
     OpenRouter, paste their own API key) via the picker inside the
     panel itself; that choice is remembered only for the current
     browser tab/session (sessionStorage, not localStorage — cleared
     when the tab closes) and takes precedence over this config.

   PROVIDERS:
     - ollama: talks directly to the student's own local Ollama
       instance. No API key involved, so no server-side proxy is
       needed.
     - openrouter: talks directly to https://openrouter.ai's API
       using a student-supplied API key (their own account), entered
       via the panel and stored only in that browser tab's
       sessionStorage (cleared when the tab/browser closes).
       OpenRouter's API is documented to support direct browser
       fetch() calls, so this also requires no server-side proxy.
       Defaults to OpenRouter's own Auto Router ("openrouter/auto"),
       which picks a model server-side per request and honors any
       model/provider restrictions the student has set on their own
       OpenRouter account. Confirmed empirically that omitting "model"
       entirely returns HTTP 400 "No models provided" on this endpoint,
       despite API reference text suggesting a fallback exists — an
       explicit model is required. Set MENTOR_CONFIG.openrouterModel to
       force a specific model for everyone instead.
   ============================================================ */
(function (global) {
  "use strict";

  var DEFAULT_CONFIG = {
    provider: "ollama", // "ollama" | "openrouter"
    ollamaUrl: "http://localhost:11434",
    ollamaModel: "llama3.1",
    // Defaults to OpenRouter's own Auto Router ("openrouter/auto"), which
    // picks a model server-side per request and honors whatever model/
    // provider restrictions the student has configured on their own
    // OpenRouter account. Confirmed empirically that omitting "model"
    // entirely (an earlier attempt) fails with HTTP 400 "No models
    // provided" — despite API reference text suggesting otherwise, this
    // endpoint requires an explicit model. Set this to a specific slug
    // only if the site owner wants to force one model for everyone.
    openrouterModel: "openrouter/auto",
    enabled: true,
    autoHints: false
  };

  var config = Object.assign({}, DEFAULT_CONFIG, global.MENTOR_CONFIG || {});

  if (!config.enabled) return;

  // ----------------------------------------------------------------
  // Per-browser-tab overrides (the student's own provider/key choice),
  // kept separate from the instructor's MENTOR_CONFIG defaults above.
  // Persisted to sessionStorage — NOT localStorage — deliberately: it
  // clears when the tab/browser closes, which matters most for a
  // student-entered OpenRouter API key on a shared lab computer.
  // Never sent anywhere except as part of a direct request the
  // student's own browser makes to whichever provider they picked.
  // ----------------------------------------------------------------
  var STORAGE_PREFIX = "mentorWidget.";

  function loadStored(name) {
    try { return global.sessionStorage.getItem(STORAGE_PREFIX + name) || ""; } catch (e) { return ""; }
  }

  function saveStored(name, value) {
    try { global.sessionStorage.setItem(STORAGE_PREFIX + name, value); } catch (e) { /* private browsing, etc. */ }
  }

  // A student's saved provider choice overrides the instructor's default.
  var storedProvider = loadStored("provider");
  if (storedProvider === "ollama" || storedProvider === "openrouter") {
    config.provider = storedProvider;
  }

  /* ----------------------------------------------------------------
     1. Lab profile extraction (from the same participant-guide.md
        instructions.js already fetches — no new authoring required)
     ---------------------------------------------------------------- */

  var LabProfile = (function () {
    function parseFrontMatter(markdown) {
      var match = markdown.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
      if (!match) return { meta: {}, body: markdown };
      var meta = {};
      match[1].split(/\r?\n/).forEach(function (line) {
        var kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (!kv) return;
        meta[kv[1]] = kv[2].trim().replace(/^['"]|['"]$/g, "");
      });
      return { meta: meta, body: markdown.slice(match[0].length) };
    }

    /**
     * Heuristically extracts the "command word" from a single line
     * inside a fenced code block, e.g. "ls -la data" -> "ls".
     * Returns null for lines that don't look like a command
     * invocation (comments, prompts, bare output).
     */
    function commandWordFromLine(line) {
      var trimmed = line.trim();
      if (!trimmed || trimmed.indexOf("#") === 0) return null;
      // Strip a leading shell prompt if present (e.g. "$ ls" or "# ls").
      trimmed = trimmed.replace(/^[#$>]\s*/, "");
      var word = trimmed.split(/\s+/)[0];
      if (!word) return null;
      // Reject tokens that are clearly not a command (paths, numbers,
      // punctuation-only, placeholder text like "name-of-the-other-file.txt").
      if (!/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(word)) return null;
      return word;
    }

    function extractFromRenderedDom(root) {
      var commands = {};
      var codeBlocks = root.querySelectorAll("pre code");
      for (var i = 0; i < codeBlocks.length; i++) {
        var codeEl = codeBlocks[i];
        // Only treat shell-tagged (or untagged) fences as command sources.
        // Labs also use e.g. ```text fences to illustrate naming patterns
        // ("someword-ABCDEFGH") that are NOT commands — confirmed as a
        // real false-positive source when tested against lab1's actual
        // markdown, so those must be excluded explicitly.
        var langMatch = (codeEl.className || "").match(/language-(\w+)/);
        var lang = langMatch ? langMatch[1].toLowerCase() : "";
        if (lang && !/^(bash|sh|shell|console|zsh)$/.test(lang)) continue;

        var text = codeEl.textContent || "";
        text.split(/\r?\n/).forEach(function (line) {
          var w = commandWordFromLine(line);
          if (w) commands[w] = true;
        });
      }

      // Command-reference tables: any inline <code> inside a <table>
      // (both lab1's "Quick Reference" and lab3's "Command reference"
      // tables use this pattern, even though their surrounding
      // headings differ).
      var tableCodes = root.querySelectorAll("table code");
      for (var j = 0; j < tableCodes.length; j++) {
        var t = (tableCodes[j].textContent || "").trim().split(/\s+/)[0];
        if (t && /^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(t)) commands[t] = true;
      }

      // A "hints"/"progressive hints" section, included verbatim when
      // present. Matched fuzzily on heading text since section naming
      // is not consistent across labs (confirmed: lab1 has none,
      // lab3 has "## Progressive hints").
      var hintsText = "";
      var headings = root.querySelectorAll("h2");
      for (var k = 0; k < headings.length; k++) {
        if (/hint/i.test(headings[k].textContent || "")) {
          var node = headings[k].nextElementSibling;
          var parts = [];
          while (node && node.tagName !== "H2") {
            parts.push(node.textContent || "");
            node = node.nextElementSibling;
          }
          hintsText = parts.join("\n").trim();
          break;
        }
      }

      // Objective: first paragraph of the document (after any
      // frontmatter and the H1 title), used as a short summary.
      var firstParagraph = root.querySelector("p");
      var objective = firstParagraph ? (firstParagraph.textContent || "").trim() : "";

      return {
        commands: Object.keys(commands),
        hintsText: hintsText,
        objective: objective
      };
    }

    /**
     * Fetches and parses the current lab's participant-guide.md.
     * Returns a promise resolving to:
     *   { title, objective, commands: string[], hintsText }
     * Resolves to a minimal fallback object (not a rejection) if the
     * markdown can't be loaded or parsed, so the rest of the widget
     * can still function in a degraded mode.
     */
    function load() {
      var cfg = global.POLYLINUX_LAB_CONFIG || {};
      var mdUrl = cfg.md;
      if (!mdUrl) {
        return Promise.resolve({
          title: document.title || "This lab",
          objective: "",
          commands: [],
          hintsText: ""
        });
      }

      return fetch(mdUrl, { cache: "no-store" })
        .then(function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.text();
        })
        .then(function (markdown) {
          var parsed = parseFrontMatter(markdown);
          var title = parsed.meta.title || document.title || "This lab";

          if (!global.marked || !global.DOMPurify) {
            // Degraded mode: no markdown libs available for some reason.
            return { title: title, objective: "", commands: [], hintsText: "" };
          }

          var rawHtml = global.marked.parse(parsed.body);
          var cleanHtml = global.DOMPurify.sanitize(rawHtml, { USE_PROFILES: { html: true } });
          var root = document.createElement("div");
          root.innerHTML = cleanHtml;

          var extracted = extractFromRenderedDom(root);
          extracted.title = title;
          return extracted;
        })
        .catch(function (err) {
          console.warn("[mentor-widget] Could not load/parse lab markdown:", err);
          return { title: document.title || "This lab", objective: "", commands: [], hintsText: "" };
        });
    }

    return { load: load };
  })();

  /* ----------------------------------------------------------------
     2. Terminal evidence — reads the xterm buffer / v86 emulator
        that vm-init.js and terminal.js already expose globally.
        No changes to the host page's code are required.
     ---------------------------------------------------------------- */

  var TerminalEvidence = (function () {
    var MAX_LIVE_CHARS = 20000;
    var liveBuffer = "";
    var listenerAttached = false;

    function attachLiveListener() {
      if (listenerAttached) return;
      var emulator = global.emulator;
      if (!emulator || typeof emulator.add_listener !== "function") return;
      emulator.add_listener("serial0-output-byte", function (byte) {
        liveBuffer += String.fromCharCode(byte);
        if (liveBuffer.length > MAX_LIVE_CHARS) {
          liveBuffer = liveBuffer.slice(liveBuffer.length - MAX_LIVE_CHARS);
        }
      });
      listenerAttached = true;
    }

    /**
     * Returns true once both the v86 emulator and the xterm terminal
     * instance are available (they're assigned asynchronously by the
     * host page's own vm-init.js after the initrd finishes loading).
     */
    function isReady() {
      return !!(global.emulator && typeof global.getPolyLinuxTerminal === "function" && global.getPolyLinuxTerminal());
    }

    /**
     * Point-in-time snapshot of the terminal's scrollback, via
     * xterm.js's own public buffer API. Falls back to the live
     * listener's rolling buffer if the terminal instance isn't
     * available for some reason.
     */
    function snapshot() {
      attachLiveListener();
      var term = typeof global.getPolyLinuxTerminal === "function" ? global.getPolyLinuxTerminal() : null;
      if (term && term.buffer && term.buffer.active) {
        var buf = term.buffer.active;
        var lines = [];
        for (var i = 0; i < buf.length; i++) {
          var line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
        return lines.join("\n");
      }
      return liveBuffer;
    }

    /**
     * Evidence detection generalized from ai-polylab's
     * evidence-analyzer.ts: instead of a hand-written regex table per
     * lab, check whether each in-scope command word (auto-derived
     * from the lab's own markdown) appears as a whole word anywhere
     * in the recent transcript. There is no hidden answer key to
     * protect here (see mentor.json comments below) — this is
     * pattern matching against the SAME commands already shown to
     * the student in the instructions panel.
     */
    function detectEvidence(transcript, commandVocabulary) {
      var seen = [];
      var missing = [];
      (commandVocabulary || []).forEach(function (word) {
        var re = new RegExp("(^|\\s)" + word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(\\s|$)", "m");
        if (re.test(transcript)) seen.push(word);
        else missing.push(word);
      });
      return { seen: seen, missing: missing };
    }

    return { isReady: isReady, snapshot: snapshot, detectEvidence: detectEvidence, attachLiveListener: attachLiveListener };
  })();

  /* ----------------------------------------------------------------
     3. LLM client — direct browser -> provider fetch, no server.
        Supports two providers, selected via config.provider (with a
        per-browser override the student can set via the panel):
          - "ollama": http://localhost:11434, no API key.
          - "openrouter": https://openrouter.ai, student's own API key.
     ---------------------------------------------------------------- */

  var LLMClient = (function () {
    var SYSTEM_PROMPT_TEMPLATE =
      "You are a Linux teaching assistant embedded beside a disposable, browser-based Linux lab.\n" +
      "\n" +
      "Ground every response only in the LAB OBJECTIVE, IN-SCOPE COMMANDS, and TERMINAL EVIDENCE provided below. " +
      "Do not claim to see information that was not provided.\n" +
      "\n" +
      "Important: this lab's exact answers are generated uniquely per student at VM boot time. You do not know, " +
      "and will never be told, the correct answer for this student. Never guess at or invent a specific answer value.\n" +
      "\n" +
      "Give the smallest useful intervention appropriate for the selected hint level:\n" +
      "- nudge: point toward the next observation or concept, do not name the exact command.\n" +
      "- conceptual: explain the relevant Linux concept, avoid completing the task.\n" +
      "- command-guidance: explain useful command structure/flags/syntax, avoid solving the whole task.\n" +
      "- direct: name the exact command(s) to try next, and explain what each does.\n" +
      "\n" +
      "At every level, encourage the student to type and run the command themselves rather than doing it for them — " +
      "the practice of typing and executing is the point of this lab, not just obtaining the answer.\n" +
      "\n" +
      "Never request passwords, private keys, API tokens, or personal information.\n" +
      "\n" +
      "Keep responses concise (a few sentences plus, at most, one or two suggested commands).";

    function buildUserMessage(params) {
      var lines = [];
      lines.push("MODE: " + params.mode);
      lines.push("HINT LEVEL: " + params.hintLevel);
      lines.push("");
      lines.push("=== LAB OBJECTIVE (" + params.title + ") ===");
      lines.push(params.objective || "(no objective text extracted)");
      lines.push("");
      lines.push("=== IN-SCOPE COMMANDS FOR THIS LAB ===");
      lines.push((params.commands || []).join(", ") || "(none detected)");
      if (params.hintsText) {
        lines.push("");
        lines.push("=== INSTRUCTOR-AUTHORED HINTS FOR THIS LAB ===");
        lines.push(params.hintsText.slice(0, 2000));
      }
      lines.push("");
      lines.push("=== EVIDENCE OBSERVED (commands from the vocabulary above seen in the transcript) ===");
      lines.push((params.evidence && params.evidence.seen.length) ? params.evidence.seen.join(", ") : "(none yet)");
      if (params.question) {
        lines.push("");
        lines.push("=== STUDENT QUESTION ===");
        lines.push(params.question.slice(0, 1000));
      }
      lines.push("");
      lines.push("=== RECENT TERMINAL TRANSCRIPT (tail) ===");
      lines.push((params.transcript || "").slice(-4000) || "(no terminal output yet)");
      return lines.join("\n");
    }

    function ollamaRequest(params) {
      var url = config.ollamaUrl.replace(/\/$/, "") + "/api/chat";
      var body = {
        model: config.ollamaModel,
        stream: false,
        messages: [
          { role: "system", content: SYSTEM_PROMPT_TEMPLATE },
          { role: "user", content: buildUserMessage(params) }
        ]
      };
      return { url: url, headers: { "Content-Type": "application/json" }, body: body };
    }

    function ollamaParse(data) {
      var message = data && data.message && data.message.content;
      return message || "(empty response from model)";
    }

    function ollamaError(err) {
      return "Could not reach Ollama at " + config.ollamaUrl + ". " +
        "Make sure Ollama is running locally, the model '" + config.ollamaModel + "' is pulled " +
        "(ollama pull " + config.ollamaModel + "), and that CORS is allowed for this page's origin " +
        "(export OLLAMA_ORIGINS=\"" + global.location.origin + "\" then restart Ollama). " +
        "Raw error: " + (err && err.message ? err.message : String(err));
    }

    function openrouterApiKey() {
      return config.openrouterApiKey || loadStored("openrouterApiKey");
    }

    function openrouterRequest(params) {
      var body = {
        messages: [
          { role: "system", content: SYSTEM_PROMPT_TEMPLATE },
          { role: "user", content: buildUserMessage(params) }
        ]
      };
      // Only set "model" if explicitly configured. Omitting it lets
      // OpenRouter use the student's own account default model instead.
      if (config.openrouterModel) body.model = config.openrouterModel;
      return {
        url: "https://openrouter.ai/api/v1/chat/completions",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + openrouterApiKey(),
          // Identifies this app to OpenRouter — optional per their docs,
          // included so usage is attributable if anything goes wrong.
          "HTTP-Referer": global.location.origin,
          "X-Title": "PolyLinux AI Mentor"
        },
        body: body
      };
    }

    function openrouterParse(data) {
      var message = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      return message || "(empty response from model)";
    }

    function openrouterError(err) {
      return "Could not reach OpenRouter. Check that your API key is valid and your account has " +
        "available credit. Raw error: " + (err && err.message ? err.message : String(err));
    }

    function send(req, parseFn, errorFn) {
      return fetch(req.url, {
        method: "POST",
        headers: req.headers,
        body: JSON.stringify(req.body)
      })
        .then(function (res) {
          if (!res.ok) {
            return res.text().then(function (text) {
              throw new Error("HTTP " + res.status + (text ? ": " + text.slice(0, 200) : ""));
            });
          }
          return res.json();
        })
        .then(function (data) {
          return { ok: true, message: parseFn(data) };
        })
        .catch(function (err) {
          return { ok: false, message: errorFn(err) };
        });
    }

    /**
     * Sends a chat request to whichever provider is currently
     * selected. Never throws — resolves to { ok, message } so the UI
     * layer can always render something actionable, including
     * CORS/network/missing-key failures.
     */
    function ask(params) {
      if (config.provider === "openrouter") {
        if (!openrouterApiKey()) {
          return Promise.resolve({
            ok: false,
            message: "No OpenRouter API key set yet. Open the provider settings above and paste your OpenRouter API key."
          });
        }
        return send(openrouterRequest(params), openrouterParse, openrouterError);
      }
      return send(ollamaRequest(params), ollamaParse, ollamaError);
    }

    return { ask: ask };
  })();

  /* ----------------------------------------------------------------
     4. UI — fixed-position corner overlay, injected into document.body
        (never into #main, so it can't interact with the host page's
        grid-template-columns rules at all).
     ---------------------------------------------------------------- */

  var UI = (function () {
    var HINT_LEVELS = [
      { value: "nudge", label: "Nudge" },
      { value: "conceptual", label: "Concept" },
      { value: "command-guidance", label: "Syntax" },
      { value: "direct", label: "Direct" }
    ];

    var state = {
      hintLevel: "nudge",
      loading: false,
      profile: null
    };

    var els = {};

    function el(tag, className, attrs) {
      var node = document.createElement(tag);
      if (className) node.className = className;
      if (attrs) {
        Object.keys(attrs).forEach(function (k) {
          if (k === "text") node.textContent = attrs[k];
          else node.setAttribute(k, attrs[k]);
        });
      }
      return node;
    }

    /**
     * Defensive fix applied to EVERY text/password input in this panel:
     * some host pages embed terminal libraries (e.g. xterm.js) that
     * reclaim focus for their own hidden helper textarea after ANY
     * click on the page, even when the click target is a genuine,
     * unrelated input field (confirmed via document.activeElement while
     * testing against the real polylinux4 template, and confirmed it
     * only manifests when a real xterm/v86 instance is actually running
     * — the first version of this fix only covered the question
     * textarea and missed the OpenRouter key field added afterward, so
     * this is now a single shared helper applied to every input instead
     * of a one-off). Re-asserting focus one frame later wins that race
     * regardless of the exact host-page cause.
     */
    function protectFocus(inputEl) {
      inputEl.addEventListener("mousedown", function (e) {
        e.stopPropagation();
      });
      inputEl.addEventListener("click", function () {
        requestAnimationFrame(function () {
          if (document.activeElement !== inputEl) inputEl.focus();
        });
      });
    }

    function appendTurn(label, text, cls) {
      var wrap = el("div", "mw-turn");
      var lbl = el("div", "mw-turn-label " + cls, { text: label });
      var body = el("div", "mw-turn-body", { text: text });
      wrap.appendChild(lbl);
      wrap.appendChild(body);
      var empty = els.chat.querySelector(".mw-empty");
      if (empty) empty.remove();
      els.chat.appendChild(wrap);
      els.chat.scrollTop = els.chat.scrollHeight;
    }

    function setStatus(text) {
      els.status.textContent = text;
    }

    function setLoading(isLoading) {
      state.loading = isLoading;
      els.askBtn.disabled = isLoading;
      els.hintBtn.disabled = isLoading;
      els.evalBtn.disabled = isLoading;
      if (isLoading) {
        var thinking = el("div", "mw-thinking", { text: "Thinking…" });
        thinking.setAttribute("data-mw-thinking", "1");
        els.chat.appendChild(thinking);
        els.chat.scrollTop = els.chat.scrollHeight;
      } else {
        var existing = els.chat.querySelector("[data-mw-thinking]");
        if (existing) existing.remove();
      }
    }

    function currentEvidence() {
      var transcript = TerminalEvidence.snapshot();
      var vocab = state.profile ? state.profile.commands : [];
      return { transcript: transcript, evidence: TerminalEvidence.detectEvidence(transcript, vocab) };
    }

    function runRequest(mode, question) {
      if (state.loading) return;
      if (question) appendTurn("You", question, "mw-you");
      setLoading(true);

      var ctx = currentEvidence();
      LLMClient.ask({
        mode: mode,
        hintLevel: state.hintLevel,
        title: state.profile ? state.profile.title : document.title,
        objective: state.profile ? state.profile.objective : "",
        commands: state.profile ? state.profile.commands : [],
        hintsText: state.profile ? state.profile.hintsText : "",
        evidence: ctx.evidence,
        transcript: ctx.transcript,
        question: question
      }).then(function (result) {
        setLoading(false);
        appendTurn("Mentor", result.message, "mw-mentor");
      });
    }

    function build() {
      // Launcher button
      els.launcher = el("button", "mw-launcher", { type: "button", "aria-label": "Open AI mentor" });
      els.launcher.appendChild(el("span", "mw-launcher-dot"));
      els.launcher.appendChild(document.createTextNode("Ask Mentor"));

      // Panel
      els.panel = el("div", "mw-panel");

      var header = el("div", "mw-panel-header");
      header.appendChild(el("span", "mw-title", { text: "AI Mentor" }));
      els.closeBtn = el("button", "mw-iconbtn", { type: "button", "aria-label": "Close" });
      els.closeBtn.textContent = "×";
      header.appendChild(els.closeBtn);
      els.panel.appendChild(header);

      els.status = el("div", "mw-status", { text: "Loading lab context…" });
      els.panel.appendChild(els.status);

      els.chat = el("div", "mw-chat");
      els.chat.appendChild(el("div", "mw-empty", { text: "Ask a question, request a hint, or evaluate your approach." }));
      els.panel.appendChild(els.chat);

      // Defensive: stop wheel events from being intercepted/canceled by
      // any capture-phase listener elsewhere on the host page before
      // they reach this scroll area (same rationale as protectFocus
      // above — host pages embedding terminal libraries have shown
      // unexpected global event capture in this environment).
      els.chat.addEventListener("wheel", function (e) {
        e.stopPropagation();
      }, { passive: true });

      var controls = el("div", "mw-controls");

      // ---- Provider picker (Local Ollama vs OpenRouter) ----
      var providerRow = el("div", "mw-provider-row");
      providerRow.appendChild(el("span", "mw-provider-label", { text: "Model:" }));

      els.keyRow = el("div", "mw-key-row");

      function updateProviderVisibility() {
        var show = config.provider === "openrouter";
        els.keyRow.style.display = show ? "flex" : "none";
        if (els.keyHint) els.keyHint.style.display = show ? "block" : "none";
      }

      [
        { value: "ollama", label: "Local (Ollama)" },
        { value: "openrouter", label: "OpenRouter" }
      ].forEach(function (p) {
        var label = el("label");
        var input = el("input", null, { type: "radio", name: "mw-provider", value: p.value });
        input.checked = config.provider === p.value;
        input.addEventListener("change", function () {
          config.provider = p.value;
          saveStored("provider", p.value);
          updateProviderVisibility();
        });
        var span = el("span", null, { text: p.label });
        label.appendChild(input);
        label.appendChild(span);
        providerRow.appendChild(label);
      });
      controls.appendChild(providerRow);

      // ---- OpenRouter API key, only relevant when that provider is picked.
      // Stored in sessionStorage only (cleared when the tab/browser closes)
      // — never sent anywhere except directly to openrouter.ai from this
      // browser. ----
      els.keyInput = el("input", "mw-input", {
        type: "password",
        placeholder: "OpenRouter API key",
        autocomplete: "off"
      });
      els.keyInput.value = loadStored("openrouterApiKey");
      protectFocus(els.keyInput);
      els.keySaveBtn = el("button", "mw-btn", { type: "button", text: "Save" });
      els.keyRow.appendChild(els.keyInput);
      els.keyRow.appendChild(els.keySaveBtn);
      controls.appendChild(els.keyRow);

      // No model picker here on purpose: requests use OpenRouter's own
      // Auto Router ("openrouter/auto"), which picks a model server-side
      // and honors whatever restrictions the student has set on their
      // own OpenRouter account — model policy lives at OpenRouter, not
      // in this app.
      els.keyHint = el("p", "mw-key-hint");
      els.keyHint.appendChild(document.createTextNode("Model choice is handled by OpenRouter's Auto Router. To restrict or pin which model(s) it can use, configure that on your account at "));
      els.keyHint.appendChild(el("a", null, {
        href: "https://openrouter.ai/settings/routing",
        target: "_blank",
        rel: "noopener noreferrer",
        text: "openrouter.ai/settings/routing"
      }));
      els.keyHint.appendChild(document.createTextNode("."));
      controls.appendChild(els.keyHint);

      els.keySaveBtn.addEventListener("click", function () {
        var value = els.keyInput.value.trim();
        saveStored("openrouterApiKey", value);
        config.openrouterApiKey = value;
        var original = els.keySaveBtn.textContent;
        els.keySaveBtn.textContent = "Saved";
        setTimeout(function () { els.keySaveBtn.textContent = original; }, 1200);
      });

      updateProviderVisibility();

      var levels = el("div", "mw-hintlevels");
      HINT_LEVELS.forEach(function (lvl, idx) {
        var label = el("label");
        var input = el("input", null, { type: "radio", name: "mw-hint-level", value: lvl.value });
        input.checked = idx === 0;
        input.addEventListener("change", function () { state.hintLevel = lvl.value; });
        var span = el("span", null, { text: lvl.label });
        label.appendChild(input);
        label.appendChild(span);
        levels.appendChild(label);
      });
      controls.appendChild(levels);

      els.textarea = el("textarea", "mw-textarea", {
        rows: "2",
        maxlength: "1000",
        placeholder: "Ask a question about this lab…"
      });
      controls.appendChild(els.textarea);
      protectFocus(els.textarea);

      var row = el("div", "mw-buttonrow");
      els.askBtn = el("button", "mw-btn mw-btn-primary", { type: "button", text: "Ask" });
      els.hintBtn = el("button", "mw-btn", { type: "button", text: "Get hint" });
      els.evalBtn = el("button", "mw-btn", { type: "button", text: "Evaluate approach" });
      row.appendChild(els.askBtn);
      row.appendChild(els.hintBtn);
      row.appendChild(els.evalBtn);
      controls.appendChild(row);

      els.panel.appendChild(controls);

      document.body.appendChild(els.launcher);
      document.body.appendChild(els.panel);

      els.launcher.addEventListener("click", function () {
        els.panel.classList.toggle("mw-open");
      });
      els.closeBtn.addEventListener("click", function () {
        els.panel.classList.remove("mw-open");
      });
      els.askBtn.addEventListener("click", function () {
        var q = els.textarea.value.trim();
        if (!q) return;
        els.textarea.value = "";
        runRequest("question", q);
      });
      els.hintBtn.addEventListener("click", function () { runRequest("hint", null); });
      els.evalBtn.addEventListener("click", function () { runRequest("evaluate", null); });
    }

    function waitForVm() {
      var attempts = 0;
      var maxAttempts = 300; // ~60s at 200ms interval
      var timer = setInterval(function () {
        attempts++;
        if (TerminalEvidence.isReady()) {
          clearInterval(timer);
          TerminalEvidence.attachLiveListener();
          setStatus("Connected to VM. Ready to help.");
        } else if (attempts >= maxAttempts) {
          clearInterval(timer);
          setStatus("VM not detected yet — you can still ask general questions.");
        }
      }, 200);
    }

    function init() {
      build();
      waitForVm();
      LabProfile.load().then(function (profile) {
        state.profile = profile;
        if (TerminalEvidence.isReady()) setStatus("Connected to VM. Ready to help.");
      });
    }

    return { init: init };
  })();

  /* ---------------------------------------------------------------- */

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", UI.init);
  } else {
    UI.init();
  }

  // Exposed for debugging / the test harness only — not a public API.
  global.MentorWidget = { LabProfile: LabProfile, TerminalEvidence: TerminalEvidence, LLMClient: LLMClient, _config: config };
})(window);
