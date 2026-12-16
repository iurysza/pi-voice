import type { MessageRenderer } from '@earendil-works/pi-coding-agent';
import { sliceByColumn, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { Option, Predicate, Schema } from 'effect';
import { parseDelegation } from './delegation.ts';

export const BACKEND_ENTRY_TYPE = 'pi-voice.backend';

const TITLE = 'pi-voice';

const RAIL = '▎';

const ELLIPSIS = '…';

const HANDOFF_PREVIEW_LINES = 2;

const REPLY_PREVIEW_LINES = 1;

const MIN_PREVIEW_WITH_BADGE = 16;

type ThemeColors = Pick<Parameters<MessageRenderer>[2], 'fg' | 'bg' | 'bold'>;

type AccentRole = 'accent' | 'success' | 'warning';

type CardBadge = {
  readonly text: string;
  readonly role: 'dim' | 'warning' | 'muted';
};

type BodySegment = {
  readonly text: string;
  readonly role: 'text' | 'warning' | 'muted';
  readonly prefix?: { readonly text: string; readonly role: 'muted' | 'warning' };
};

function stripControlChars(input: string, keepNewlines: boolean): string {
  let result = '';

  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);

    if (keepNewlines && code === 0x0a) {
      result += '\n';
      continue;
    }

    if (code <= 0x1f || code === 0x7f) continue;
    result += input[index];
  }

  return result;
}

/** Strip ANSI/OSC sequences and collapse all whitespace/newlines into single spaces. */
export function sanitizeInline(input: string): string {
  const withoutAnsi = stripTerminalSequences(input).replace(/\r\n?|\n|\t/g, ' ');

  return stripControlChars(withoutAnsi, false).replace(/\s+/g, ' ').trim();
}

/** Strip ANSI/OSC sequences and normalize line endings while preserving paragraph breaks. */
export function sanitizeMultiline(input: string): string {
  const withoutAnsi = stripTerminalSequences(input).replace(/\r\n?/g, '\n').replace(/\t/g, '   ');

  return stripControlChars(withoutAnsi, true);
}

/**
 * Truncate sanitized plain text without calling `truncateToWidth`, which emits `\x1b[0m`
 * and would wipe out the card's background color for the ellipsis and trailing padding.
 */
function clipPlain(plain: string, maxWidth: number, ellipsis = ELLIPSIS): string {
  if (maxWidth <= 0 || !plain) return '';

  if (visibleWidth(plain) <= maxWidth) return plain;
  const ellipsisWidth = visibleWidth(ellipsis);

  if (ellipsisWidth >= maxWidth) return sliceByColumn(ellipsis, 0, maxWidth, true);
  const head = sliceByColumn(plain, 0, maxWidth - ellipsisWidth, true).trimEnd();

  return `${head}${ellipsis}`;
}

function splitPreviewLines(plain: string, firstWidth: number, nextWidth: number, maxLines: number): string[] {
  if (!plain || firstWidth <= 0) return [''];

  if (maxLines <= 1 || visibleWidth(plain) <= firstWidth) return [clipPlain(plain, firstWidth)];

  const firstSlice = sliceByColumn(plain, 0, firstWidth, true);
  const rest = plain.slice(firstSlice.length);
  let line1 = firstSlice;
  let remaining = rest;

  if (rest && !rest.startsWith(' ')) {
    const breakAt = firstSlice.lastIndexOf(' ');

    if (breakAt > 0) {
      line1 = firstSlice.slice(0, breakAt).trimEnd();
      remaining = plain.slice(breakAt).trimStart();
    }
  } else {
    line1 = firstSlice.trimEnd();
    remaining = rest.trimStart();
  }

  if (!remaining) return [line1];

  return [line1, clipPlain(remaining, nextWidth)];
}

function paintCardLine(content: string, width: number, background: (text: string) => string): string {
  const safe = visibleWidth(content) > width ? `${sliceByColumn(content, 0, width, true)}\x1b[22;39m` : content;
  const padding = ' '.repeat(Math.max(0, width - visibleWidth(safe)));

  return background(`${safe}${padding}`);
}

