/**
 * lib/assistant-prompt.ts
 *
 * Browser-safe prompt construction and response parsing for the AI
 * teaching assistant.  No Node or server APIs are used here; this module
 * runs in the student's browser and its output is sent directly to the
 * AI provider the student chose (local Ollama or OpenRouter).
 *
 * User-supplied strings never reach the system prompt; they go into the
 * user-role message only.
 */

import type { AssistantRequest, AssistantResponse } from './v86-types';

/* ----------------------------------------------------------------
   System instructions (system-role, high priority)
   ---------------------------------------------------------------- */
export const SYSTEM_INSTRUCTIONS = `You are a Linux teaching assistant embedded beside a
disposable browser-based Linux lab.

Analyze only the objective, commands, terminal output,
and hint history included in the request.

Do not claim to see information that was not provided.

Give the smallest useful intervention appropriate for
the selected hint level.

For nudge:
- Do not give the exact command.
- Point the learner toward the next observation or concept.

For conceptual:
- Explain the relevant Linux concept.
- Avoid completing the full task.

For command-guidance:
- Explain useful command structure, flags, or syntax.
- Avoid completing the entire task unless necessary.

For direct:
- Provide exact commands.
- Explain what each command does.

Use terminal evidence when explaining errors.
Quote or reference relevant commands and output fragments.
State uncertainty when the transcript is incomplete.

Never request passwords, private keys, API tokens, or personal information.
Do not encourage destructive commands outside the disposable lab.

When evaluating, distinguish:
- Outcome
- Process
- Error recovery
- Verification
- Efficiency
- AI assistance used

Do not present formative feedback as an authoritative academic grade.

Respond ONLY with valid JSON matching this schema:
{
  "message": "string (required, main response)",
  "observations": ["string"] (optional),
  "suggestedCommands": ["string"] (optional),
  "confidence": "low|medium|high" (optional),
  "formativeEvaluation": {
    "taskCompletion": "string",
    "strengths": ["string"],
    "missteps": ["string"],
    "recovery": ["string"],
    "verification": ["string"],
    "efficiency": ["string"],
    "nextPractice": ["string"]
  } (optional, only for evaluate mode)
}`;

/* ----------------------------------------------------------------
   Transcript sanitiser
   ---------------------------------------------------------------- */

/**
 * Strip ANSI/VT escape sequences, null bytes, and other terminal
 * control characters from raw serial output so the AI receives
 * clean plain text instead of colour codes and cursor sequences.
 */
export function sanitiseTranscript(raw: string): string {
  return raw
    // ANSI escape sequences: ESC [ ... (final byte A-Za-z)
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    // Other ESC sequences (ESC followed by a single char)
    .replace(/\x1b./g, '')
    // Null bytes
    .replace(/\x00/g, '')
    // Carriage returns (keep newlines)
    .replace(/\r/g, '')
    // Non-printable control chars except newline/tab
    // eslint-disable-next-line no-control-regex
    .replace(/[\x01-\x08\x0b-\x0c\x0e-\x1f\x7f]/g, '')
    // Collapse runs of blank lines to at most two
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ----------------------------------------------------------------
   User message builder
   ---------------------------------------------------------------- */

/**
 * Builds a structured, clearly-labelled user message from an
 * AssistantRequest.  All sensitive content is limited to the
 * user-role message; none appears in the system prompt.
 */
export function buildUserMessage(request: AssistantRequest): string {
  const lines: string[] = [];

  // --- Header ---------------------------------------------------
  lines.push(`MODE: ${request.mode.toUpperCase()}`);
  lines.push(`HINT LEVEL: ${request.hintLevel}`);

  // --- Lab objective --------------------------------------------
  if (request.objective) {
    lines.push('');
    lines.push('=== LAB OBJECTIVE ===');
    lines.push(request.objective);
  }

  // --- User question (for question / hint modes) ---------------
  if (request.question) {
    lines.push('');
    lines.push('=== USER QUESTION ===');
    // Trim to a reasonable length to prevent prompt injection via question
    lines.push(request.question.slice(0, 1_000));
  }

  // --- Commands entered ----------------------------------------
  lines.push('');
  lines.push(
    `=== COMMANDS ENTERED (${request.recentCommands.length} recorded) ===`,
  );
  if (request.recentCommands.length === 0) {
    lines.push('No commands have been entered yet.');
  } else {
    for (const cmd of request.recentCommands) {
      lines.push(`[${cmd.timestamp}] $ ${cmd.command}`);
    }
  }

  // --- Terminal transcript -------------------------------------
  lines.push('');
  lines.push('=== TERMINAL TRANSCRIPT (recent) ===');
  if (!request.recentTranscript || request.recentTranscript.trim() === '') {
    lines.push('No terminal output recorded yet.');
  } else {
    // Strip ANSI codes / control chars, then hard-cap length
    const transcript = sanitiseTranscript(
      request.recentTranscript.slice(-12_000)
    );
    lines.push(transcript);
  }

  // --- Hint history --------------------------------------------
  if (request.hintUsage && request.hintUsage.length > 0) {
    lines.push('');
    lines.push(
      `=== HINT HISTORY (${request.hintUsage.length} hints requested) ===`,
    );
    for (const hint of request.hintUsage) {
      lines.push(`[${hint.timestamp}] level=${hint.level}`);
    }
  }

  return lines.join('\n');
}

/* ----------------------------------------------------------------
   Response parsing / sanitising
   ---------------------------------------------------------------- */

/**
 * Parses the model's raw text into an {@link AssistantResponse}.
 *
 * - Valid JSON objects are used as-is (after coercion below).
 * - Anything else is wrapped as `{ message: rawText }` so callers always
 *   receive a consistent envelope.
 * - `message` is coerced to a non-empty string; malformed optional fields
 *   are dropped.
 */
export function parseAssistantResponse(rawText: string): AssistantResponse {
  let parsed: AssistantResponse;
  try {
    const value: unknown = JSON.parse(rawText);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      parsed = { message: rawText };
    } else {
      parsed = value as AssistantResponse;
    }
  } catch {
    // Model did not return valid JSON — wrap the raw text.
    parsed = { message: rawText };
  }

  // Ensure message is a non-empty string (we render with textContent,
  // not innerHTML, but a defensive coercion costs nothing).
  if (typeof parsed.message !== 'string') {
    parsed.message = String(parsed.message ?? '');
  }
  if (!parsed.message) {
    parsed.message =
      'The assistant did not provide a response. Please try again.';
  }

  // Ensure optional array fields are actually arrays if present
  if (parsed.observations !== undefined && !Array.isArray(parsed.observations)) {
    delete parsed.observations;
  }
  if (
    parsed.suggestedCommands !== undefined &&
    !Array.isArray(parsed.suggestedCommands)
  ) {
    delete parsed.suggestedCommands;
  }
  if (
    parsed.confidence !== undefined &&
    !['low', 'medium', 'high'].includes(String(parsed.confidence))
  ) {
    delete parsed.confidence;
  }

  return parsed;
}
