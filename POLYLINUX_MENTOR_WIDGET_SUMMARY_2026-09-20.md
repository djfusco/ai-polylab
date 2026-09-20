# PolyLinux AI Mentor Widget — Session Summary
**Date:** September 20, 2026

## Context

Starting point: an existing app review of `ai-polylab/browser-linux-ai-lab` (a Next.js app running a browser-based Linux VM via v86/WASM with an OpenAI-backed teaching assistant), followed by review of a prior discussion document (`cyberAlfred` integration analysis) comparing three related projects:

- **`polylinux4`** (public, `github.com/giacobe/polylinux4`) — a friend's static, institutionally-hosted site: 14 Linux command-line labs running v86/WASM in the browser, zero backend, zero AI.
- **`ai-polylab`** — your own Next.js rebuild of the same core idea, with a real terminal buffer and an OpenAI-backed assistant (currently has several built-but-unwired modules: `TerminalBuffer`, `evidence-analyzer.ts`, `automatic-hints.ts`).
- **`cyberAlfred`** — a separate, more sophisticated local FastAPI mentor/evaluation engine (native screen capture, deterministic verification, confidence-labeled outcomes) originally considered as an integration target.

The day's core goal shifted to: **design and build a drop-in AI mentor widget for `polylinux4`** that your friend could add to his real site with minimal effort, reusing ideas already validated in `ai-polylab`.

## Key Early Design Decisions

- **Reject the cyberAlfred screen-capture/companion-app approach** for this site specifically: `polylinux4`'s VM has no GUI (text-only serial console), so reading the xterm terminal buffer directly in JS is strictly higher-fidelity than OCR-ing a screenshot, and requires zero OS permissions or local install — critical since the friend explicitly wants to keep the site static and low-friction.
- **Panel placement**: a fixed-position corner overlay (matching the friend's own "box in the corner" phrasing), not a 4th grid column — avoids ever touching `#main`'s `grid-template-columns` combinatorial CSS, so it can't break as his layout evolves.
- **Model access**: local Ollama only for v1 (no frontier model, per explicit instructor concern about students "cheating themselves out of the experience"), with OpenRouter added later as a second option for students with their own subscription.
- **No backend required**: Ollama needs no API key to protect, so unlike `ai-polylab`'s OpenAI proxy, the widget can call Ollama directly from the browser — keeping `polylinux4` fully static.
- **No per-lab authoring required**: the widget auto-extracts objective, in-scope commands, and any hints section directly from each lab's own `participant-guide.md` (the same file the site's own `instructions.js` already fetches), verified against two structurally different real labs (`lab1`, `lab3`).
- **No hidden answer key to protect**: confirmed per-student answers are generated uniquely at VM boot (seeded by email + date), so there's nothing for the widget or model to leak — the real guardrail is the hint-level system (nudge → conceptual → command-guidance → direct), not data secrecy.

## What Was Built

**Location:** `/Users/djf3/ai-polylab/polylinux-mentor-widget/` (source of truth)

A two-file, framework-free, drop-in widget:
- **`mentor-widget.js`** — all logic, organized into four internal modules:
  1. `LabProfile` — fetches and parses the current lab's `participant-guide.md`, extracting title, objective, in-scope commands (from shell-tagged fenced code blocks and command-reference tables), and any "hints" section.
  2. `TerminalEvidence` — reads the xterm buffer via `window.getPolyLinuxTerminal()` and subscribes to `window.emulator.add_listener('serial0-output-byte', ...)`, both already-global objects exposed by the host site's own `terminal.js`/`vm-init.js` — **zero code changes required on the host page**.
  3. `LLMClient` — a provider-aware client supporting both **Ollama** (`http://localhost:11434`, no API key) and **OpenRouter** (`https://openrouter.ai/api/v1/chat/completions`, student-supplied key, defaults to `model: "openrouter/auto"`).
  4. `UI` — builds the corner overlay panel (launcher button + panel: provider picker, hint-level radios, chat history, question box, action buttons) using the host page's own CSS custom properties for automatic theme matching.
- **`mentor-widget.css`** — styling, all colors derived from the host's existing `--bg`/`--panel`/`--accent`/etc. custom properties.

**Integration for the site owner:** exactly two lines added to the shared `lab-template.html`:
```html
<link rel="stylesheet" href="{{ASSET_BASE}}mentor/mentor-widget.css">
<script src="{{ASSET_BASE}}mentor/mentor-widget.js" defer></script>
```
No other changes to his repo are required.

