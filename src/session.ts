import { Option, Schema } from 'effect';
import {
  applyTranscriptDelta,
  beginStart,
  beginStop,
  completeDelegation,
  completeTranscript,
  effectiveHalfDuplex,
  fail,
  fingerprint,
  LEVEL_SAMPLE_MS,
  markBackendStarted,
  markTransportReady,
  micOpen,
  noteHeard,
  noteTypedInput,
  noteUsage,
  noteUserSpeech,
  noteVoiceInput,
  pcmDurationMs,
  peakOf,
  queueSpeech,
  requestRetry,
  reset,
  sampleLevels,
  setAssistantSpeaking,
  setReconnecting,
  takeQueuedSpeech,
  toggleMute,
  type EchoGuard,
  type VoiceState,
} from './domain.ts';
import { speakableFinalText, wrapDelegation } from './delegation.ts';
import { SAMPLE_RATE, type Media } from './media.ts';
import { DELEGATE_TOOL_NAME, type VoiceSession, type VoiceSessionEvent } from './voice-session.ts';

export const STARTUP_TIMEOUT_MS = 10_000;

/** Injectable timer and clock so tests drive the 100 ms level sampler without real time. */
export type LevelClock = {
  readonly now: () => number;
  readonly setInterval: (callback: () => void, ms: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
};

const systemClock: LevelClock = {
  now: () => Date.now(),
  setInterval: (callback, ms) => {
    const handle = setInterval(callback, ms);
    // The sampler must never keep the process alive.
    handle.unref?.();

    return handle;
  },
  clearInterval: handle => { clearInterval(handle as ReturnType<typeof setInterval>); },
};

export interface Host {
  sendDelegation(text: string): void;
  setStatus(state: VoiceState): void;
  notify(message: string, level: 'info' | 'warning' | 'error'): void;
  endSession(): void;
  retryOnce(): void;
}

const DelegateArgs = Schema.Struct({
  summary: Schema.optionalKey(Schema.String),
  request: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.String),
  task: Schema.optionalKey(Schema.String),
});

export class VoiceLoop {
  private current: VoiceState;
  private unsubEvent: (() => void) | undefined;
  private unsubCapture: (() => void) | undefined;
  private unsubMediaError: (() => void) | undefined;
  private readonly pendingCallIds: string[] = [];
  private readonly seenHandoffs = new Set<string>();
  private negotiateTimer: ReturnType<typeof setTimeout> | undefined;
  private playbackUntil = 0;
  private playbackTimer: ReturnType<typeof setTimeout> | undefined;
  private sampler: unknown;
  private detached = false;
  private micPeak = 0;
  private speakerPeak = 0;

  constructor(
    private readonly media: Media,
    private readonly session: VoiceSession,
    private readonly host: Host,
    initial: VoiceState,
    private readonly interruptResponse = true,
    private readonly echo: EchoGuard = { mode: 'off', tailMs: 0 },
    private readonly hostSupportsAec = false,
    private readonly clock: LevelClock = systemClock,
  ) {
    this.current = initial;
  }

  get state(): VoiceState { return this.current; }

  attach(): void {
    this.detached = false;
    this.unsubEvent = this.session.onEvent(event => this.dispatch(event));
    this.unsubCapture = this.media.onCapture(frame => this.capture(frame));
    this.unsubMediaError = this.media.onError(message => this.dispatch({ type: 'error', message, fatal: true }));
  }

  detach(): void {
    this.detached = true;
    this.clearNegotiateTimer();
    this.stopSampler();

    if (this.playbackTimer !== undefined) clearTimeout(this.playbackTimer);
    this.playbackTimer = undefined;
    this.unsubEvent?.();
    this.unsubCapture?.();
    this.unsubMediaError?.();
    this.unsubEvent = undefined;
    this.unsubCapture = undefined;
    this.unsubMediaError = undefined;
  }

  begin(input?: { readonly agentTurnRunning?: boolean; readonly startupRetry?: VoiceState['startupRetry'] }): boolean {
    this.replace(beginStart(this.current, input));

    return this.current.phase === 'starting';
  }

  armStartup(timeoutMs = STARTUP_TIMEOUT_MS): void {
    if (this.current.phase === 'starting') this.armNegotiateTimeout(timeoutMs);
  }

  markBackend(): void { this.replace(markBackendStarted(this.current)); }

  requestStop(): void {
    // Full-duplex sessions must not turn casual closing remarks into surprise Pi coding tasks.
    if (!this.session.capabilities.fullDuplex) this.flushTail();
    this.replace(beginStop(this.current));
  }

  abandon(): void { this.replace(beginStop(this.current)); }

  finishStop(): void { this.replace(reset(this.current)); }

