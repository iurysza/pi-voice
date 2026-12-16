import { Option, Predicate, Schema } from 'effect';

export const OPEN = '<realtime_delegation>';

export const CLOSE = '</realtime_delegation>';

export const DELEGATION_CUSTOM_TYPE = 'pi-voice.delegation';

export const MAX_FIELD_BYTES = 4 * 1024;

export const TRUNCATION = '…';

export const MAX_SPEAKABLE_TOKENS = 990;

export const VOICE_REPLY_FORMAT_TAG = 'voice_reply_format';

export const VOICE_REPLY_FORMAT = 'End the final message with one voice_result block. Put a tiny description of the actual result in summary, including failures or unfinished work. Put the complete user-facing response in answer. The summary must not imply success when the answer does not. Leave private reasoning out of the answer.';

const DelegationFields = Schema.Struct({
  request: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  source: Schema.Literals(['handoff', 'transcript_tail_flush']),
});

export type DelegationFields = typeof DelegationFields.Type;

export interface VoiceReply {
  readonly summary?: string;
  readonly answer: string;
  readonly returnedToVoice: boolean;
}

export function approxTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

export function escapeXml(input: string): string {
  return input.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function unescapeXml(input: string): string {
  return input.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

function trimHighSurrogate(text: string): string {
  if (text.length === 0) return text;
  const last = text.charCodeAt(text.length - 1);

  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

function trimLowSurrogate(text: string): string {
  if (text.length === 0) return text;
  const first = text.charCodeAt(0);

  return first >= 0xdc00 && first <= 0xdfff ? text.slice(1) : text;
}

function boundField(input: string, retain: 'start' | 'end'): string {
  const escaped = escapeXml(input);

  if (Buffer.byteLength(escaped, 'utf8') <= MAX_FIELD_BYTES) return escaped;
  const budget = MAX_FIELD_BYTES - Buffer.byteLength(TRUNCATION, 'utf8');

  if (retain === 'start') {
    let end = escaped.length;

    while (end > 0 && Buffer.byteLength(escaped.slice(0, end), 'utf8') > budget) end -= 1;

    return `${trimHighSurrogate(escaped.slice(0, end))}${TRUNCATION}`;
  }

  let start = 0;

  while (start < escaped.length && Buffer.byteLength(escaped.slice(start), 'utf8') > budget) start += 1;

  return `${TRUNCATION}${trimLowSurrogate(escaped.slice(start))}`;
}

export function wrapDelegation(input: { readonly request: string; readonly summary?: string; readonly source?: string }): string {
  const request = boundField(input.request, 'start');
  const summary = input.summary?.trim() ? `  <summary>${boundField(input.summary.trim(), 'start')}</summary>\n` : '';
  const sourceLine = input.source === 'transcript_tail_flush' ? '  <source>transcript_tail_flush</source>\n' : '';

  return `${OPEN}\n${sourceLine}${summary}  <request>${request}</request>\n${CLOSE}`;
}

export function delegationContentForModel(content: string, offerFormat: boolean): string {
  const stripped = content.replace(/\s*<voice_reply_format>[\s\S]*?<\/voice_reply_format>/g, '');

  if (!offerFormat) return stripped;

  const format = `  <${VOICE_REPLY_FORMAT_TAG}>${escapeXml(VOICE_REPLY_FORMAT)}</${VOICE_REPLY_FORMAT_TAG}>\n`;

  return stripped.replace(CLOSE, `${format}${CLOSE}`);
}

function xmlField(inner: string, name: string): string | undefined {
  return inner.match(new RegExp(`<${name}\\s*>([\\s\\S]*?)<\\/${name}\\s*>`))?.[1];
}

export function parseDelegation(text: string): Option.Option<DelegationFields> {
  const raw = text.trim();

  if (!raw.startsWith(OPEN) || !raw.endsWith(CLOSE)) return Option.none();
  const inner = raw.slice(OPEN.length, raw.length - CLOSE.length);
  const request = xmlField(inner, 'request') ?? xmlField(inner, 'input');

  if (request === undefined) return Option.none();
  const summary = xmlField(inner, 'summary');
  const source = inner.includes('<source>transcript_tail_flush</source>') ? 'transcript_tail_flush' : 'handoff';

  return Schema.decodeUnknownOption(DelegationFields)(summary === undefined
    ? { request: unescapeXml(request), source }
    : { request: unescapeXml(request), summary: unescapeXml(summary), source });
}

export function isPrivateAgentText(text: string): boolean {
  const value = text.trimStart();

  return value.startsWith('[ANALYSIS]') || value.startsWith('[COMMENTARY]');
}

const VOICE_RESULT_OPEN = /<voice_result\s*>/g;

const VOICE_RESULT_BLOCK = /<voice_result\s*>([\s\S]*?)<\/voice_result\s*>/g;

const PARTIAL_OPEN_TAGS = ['<voice_result>'] as const;

const PARTIAL_CLOSE_TAGS = ['</answer>', '</voice_result>', '<summary>', '</summary>', '<answer>'] as const;

type FenceSpan = { readonly start: number; readonly end: number };

function fencedCodeSpans(text: string): FenceSpan[] {
  const spans: FenceSpan[] = [];
  let index = 0;
  let openStart = -1;
  let fenceChar = '';
  let fenceLen = 0;

  while (index <= text.length) {
    const nl = text.indexOf('\n', index);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(index, lineEnd);
    const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);

    if (match) {
      const marker = match[1]!;

      if (openStart === -1) {
        openStart = index;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
        spans.push({ start: openStart, end: lineEnd });
        openStart = -1;
      }
    }

    if (nl === -1) break;
    index = nl + 1;
  }

  if (openStart !== -1) spans.push({ start: openStart, end: text.length });

  return spans;
}

function insideSpans(offset: number, spans: readonly FenceSpan[]): boolean {
  return spans.some(span => offset >= span.start && offset < span.end);
}

function stripTrailingTagPrefix(text: string, tags: readonly string[]): string {
  const lastLt = text.lastIndexOf('<');

  if (lastLt === -1) return text;
  const tail = text.slice(lastLt);

  if (tail.includes('>') || tail.includes('\n')) return text;

  if (tags.some(tag => tag.startsWith(tail))) return text.slice(0, lastLt);

  return text;
}

function extractOpenAnswer(inner: string, isStreaming: boolean): string {
  const closed = xmlField(inner, 'answer');

  if (closed !== undefined) return closed.trim();
  const openMatch = /<answer\s*>/.exec(inner);

  if (!openMatch) return '';
  let body = inner.slice(openMatch.index + openMatch[0].length);

  if (isStreaming) body = stripTrailingTagPrefix(body, PARTIAL_CLOSE_TAGS);

  return body.replace(/^\r?\n/, '').trimEnd();
}

function voiceResultBlock(text: string): { summary?: string; answer: string } | undefined {
  const spans = fencedCodeSpans(text);
  const blocks = [...text.matchAll(VOICE_RESULT_BLOCK)].filter(match => !insideSpans(match.index, spans));
  const inner = blocks.at(-1)?.[1];

  if (inner === undefined) return undefined;
  const answer = xmlField(inner, 'answer')?.trim();

  if (!answer) return undefined;
  const summary = xmlField(inner, 'summary')?.trim();

  return summary ? { summary, answer } : { answer };
}

function joinReplyParts(parts: readonly string[]): string {
  const nonEmpty: string[] = [];

  for (const part of parts) {
    const trimmed = part.trim();

    if (trimmed) nonEmpty.push(trimmed);
  }

  return nonEmpty.join('\n\n');
}

/**
 * Formats an assistant reply for the Pi chat transcript, hiding `<voice_result>` wrapper tags both
 * while streaming (including partial opening/closing tag fragments and unclosed `<answer>` blocks)
 * and once settled. Code fences containing `<voice_result>` examples are left untouched.
 */
export function displayedStreamingReply(text: string, isStreaming = false): string {
  if (!text.includes('<')) return text;
  const spans = fencedCodeSpans(text);
  const segments: string[] = [];
  let cursor = 0;
  let matchedAny = false;

  for (const match of text.matchAll(VOICE_RESULT_BLOCK)) {
    if (insideSpans(match.index, spans)) continue;
    matchedAny = true;
    const before = text.slice(cursor, match.index);

    if (before.trim()) segments.push(before.trimEnd());
    const inner = match[1] ?? '';
    const answer = xmlField(inner, 'answer')?.trim();
    const fallback = !answer && !isStreaming ? xmlField(inner, 'summary')?.trim() : undefined;

    if (answer) segments.push(answer);
    else if (fallback) segments.push(fallback);
    cursor = match.index + match[0].length;
  }

  const tail = text.slice(cursor);
  let openMatch: RegExpExecArray | undefined;

  for (const candidate of tail.matchAll(VOICE_RESULT_OPEN)) {
    if (!insideSpans(cursor + candidate.index, spans)) {
      openMatch = candidate;
      break;
    }
  }

  if (openMatch) {
    matchedAny = true;
    const before = tail.slice(0, openMatch.index);

    if (before.trim()) segments.push(before.trimEnd());
    const inner = tail.slice(openMatch.index + openMatch[0].length);
    const partialAnswer = extractOpenAnswer(inner, isStreaming);

    if (partialAnswer) segments.push(partialAnswer);

    return joinReplyParts(segments);
  }

  if (matchedAny) {
    const cleanedTail = isStreaming ? stripTrailingTagPrefix(tail, PARTIAL_OPEN_TAGS) : tail;

    if (cleanedTail.trim()) segments.push(cleanedTail.trim());

    return joinReplyParts(segments);
  }

  if (isStreaming && !insideSpans(text.length - 1, spans)) {
    const stripped = stripTrailingTagPrefix(text, PARTIAL_OPEN_TAGS);

    if (stripped !== text) return stripped.trimEnd();
  }

  return text;
}

/** Text shown in the transcript: the answer alone when a voice_result block is present. */
export function displayedReply(text: string): string {
  return displayedStreamingReply(text, false);
}

export function voiceReply(text: string): VoiceReply | undefined {
  const structured = voiceResultBlock(text);
  const answer = structured?.answer ?? text.trim();

  if (!answer || isPrivateAgentText(answer)) return undefined;

  const reply: { summary?: string; answer: string; returnedToVoice: boolean } = {
    answer,
    returnedToVoice: approxTokens(answer) <= MAX_SPEAKABLE_TOKENS,
  };

  if (structured?.summary) reply.summary = structured.summary;

  return reply;
}

export function speakableFinalText(text: string): string | undefined {
  const reply = voiceReply(text);

  return reply?.returnedToVoice ? reply.answer : undefined;
}

export function isVoiceDelegationMessage(value: unknown): boolean {
  const parsed = Schema.decodeUnknownOption(Schema.Struct({
    customType: Schema.optionalKey(Schema.String),
    content: Schema.optionalKey(Schema.Unknown),
    role: Schema.optionalKey(Schema.String),
  }))(value);

  if (Option.isNone(parsed)) return false;

  if (parsed.value.customType === DELEGATION_CUSTOM_TYPE) return true;

  if (Predicate.isString(parsed.value.content) && parsed.value.content.includes(OPEN)) return true;

  return false;
}

export function isVoiceDelegationTurn(event: unknown): boolean {
  const payload = Schema.decodeUnknownOption(Schema.Struct({
    messages: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    message: Schema.optionalKey(Schema.Unknown),
  }))(event);

  if (Option.isNone(payload)) return false;

  if (payload.value.message && isVoiceDelegationMessage(payload.value.message)) return true;

  return (payload.value.messages ?? []).some(isVoiceDelegationMessage);
}
