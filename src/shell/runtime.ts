import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Redacted } from 'effect';
import { buildCallSummary, type CallSummaryMessage } from '../core/call-summary.ts';
import { initialCaptionState, reduceCaptions, type CaptionState } from '../core/captions.ts';
import type { WireEvent } from '../core/live-interactions.ts';
import {
  CARRYOVER_TURNS,
  boundCarryover,
  buildSystemInstruction,
  extractRecentCarryoverTurns,
  formatSilentCarryover,
} from '../core/prompt.ts';
import {
  DEFAULT_SESSION_CONFIG,
  capabilitiesForMode,
  emptyUsage,
  estimateSessionUsd,
  initialSessionState,
  reduceSession,
  type ModeCapabilities,
  type SessionConfig,
  type SessionEffect,
  type SessionEvent,
  type SessionState,
  type VoiceMode,
} from '../core/session.ts';
import {
  ALL_VOICE_TOOLS,
  IDLE_VOICE_TOOLS,
  RUNNING_VOICE_TOOLS,
  initialLedgerState,
  reduceLedger,
  type LedgerEffect,
  type LedgerEvent,
  type TaskLedgerState,
} from '../core/task-ledger.ts';
import {
  DEVICE_WARNING_TTL_MS,
  LEVEL_SAMPLE_MS,
  emptyAudioLevels,
  formatDeviceWarning,
  peakOf,
  projectVoiceStrip,
  sampleAudioLevels,
  statusPresentation,
  type AudioLevels,
  type StatusPresentation,
  type TransientWarning,
  type ViewModelOptions,
  type VoiceStripView,
} from '../core/view-model.ts';
import { startAudioHost, type AudioHostPort, type AudioHostRequest } from './audio-client.ts';
import type { PiBridge } from './pi-bridge.ts';
import {
  MAX_ANSWER_PREVIEW_CHARS,
  boundLogString,
  createVoiceSessionLogger,
  type VoiceLogPayload,
  type VoiceSessionLogger,
} from './session-log.ts';
import { resolveWsUrl, type VoiceSettings } from './settings.ts';
import { createLiveWsClient, type CreateSocket, type LiveSessionPort } from './ws-client.ts';

export interface AppState {
  readonly session: SessionState;
  readonly ledger: TaskLedgerState;
  readonly captions: CaptionState;
  readonly levels: AudioLevels;
}

export interface RuntimeUiSink {
  readonly onUpdate: (snapshot: {
    readonly state: AppState;
    readonly strip: VoiceStripView | undefined;
    readonly status: StatusPresentation | undefined;
  }) => void;
  readonly onNotify: (message: string, level: 'info' | 'warning' | 'error') => void;
}

export interface SessionLogStartInfo {
  readonly logPath: string;
  readonly mode: VoiceMode;
  readonly model: string;
  readonly voice: string;
  readonly startedAt: string;
}

export interface VoiceRuntimeDeps {
  readonly piBridge: PiBridge;
  readonly ui: RuntimeUiSink;
  readonly startAudioHost?: (request: AudioHostRequest) => Promise<AudioHostPort>;
  readonly createWsClient?: (options: { readonly wsUrl: string; readonly apiKey: Redacted.Redacted<string> }) => LiveSessionPort;
  readonly createSocket?: CreateSocket;
  readonly now?: () => number;
  readonly animations?: boolean;
  readonly muteHint?: () => string | null;
  readonly dynamicToolScoping?: boolean;
  readonly logDir?: string;
  readonly onSessionLogStart?: (info: SessionLogStartInfo) => void;
  /** Called once per finished call with at least one transcript turn; injects the call into the Pi session. */
  readonly onCallSummary?: (summary: CallSummaryMessage) => void;
}

export interface StartSessionOptions {
  readonly ctx: ExtensionContext;
  readonly settings: VoiceSettings;
  readonly apiKey: Redacted.Redacted<string>;
  readonly modeOverride?: VoiceMode;
}

const USER_ACTIVITY_PEAK_THRESHOLD = 0.08;

export class VoiceRuntime {
  private appState: AppState = {
    session: initialSessionState(),
    ledger: initialLedgerState(),
    captions: initialCaptionState(),
    levels: emptyAudioLevels(),
  };

