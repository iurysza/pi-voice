export const MAX_CAPTION_ROWS = 3;

export const CAPTION_SILENCE_SPLIT_MS = 900;

export const CAPTION_MAX_WORDS_PER_ROW = 13;

export type CaptionSource = 'user' | 'model';

export interface CaptionRow {
  readonly id: number;
  readonly source: CaptionSource;
  readonly text: string;
}

export interface SpeakerCursor {
  readonly rowId: number;
  readonly timestampMs: number;
}

export interface CaptionState {
  readonly nextRowId: number;
  readonly rows: readonly CaptionRow[];
  readonly openStreams: Readonly<Record<string, CaptionSource>>;
  readonly lastUpdatedBySpeaker: Readonly<Partial<Record<CaptionSource, SpeakerCursor>>>;
  readonly interimBySource: Readonly<Partial<Record<CaptionSource, string>>>;
}

export type CaptionEvent =
  | { readonly tag: 'transcript_start'; readonly transcriptId: string; readonly source: CaptionSource }
  | { readonly tag: 'transcript_delta'; readonly transcriptId: string; readonly text: string; readonly interim: boolean }
  | { readonly tag: 'transcript_stop'; readonly transcriptId: string }
  | { readonly tag: 'interrupted' }
  | { readonly tag: 'reset' };

export function initialCaptionState(): CaptionState {
  return {
    nextRowId: 1,
    rows: [],
    openStreams: {},
    lastUpdatedBySpeaker: {},
    interimBySource: {},
  };
}

function wordCount(text: string): number {
  const trimmed = text.trim();

  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function appendFinalText(state: CaptionState, source: CaptionSource, text: string, nowMs: number): CaptionState {
  const cursor = state.lastUpdatedBySpeaker[source];
  const existingIndex = cursor ? state.rows.findIndex(row => row.id === cursor.rowId) : -1;
  const existing = existingIndex >= 0 ? state.rows[existingIndex] : undefined;

  const canMerge = existing !== undefined
    && cursor !== undefined
    && nowMs - cursor.timestampMs < CAPTION_SILENCE_SPLIT_MS
    && wordCount(existing.text) < CAPTION_MAX_WORDS_PER_ROW;

  const nextInterim: Partial<Record<CaptionSource, string>> = { ...state.interimBySource };
  delete nextInterim[source];

  if (canMerge) {
    const updatedRow: CaptionRow = { ...existing, text: `${existing.text}${text}` };
    const nextRows = state.rows.map((row, index) => index === existingIndex ? updatedRow : row);

    return {
      ...state,
      rows: nextRows,
      lastUpdatedBySpeaker: {
        ...state.lastUpdatedBySpeaker,
        [source]: { rowId: updatedRow.id, timestampMs: nowMs },
      },
      interimBySource: nextInterim,
    };
  }

  const trimmed = text.trimStart();

  if (!trimmed) return { ...state, interimBySource: nextInterim };

  const newRow: CaptionRow = { id: state.nextRowId, source, text: trimmed };
  const nextRows = [...state.rows, newRow].slice(-MAX_CAPTION_ROWS);

  return {
    ...state,
    nextRowId: state.nextRowId + 1,
    rows: nextRows,
    lastUpdatedBySpeaker: {
      ...state.lastUpdatedBySpeaker,
      [source]: { rowId: newRow.id, timestampMs: nowMs },
    },
    interimBySource: nextInterim,
  };
}

export function reduceCaptions(state: CaptionState, event: CaptionEvent, nowMs: number): CaptionState {
  switch (event.tag) {
    case 'transcript_start':
      return {
        ...state,
        openStreams: { ...state.openStreams, [event.transcriptId]: event.source },
      };
    case 'transcript_delta': {
      const source = state.openStreams[event.transcriptId];

      if (!source || !event.text) return state;

      if (event.interim) {
        return {
          ...state,
          interimBySource: { ...state.interimBySource, [source]: event.text.trim() },
        };
      }

      return appendFinalText(state, source, event.text, nowMs);
    }

    case 'transcript_stop': {
      const source = state.openStreams[event.transcriptId];

      if (!source) return state;
      const nextStreams: Record<string, CaptionSource> = {};

      for (const [id, entrySource] of Object.entries(state.openStreams)) {
        if (id !== event.transcriptId) nextStreams[id] = entrySource;
      }

      const nextInterim: Partial<Record<CaptionSource, string>> = { ...state.interimBySource };
      delete nextInterim[source];

      return {
        ...state,
        openStreams: nextStreams,
        interimBySource: nextInterim,
      };
    }

    case 'interrupted': {
      const nextStreams: Record<string, CaptionSource> = {};

      for (const [id, entrySource] of Object.entries(state.openStreams)) {
        if (entrySource !== 'model') nextStreams[id] = entrySource;
      }

      const nextInterim: Partial<Record<CaptionSource, string>> = { ...state.interimBySource };
      delete nextInterim.model;

      return {
        ...state,
        openStreams: nextStreams,
        interimBySource: nextInterim,
      };
    }

    case 'reset':
      return initialCaptionState();
  }
}

export interface DisplayCaptionLine {
  readonly source: CaptionSource;
  readonly text: string;
  readonly interim: boolean;
}

export function visibleCaptionLines(state: CaptionState, maxLines = 2): readonly DisplayCaptionLine[] {
  const lines: DisplayCaptionLine[] = state.rows.slice(-maxLines).map(row => ({
    source: row.source,
    text: row.text.trim(),
    interim: false,
  }));

  if (lines.length === 0) {
    const userInterim = state.interimBySource.user;
    const modelInterim = state.interimBySource.model;

    if (userInterim) lines.push({ source: 'user', text: userInterim, interim: true });

    if (modelInterim && lines.length < maxLines) lines.push({ source: 'model', text: modelInterim, interim: true });
  }

  return lines.slice(-maxLines);
}
