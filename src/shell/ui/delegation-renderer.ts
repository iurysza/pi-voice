import { homedir } from 'node:os';
import type { MessageRenderer } from '@earendil-works/pi-coding-agent';
import { sliceByColumn, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { Option, Schema } from 'effect';
import { formatDuration } from '../../core/view-model.ts';

const TITLE = 'pi-voice';

const RAIL = '▎';

const ELLIPSIS = '…';

const HANDOFF_PREVIEW_LINES = 2;

const MIN_PREVIEW_WITH_BADGE = 16;

type ThemeColors = Pick<Parameters<MessageRenderer>[2], 'fg' | 'bg' | 'bold'>;

type AccentRole = 'accent' | 'warning';

type CardBadge = {
  readonly text: string;
  readonly role: 'dim' | 'warning' | 'muted';
};

type BodySegment = {
  readonly text: string;
  readonly role: 'text' | 'warning' | 'muted';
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

/** Strip ANSI/OSC sequences and collapse whitespace/newlines into single spaces. */
export function sanitizeInline(input: string): string {
  const withoutAnsi = stripTerminalSequences(input).replace(/\r\n?|\n|\t/g, ' ');

  return stripControlChars(withoutAnsi, false).replace(/\s+/g, ' ').trim();
}

export function sanitizeMultiline(input: string): string {
  const withoutAnsi = stripTerminalSequences(input).replace(/\r\n?/g, '\n').replace(/\t/g, '   ');

  return stripControlChars(withoutAnsi, true);
}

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

    for (const rawLine of normalized.split('\n')) {
      for (const wrappedLine of wrapBodyLine(rawLine, bodyBudget)) {
        lines.push(paintCardLine(`${left}${wrappedLine ? theme.fg(segment.role, wrappedLine) : ''}`, width, background));
      }
    }
  });

  return lines;
}

const DelegationDetails = Schema.Struct({
  taskId: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  steered: Schema.optionalKey(Schema.Boolean),
  mode: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
});

function cleanLegacyDelegationContent(raw: string): string {
  return raw.replace(/<\/?realtime_delegation(?:\s+[^>]*)?>/gi, '').trim();
}

export function renderDelegation(
  message: Parameters<MessageRenderer>[0],
  { expanded }: Parameters<MessageRenderer>[1],
  theme: ThemeColors,
) {
  const rawContent = typeof message.content === 'string' ? message.content : JSON.stringify(message.content, null, 2);
  const request = cleanLegacyDelegationContent(rawContent);
  const details = Schema.decodeUnknownOption(DelegationDetails)(message.details);
  const steered = Option.isSome(details) && details.value.steered === true;
  const summary = Option.isSome(details) ? details.value.summary?.trim() : undefined;
  const taskId = Option.isSome(details) ? details.value.taskId?.trim() : undefined;
  const model = Option.isSome(details) ? details.value.model?.trim() : undefined;

  const badgeParts = [taskId, steered ? 'steer' : model].filter((part): part is string => Boolean(part));
  const badgeText = badgeParts.join(' · ');
  const preview = sanitizeInline(summary || request);
  const accentRole: AccentRole = steered ? 'warning' : 'accent';
  const background = (text: string) => theme.bg('toolSuccessBg', text);

  return {
    render(width: number): string[] {
      if (width <= 0) return [];

      const header = paintHeader(
        theme,
        accentRole,
        '\u{F1D8}',
        preview,
        width,
        HANDOFF_PREVIEW_LINES,
        badgeText ? { text: badgeText, role: steered ? 'warning' : 'dim' } : undefined,
        background,
      );

      if (!expanded) return header;

      return [...header, ...paintBody(theme, accentRole, [{ text: request, role: 'text' }], width, background)];
    },
    invalidate() {},
  };
}

const CallSummaryDetails = Schema.Struct({
  logPath: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  durationSeconds: Schema.optionalKey(Schema.Number),
  turnCount: Schema.optionalKey(Schema.Number),
  transcript: Schema.optionalKey(Schema.String),
});

/** Replace the home directory prefix with `~` for display. */
export function shortenHomePath(path: string, home = homedir()): string {
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;

  return path;
}

function transcriptFromContent(content: string): string {
  const lines = content.split('\n').filter(line => /^\[(User|Voice|Transcript truncated)/.test(line));

  return lines.join('\n');
}

export function renderCallSummary(
  message: Parameters<MessageRenderer>[0],
  { expanded }: Parameters<MessageRenderer>[1],
  theme: ThemeColors,
) {
  const rawContent = typeof message.content === 'string' ? message.content : JSON.stringify(message.content, null, 2);
  const details = Schema.decodeUnknownOption(CallSummaryDetails)(message.details);
  const value = Option.isSome(details) ? details.value : {};
  const logPath = value.logPath?.trim() ?? '';
  const model = value.model?.trim() ?? '';
  const transcript = value.transcript ?? transcriptFromContent(rawContent);
  const turnCount = value.turnCount ?? transcript.split('\n').filter(line => /^\[(User|Voice)\]/.test(line)).length;

  const previewParts = [
    'Call ended',
    value.durationSeconds !== undefined ? formatDuration(value.durationSeconds) : undefined,
    `${turnCount} turn${turnCount === 1 ? '' : 's'}`,
    logPath ? shortenHomePath(logPath) : undefined,
  ].filter((part): part is string => Boolean(part));

  const preview = sanitizeInline(previewParts.join(' · '));
  const background = (text: string) => theme.bg('toolSuccessBg', text);

  return {
    render(width: number): string[] {
      if (width <= 0) return [];

      const header = paintHeader(
        theme,
        'accent',
        '\u{F036C}',
        preview,
        width,
        1,
        model ? { text: model, role: 'dim' } : undefined,
        background,
      );

      if (!expanded) return header;

      const segments: BodySegment[] = [];

      if (logPath) segments.push({ text: `Log: ${logPath}`, role: 'muted' });
      segments.push({ text: transcript, role: 'text' });

      return [...header, ...paintBody(theme, 'accent', segments, width, background)];
    },
    invalidate() {},
  };
}