  private host: AudioHostPort | undefined;
  private hostUnsubs: Array<() => void> = [];
  private ws: LiveSessionPort | undefined;
  private wsUnsubs: Array<() => void> = [];
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  private activeCtx: ExtensionContext | undefined;
  private activeSettings: VoiceSettings | undefined;
  private activeCarryover = '';
  private sessionConfig: SessionConfig = DEFAULT_SESSION_CONFIG;
  private micPeakSinceTick = 0;
  private speakerPeakSinceTick = 0;
  private deviceWarning: TransientWarning | undefined;
  private readonly seenDeviceWarnings = new Set<string>();
  private generation = 0;
  private readonly now: () => number;
  private logger: VoiceSessionLogger | undefined;
  private lastLogPath: string | undefined;
  private runEndedLogged = false;
  private lastUiStamp: {
    readonly session: SessionState;
    readonly ledger: TaskLedgerState;
    readonly captions: CaptionState;
    readonly levels: AudioLevels;
    readonly warning: string | undefined;
    readonly elapsedSec: number;
    readonly taskElapsedSec: number;
    readonly connectingFrame: number;
    readonly muteHint: string | null;
    readonly animations: boolean;
  } | undefined;

  constructor(private readonly deps: VoiceRuntimeDeps) {
    this.now = deps.now ?? Date.now;
  }

  get state(): AppState {
    return this.appState;
  }

  get logPath(): string | undefined {
    return this.logger?.logPath ?? this.lastLogPath;
  }

  clearLastLogPath(): void {
    if (!this.isActive()) this.lastLogPath = undefined;
  }

  isActive(): boolean {
    return this.appState.session.tag === 'connecting' || this.appState.session.tag === 'live';
  }

  async start(options: StartSessionOptions): Promise<void> {
    if (this.isActive() || this.appState.session.tag === 'stopping') {
      await this.stop();
    }

    const gen = ++this.generation;
    this.activeCtx = options.ctx;
    this.activeSettings = options.settings;

    this.sessionConfig = {
      ...DEFAULT_SESSION_CONFIG,
      duplexIdleTimeoutMs: options.settings.duplexIdleTimeoutMin * 60_000,
    };

    const branch = options.ctx.sessionManager?.getBranch?.() ?? [];
    const carryoverMessages = boundCarryover(extractRecentCarryoverTurns(branch, CARRYOVER_TURNS));
    this.activeCarryover = formatSilentCarryover(carryoverMessages);
    const carryoverUserCount = carryoverMessages.reduce((count, message) => count + (message.role === 'user' ? 1 : 0), 0);
    const carryoverTurns = carryoverMessages.length > 0 ? Math.max(1, carryoverUserCount) : 0;

    const wsUrl = resolveWsUrl(options.settings);

    this.ws = this.deps.createWsClient
      ? this.deps.createWsClient({ wsUrl, apiKey: options.apiKey })
      : createLiveWsClient(this.deps.createSocket
        ? { wsUrl, apiKey: options.apiKey, createSocket: this.deps.createSocket }
        : { wsUrl, apiKey: options.apiKey });

    this.wsUnsubs = [
      this.ws.onEvent(event => {
        if (gen === this.generation) this.handleWireEvent(event);
      }),
      this.ws.onClose(info => {
        if (gen !== this.generation) return;
        const closeEvent: { tag: 'leg_closed'; code?: number; reason?: string } = { tag: 'leg_closed' };

        if (info.code !== undefined) closeEvent.code = info.code;

        if (info.reason !== undefined) closeEvent.reason = info.reason;
        this.dispatchSession(closeEvent);
      }),
    ];

    this.deviceWarning = undefined;
    this.seenDeviceWarnings.clear();
    this.lastUiStamp = undefined;

    this.appState = {
      session: initialSessionState(),
      ledger: initialLedgerState(),
      captions: initialCaptionState(),
      levels: emptyAudioLevels(),
    };

    this.startTickLoop();

    const mode = options.modeOverride ?? options.settings.mode;
    const modelOverride = options.modeOverride ? undefined : (options.settings.model || undefined);
    const caps = capabilitiesForMode(mode, modelOverride);

    const startedAtMs = this.now();

    const loggerOptions: {
      piSessionId?: string | undefined;
      logDir?: string;
      now: () => number;
    } = {
      piSessionId: options.ctx.sessionManager?.getSessionId?.(),
      now: this.now,
    };

    if (this.deps.logDir) loggerOptions.logDir = this.deps.logDir;

    this.logger = createVoiceSessionLogger(loggerOptions);
    this.lastLogPath = this.logger.logPath;
    this.runEndedLogged = false;

    this.logger.log({
      event: 'session_start',
      piSessionFile: options.ctx.sessionManager?.getSessionFile?.() ?? null,
      cwd: options.ctx.cwd ?? options.ctx.sessionManager?.getCwd?.() ?? process.cwd(),
      mode: caps.mode,
      model: caps.model,
      voice: options.settings.voice,
      thinkingLevel: options.settings.thinkingLevel,
      duplexStyle: options.settings.duplexStyle,
      googleSearch: options.settings.googleSearch,
      duplexIdleTimeoutMin: options.settings.duplexIdleTimeoutMin,
      carryoverChars: this.activeCarryover.length,
      carryoverTurns,
    }, startedAtMs);

    this.deps.onSessionLogStart?.({
      logPath: this.logger.logPath,
      mode: caps.mode,
      model: caps.model,
      voice: options.settings.voice,
      startedAt: new Date(startedAtMs).toISOString(),
    });

    const startEvent: { tag: 'start_requested'; mode: VoiceMode; modelOverride?: string } = {
      tag: 'start_requested',
      mode,
    };

    if (modelOverride) startEvent.modelOverride = modelOverride;

    this.dispatchSession(startEvent, startedAtMs);
  }

