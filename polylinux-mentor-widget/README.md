# PolyLinux AI Mentor Widget

A drop-in AI mentor panel for `polylinux4`, backed by a student's own local
Ollama model. No backend, no API key, no changes to your existing JS/CSS.

## What this is

A corner overlay ("Ask Mentor" button, bottom-right) that:
- Reads the current lab's own `participant-guide.md` (the same file
  `instructions.js` already fetches) to learn the lab's objective and
  in-scope commands — no new authoring required.
- Reads the live terminal via `window.getPolyLinuxTerminal()` and
  `window.emulator`, both of which your `terminal.js`/`vm-init.js` already
  expose globally. Nothing in your code needs to change for this to work.
- Talks directly from the browser to the student's own local Ollama
  instance (`http://localhost:11434`). There's no API key involved, so
  there's nothing that needs a server-side proxy — the site stays fully
  static.

## Integration (2 lines)

1. Copy the `mentor/` folder (containing `mentor-widget.js` and
   `mentor-widget.css`) into your repo, alongside `lab-template.html`.
2. Add these two lines to `lab-template.html`:

```html
<link rel="stylesheet" href="{{ASSET_BASE}}mentor/mentor-widget.css">
<script src="{{ASSET_BASE}}mentor/mentor-widget.js" defer></script>
```

That's it. No changes to `js/vm-init.js`, `js/terminal.js`,
`js/instructions.js`, or `css/polylinux-vm.css` are required.

### Optional configuration

Set this before the widget script runs (e.g. in `lab-template.html`, right
before the `<script src="{{ASSET_BASE}}mentor/mentor-widget.js">` tag),
following the same pattern as your existing `window.POLYLINUX_LAB_CONFIG`:

```html
<script>
  window.MENTOR_CONFIG = {
    provider: 'ollama',                  // 'ollama' | 'openrouter' (default 'ollama')
    ollamaUrl: 'http://localhost:11434', // no trailing slash
    ollamaModel: 'llama3.1',             // must be pulled locally by the student
    openrouterModel: 'openrouter/auto',  // OpenRouter's Auto Router by default;
                                          // set a specific slug to force one model
                                          // for everyone instead
    enabled: true                        // set false to disable per-lab if needed
  };
</script>
```

This sets the *default* provider. Students can override it themselves via a
picker inside the panel (Local Ollama vs. OpenRouter); their choice, and any
OpenRouter API key they enter, is remembered for the current browser tab
via `sessionStorage` (not `localStorage` — it clears when the tab/browser
closes) and takes precedence over this config on that student's machine.
A side effect worth knowing: the provider/key choice does not persist
across a new tab or a browser restart, so a student switching back to
OpenRouter after closing the tab will need to re-enter their key.

## Two ways a student can run the model

**Local (Ollama)** — no API key, everything stays on their machine.