## Handoff Package

**File:** `/Users/djf3/ai-polylab/polylinux-mentor-widget/polylinux-mentor-widget-handoff.zip`

Contents:
- `README.md` — full integration guide, config options, both provider setup paths, CORS/permission findings, security notes, known limitations.
- `lab-template.patch` — a real unified diff (generated against the actual pristine file from his GitHub repo, not hand-written) showing exactly the two lines to add.
- `mentor/mentor-widget.js` + `mentor/mentor-widget.css`.
- `test/mock-harness.html`, `test/cors-spike.html`, `test/sample-lab.md` — standalone test tools for him or you to reuse later.

All contents were re-verified byte-for-byte identical to the current source multiple times throughout the session using explicit `diff`/exit-code checks (not just assumed).

## Bugs Found and Fixed (all confirmed via real testing, not guessed)

1. **Textarea focus stolen by xterm.** The "Ask a question" box couldn't receive focus/typing when a real v86+xterm terminal was active — traced to xterm's hidden `.xterm-helper-textarea` reclaiming focus after any page click. Ruled out v86 itself as the cause by reading its actual vendored source (`libv86.js`) — its keyboard/mouse adapters explicitly exclude real `INPUT`/`TEXTAREA` targets, and its built-in serial/focus-stealing adapter is never even instantiated in this setup. Fixed defensively: reassert focus one frame after click, extracted into a shared `protectFocus()` helper (initially applied only to the question textarea, later found to also be needed on the OpenRouter key field and fixed there too once the same symptom recurred).
2. **False-positive command extraction.** ` ```text ` fenced blocks (used in `lab1` to illustrate naming *patterns*, not real commands, e.g. `someword-ABCDEFGH`) were being misdetected as in-scope commands. Fixed by filtering extraction to shell-tagged (`bash`/`sh`/`shell`/`console`/`zsh`) or untagged fences only.
3. **Ollama CORS behavior (multiple real findings, not documentation assumptions):**
   - Ollama returns `403 Forbidden` by default for any non-localhost origin (e.g., the real production domain) — `OLLAMA_ORIGINS` must be set to include it.
   - Any `localhost`/`127.0.0.1` origin is **always** trusted by Ollama regardless of `OLLAMA_ORIGINS` — that setting only ever adds non-localhost origins, confirmed by attempting to restrict it and having the restriction fail to apply to localhost.
4. **Chrome Local Network Access permission prompt.** Confirmed via a real public HTTPS deployment (not just curl) that Chrome shows a one-time "local network access" consent prompt the first time the widget calls Ollama from a public origin — not a silent block. Confirmed the grant persists across reloads (no re-prompt on a second visit).
5. **OpenRouter "No models provided" (HTTP 400).** An earlier design omitted the `model` field entirely, based on API reference text stating "if model is unspecified, uses the user's default." Tested with a real API key and got a hard 400 error — the reference text does not reflect actual endpoint behavior. Fixed by sending `model: "openrouter/auto"` (OpenRouter's real, documented Auto Router), which still honors any model/provider restrictions the student sets on their own account, without requiring app-side model selection.
6. **Vercel deployment protection (SSO wall).** The first deployment returned `302` redirects to `vercel.com/sso-api` for everything — Vercel's own "Vercel Authentication" project setting, unrelated to the widget. Fixed by disabling deployment protection in the Vercel dashboard.
7. **"VM failed to start" on `/lab1/` on the test deployment.** Root cause: navigated to a *real* lab page, which references real lab-specific kernel/rootfs files (`packaged.bzImage`/`packaged.rootfs.cpio.gz`) that are deliberately excluded from the public repo (institutionally managed). Not a bug — only the specially-constructed `/mentor-test/` lab (built with borrowed `ai-polylab` VM assets) actually boots in this test deployment.
8. **Chat panel couldn't scroll to see a full long response.** Root cause was twofold: the panel's height budget hadn't grown to account for newly-added UI (provider picker, key field, key hint), and defensively, wheel events may have been subject to the same class of host-page interception as the earlier focus bug. Fixed by increasing panel height, adding `overscroll-behavior: contain`, and adding a `stopPropagation()` wheel-event guard on the chat scroll area.

## Testing Performed

- **Mock harness** (`test/mock-harness.html`): fake `window.emulator`/`getPolyLinuxTerminal()`, exercised the full pipeline including a real Ollama call — confirmed extraction, evidence detection, and grounded responses all work.
- **CORS spike** (`test/cors-spike.html`): confirmed real-browser fetch behavior from various origins to Ollama.
- **Model quality validation** (custom Node script, `validate.js`, in a scratch directory): ran the widget's *actual* extraction and prompt-building code (copied verbatim, not reimplemented) against `lab3`'s real markdown, across 5 realistic scenarios, with two different local models (`llama3.1`, `qwen2.5-coder:7b`). Findings:
  - Extraction was accurate and clean against real content.
  - Both models had accurate underlying Linux knowledge (no factual errors).
  - `llama3.1` was noticeably better than `qwen2.5-coder:7b` at respecting hint-level restraint (not jumping straight to exact commands at "nudge"/"conceptual" levels) — a genuinely useful, somewhat counter-intuitive finding: a "smarter"/more specialized model may need *more* prompt discipline, not less.
  - Both correctly refused an explicit off-topic request and redirected back to the lab.
- **Fresh pristine end-to-end test** (`/Users/djf3/ai-polylab/polylinux4-friend-test`): downloaded a completely clean copy of the real repo (bypassing `git`'s Xcode license gate via a direct zip download), applied the actual `lab-template.patch` from the handoff package, dropped in the actual `mentor/` folder — confirming the real package applies and works cleanly, not just our internal dev copy.
- **Real public deployment testing** (Vercel, `https://polylinux4-friend-test.vercel.app`): the only way to genuinely test the production-origin CORS/Local Network Access questions, since `localhost`-to-`localhost` testing can't trigger the same browser policy. Used to confirm findings #3, #4, and #5 above with real evidence.