  async stop(): Promise<void> {
    this.generation += 1;
    this.deviceWarning = undefined;
    this.seenDeviceWarnings.clear();
    this.lastUiStamp = undefined;
    this.stopTickLoop();
    this.dispatchSession({ tag: 'stop_requested' });
    this.dispatchLedger({ tag: 'session_stopped' });
    await this.teardownResources();
    this.dispatchSession({ tag: 'resources_closed' });
  }

  toggleMute(): boolean {
    if (this.appState.session.tag !== 'live') return false;
    this.dispatchSession({ tag: 'toggle_mute' });

    return true;
  }

  handlePiStepStarted(tool: string, label: string): void {
    const ledger = this.appState.ledger;

    if (ledger.tag === 'running') {
      this.logger?.log({
        event: 'pi_step',
        taskId: ledger.taskId,
        version: ledger.version,
        phase: 'start',
        tool,
        label,
      });
    }

    this.dispatchSession({ tag: 'pi_activity' });
    this.dispatchLedger({ tag: 'pi_step_started', tool, label });
  }

  handlePiStepFinished(tool: string, failed: boolean): void {
    const ledger = this.appState.ledger;

    if (ledger.tag === 'running') {
      this.logger?.log({
        event: 'pi_step',
        taskId: ledger.taskId,
        version: ledger.version,
        phase: 'end',
        tool,
        failed,
      });
    }

    this.dispatchSession({ tag: 'pi_activity' });
    this.dispatchLedger({ tag: 'pi_step_finished', tool, failed });
  }

  handlePiPromptStarted(prompt: string): void {
    const ledger = this.appState.ledger;

    if (ledger.tag === 'running') {
      this.logger?.log({
        event: 'pi_prompt',
        taskId: ledger.taskId,
        version: ledger.version,
        prompt,
      });
    }

    this.dispatchSession({ tag: 'pi_activity' });
    this.dispatchLedger({ tag: 'pi_prompt_started', prompt });
  }

  handlePiPromptEnded(): void {
    this.dispatchSession({ tag: 'pi_activity' });
    this.dispatchLedger({ tag: 'pi_prompt_ended' });
  }

  handlePiSettled(outcome: 'done' | 'failed', answer: string): void {
    const ledger = this.appState.ledger;

    if (ledger.tag === 'running') {
      this.logger?.log({
        event: 'pi_settled',
        taskId: ledger.taskId,
        version: ledger.version,
        outcome,
        answerChars: answer.length,
        answerPreview: boundLogString(answer, MAX_ANSWER_PREVIEW_CHARS),
      });
    }

    this.dispatchSession({ tag: 'pi_activity' });
    this.dispatchLedger({ tag: 'pi_settled', outcome, answer });
  }