function paintHeader(
  theme: ThemeColors,
  accentRole: AccentRole,
  glyph: string,
  preview: string,
  width: number,
  maxLines: number,
  badge: CardBadge | undefined,
  background: (text: string) => string,
): string[] {
  const rail = theme.fg(accentRole, RAIL);
  const icon = theme.fg(accentRole, glyph);
  const title = theme.fg('toolTitle', theme.bold(TITLE));

  // Ultra-narrow fallback: keep the line strictly within width without breaking layout.
  if (width < 16) {
    const compact = sanitizeInline(`${glyph} ${TITLE}${preview ? ` ${preview}` : ''}`);

    return [paintCardLine(theme.fg('text', clipPlain(compact, width)), width, background)];
  }

  const rightPad = 1;
  const prefix = `${rail} ${icon} ${title}  `;
  const prefixWidth = visibleWidth(prefix);
  const badgeClean = badge ? sanitizeInline(badge.text) : '';
  const badgeRendered = badge && badgeClean ? theme.fg(badge.role, badgeClean) : '';
  const badgeWidth = badgeClean ? visibleWidth(badgeClean) : 0;
  const usable = Math.max(1, width - rightPad);

  const showBadge = Boolean(
    badgeRendered
    && usable - prefixWidth - badgeWidth - 2 >= MIN_PREVIEW_WITH_BADGE,
  );

  const firstBudget = Math.max(1, usable - prefixWidth - (showBadge ? badgeWidth + 2 : 0));
  const contPrefix = `${rail}   `;
  const contBudget = Math.max(1, usable - visibleWidth(contPrefix));
  const previewLines = splitPreviewLines(preview, firstBudget, contBudget, maxLines);

  const firstText = previewLines[0] ?? '';
  const firstStyled = firstText ? theme.fg('text', firstText) : '';
  let line1 = `${prefix}${firstStyled}`;

  if (showBadge) {
    const gap = Math.max(2, usable - visibleWidth(line1) - badgeWidth);
    line1 = `${line1}${' '.repeat(gap)}${badgeRendered}`;
  }

  const rows = [paintCardLine(line1, width, background)];

  for (const extra of previewLines.slice(1)) {
    rows.push(paintCardLine(`${contPrefix}${theme.fg('text', extra)}`, width, background));
  }

  return rows;
}

function wrapBodyLine(plain: string, budget: number): string[] {
  if (!plain) return [''];

  return wrapTextWithAnsi(plain, budget).map(line => (
    visibleWidth(line) > budget ? sliceByColumn(line, 0, budget, true) : line
  ));
}

function paintBody(
  theme: ThemeColors,
  accentRole: AccentRole,
  segments: readonly BodySegment[],
  width: number,
  background: (text: string) => string,
): string[] {
  const rail = theme.fg(accentRole, RAIL);
  const useRail = width >= 16;
  const left = useRail ? `${rail} ` : '';
  const rightPad = useRail ? 1 : 0;
  const bodyBudget = Math.max(1, width - visibleWidth(left) - rightPad);
  const lines: string[] = [];

  if (segments.some(segment => segment.text.trim().length > 0)) {
    lines.push(paintCardLine(useRail ? rail : '', width, background));
  }

  segments.forEach((segment, segmentIndex) => {
    const normalized = sanitizeMultiline(segment.text);

    if (!normalized.trim()) return;

    if (segmentIndex > 0) lines.push(paintCardLine(useRail ? rail : '', width, background));

    const inputLines = normalized.split('\n');

    inputLines.forEach((rawLine, lineIndex) => {
      if (lineIndex === 0 && segment.prefix) {
        const prefixText = sanitizeInline(segment.prefix.text);
        const combined = rawLine ? `${prefixText} ${rawLine}` : prefixText;
        const wrapped = wrapBodyLine(combined, bodyBudget);

        wrapped.forEach((wrappedLine, wrappedIndex) => {
          if (wrappedIndex === 0 && wrappedLine.startsWith(prefixText)) {
            const rest = wrappedLine.slice(prefixText.length);
            const styled = `${theme.fg(segment.prefix!.role, prefixText)}${rest ? theme.fg(segment.role, rest) : ''}`;
            lines.push(paintCardLine(`${left}${styled}`, width, background));

            return;
          }

          lines.push(paintCardLine(`${left}${wrappedLine ? theme.fg(segment.role, wrappedLine) : ''}`, width, background));
        });

        return;
      }

      for (const wrappedLine of wrapBodyLine(rawLine, bodyBudget)) {
        lines.push(paintCardLine(`${left}${wrappedLine ? theme.fg(segment.role, wrappedLine) : ''}`, width, background));
      }
    });
  });

  return lines;
}

