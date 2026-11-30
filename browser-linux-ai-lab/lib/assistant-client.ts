import type {
  AssistantRequest,
  AssistantResponse,
  AssistantInteraction,
  AssistantMode,
} from './v86-types';
import { complete, loadSettings, type AiSettings } from './ai-provider';
import {
  SYSTEM_INSTRUCTIONS,
  buildUserMessage,
  parseAssistantResponse,
} from './assistant-prompt';
import { validateAssistantRequest, validateRequestSize } from './validation';

// ---------------------------------------------------------------------------
// In-memory interaction store (max 20 entries)
// ---------------------------------------------------------------------------

const interactions: AssistantInteraction[] = [];
const MAX_INTERACTIONS = 20;

// ---------------------------------------------------------------------------
// Client-side rate limiting (demo guard)
// ---------------------------------------------------------------------------

const RATE_LIMIT_MS = 5_000; // 5 seconds between requests
let lastRequestAt = 0;

/**
 * Returns true when enough time has elapsed since the last request.
 */
export function canMakeRequest(): boolean {
  return Date.now() - lastRequestAt >= RATE_LIMIT_MS;
}

/**
 * Returns the number of milliseconds remaining before the next request is
 * allowed, or 0 if a request can be made immediately.
 */
export function getTimeUntilNextRequest(): number {
  const elapsed = Date.now() - lastRequestAt;
  return Math.max(0, RATE_LIMIT_MS - elapsed);
}

// ---------------------------------------------------------------------------
// Core API call
// ---------------------------------------------------------------------------

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Validates an {@link AssistantRequest}, builds the prompt, and sends it
 * straight from the browser to the student's chosen provider (local Ollama
 * or OpenRouter with the student's own key).  No server route is involved.
 *
 * Never throws.  Does not apply the rate limit or record history — use
 * {@link askAssistant} for that.
 */
export async function requestAssistant(
  request: AssistantRequest,
  settings: AiSettings = loadSettings(),
  fetchImpl?: FetchLike,
): Promise<AssistantResponse> {
  try {
    // Validate + trim first, then cap the size of what will actually be sent.
    const validated = validateAssistantRequest(request);
    validateRequestSize(JSON.stringify(validated)); // throws if too large
    const userMessage = buildUserMessage(validated);

    const result = await complete(SYSTEM_INSTRUCTIONS, userMessage, settings, fetchImpl);
    if (!result.ok) {
      return { message: result.message, confidence: 'low' };
    }
    return parseAssistantResponse(result.text);
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? `Could not send the request: ${err.message}`
        : 'An unexpected error occurred while contacting the assistant.';
    return { message, confidence: 'low' };
  }
}

/**
 * Sends an {@link AssistantRequest} directly to the AI provider chosen in
 * AI settings and returns the structured {@link AssistantResponse}.
 *
 * This function never throws; all errors are surfaced as an
 * `AssistantResponse` whose `message` field describes the problem.
 */
export async function askAssistant(
  request: AssistantRequest,
  settings: AiSettings = loadSettings(),
  fetchImpl?: FetchLike,
): Promise<AssistantResponse> {
  const now = Date.now();

  // Enforce client-side rate limit
  if (!canMakeRequest()) {
    const wait = Math.ceil(getTimeUntilNextRequest() / 1_000);
    return {
      message: `Please wait ${wait} second${wait !== 1 ? 's' : ''} before making another request.`,
      confidence: 'high',
    };
  }

  lastRequestAt = now;

  const response = await requestAssistant(request, settings, fetchImpl);

  // Record the interaction
  const interaction: AssistantInteraction = {
    timestamp: new Date(now).toISOString(),
    mode: request.mode,
    hintLevel: request.hintLevel,
    question: request.question,
    response,
  };

  interactions.push(interaction);

  // Trim to the maximum allowed number of stored interactions
  while (interactions.length > MAX_INTERACTIONS) {
    interactions.shift();
  }

  return response;
}

// ---------------------------------------------------------------------------
// Interaction history accessors
// ---------------------------------------------------------------------------

/**
 * Returns a shallow copy of all recorded assistant interactions (up to 20).
 */
export function getInteractions(): AssistantInteraction[] {
  return [...interactions];
}

/**
 * Clears the in-memory interaction history.
 */
export function clearInteractions(): void {
  interactions.length = 0;
}

/**
 * Returns the hint-type interactions from the last 5 hint requests, ordered
 * oldest-first, in the shape expected by {@link AssistantRequest.hintUsage}.
 */
export function getHintUsageHistory(): Array<{
  level: string;
  timestamp: string;
}> {
  const hintModes: AssistantMode[] = ['hint'];
  return interactions
    .filter((i) => hintModes.includes(i.mode))
    .slice(-5)
    .map((i) => ({ level: i.hintLevel as string, timestamp: i.timestamp }));
}