  tickNow(): void {
    const nowMs = this.now();
    const prevLevels = this.appState.levels;
    const nextLevels = sampleAudioLevels(prevLevels, this.micPeakSinceTick, this.speakerPeakSinceTick);
    this.micPeakSinceTick = 0;
    this.speakerPeakSinceTick = 0;

    if (nextLevels !== prevLevels) {
      this.appState = { ...this.appState, levels: nextLevels };
    }

    if (this.deviceWarning && nowMs >= this.deviceWarning.expiresAtMs) {
      this.deviceWarning = undefined;
    }

    this.dispatchLedger({ tag: 'tick' }, nowMs);
    this.dispatchSession({ tag: 'tick', taskActive: this.appState.ledger.tag === 'running' }, nowMs);

    if (this.appState.session.tag === 'live' || this.appState.session.tag === 'connecting') {
      this.emitUi(nowMs);
    }
  }

  private startTickLoop(): void {
    this.stopTickLoop();
    this.tickTimer = setInterval(() => this.tickNow(), LEVEL_SAMPLE_MS);
    this.tickTimer.unref?.();
  }

  private stopTickLoop(): void {
    if (this.tickTimer !== undefined) clearInterval(this.tickTimer);
    this.tickTimer = undefined;
  }

  private handleWireEvent(event: WireEvent): void {
    const nowMs = this.now();

    switch (event.tag) {
      case 'created':
      case 'connected': {
        const prevSession = this.appState.session;
        const wasConnecting = prevSession.tag === 'connecting' && prevSession.wsReady === null;
        const wasReconnecting = prevSession.tag === 'live' && prevSession.leg.tag === 'reconnecting';
        const reconnectAttempt = wasReconnecting ? prevSession.leg.attempt : undefined;
        const fallbackId = prevSession.tag === 'live' ? prevSession.interactionId : '';

        this.dispatchSession(
          event.tag === 'created'
            ? { tag: 'interaction_created', interactionId: event.interactionId }
            : { tag: 'interaction_connected', interactionId: event.interactionId },
          nowMs,
        );

        const resolvedInteractionId = event.interactionId || fallbackId;

        if (wasConnecting && resolvedInteractionId) {
          this.logger?.log({
            event: 'interaction_ready',
            interactionId: resolvedInteractionId,
            reconnected: false,
          }, nowMs);
        } else if (wasReconnecting) {
          const reconnectPayload: {
            event: 'reconnect';
            phase: 'connected';
            attempt?: number;
          } = { event: 'reconnect', phase: 'connected' };

          if (reconnectAttempt !== undefined) reconnectPayload.attempt = reconnectAttempt;

          this.logger?.log(reconnectPayload, nowMs);
          this.logger?.log({
            event: 'interaction_ready',
            interactionId: resolvedInteractionId,
            reconnected: true,
          }, nowMs);
        }

        break;
      }

      case 'audio_start':
        break;
      case 'audio_chunk': {
        const normalizedPeak = Math.min(1, event.peak / 32767);

        if (normalizedPeak > this.speakerPeakSinceTick) this.speakerPeakSinceTick = normalizedPeak;
        this.dispatchSession({ tag: 'audio_out', pcm24k: event.pcm24k, peak: event.peak }, nowMs);
        break;
      }

      case 'audio_stop':
        this.dispatchSession({ tag: 'audio_out_stop' }, nowMs);
        break;
      case 'interrupted':
        this.logger?.flushTranscripts('model', nowMs);
        this.appState = { ...this.appState, captions: reduceCaptions(this.appState.captions, { tag: 'interrupted' }, nowMs) };
        this.dispatchSession({ tag: 'server_interrupted' }, nowMs);
        break;
      case 'transcript_start':
        this.logger?.recordTranscriptStart(event.transcriptId, event.source, nowMs);
        this.appState = {
          ...this.appState,
          captions: reduceCaptions(this.appState.captions, {
            tag: 'transcript_start',
            transcriptId: event.transcriptId,
            source: event.source,
          }, nowMs),
        };

        if (event.source === 'user') this.dispatchSession({ tag: 'user_activity' }, nowMs);
        this.emitUi(nowMs);
        break;
      case 'transcript_delta':
        this.logger?.recordTranscriptDelta(event.transcriptId, event.text, event.interim);
        this.appState = {
          ...this.appState,
          captions: reduceCaptions(this.appState.captions, {
            tag: 'transcript_delta',
            transcriptId: event.transcriptId,
            text: event.text,
            interim: event.interim,
          }, nowMs),
        };
        this.emitUi(nowMs);
        break;
      case 'transcript_stop':
        this.logger?.recordTranscriptStop(event.transcriptId, nowMs);
        this.appState = {
          ...this.appState,
          captions: reduceCaptions(this.appState.captions, {
            tag: 'transcript_stop',
            transcriptId: event.transcriptId,
          }, nowMs),
        };
        this.emitUi(nowMs);
        break;
      case 'function_call':
        this.logger?.log({
          event: 'tool_call',
          callId: event.callId,
          name: event.name,
          args: event.args,
        }, nowMs);
        this.dispatchSession({ tag: 'pi_activity' }, nowMs);
        this.dispatchLedger({
          tag: 'tool_call',
          callId: event.callId,
          name: event.name,
          args: event.args,
        }, nowMs);
        break;
      case 'usage': {
        const usageEvent: {
          tag: 'usage_updated';
          audioSeconds?: number;
          videoSeconds?: number;
          thinkingInputTokens?: number;
          thinkingOutputTokens?: number;
        } = { tag: 'usage_updated' };

        if (event.audioSeconds !== undefined) usageEvent.audioSeconds = event.audioSeconds;

        if (event.videoSeconds !== undefined) usageEvent.videoSeconds = event.videoSeconds;

        if (event.thinkingInputTokens !== undefined) usageEvent.thinkingInputTokens = event.thinkingInputTokens;

        if (event.thinkingOutputTokens !== undefined) usageEvent.thinkingOutputTokens = event.thinkingOutputTokens;

        this.dispatchSession(usageEvent, nowMs);
        break;
      }

      case 'requires_reconnection':
        this.dispatchSession({ tag: 'requires_reconnection', reason: event.reason }, nowMs);
        break;
      case 'error':
        this.logger?.log({ event: 'error', code: 'wire_error', message: event.message }, nowMs);
        this.dispatchSession({ tag: 'fatal_error', message: event.message }, nowMs);
        break;
    }
  }