  mute(): void {
    this.replace(toggleMute(this.current));
  }

  typed(text: string): void {
    if (this.current.phase !== 'active') return;

    this.replace(noteTypedInput(this.current, text));

    // Only clear buffered playback on turn-based sessions; never hard-cut Duplex 1 or mute future voice dialogue.
    if (!this.session.capabilities.fullDuplex) {
      this.media.clearPlayback();
      this.stopPlaybackTracking();
    }
  }

  settled(text: string): void {
    if (this.current.phase !== 'active' || (!this.current.awaitingDelegation && this.pendingCallIds.length === 0)) return;
    const speakable = speakableFinalText(text);

    if (speakable) {
      this.replace(queueSpeech(this.current, speakable));
      this.flushSpeech();

      return;
    }

    this.finishHandoff(undefined);
  }

  dispatch(event: VoiceSessionEvent): void {
    try { this.dispatchEvent(event); }
    catch (error) {
      const message = error instanceof Error ? error.message : 'Voice event handling failed';
      this.host.notify(message, 'error');
    }
  }

  private dispatchEvent(event: VoiceSessionEvent): void {
    switch (event.type) {
      case 'ready':
        this.clearNegotiateTimer();
        this.replace(markTransportReady(this.current));

        return;
      case 'reconnecting':
        this.replace(setReconnecting(this.current, true));

        return;
      case 'status':
        this.replace(noteUsage(this.current, event));

        return;
      case 'speechStarted':
        this.replace(noteUserSpeech(this.current, true));

        if (this.session.capabilities.serverInterrupts && this.interruptResponse) {
          if (this.current.assistantSpeaking) this.replace(noteHeard(this.current, this.clock.now()));
          this.media.clearPlayback();
          this.stopPlaybackTracking();
        }

        return;
      case 'speechStopped':
        this.replace(noteUserSpeech(this.current, false));

        return;
      case 'interrupted':
        if (this.current.assistantSpeaking) this.replace(noteHeard(this.current, this.clock.now()));
        this.media.clearPlayback();
        this.stopPlaybackTracking();

        return;
      case 'transcript':
        if (event.final) {
          const updated = completeTranscript(this.current, event.source, event.text);
          this.replace(event.source === 'user' ? noteUserSpeech(updated, false) : updated);
        } else if (event.delta) {
          this.replace(applyTranscriptDelta(this.current, event.source, event.delta));
        }

        return;
      case 'audioDone':
        this.media.finishPlayback();

        return;
      case 'audio':
        this.play(event.pcm24k);

        return;
      case 'toolCall':
        this.handleToolCall(event.callId, event.name, event.args);

        return;
      case 'error':
        if (!event.fatal) {
          this.host.notify(event.message, 'warning');

          return;
        }

        this.clearNegotiateTimer();
        this.replace(fail(this.current, event.message));
        this.host.notify(event.message, 'error');
        this.host.endSession();

        return;
      case 'closed':
        this.clearNegotiateTimer();

        if (this.current.phase === 'inactive' || this.current.phase === 'stopping') {
          if (this.current.phase === 'stopping') this.replace(reset(this.current));

          return;
        }

        if (event.reason) this.host.notify(event.reason, 'warning');
        this.replace(reset(this.current));
        this.host.endSession();

        return;
    }
  }

  private handleToolCall(callId: string, name: string, args: Readonly<Record<string, unknown>>): void {
    if (name !== DELEGATE_TOOL_NAME) return;
    const parsed = Schema.decodeUnknownOption(DelegateArgs)(args);

    if (Option.isNone(parsed)) return;
    const request = (parsed.value.request ?? parsed.value.input ?? parsed.value.task ?? '').trim();

    if (!request) return;
    const summary = parsed.value.summary?.trim();
    this.handoff(callId, request, summary);
  }

  private capture(frame: Uint8Array): void {
    if (!micOpen(this.current, effectiveHalfDuplex(this.echo, this.hostSupportsAec))) return;
    this.micPeak = Math.max(this.micPeak, peakOf(frame));
    this.session.sendAudio(frame);
  }

  private play(pcm24k: Uint8Array): void {
    // Conversational voice replies MUST play even after the user typed a turn in Pi.
    if (this.current.phase !== 'active' || this.current.speakerSuppressed || pcm24k.byteLength === 0) return;
    this.media.writePlayback(pcm24k);
    this.speakerPeak = Math.max(this.speakerPeak, peakOf(pcm24k));
    this.trackPlayback(pcm24k.byteLength);
  }