## Discussion Topics Covered (no code changes, or follow-up-only changes)

- **Model selection story for OpenRouter**: settled on "student configures their own default/restrictions at `openrouter.ai/settings/routing`, app never picks a model" — added a visible in-panel hint linking there, since it was otherwise only documented in the README (which students never see).
- **Turning the widget on/off for different students/cohorts**: currently a single global on/off (`MENTOR_CONFIG.enabled`) with no per-student targeting — flagged as a real gap relevant to running a controlled study, with two proposed (not yet built) options: split `lab-template.html` variants per section, or a URL-parameter override for individual random assignment.
- **Research plan for testing efficacy** ("those who use it vs. those who don't"): drafted a full plan covering research questions, between-subjects design with individual randomization as the goal, outcome measures (existing Microsoft Form data, a *delayed retention check* flagged as the single most important and most commonly-skipped measure, self-report survey, optional usage-intensity instrumentation), confound control, rough sample-size guidance, and an explicit flag to check with the institution's IRB before collecting any data, since this is framed as research rather than routine teaching.
- **Who owns the OpenRouter accounts** (each student individually vs. a shared organization account) — flagged as a real, unresolved architectural fork with different implications for centralized control vs. individual autonomy, worth deciding explicitly with the professor.

## Known Limitations / Open Items (as of end of session)

- OpenRouter path is now fixed and working, but was only tested with one real account/key during this session.
- No live/proactive hints yet (e.g., auto-nudge on repeated errors) — the live `serial0-output-byte` listener is already wired up in `TerminalEvidence`, so this is a small addition later, not a rework.
- No per-lab override file (`mentor.json`) for labs where auto-extraction proves too weak — deliberately deferred, reserved as a future fallback.
- "Evaluate approach" mode sends a `MODE: evaluate` label but doesn't yet have distinct system-prompt behavior from a plain hint (no structured strengths/missteps/next-practice breakdown like `ai-polylab`'s fuller design).
- No per-student/per-cohort enable/disable mechanism built yet (needed for the research plan's individual randomization approach).
- No usage-intensity telemetry (hint counts, hint levels used) — by design, for privacy, but would need to be added if the research plan's dose-response analysis is wanted later.

## File/Directory Reference

- `/Users/djf3/ai-polylab/polylinux-mentor-widget/` — source of truth (`mentor-widget.js`, `mentor-widget.css`, `README.md`, `test/`, and the handoff zip).
- `/Users/djf3/ai-polylab/polylinux4-reference/` — first local copy of the real `polylinux4` repo, used for early integration testing (includes a `mentor-test/` lab with borrowed `ai-polylab` VM assets).
- `/Users/djf3/ai-polylab/polylinux4-friend-test/` — a second, *pristine* copy downloaded fresh specifically to test the actual handoff package (patch + mentor folder) as your friend would receive it. This is the copy deployed to Vercel.
- Vercel project: `polylinux4-friend-test`, stable URL `https://polylinux4-friend-test.vercel.app`.