  private dispatchSession(event: SessionEvent, nowMs = this.now()): void {
    const prevSession = this.appState.session;
    const transition = reduceSession(prevSession, event, nowMs, this.sessionConfig);
    const nextSession = transition.state;
    const changed = nextSession !== prevSession;
    this.appState = { ...this.appState, session: nextSession };

    if (
      nextSession.tag === 'live'
      && nextSession.leg.tag === 'draining'
      && !(prevSession.tag === 'live' && prevSession.leg.tag === 'draining')
    ) {
      this.logger?.log({ event: 'reconnect', phase: 'draining', reason: nextSession.leg.reason }, nowMs);
    } else if (
      nextSession.tag === 'live'
      && nextSession.leg.tag === 'reconnecting'
      && !(prevSession.tag === 'live' && prevSession.leg.tag === 'reconnecting' && prevSession.leg.attempt === nextSession.leg.attempt)
    ) {
      this.logger?.log({ event: 'reconnect', phase: 'reconnecting', attempt: nextSession.leg.attempt }, nowMs);
    }

    if (nextSession.tag === 'stopping' && nextSession.reason === 'error' && prevSession.tag !== 'stopping') {
      if (event.tag === 'leg_closed') {
        const code = prevSession.tag === 'live' && prevSession.leg.tag === 'reconnecting'
          ? 'reconnect_failed'
          : (event.code !== undefined ? String(event.code) : 'ws_close');

        this.logger?.log({
          event: 'error',
          code,
          message: nextSession.errorMessage ?? 'Voice session closed with error.',
        }, nowMs);
      } else if (event.tag === 'tick') {
        this.logger?.log({
          event: 'error',
          code: 'startup_timeout',
          message: nextSession.errorMessage ?? 'Voice connection timed out.',
        }, nowMs);
      }
    }

    if ((prevSession.tag === 'connecting' || prevSession.tag === 'live') && nextSession.tag === 'stopping' && !this.runEndedLogged) {
      this.logSessionEnd(prevSession, nextSession, nowMs);
    }

    if (event.tag === 'resources_closed' && nextSession.tag === 'idle') {
      this.logger = undefined;
    }

    for (const effect of transition.effects) {
      this.runSessionEffect(effect);
    }

    if (nextSession.tag === 'stopping' && event.tag !== 'stop_requested') {
      const gen = this.generation;
      this.stopTickLoop();
      this.dispatchLedger({ tag: 'session_stopped' }, nowMs);
      void this.teardownResources().then(() => {
        if (gen === this.generation) this.dispatchSession({ tag: 'resources_closed' });
      });
    }

    if (changed) this.emitUi(nowMs);
  }