function renderCard(options: {
  readonly theme: ThemeColors;
  readonly accentRole: AccentRole;
  readonly glyph: string;
  readonly preview: string;
  readonly badge?: CardBadge;
  readonly body: readonly BodySegment[];
  readonly expanded: boolean;
  readonly maxLines: number;
}) {
  const background = (text: string) => options.theme.bg('toolSuccessBg', text);

  return {
    render(width: number): string[] {
      if (width <= 0) return [];

      const header = paintHeader(
        options.theme,
        options.accentRole,
        options.glyph,
        options.preview,
        width,
        options.maxLines,
        options.badge,
        background,
      );

      if (!options.expanded) return header;

      return [...header, ...paintBody(options.theme, options.accentRole, options.body, width, background)];
    },
    invalidate() {},
  };
}

const DelegationDetails = Schema.Struct({
  provider: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
});

export function renderDelegation(
  message: Parameters<MessageRenderer>[0],
  { expanded }: Parameters<MessageRenderer>[1],
  theme: ThemeColors,
) {
  const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content, null, 2);
  const parsed = parseDelegation(content);
  const request = Option.isSome(parsed) ? parsed.value.request : content;
  const summary = Option.isSome(parsed) ? parsed.value.summary?.trim() : undefined;
  const source = Option.isSome(parsed) ? parsed.value.source : undefined;
  const details = Schema.decodeUnknownOption(DelegationDetails)(message.details);

  const badgeLabel = Option.isSome(details)
    ? details.value.model?.trim() || details.value.provider?.trim() || (source === 'transcript_tail_flush' ? 'tail flush' : '')
    : (source === 'transcript_tail_flush' ? 'tail flush' : '');

  const preview = sanitizeInline(summary || request);

  return renderCard(badgeLabel
    ? {
        theme,
        accentRole: 'accent',
        glyph: '\u{F1D8}',
        preview,
        badge: { text: badgeLabel, role: 'dim' },
        body: [{ text: request, role: 'text' }],
        expanded,
        maxLines: HANDOFF_PREVIEW_LINES,
      }
    : {
        theme,
        accentRole: 'accent',
        glyph: '\u{F1D8}',
        preview,
        body: [{ text: request, role: 'text' }],
        expanded,
        maxLines: HANDOFF_PREVIEW_LINES,
      });
}

const BackendEntry = Schema.Struct({
  data: Schema.optionalKey(Schema.Unknown),
});

const BackendData = Schema.Struct({
  text: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  answer: Schema.optionalKey(Schema.String),
  returnedToVoice: Schema.optionalKey(Schema.Boolean),
  provider: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
});

export function renderBackend(
  entry: unknown,
  { expanded }: { expanded: boolean; outputPad?: number },
  theme: ThemeColors,
) {
  const parsed = Schema.decodeUnknownOption(BackendEntry)(entry);
  const data = Option.isSome(parsed) ? Schema.decodeUnknownOption(BackendData)(parsed.value.data) : Option.none();
  const legacy = Predicate.isObject(entry) && Predicate.hasProperty(entry, 'data') && Predicate.isString(entry.data) ? entry.data : undefined;
  const answer = Option.isSome(data) ? data.value.answer ?? data.value.text ?? legacy ?? JSON.stringify(entry) : legacy ?? JSON.stringify(entry);
  const summary = Option.isSome(data) ? data.value.summary?.trim() : undefined;
  const returned = Option.isSome(data) ? data.value.returnedToVoice ?? data.value.text !== undefined : true;
  const preview = sanitizeInline(summary || answer);

  const badge: CardBadge = returned
    ? { text: 'reply', role: 'dim' }
    : { text: 'withheld', role: 'warning' };

  const body: BodySegment[] = returned
    ? [{ text: answer, role: 'text', prefix: { text: '[BACKEND]', role: 'muted' } }]
    : [
        { text: 'Not returned to Voice. The answer exceeds the speakable limit.', role: 'warning' },
        { text: answer, role: 'text' },
      ];

  return renderCard({
    theme,
    accentRole: returned ? 'success' : 'warning',
    glyph: '\u{F112}',
    preview,
    badge,
    body,
    expanded,
    maxLines: REPLY_PREVIEW_LINES,
  });
}