1. Install [Ollama](https://ollama.com) and pull a model:
   `ollama pull llama3.1`
2. Allow the site's origin to reach their local Ollama server:
   `export OLLAMA_ORIGINS="https://polylab.ist.psu.edu"` (then restart
   Ollama — see the note below if Ollama runs as a background app rather
   than a manually-started `ollama serve`). This is required — see "CORS
   finding" below.

> **Note for step 2:** if Ollama runs as a background/menu-bar service
> (not a terminal you started yourself), a plain `export OLLAMA_ORIGINS=...`
> in a shell won't reach the already-running service. On macOS, use
> `launchctl setenv OLLAMA_ORIGINS "https://polylab.ist.psu.edu"` and then
> restart the Ollama app.

**OpenRouter** — for students with their own OpenRouter subscription/API
key, calling a hosted model instead of a local one.

1. Create an API key at [openrouter.ai](https://openrouter.ai).
2. In the mentor panel, select "OpenRouter" in the provider picker and
   paste the key into the field that appears, then click Save.
3. By default the widget sends `model: "openrouter/auto"` — OpenRouter's
   own Auto Router, which picks a model server-side per request and
   honors any model/provider restrictions the student has configured on
   their own account. No coordination with the site owner needed. The
   site owner can still force a specific model for everyone via
   `MENTOR_CONFIG.openrouterModel` if desired.

**Correction from an earlier version of this doc:** we initially had the
widget omit the `model` field entirely, based on API reference text
suggesting OpenRouter would fall back to "the user's default." Tested with
a real API key and that fails with `HTTP 400: "No models provided"` — this
endpoint requires an explicit model regardless of what the reference text
implies. `openrouter/auto` is the correct, documented way to get
server-side model selection without hardcoding a specific model.

There is deliberately no model picker in the widget's UI. The panel shows a
small hint linking directly to `openrouter.ai/settings/routing` next to the
API key field, so a student who wants to restrict or pin which model(s)
Auto Router can use knows where to do it — on their own account, not in
our app.

No CORS setup is needed on the student's end for this path — OpenRouter's
API is a normal public HTTPS endpoint documented to support direct browser
`fetch()` calls, so it doesn't run into the localhost-specific CORS/PNA
issues Ollama does. This has been verified against OpenRouter's own
documentation and a working browser example, but not empirically
stress-tested the way the Ollama path was — worth a real test with a live
key before relying on it for a class.

**Security note:** the OpenRouter API key is stored in the browser's
`sessionStorage`, in plain text, scoped to the site's origin and to the
current tab. That's readable by anyone with access to that browser/tab
while the session is active (e.g. devtools, or someone else using the same
open tab), but it's cleared automatically when the tab or browser closes —
deliberately chosen over `localStorage` so a key doesn't linger
indefinitely on a shared lab computer. It's still plain text while the
session is live, and it's the student's own key/spend, so the residual
risk is theirs, but this is worth stating plainly rather than implying
it's secure storage.

## CORS finding (important, tested empirically)

Ollama's default CORS policy allows local test origins (`http://localhost:*`)
automatically, but **returns 403 Forbidden for a real remote origin** like
`https://polylab.ist.psu.edu` unless `OLLAMA_ORIGINS` is explicitly set to
include it. Confirmed via direct probe against a locally running Ollama
instance (v0.34.0):

- `Origin: http://localhost:8080` → allowed by default.
- `Origin: https://polylab.ist.psu.edu` → `403 Forbidden` by default.

Further confirmed by testing with `OLLAMA_ORIGINS` explicitly *restricted* to a
single origin: any `http://localhost:*`/`127.0.0.1:*` origin is **always**
allowed by Ollama, regardless of `OLLAMA_ORIGINS`. That setting only ever adds
non-localhost origins to the allowlist — it cannot be used to lock down or
restrict localhost access. Practically, this means local testing never needs
`OLLAMA_ORIGINS` at all; it only matters for the one real, non-localhost
deployment origin.

Separately, Ollama's preflight response **never includes
`Access-Control-Allow-Private-Network`**. This matters because Chrome
enforces its own Local Network Access control on top of CORS for requests
from a public page into a private/loopback target (like `localhost`).

**Confirmed with a real browser against a real deployed public HTTPS origin
(not just curl):** Chrome shows the student a one-time permission prompt
("this site wants to access devices on your local network" or similar) the
first time the widget tries to reach Ollama. Clicking **Allow** lets the
request through completely — verified end-to-end with a real `200` response
and real model data back from Ollama, from a genuine `https://` production
origin talking to `localhost:11434` with `OLLAMA_ORIGINS` set correctly.

This is not a hard blocker, but it is a real, visible extra step students
will hit the first time they use the Ollama path in each browser — worth
calling out explicitly in whatever instructions go to students ("if Chrome
asks for local network permission, click Allow") so it doesn't look like a
broken integration. **Confirmed the grant persists**: reloading the page and
re-running the same request did not trigger a second prompt — this is a
genuine one-time-per-browser step, not a recurring interruption.

## How lab grounding works (no per-lab authoring needed for v1)

The widget parses the lab's own `participant-guide.md` (already public,
already fetched by your site) to extract:
- The objective (frontmatter title + first paragraph).
- In-scope commands, scraped from ` ```bash `/` ```sh `/` ```shell `/
  ` ```console ` fenced code blocks and any command-reference table.
  Blocks tagged ` ```text ` (used in some labs to illustrate naming
  patterns, not real commands) are deliberately excluded — this was a
  real false-positive found while testing against `lab1`'s actual markdown.
- Any section whose heading contains "hint" (e.g. `lab3`'s
  "## Progressive hints"), included verbatim when present.

Markdown structure isn't consistent across labs (confirmed: `lab1` and
`lab3` use different heading conventions) — this extraction is intentionally
best-effort/tolerant rather than assuming a rigid schema, the same way your
own `instructions.js` heading parser already falls back gracefully.

There's no static answer key involved anywhere: per-lab answers are
generated uniquely per student at VM boot (seeded by email + date, per
`lab3`'s own participant guide), so there's nothing for the widget or the
model to leak. The system prompt explicitly tells the model it does not
know the correct answer and must never invent one — the actual pedagogical
guardrail is the hint-level system (nudge → conceptual → command-guidance →
direct), which nudges the student to type the command themselves rather
than just handing over an answer.

## Testing

- `test/mock-harness.html` — fakes `window.emulator` /
  `window.getPolyLinuxTerminal()` so you can exercise the whole flow
  (extraction, evidence detection, a real Ollama call) without booting a
  VM. Serve the project root with any static server and open
  `test/mock-harness.html`.
- `test/cors-spike.html` — standalone page to check the current
  CORS/Private Network Access behavior for a given origin in your actual
  browser.
- `test/sample-lab.md` — a synthetic lab markdown combining `lab1`-style
  and `lab3`-style conventions, used by the mock harness.

## Known limitations (v1)

- No fine-tuning/RAG — all grounding is direct context injection per lab,
  refreshed on each page load.
- No live/proactive hints yet (e.g. auto-nudge on repeated errors) — v1
  only responds when the student clicks a button. The live
  `serial0-output-byte` listener is already wired up in
  `TerminalEvidence`, so this is a small addition later, not a rework.
- Per-lab override file (`mentor.json`) for labs where auto-extraction is
  too weak is deliberately not built — reserved as a fallback if needed.
- No frontier model support by design (per your call on the cheating
  concern) — Ollama only.
- The Ollama path triggers a one-time Chrome "local network access"
  permission prompt per browser the first time the widget calls it —
  confirmed working (clicking Allow lets it through completely) and
  confirmed persistent (no re-prompt on subsequent visits). Still a real,
  visible extra step for students on first use. See the CORS finding above
  for detail.