  private logSessionEnd(
    prevSession: Extract<SessionState, { readonly tag: 'connecting' | 'live' }>,
    nextSession: Extract<SessionState, { readonly tag: 'stopping' }>,
    nowMs: number,
  ): void {
    this.runEndedLogged = true;
    this.logger?.flushTranscripts(undefined, nowMs);

    let durationSeconds = 0;
    let usage = emptyUsage();
    let estimatedUsd = 0;

    if (prevSession.tag === 'live') {
      const elapsed = Math.max(0, Math.floor((nowMs - prevSession.startedAtMs) / 1000));
      durationSeconds = Math.max(prevSession.usage.audioSeconds, elapsed);
      usage = prevSession.usage;
      estimatedUsd = prevSession.caps.billingUnit === 'duration'
        ? estimateSessionUsd(prevSession.caps, { ...prevSession.usage, audioSeconds: durationSeconds })
        : prevSession.usage.estimatedUsd;
    } else {
      durationSeconds = Math.max(0, Math.floor((nowMs - prevSession.startedAtMs) / 1000));
    }

    const endPayload: Extract<VoiceLogPayload, { readonly event: 'session_end' }> = nextSession.errorMessage
      ? {
          event: 'session_end',
          reason: nextSession.reason,
          durationSeconds,
          usage,
          estimatedUsd,
          error: nextSession.errorMessage,
        }
      : {
          event: 'session_end',
          reason: nextSession.reason,
          durationSeconds,
          usage,
          estimatedUsd,
        };

    this.logger?.log(endPayload, nowMs);
    this.emitCallSummary(prevSession, nextSession.reason, durationSeconds);
  }

  private emitCallSummary(
    prevSession: Extract<SessionState, { readonly tag: 'connecting' | 'live' }>,
    reason: Extract<SessionState, { readonly tag: 'stopping' }>['reason'],
    durationSeconds: number,
  ): void {
    const logger = this.logger;

    if (!logger || !this.deps.onCallSummary) return;

    // One logger per call, so these are only this call's turns even when the JSONL file holds earlier calls.
    const summary = buildCallSummary({
      turns: logger.transcriptTurns(),
      logPath: logger.logPath,
      model: prevSession.caps.model,
      mode: prevSession.caps.mode,
      durationSeconds,
      reason,
    });

    if (!summary) return;

    try {
      this.deps.onCallSummary(summary);
    } catch {
      // Never let session-thread injection break voice teardown.
    }
  }

  private dispatchLedger(event: LedgerEvent, nowMs = this.now()): void {
    const caps = this.currentCaps();
    const transition = reduceLedger(this.appState.ledger, event, nowMs, caps);
    const changed = transition.state !== this.appState.ledger;
    this.appState = { ...this.appState, ledger: transition.state };

    for (const effect of transition.effects) {
      this.runLedgerEffect(effect);
    }

    if (changed) this.emitUi(nowMs);
  }

  private currentCaps(): Pick<ModeCapabilities, 'midSessionText' | 'fullDuplex' | 'mode' | 'model'> {
    if (this.appState.session.tag === 'live' || this.appState.session.tag === 'connecting') {
      return this.appState.session.caps;
    }

    return { mode: 'duplex', model: 'gemini-live-duplex-1', fullDuplex: true, midSessionText: false };
  }

