import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { truncateToWidth } from '@earendil-works/pi-tui';
import { Effect, Redacted } from 'effect';
import { CALL_SUMMARY_CUSTOM_TYPE, DELEGATION_CUSTOM_TYPE } from '../src/core/prompt.ts';
import type { CallSummaryMessage } from '../src/core/call-summary.ts';
import { capabilitiesForMode, estimateSessionUsd, type VoiceMode } from '../src/core/session.ts';
import {
  FOOTER_STATUS_KEY,
  formatDuration,
  formatUsd,
  type StatusPresentation,
  type VoiceStripView,
} from '../src/core/view-model.ts';
import type { AudioHostPort, AudioHostRequest } from '../src/shell/audio-client.ts';
import { createPiBridge } from '../src/shell/pi-bridge.ts';
import { VoiceRuntime, type SessionLogStartInfo } from '../src/shell/runtime.ts';
import {
  VOICE_SESSION_ENTRY_TYPE,
  resolveDeterministicSessionLogPath,
  resolveVoiceLogDir,
} from '../src/shell/session-log.ts';
import {
  loadSettings,
  readGeminiApiKey,
  readMuteShortcutSync,
  saveVoiceMode,
  type VoiceSettings,
} from '../src/shell/settings.ts';
import { renderCallSummary, renderDelegation, sanitizeInline } from '../src/shell/ui/delegation-renderer.ts';
import { subscribeVoiceMenu } from '../src/shell/ui/menu-contribution.ts';
import { showVoiceMenu } from '../src/shell/ui/voice-menu.ts';
import { showVoiceSettings } from '../src/shell/ui/voice-settings-panel.ts';
import { stripWidget } from '../src/shell/ui/voice-strip.ts';
import type { CreateSocket, LiveSessionPort } from '../src/shell/ws-client.ts';

export interface VoiceExtensionDeps {
  readonly startAudioHost?: (request: AudioHostRequest) => Promise<AudioHostPort>;
  readonly createWsClient?: (options: { readonly wsUrl: string; readonly apiKey: Redacted.Redacted<string> }) => LiveSessionPort;
  readonly createSocket?: CreateSocket;
  readonly apiKey?: Redacted.Redacted<string>;
  readonly settings?: VoiceSettings;
  readonly settingsPath?: string;
  readonly logDir?: string;
  readonly now?: () => number;
}

function isVoiceMode(value: string): value is VoiceMode {
  return value === 'duplex' || value === 'live';
}

function statusLineWidget(presentation: StatusPresentation) {
  const label = sanitizeInline(presentation.label);

  return (_tui: { requestRender(): void }, theme: Theme) => ({
    render: (width: number) => (width <= 0 ? [] : [truncateToWidth(theme.fg(presentation.role, `${presentation.glyph}  ${label}`), width, '…')]),
    invalidate() {},
  });
}