  private trackPlayback(bytes: number): void {
    const now = Date.now();
    this.playbackUntil = Math.max(now, this.playbackUntil) + pcmDurationMs(bytes, SAMPLE_RATE);
    this.replace(setAssistantSpeaking(this.current, true));

    if (this.playbackTimer !== undefined) clearTimeout(this.playbackTimer);
    this.playbackTimer = setTimeout(() => {
      this.playbackTimer = undefined;
      this.playbackUntil = 0;
      this.replace(setAssistantSpeaking(this.current, false));
    }, this.playbackUntil + this.echo.tailMs - now);
  }

  private stopPlaybackTracking(): void {
    if (this.playbackTimer !== undefined) clearTimeout(this.playbackTimer);
    this.playbackTimer = undefined;
    this.playbackUntil = 0;
    this.replace(setAssistantSpeaking(this.current, false));
  }

  private handoff(callId: string, request: string, summary?: string): void {
    if (callId) {
      if (this.seenHandoffs.has(callId)) return;
      this.seenHandoffs.add(callId);
    }

    const heard = this.current.transcriptRole === 'user' ? this.current.transcript.trim() : '';
    const voiced = noteVoiceInput(this.current, heard || request);
    this.replace(voiced.state);

    if (!voiced.maySpeak) {
      if (callId) {
        this.session.sendToolResult(callId, DELEGATE_TOOL_NAME, { status: 'ok', silent: true, message: 'Duplicate request ignored.' });
      }

      return;
    }

    this.pendingCallIds.push(callId);
    this.host.sendDelegation(wrapDelegation(summary ? { request, summary } : { request }));
  }

  private flushSpeech(): void {
    const taken = takeQueuedSpeech(this.current);
    this.replace(taken.state);
    this.finishHandoff(taken.speech?.text);
  }

  private finishHandoff(output: string | undefined): void {
    const callId = this.pendingCallIds.shift();

    if (this.pendingCallIds.length === 0) this.replace(completeDelegation(this.current));

    if (callId) {
      const payload = output
        ? { status: 'ok', result: output }
        : { status: 'ok', silent: true, message: 'Background agent finished. Nothing new to say.' };

      this.session.sendToolResult(callId, DELEGATE_TOOL_NAME, payload);
    } else if (output) {
      this.session.sendContextText?.(output);
    }
  }

  private flushTail(): void {
    if (this.current.phase !== 'active' && this.current.phase !== 'starting') return;

    if (this.current.awaitingDelegation || this.pendingCallIds.length > 0) return;
    const text = this.current.transcriptRole === 'user' ? this.current.transcript.trim() : '';

    if (!text) return;

    if (this.current.latestVoiceFingerprint === fingerprint(text)) return;
    const voiced = noteVoiceInput(this.current, text, 'transcript_tail_flush');
    this.replace(voiced.state);
    this.host.sendDelegation(wrapDelegation({ request: text, source: 'transcript_tail_flush' }));
  }

  private armNegotiateTimeout(timeoutMs: number): void {
    this.clearNegotiateTimer();
    this.negotiateTimer = setTimeout(() => {
      const retry = requestRetry(this.current);

      if (!retry) {
        this.replace(fail(this.current, 'Voice connection timed out.'));
        this.host.notify('Voice connection timed out.', 'error');
        this.host.endSession();

        return;
      }

      this.replace(retry);
      this.host.notify(retry.failure ?? 'Voice connection timed out. Retrying once after cleanup.', 'warning');
      this.host.retryOnce();
    }, timeoutMs);
  }

  private clearNegotiateTimer(): void {
    if (this.negotiateTimer) clearTimeout(this.negotiateTimer);
    this.negotiateTimer = undefined;
  }

  private startSampler(): void {
    if (this.sampler !== undefined) return;
    this.sampler = this.clock.setInterval(() => this.sample(), LEVEL_SAMPLE_MS);
  }

  private stopSampler(): void {
    if (this.sampler !== undefined) this.clock.clearInterval(this.sampler);
    this.sampler = undefined;
    this.micPeak = 0;
    this.speakerPeak = 0;
  }

  private sample(): void {
    const next = sampleLevels(this.current, this.micPeak, this.speakerPeak, this.clock.now());
    this.micPeak = 0;
    this.speakerPeak = 0;

    if (next !== this.current) this.replace(next);
  }

  private replace(next: VoiceState): void {
    const muteChanged = next.microphoneMuted !== this.current.microphoneMuted;
    this.current = next;
    this.host.setStatus(next);
    const live = next.phase === 'active' || next.phase === 'starting';

    if (live && !this.detached) this.startSampler();
    else this.stopSampler();
    this.media.setCaptureEnabled(live && !next.microphoneMuted);

    if (muteChanged) this.session.setMuted?.(next.microphoneMuted);
  }
}