  private runSessionEffect(effect: SessionEffect): void {
    switch (effect.tag) {
      case 'start_host': {
        const gen = this.generation;

        const starter = (this.deps.startAudioHost ?? startAudioHost)({
          maxPlayoutMs: effect.caps.playoutCeilingMs,
          inputDevice: this.activeSettings?.inputDevice ?? '',
          outputDevice: this.activeSettings?.outputDevice ?? '',
        });

        void starter.then(host => {
          if (gen !== this.generation) {
            void host.close();

            return;
          }

          this.host = host;
          this.hostUnsubs = [
            host.onFrame(frame => {
              if (gen !== this.generation) return;
              const session = this.appState.session;

              if (session.tag === 'live' && session.mic === 'muted') {
                // Duplex 1 requires continuous real-time clock frames; turn-based Live 1 auto-suspends cleanly when muted.
                if (session.caps.fullDuplex) {
                  this.ws?.sendAudio(frame);
                }

                return;
              }

              const peak = peakOf(frame);

              if (peak > this.micPeakSinceTick) this.micPeakSinceTick = peak;

              if (peak >= USER_ACTIVITY_PEAK_THRESHOLD && session.tag === 'live' && session.mic === 'open') {
                this.dispatchSession({ tag: 'user_activity' });
              }

              this.ws?.sendAudio(frame);
            }),
            host.onDeviceWarning(warning => {
              if (gen !== this.generation) return;
              const key = `${warning.reason}\0${warning.input}\0${warning.output}`;

              if (this.seenDeviceWarnings.has(key)) return;
              this.seenDeviceWarnings.add(key);

              const nowMs = this.now();
              this.logger?.log({
                event: 'device_warning',
                reason: warning.reason,
                input: warning.input,
                output: warning.output,
              }, nowMs);
              this.deviceWarning = {
                message: formatDeviceWarning(warning),
                expiresAtMs: nowMs + DEVICE_WARNING_TTL_MS,
              };
              this.emitUi(nowMs);
            }),
            host.onError(message => {
              if (gen !== this.generation) return;
              this.logger?.log({ event: 'error', code: 'audio_host', message });
              this.dispatchSession({ tag: 'fatal_error', message });
            }),
          ];

          this.dispatchSession({ tag: 'host_ready' });
        }).catch(error => {
          if (gen !== this.generation) return;
          const message = error instanceof Error ? error.message : 'Rust audio host failed to start.';
          this.logger?.log({ event: 'error', code: 'audio_host_start', message });
          this.dispatchSession({ tag: 'fatal_error', message });
        });
        break;
      }

      case 'open_leg': {
        const settings = this.activeSettings;

        if (!settings || !this.ws) return;

        const instructions = buildSystemInstruction({
          basePrompt: settings.liveInstructions,
          voiceStyle: settings.voiceInstructions,
          fullDuplex: effect.caps.fullDuplex,
          duplexStyle: settings.duplexStyle,
        });

        const createInput: {
          model: string;
          voice: string;
          instructions: string;
          tools: typeof ALL_VOICE_TOOLS;
          thinkingLevel: VoiceSettings['thinkingLevel'];
          googleSearch: boolean;
          fullDuplex: boolean;
          carryoverText?: string;
        } = {
          model: effect.caps.model,
          voice: settings.voice,
          instructions,
          tools: ALL_VOICE_TOOLS,
          thinkingLevel: settings.thinkingLevel,
          googleSearch: settings.googleSearch,
          fullDuplex: effect.caps.fullDuplex,
        };

        if (this.activeCarryover) createInput.carryoverText = this.activeCarryover;

        this.ws.openLeg(createInput);
        break;
      }

      case 'reconnect_leg':
        this.ws?.reconnectLeg(effect.interactionId);
        break;
      case 'close_leg':
        this.ws?.closeLeg(effect.complete);
        break;
      case 'stop_host':
        void this.teardownHost();
        break;
      case 'set_host_mute':
        this.logger?.log({ event: 'mic_toggle', muted: effect.muted });
        this.host?.setMuted(effect.muted);
        break;
      case 'write_playback':
        this.host?.writePlayback(effect.pcm24k);
        break;
      case 'flush_playback':
        this.host?.flushPlayback();
        break;
      case 'notify':
        this.deps.ui.onNotify(effect.message, effect.level);
        break;
    }
  }