export default function voiceExtension(pi: ExtensionAPI, deps: VoiceExtensionDeps = {}) {
  pi.registerMessageRenderer(DELEGATION_CUSTOM_TYPE, renderDelegation);
  pi.registerMessageRenderer(CALL_SUMMARY_CUSTOM_TYPE, renderCallSummary);

  let currentCtx: ExtensionContext | undefined;
  let stopMenu: (() => void) | undefined;
  let showStrip = true;
  let showStatusLine = true;
  let muteHint: string | null = null;
  let currentStrip: VoiceStripView | undefined;
  let stripMounted = false;
  let requestStripRender: (() => void) | undefined;

  function unmountStrip(ctx: ExtensionContext): void {
    if (stripMounted) ctx.ui.setWidget(FOOTER_STATUS_KEY, undefined);
    stripMounted = false;
    requestStripRender = undefined;
  }

  function renderStatus(ctx: ExtensionContext, strip: VoiceStripView | undefined, status: StatusPresentation | undefined): void {
    currentStrip = showStrip ? strip : undefined;

    if (currentStrip) {
      if (!stripMounted) {
        const inner = stripWidget(() => currentStrip);
        ctx.ui.setWidget(FOOTER_STATUS_KEY, (tui, theme) => {
          requestStripRender = () => tui.requestRender();
          const component = inner(tui, theme);

          return {
            render: width => component.render(width),
            invalidate: () => component.invalidate(),
            dispose: () => {
              stripMounted = false;
              requestStripRender = undefined;
              component.dispose();
            },
          };
        });
        stripMounted = true;
      } else {
        requestStripRender?.();
      }

      return;
    }

    unmountStrip(ctx);
    ctx.ui.setWidget(FOOTER_STATUS_KEY, status && showStatusLine ? statusLineWidget(status) : undefined);
  }

  const piBridge = createPiBridge(pi, {
    onStepStarted: (tool, label) => runtime.handlePiStepStarted(tool, label),
    onStepFinished: (tool, failed) => runtime.handlePiStepFinished(tool, failed),
    onPromptStarted: prompt => runtime.handlePiPromptStarted(prompt),
    onPromptEnded: () => runtime.handlePiPromptEnded(),
    onDelegationSettled: (outcome, answer) => runtime.handlePiSettled(outcome, answer),
  });

  const runtimeDeps: {
    piBridge: typeof piBridge;
    ui: {
      onUpdate: (snapshot: { readonly strip: VoiceStripView | undefined; readonly status: StatusPresentation | undefined }) => void;
      onNotify: (message: string, level: 'info' | 'warning' | 'error') => void;
    };
    startAudioHost?: (request: AudioHostRequest) => Promise<AudioHostPort>;
    createWsClient?: (options: { readonly wsUrl: string; readonly apiKey: Redacted.Redacted<string> }) => LiveSessionPort;
    createSocket?: CreateSocket;
    now?: () => number;
    muteHint: () => string | null;
    logDir?: string;
    onSessionLogStart: (info: SessionLogStartInfo) => void;
    onCallSummary: (summary: CallSummaryMessage) => void;
  } = {
    piBridge,
    ui: {
      onUpdate: ({ strip, status }) => {
        if (currentCtx) renderStatus(currentCtx, strip, status);
      },
      onNotify: (message, level) => {
        currentCtx?.ui.notify(message, level);
      },
    },
    muteHint: () => muteHint,
    onSessionLogStart: info => {
      try {
        if (typeof pi.appendEntry === 'function') {
          pi.appendEntry(VOICE_SESSION_ENTRY_TYPE, info);
        }
      } catch {
        // Never disrupt a voice session if Pi session entry persistence fails.
      }
    },
    onCallSummary: summary => {
      // triggerTurn: false so hanging up never starts an agent turn; the next user turn carries the call as context.
      pi.sendMessage({
        customType: CALL_SUMMARY_CUSTOM_TYPE,
        content: summary.content,
        display: true,
        details: summary.details,
      }, { triggerTurn: false });
    },
  };

  if (deps.startAudioHost) runtimeDeps.startAudioHost = deps.startAudioHost;

  if (deps.createWsClient) runtimeDeps.createWsClient = deps.createWsClient;

  if (deps.createSocket) runtimeDeps.createSocket = deps.createSocket;

  if (deps.now) runtimeDeps.now = deps.now;

  if (deps.logDir) runtimeDeps.logDir = deps.logDir;

  const runtime = new VoiceRuntime(runtimeDeps);

  function registerMuteShortcut(): void {
    const key = deps.settings?.muteShortcut ?? readMuteShortcutSync(deps.settingsPath);
    muteHint = key;

    try {
      // SAFETY: user-provided Pi key id; registerShortcut throws on invalid strings and is caught below.
      pi.registerShortcut(key as Parameters<ExtensionAPI['registerShortcut']>[0], {
        description: 'Mute or unmute voice mode',
        handler: ctx => {
          currentCtx = ctx;

          if (!runtime.toggleMute()) ctx.ui.notify('Start voice mode before muting', 'warning');
        },
      });
    } catch (error) {
      muteHint = null;
      console.warn(`pi-voice: could not register mute shortcut "${key}": ${error instanceof Error ? error.message : 'invalid key'}`);
    }
  }

  registerMuteShortcut();

  async function resolveSettings(ctx: ExtensionContext): Promise<VoiceSettings> {
    if (deps.settings) return deps.settings;
    const loaded = await Effect.runPromise(loadSettings(deps.settingsPath));

    for (const diagnostic of loaded.diagnostics) ctx.ui.notify(diagnostic, 'warning');

    return loaded.settings;
  }

  async function startSession(ctx: ExtensionContext, modeOverride?: VoiceMode): Promise<void> {
    const settings = await resolveSettings(ctx);
    showStrip = settings.showStrip;
    showStatusLine = settings.showStatusLine;

    const apiKey = deps.apiKey ?? readGeminiApiKey();

    if (!apiKey) {
      ctx.ui.notify('Gemini voice needs GEMINI_API_KEY (or GOOGLE_API_KEY) in the environment.', 'error');

      return;
    }

    const startOptions: {
      ctx: ExtensionContext;
      settings: VoiceSettings;
      apiKey: Redacted.Redacted<string>;
      modeOverride?: VoiceMode;
    } = { ctx, settings, apiKey };

    if (modeOverride) startOptions.modeOverride = modeOverride;

    await runtime.start(startOptions);
  }

  function currentLogPath(ctx?: ExtensionContext): string | undefined {
    if (runtime.isActive() && runtime.logPath) return runtime.logPath;

    return resolveDeterministicSessionLogPath(ctx?.sessionManager?.getSessionId?.(), deps.logDir) ?? runtime.logPath;
  }

  function formatStatusSummary(settings: VoiceSettings, ctx?: ExtensionContext): string {
    const { session, ledger } = runtime.state;
    const logPath = currentLogPath(ctx);
    const logSuffix = logPath ? ` · log: ${logPath}` : '';

    if (session.tag === 'idle') {
      const caps = capabilitiesForMode(settings.mode, settings.model || undefined);
      const errSuffix = session.lastError ? ` · last error: ${session.lastError}` : '';

      return `Voice inactive (next: ${caps.mode} / ${caps.model}, voice ${settings.voice})${errSuffix}${logSuffix}`;
    }

    if (session.tag === 'connecting') {
      return `Voice connecting (${session.caps.mode} / ${session.caps.model})${logSuffix}`;
    }

    if (session.tag === 'stopping') return `Voice stopping${logSuffix}`;

    const elapsed = Math.max(0, Math.floor(((deps.now ?? Date.now)() - session.startedAtMs) / 1000));
    const seconds = Math.max(session.usage.audioSeconds, elapsed);

    const usd = session.caps.billingUnit === 'duration'
      ? estimateSessionUsd(session.caps, { ...session.usage, audioSeconds: seconds })
      : session.usage.estimatedUsd;

    const taskNote = ledger.tag === 'running' ? ` · task ${ledger.taskId}: ${ledger.summary}` : '';

    return `Voice live · ${session.caps.mode} (${session.caps.model}) · mic ${session.mic} · ${formatDuration(seconds)} · ${formatUsd(usd)}${taskNote}${logSuffix}`;
  }

  pi.registerCommand('voice', {
    description: 'Live voice: start [duplex|live], stop, mute, mode <duplex|live>, settings, status, log',
    getArgumentCompletions: prefix => {
      const options = ['start', 'start duplex', 'start live', 'stop', 'mute', 'mode', 'mode duplex', 'mode live', 'settings', 'status', 'log'];
      const matches = options.flatMap(value => value.startsWith(prefix) ? [{ value, label: value }] : []);

      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      currentCtx = ctx;

      if (ctx.mode !== 'tui') return ctx.ui.notify('Voice requires the native Pi TUI', 'warning');

      let sub = args.trim();

      if (!sub) {
        const settings = await resolveSettings(ctx);
        const session = runtime.state.session;
        const active = runtime.isActive();
        const mode = session.tag === 'live' || session.tag === 'connecting' ? session.caps.mode : settings.mode;
        const muted = session.tag === 'live' && session.mic === 'muted';
        const status = active ? `${mode} · ${muted ? 'muted' : 'live'}` : undefined;

        const menuState: { active: boolean; muted: boolean; mode: VoiceMode; status?: string } = {
          active,
          muted,
          mode,
        };

        if (status) menuState.status = status;

        const action = await showVoiceMenu(ctx.ui, menuState);

        if (!action) return;
        sub = action;
      }

      const [verb = '', arg = ''] = sub.split(/\s+/);

      if (verb === 'settings') {
        const result = await showVoiceSettings(ctx.ui, deps.settingsPath, { sessionLive: runtime.isActive() });

        if (!result.saved) return;
        const settings = await resolveSettings(ctx);
        showStrip = settings.showStrip;
        showStatusLine = settings.showStatusLine;

        if (result.restart) await startSession(ctx);

        return;
      }

      if (verb === 'status') {
        const settings = await resolveSettings(ctx);
        ctx.ui.notify(formatStatusSummary(settings, ctx), 'info');

        return;
      }

      if (verb === 'log') {
        const logPath = currentLogPath(ctx);

        if (logPath) {
          ctx.ui.notify(`Voice log: ${logPath}`, 'info');
        } else {
          ctx.ui.notify(`Voice logs: ${resolveVoiceLogDir(deps.logDir ? { logDir: deps.logDir } : undefined)}`, 'info');
        }

        return;
      }

      if (verb === 'mode') {
        if (!arg) {
          const settings = await resolveSettings(ctx);
          const caps = capabilitiesForMode(settings.mode, settings.model || undefined);
          ctx.ui.notify(`Voice mode: ${caps.mode} (${caps.model})`, 'info');

          return;
        }

        if (!isVoiceMode(arg)) {
          ctx.ui.notify('Use /voice mode duplex or /voice mode live', 'warning');

          return;
        }

        try {
          await Effect.runPromise(saveVoiceMode(arg, deps.settingsPath));
        } catch {
          ctx.ui.notify('Could not save voice mode. Check settings file permissions.', 'error');

          return;
        }

        ctx.ui.notify(`Voice mode set to ${arg}.${runtime.isActive() ? ' Restart voice to switch.' : ''}`, 'info');

        return;
      }

      if (verb === 'mute') {
        if (!runtime.toggleMute()) ctx.ui.notify('Voice is not active', 'warning');

        return;
      }

      if (verb === 'stop') {
        await runtime.stop();

        return;
      }

      if (verb === 'start') {
        if (arg && !isVoiceMode(arg)) {
          ctx.ui.notify('Use /voice start duplex or /voice start live', 'warning');

          return;
        }

        if (!arg && runtime.isActive()) {
          await runtime.stop();

          return;
        }

        await startSession(ctx, isVoiceMode(arg) ? arg : undefined);

        return;
      }

      if (runtime.isActive()) {
        await runtime.stop();

        return;
      }

      await startSession(ctx);
    },
  });

  pi.on('session_start', async (_event, ctx) => {
    currentCtx = ctx;
    ctx.ui.setStatus(FOOTER_STATUS_KEY, undefined);
    stopMenu?.();
    stopMenu = subscribeVoiceMenu(pi.events);
    await runtime.stop();
    runtime.clearLastLogPath();
  });

  pi.on('session_shutdown', async () => {
    stopMenu?.();
    stopMenu = undefined;
    await runtime.stop();
    piBridge.dispose();
    currentCtx?.ui.setStatus(FOOTER_STATUS_KEY, undefined);
    currentCtx = undefined;
  });
}
