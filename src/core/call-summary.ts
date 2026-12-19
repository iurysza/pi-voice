import type { VoiceMode } from './session.ts';
import { formatDuration } from './view-model.ts';

/** Inline transcript budget (~3k tokens). Older turns stay in the JSONL log. */
export const CALL_SUMMARY_MAX_TRANSCRIPT_CHARS = 12_000;

export type CallEndReason = 'user' | 'idle_timeout' | 'error';

export interface CallTranscriptTurn {
  readonly source: 'user' | 'model';
  readonly text: string;
}

export interface CallSummaryInput {
  readonly turns: readonly CallTranscriptTurn[];
  readonly logPath: string;
  readonly model: string;
  readonly mode: VoiceMode;
  readonly durationSeconds: number;
  readonly reason: CallEndReason;
}

export interface CallSummaryDetails {
  readonly logPath: string;
  readonly model: string;
  readonly mode: VoiceMode;
  readonly durationSeconds: number;
  readonly reason: CallEndReason;
  readonly turnCount: number;
  readonly omittedTurns: number;
  readonly transcript: string;
}

export interface CallSummaryMessage {
  readonly content: string;
  readonly details: CallSummaryDetails;
}

export interface TranscriptTail {
  readonly text: string;
  readonly keptTurns: number;
  readonly omittedTurns: number;
}

const TAG = 'voice_call_transcript';

export function callEndReasonLabel(reason: CallEndReason): string {
  if (reason === 'idle_timeout') return 'idle timeout';

  if (reason === 'error') return 'disconnected';

  return 'user hung up';
}

function cleanTurnText(text: string): string {
  // Collapse whitespace so every turn stays one line, and neutralise any closing tag the speech could contain.
  return text.replace(/\s+/g, ' ').replace(new RegExp(`</?${TAG}`, 'gi'), '').trim();
}

export function formatTranscriptLines(turns: readonly CallTranscriptTurn[]): string[] {
  const lines: string[] = [];

  for (const turn of turns) {
    const text = cleanTurnText(turn.text);

    if (text) lines.push(`${turn.source === 'user' ? '[User]' : '[Voice]'} ${text}`);
  }

  return lines;
}

function truncationNotice(omitted: number, logPath: string): string {
  return `[Transcript truncated: ${omitted} earlier turn${omitted === 1 ? '' : 's'} omitted. Read the full call in ${logPath} (JSONL, "transcript" events).]`;
}

/** Keep the newest lines that fit `maxChars`, prefixed by a notice pointing at `logPath` when anything was dropped. */
export function tailTranscript(lines: readonly string[], logPath: string, maxChars = CALL_SUMMARY_MAX_TRANSCRIPT_CHARS): TranscriptTail {
  const full = lines.join('\n');

  if (full.length <= maxChars) return { text: full, keptTurns: lines.length, omittedTurns: 0 };

  // Reserve room for the worst-case notice (all turns omitted) so the final text never exceeds maxChars.
  const budget = Math.max(0, maxChars - truncationNotice(lines.length, logPath).length - 1);
  const kept: string[] = [];
  let used = 0;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    const cost = line.length + (kept.length > 0 ? 1 : 0);

    if (used + cost > budget) {
      // A single oversized newest turn still contributes its tail, so the latest speech is never lost.
      if (kept.length === 0 && budget > 1) kept.push(`…${line.slice(line.length - (budget - 1))}`);

      break;
    }

    kept.push(line);
    used += cost;
  }

  kept.reverse();
  const omitted = lines.length - kept.length;
  const notice = truncationNotice(omitted, logPath);

  return { text: kept.length > 0 ? `${notice}\n${kept.join('\n')}` : notice, keptTurns: kept.length, omittedTurns: omitted };
}

function attr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Build the Pi custom message for a finished call, or `undefined` when nothing was said (aborted starts). */
export function buildCallSummary(input: CallSummaryInput, maxChars = CALL_SUMMARY_MAX_TRANSCRIPT_CHARS): CallSummaryMessage | undefined {
  const lines = formatTranscriptLines(input.turns);

  if (lines.length === 0) return undefined;

  const tail = tailTranscript(lines, input.logPath, maxChars);
  const duration = formatDuration(input.durationSeconds);

  const content = [
    `<${TAG} model="${attr(input.model)}" mode="${input.mode}" duration="${duration}" turns="${lines.length}" reason="${input.reason}" logPath="${attr(input.logPath)}">`,
    'This is a transcript of a spoken voice call between the User and the separate pi-voice voice agent (a realtime speech model), not you, the main Pi agent.',
    '[User] lines are the user\'s speech; [Voice] lines were spoken by the pi-voice agent, not by you. Work it delegated to you appears separately as pi-voice delegation messages.',
    `The full call log, including tool calls, is at ${input.logPath}. Use this as context for the user's next request; do not reply to it on its own.`,
    '',
    tail.text,
    `</${TAG}>`,
  ].join('\n');

  return {
    content,
    details: {
      logPath: input.logPath,
      model: input.model,
      mode: input.mode,
      durationSeconds: input.durationSeconds,
      reason: input.reason,
      turnCount: lines.length,
      omittedTurns: tail.omittedTurns,
      transcript: tail.text,
    },
  };
}