  private runLedgerEffect(effect: LedgerEffect): void {
    const caps = this.currentCaps();

    switch (effect.tag) {
      case 'start_pi_turn':
        if (!this.activeCtx) return;
        this.deps.piBridge.startTurn({
          ctx: this.activeCtx,
          taskId: effect.taskId,
          summary: effect.summary,
          request: effect.request,
          mode: caps.mode,
          model: caps.model,
        });
        break;
      case 'steer_pi':
        this.deps.piBridge.steerTurn({
          taskId: effect.taskId,
          version: effect.version,
          instruction: effect.instruction,
          mode: caps.mode,
          model: caps.model,
        });
        break;
      case 'abort_pi':
        if (this.activeCtx) this.deps.piBridge.abortTurn(this.activeCtx);
        break;
      case 'send_tool_result':
        this.logger?.log({
          event: 'tool_result',
          callId: effect.callId,
          name: effect.name,
          isError: effect.isError,
          result: effect.result,
        });
        this.ws?.sendToolResult(effect.callId, effect.name, effect.result, effect.isError);
        break;
      case 'send_context_text':
        this.logger?.log({ event: 'context_text', text: effect.text });
        this.ws?.sendContextText(effect.text);
        break;
      case 'update_tools':
        if (this.deps.dynamicToolScoping) {
          this.ws?.updateTools(effect.scope === 'running' ? RUNNING_VOICE_TOOLS : IDLE_VOICE_TOOLS);
        }

        break;
    }
  }

  private async teardownHost(): Promise<void> {
    for (const unsub of this.hostUnsubs.splice(0)) unsub();
    const host = this.host;
    this.host = undefined;
    await host?.close();
  }

  private async teardownResources(): Promise<void> {
    this.deps.piBridge.resetTracking();

    for (const unsub of this.wsUnsubs.splice(0)) unsub();
    const ws = this.ws;
    this.ws = undefined;

    await Promise.allSettled([
      ws?.close(),
      this.teardownHost(),
      this.logger?.close(),
    ]);
  }

  private emitUi(nowMs = this.now()): void {
    const { session, ledger, captions, levels } = this.appState;
    const muteHint = this.deps.muteHint?.() ?? null;
    const animations = this.deps.animations ?? process.env.PI_VOICE_REDUCED_MOTION !== '1';
    const warning = this.deviceWarning && nowMs < this.deviceWarning.expiresAtMs ? this.deviceWarning.message : undefined;
    const elapsedSec = session.tag === 'live' ? Math.max(0, Math.floor((nowMs - session.startedAtMs) / 1000)) : -1;

    const taskElapsedSec = ledger.tag === 'running' && !ledger.blockingPrompt
      ? Math.max(0, Math.floor((nowMs - ledger.startedAtMs) / 1000))
      : -1;

    const connectingFrame = session.tag === 'connecting' && animations
      ? Math.max(0, Math.floor((nowMs - session.startedAtMs) / LEVEL_SAMPLE_MS))
      : -1;

    const prev = this.lastUiStamp;

    if (
      prev !== undefined
      && prev.session === session
      && prev.ledger === ledger
      && prev.captions === captions
      && prev.levels === levels
      && prev.warning === warning
      && prev.elapsedSec === elapsedSec
      && prev.taskElapsedSec === taskElapsedSec
      && prev.connectingFrame === connectingFrame
      && prev.muteHint === muteHint
      && prev.animations === animations
    ) {
      return;
    }

    this.lastUiStamp = {
      session,
      ledger,
      captions,
      levels,
      warning,
      elapsedSec,
      taskElapsedSec,
      connectingFrame,
      muteHint,
      animations,
    };

    const viewOptions: ViewModelOptions = {
      nowMs,
      muteHint,
      animations,
    };

    const strip = projectVoiceStrip(
      session,
      ledger,
      captions,
      levels,
      this.deviceWarning ? { ...viewOptions, deviceWarning: this.deviceWarning } : viewOptions,
    );

    const status = statusPresentation(session, ledger);

    this.deps.ui.onUpdate({ state: this.appState, strip, status });
  }
}
