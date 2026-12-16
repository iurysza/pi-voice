import { Context, Effect, Layer, Option, Redacted } from 'effect';
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { truncateToWidth } from '@earendil-works/pi-tui';
import { FOOTER_STATUS_KEY, echoTailMs, errorMessage, initialState, isError, statusLine, statusPresentation, type StatusPresentation, type VoiceState } from '../src/domain.ts';
import { delegationContentForModel, displayedReply, displayedStreamingReply, parseDelegation, voiceReply, DELEGATION_CUSTOM_TYPE, isVoiceDelegationMessage, isVoiceDelegationTurn } from '../src/delegation.ts';
import { createFooterSlotRegistration } from '../src/footer-slot.ts';
import { subscribeVoiceMenu } from '../src/menu-contribution.ts';
import { voiceInstructions } from '../src/prompt.ts';
import { sessionCarryoverMessages } from '../src/context-carryover.ts';
import { showVoiceMenu } from '../src/voice-menu.ts';
import { showVoiceSettings } from '../src/voice-settings-panel.ts';
import { loadSettings, readMuteShortcutSync, resolveSession, saveVoiceModel, saveVoiceProvider, type VoiceSettings } from '../src/settings.ts';
import { GEMINI_MODELS, OPENAI_MODELS, PROVIDER_PROFILES, isProvider, providerKey, type Provider } from '../src/providers.ts';
import { acquireGeminiLiveSession } from '../src/gemini-live.ts';
import { acquireOpenAiLiveSession } from '../src/openai-live.ts';
import { stripModelFor } from '../src/strip-model.ts';
import { stripWidget, type VoiceStripModel } from '../src/voice-strip.ts';
import { acquireFakeMedia, acquireMedia, resolveAudioHost, type Media } from '../src/media.ts';
import { acquireFakeVoiceSession, capabilitiesFor, type CreateSocket, type VoiceSession } from '../src/voice-session.ts';
import { NativeRuntime } from '../src/native-runtime.ts';
import { VoiceLoop, type Host } from '../src/session.ts';
import { extractLastAssistantMessage, extractSpeakableAssistant } from '../src/text.ts';
import { BACKEND_ENTRY_TYPE, renderBackend, renderDelegation, sanitizeInline } from '../src/delegation-renderer.ts';

export interface VoiceDependencies {
  readonly media?: Media;
  readonly session?: VoiceSession;
  readonly createSocket?: CreateSocket;
  readonly apiKey?: Redacted.Redacted<string>;
  readonly settings?: VoiceSettings;
  readonly settingsPath?: string;
  readonly fake?: boolean;
}

class VoiceResources extends Context.Service<VoiceResources, { media: Media; session: VoiceSession; loop: VoiceLoop }>()('pi-voice/VoiceResources') {}

function envKey(provider: Provider): Redacted.Redacted<string> | undefined {
  const value = providerKey(provider);

  return value ? Redacted.make(value) : undefined;
}

function statusWidget(presentation: StatusPresentation) {
  const label = sanitizeInline(presentation.label);

  return (_tui: { requestRender(): void }, theme: Theme) => ({
    render: (width: number) => (width <= 0 ? [] : [truncateToWidth(theme.fg(presentation.role, `${presentation.glyph}  ${label}`), width, '…')]),
    invalidate() {},
  });
}

type Publish = (ctx: ExtensionContext, state: VoiceState | undefined) => void;

type ActiveSessionMeta = { readonly provider: Provider; readonly model: string };

function hostFor(ctx: ExtensionContext, pi: ExtensionAPI, publish: Publish, meta: () => ActiveSessionMeta | undefined): Host {
  return {
    sendDelegation(text) {
      try {
        const parsed = parseDelegation(text);

        if (Option.isNone(parsed)) {
          ctx.ui.notify('Voice handoff was not wrapped as a realtime delegation', 'warning');

          return;
        }

        const busy = ctx.hasPendingMessages() || !ctx.isIdle();
        const options = busy ? { triggerTurn: true as const, deliverAs: 'followUp' as const } : { triggerTurn: true as const };
        const sessionMeta = meta();

        const details: { request: string; summary?: string; source: typeof parsed.value.source; provider?: Provider; model?: string } = {
          request: parsed.value.request,
          source: parsed.value.source,
        };

        if (parsed.value.summary) details.summary = parsed.value.summary;

        if (sessionMeta) {
          details.provider = sessionMeta.provider;
          details.model = sessionMeta.model;
        }

        pi.sendMessage({
          customType: DELEGATION_CUSTOM_TYPE,
          content: text,
          display: true,
          details,
        }, options);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : 'Voice handoff failed', 'error');
      }
    },
    setStatus(state) { publish(ctx, state); },
    notify(message, level) { ctx.ui.notify(message, level); },
    endSession() { /* bound after startVoice */ },
    retryOnce() { /* bound after startVoice */ },
  };
}

export default function voiceExtension(pi: ExtensionAPI, dependencies: VoiceDependencies = {}) {
  pi.registerMessageRenderer(DELEGATION_CUSTOM_TYPE, renderDelegation);
  pi.registerEntryRenderer(BACKEND_ENTRY_TYPE, renderBackend);
  pi.registerMarkdownTransformer?.((markdown, context) => displayedStreamingReply(markdown, context.isStreaming), { messageTypes: ['assistant'] });
  const footerSlot = createFooterSlotRegistration(pi.events, FOOTER_STATUS_KEY, 90, 'aux');
  let stopMenu: (() => void) | undefined;
  let lifetime: NativeRuntime<VoiceResources> | undefined;
  let loop: VoiceLoop | undefined;
  let currentCtx: ExtensionContext | undefined;
  const pendingSettlements: Array<{ owner: VoiceLoop | undefined; text: string }> = [];
  // Preserves raw <voice_result> text across message_end in-place replacement so agent_end keeps summary & exact answer.
  const rawVoiceReplies = new WeakMap<object, string>();
  let turnIsVoice = false;
  let replyStreaming = false;
  let turnOwner: VoiceLoop | undefined;
  let activeSession: ActiveSessionMeta | undefined;
  let closing: Promise<void> | undefined;
  let startToken = 0;
  let startupRetryUsed = false;
  // Set by /voice start <provider> for this Pi session; cleared by /voice provider.
  let lastProvider: Provider | undefined;
  let showBackendMessages = false;
  let showStatusLine = true;
  let showStrip = true;
  let muteHint: string | null = null;
  let currentModel: VoiceStripModel | undefined;
  let stripMounted = false;
  let requestStripRender: (() => void) | undefined;
  let lastFooterStatus: string | undefined;
  let lastFooterCtx: ExtensionContext | undefined;

  function unmountStrip(ctx: ExtensionContext): void {
    if (stripMounted) ctx.ui.setWidget(FOOTER_STATUS_KEY, undefined);
    stripMounted = false;
    requestStripRender = undefined;
  }

  function publishStatus(ctx: ExtensionContext, state: VoiceState | undefined): void {
    const presentation = state ? statusPresentation(state) : undefined;
    const footerValue = presentation ? ctx.ui.theme.fg(presentation.role, presentation.glyph) : undefined;

    if (ctx !== lastFooterCtx || footerValue !== lastFooterStatus) {
      lastFooterCtx = ctx;
      lastFooterStatus = footerValue;
      ctx.ui.setStatus(FOOTER_STATUS_KEY, footerValue);
    }

    const baseStripOptions = {
      now: Date.now(),
      muteHint,
      animations: process.env.PI_VOICE_REDUCED_MOTION !== '1',
      streaming: replyStreaming,
      previous: currentModel,
    };

    const stripOptions = activeSession?.model
      ? { ...baseStripOptions, providerLabel: activeSession.model }
      : baseStripOptions;

    currentModel = state && showStrip
      ? stripModelFor(state, stripOptions)
      : undefined;

    if (presentation && showStrip && currentModel) {
      if (!stripMounted) {
        const inner = stripWidget(() => currentModel);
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
      } else requestStripRender?.();

      return;
    }

    unmountStrip(ctx);
    ctx.ui.setWidget(FOOTER_STATUS_KEY, presentation && showStatusLine ? statusWidget(presentation) : undefined);
  }

  function toggleMute(ctx: ExtensionContext): void {
    if (!loop || (loop.state.phase !== 'active' && loop.state.phase !== 'starting')) {
      ctx.ui.notify('Start voice mode before muting', 'warning');

      return;
    }

    loop.mute();
  }

  function registerMuteShortcut(): void {
    const key = dependencies.settings?.muteShortcut ?? readMuteShortcutSync(dependencies.settingsPath);
    muteHint = key;

    try {
      // SAFETY: the key id is user text; Pi's registerShortcut throws on one it cannot parse and the catch below handles that.
      pi.registerShortcut(key as Parameters<ExtensionAPI['registerShortcut']>[0], {
        description: 'Mute or unmute voice mode',
        handler: ctx => { toggleMute(ctx); },
      });
    } catch (error) {
      muteHint = null;
      console.warn(`pi-voice: could not register mute shortcut "${key}": ${error instanceof Error ? error.message : 'invalid key'}`);
    }
  }

  registerMuteShortcut();

  function applyRuntimeSettings(settings: VoiceSettings): void {
    showBackendMessages = settings.showBackendMessages;
    showStatusLine = settings.showStatusLine;
    showStrip = settings.showStrip;
  }

  function closeVoice(intent: 'stop' | 'abandon' = 'abandon'): Promise<void> {
    if (closing) return closing;
    const currentLoop = loop;
    const currentLifetime = lifetime;
    loop = undefined;
    lifetime = undefined;
    activeSession = undefined;
    pendingSettlements.length = 0;
    turnIsVoice = false;
    replyStreaming = false;
    // Keep the in-flight turn's owner until agent_end, even across voice restarts.
    closing = (async () => {
      try {
        if (intent === 'stop') currentLoop?.requestStop();
        else currentLoop?.abandon();
        currentLoop?.detach();
        await currentLifetime?.close();
        currentLoop?.finishStop();

        if (currentCtx) publishStatus(currentCtx, currentLoop?.state);
      } finally {
        closing = undefined;
      }
    })();

    return closing;
  }

  async function startVoice(ctx: ExtensionContext, mode: 'toggle' | 'replace' = 'toggle', providerOverride?: Provider) {
    const token = ++startToken;

    if (mode === 'toggle' && loop && (loop.state.phase === 'active' || loop.state.phase === 'starting')) {
      await closeVoice('stop');

      return;
    }

    await closeVoice('abandon');

    if (token !== startToken) return;

    const loaded = dependencies.settings
      ? { path: 'injected', loaded: true, settings: dependencies.settings, diagnostics: [] }
      : await Effect.runPromise(loadSettings(dependencies.settingsPath));

    for (const diagnostic of loaded.diagnostics) ctx.ui.notify(diagnostic, 'warning');
    const settings = loaded.settings;
    applyRuntimeSettings(settings);
    const fake = dependencies.fake === true || process.env.PI_VOICE_TRANSPORT === 'fake' || Boolean(dependencies.media && dependencies.session);
    const resolved = resolveSession(settings, providerOverride ?? lastProvider);
    lastProvider = providerOverride ?? lastProvider;

    for (const note of resolved.notes) ctx.ui.notify(note, 'warning');
    const capabilities = dependencies.session?.capabilities ?? capabilitiesFor(resolved.provider, resolved.model);

    const instructions = voiceInstructions(settings.voiceInstructions, settings.liveInstructions, {
      enabled: capabilities.fullDuplex,
      style: settings.duplexStyle,
    });

    // Read the branch at each start so a restart or retry carries the latest turns.
    const carryover = sessionCarryoverMessages(ctx);
    const apiKey = dependencies.apiKey ?? envKey(resolved.provider);
    activeSession = { provider: resolved.provider, model: resolved.model };
    const host = hostFor(ctx, pi, publishStatus, () => activeSession);
    host.endSession = () => { void closeVoice(); };

    host.retryOnce = () => {
      if (startupRetryUsed) return;
      startupRetryUsed = true;
      void closeVoice().then(() => {
        if (currentCtx) return startVoice(currentCtx, 'toggle', resolved.provider);
      });
    };

    const audioHost = resolveAudioHost(settings.audioHost);
    const agentTurnRunning = !ctx.isIdle() || ctx.hasPendingMessages();

    const active = new NativeRuntime(Layer.effect(VoiceResources, Effect.gen(function* () {
      const media = dependencies.media ?? (fake
        ? yield* acquireFakeMedia(capabilities.captureSampleRate)
        : yield* acquireMedia(audioHost, {
          captureCommand: settings.captureCommand,
          playbackCommand: settings.playbackCommand,
          playbackPaddingMs: settings.playbackPaddingMs,
          captureRate: capabilities.captureSampleRate,
          maxPlayoutMs: capabilities.maxPlayoutMs,
        }));

      const commonOptions = {
        apiKey: apiKey ?? Redacted.make(''),
        model: resolved.model,
        voice: resolved.voice,
        instructions,
        wsUrl: resolved.wsUrl,
        turnDetection: settings,
      };

      const geminiOptions: Parameters<typeof acquireGeminiLiveSession>[0] = {
        ...commonOptions,
        thinkingLevel: settings.thinkingLevel,
        googleSearch: settings.googleSearch,
        inputSampleRate: media.captureSampleRate,
      };

      const openAiOptions: Parameters<typeof acquireOpenAiLiveSession>[0] = { ...commonOptions };

      if (dependencies.createSocket) {
        Object.assign(geminiOptions, { createSocket: dependencies.createSocket });
        Object.assign(openAiOptions, { createSocket: dependencies.createSocket });
      }

      const liveSession = resolved.provider === 'gemini'
        ? acquireGeminiLiveSession(geminiOptions)
        : acquireOpenAiLiveSession(openAiOptions);

      const voiceSession = dependencies.session ?? (fake ? yield* acquireFakeVoiceSession(capabilities) : yield* liveSession);

      const next = new VoiceLoop(media, voiceSession, host, initialState(), settings.interruptResponse, {
        mode: settings.echoGuard,
        tailMs: echoTailMs(settings.playbackPaddingMs),
      }, !fake && audioHost.kind === 'helper');

      yield* Effect.acquireRelease(Effect.sync(() => {
        next.attach();
        next.begin({ agentTurnRunning, startupRetry: startupRetryUsed ? 'used' : 'available' });
        next.markBackend();

        return next;
      }), resource => Effect.sync(() => resource.detach()));

      const startOptions: {
        instructions: string;
        voice: string;
        model: string;
        carryover?: typeof carryover;
      } = { instructions, voice: resolved.voice, model: resolved.model };

      if (carryover.length > 0) startOptions.carryover = carryover;
      yield* Effect.promise(() => voiceSession.start(startOptions));

      return VoiceResources.of({ media, session: voiceSession, loop: next });
    })));

    lifetime = active;

    try {
      const resources = await active.run(VoiceResources.use(Effect.succeed));

      if (token !== startToken || active.closed) {
        await active.close();

        if (lifetime === active) lifetime = undefined;

        return;
      }

      loop = resources.loop;
      loop.armStartup();
      publishStatus(ctx, loop.state);
      void active.run(Effect.never).catch(error => {
        if (active.closed || active !== lifetime) return;
        const message = errorMessage(isError(error) ? error : new Error('Voice session failed'));
        ctx.ui.notify(message, 'error');
        void closeVoice();
      });
    } catch (error) {
      await active.close();

      if (lifetime === active) lifetime = undefined;
      ctx.ui.notify(errorMessage(isError(error) ? error : new Error('Voice failed to start')), 'error');
    }
  }

  const modelCompletions = ['model', 'model default', ...GEMINI_MODELS.map(preset => `model ${preset.id}`), ...OPENAI_MODELS.map(preset => `model ${preset.id}`)];

  pi.registerCommand('voice', {
    description: 'Live voice: start [openai|gemini], stop, mute, provider <auto|openai|gemini>, model <id|default>, or settings',
    getArgumentCompletions: prefix => {
      const items = ['start', 'start openai', 'start gemini', 'stop', 'mute', 'provider', 'provider auto', 'provider openai', 'provider gemini', ...modelCompletions, 'settings'].flatMap(value => value.startsWith(prefix) ? [{ value, label: value }] : []);

      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      currentCtx = ctx;
      let sub = args.trim();

      if (ctx.mode !== 'tui') return ctx.ui.notify('Voice requires the native Pi TUI', 'warning');

      if (!sub) {
        const active = Boolean(loop && (loop.state.phase === 'active' || loop.state.phase === 'starting'));
        const status = loop ? statusLine(loop.state) : undefined;

        const menuOptions: { active: boolean; muted: boolean; status?: string } = {
          active,
          muted: loop?.state.microphoneMuted === true,
        };

        if (status) menuOptions.status = status;

        const action = await showVoiceMenu(ctx.ui, menuOptions);

        if (!action) return;
        sub = action;
      }

      if (sub === 'settings') {
        const sessionLive = Boolean(loop && (loop.state.phase === 'active' || loop.state.phase === 'starting'));
        const result = await showVoiceSettings(ctx.ui, dependencies.settingsPath, { sessionLive });

        if (!result.saved) return;

        if (!dependencies.settings) {
          const loaded = await Effect.runPromise(loadSettings(dependencies.settingsPath));
          applyRuntimeSettings(loaded.settings);
        }

        if (currentCtx && loop) publishStatus(currentCtx, loop.state);

        if (result.restart) {
          startupRetryUsed = false;
          await startVoice(ctx, 'replace');
        }

        return;
      }

      const [verb = '', arg = ''] = sub.split(/\s+/);

      if (verb === 'provider') {
        if (!arg) {
          const loaded = dependencies.settings ?? (await Effect.runPromise(loadSettings(dependencies.settingsPath))).settings;
          const active = resolveSession(loaded, lastProvider);

          return ctx.ui.notify(`Voice provider: ${loaded.provider} (next session uses ${PROVIDER_PROFILES[active.provider].label}, ${active.model}, voice ${active.voice})`, 'info');
        }

        if (arg !== 'auto' && !isProvider(arg)) return ctx.ui.notify('Use /voice provider auto, openai or gemini', 'warning');

        try {
          await Effect.runPromise(saveVoiceProvider(arg, dependencies.settingsPath));
        } catch (error) {
          return ctx.ui.notify(errorMessage(isError(error) ? error : new Error('Could not save the voice provider')), 'error');
        }

        lastProvider = undefined;
        const live = Boolean(loop && (loop.state.phase === 'active' || loop.state.phase === 'starting'));
        ctx.ui.notify(`Voice provider set to ${arg}.${live ? ' Restart voice to switch.' : ''}`, 'info');

        return;
      }

      if (verb === 'model') {
        if (!arg) {
          const loaded = dependencies.settings ?? (await Effect.runPromise(loadSettings(dependencies.settingsPath))).settings;
          const active = resolveSession(loaded, lastProvider);
          const configured = loaded.model || 'default';

          return ctx.ui.notify(`Voice model: ${configured} (next session uses ${PROVIDER_PROFILES[active.provider].label}, ${active.model}, voice ${active.voice})`, 'info');
        }

        const nextModel = arg === 'default' || arg === 'auto' ? '' : arg.replace(/^models\//, '');

        try {
          await Effect.runPromise(saveVoiceModel(nextModel, dependencies.settingsPath));
        } catch (error) {
          return ctx.ui.notify(errorMessage(isError(error) ? error : new Error('Could not save the voice model')), 'error');
        }

        const live = Boolean(loop && (loop.state.phase === 'active' || loop.state.phase === 'starting'));
        ctx.ui.notify(`Voice model set to ${nextModel || 'provider default'}.${live ? ' Restart voice to switch.' : ''}`, 'info');

        return;
      }

      if (verb === 'start') {
        if (arg && !isProvider(arg)) return ctx.ui.notify('Use /voice start openai or /voice start gemini', 'warning');
        startupRetryUsed = false;
        await startVoice(ctx, arg ? 'replace' : 'toggle', isProvider(arg) ? arg : undefined);

        return;
      }

      if (sub === 'mute') {
        if (!loop || (loop.state.phase !== 'active' && loop.state.phase !== 'starting')) return ctx.ui.notify('Voice is not active', 'warning');
        loop.mute();

        return;
      }

      if (sub === 'stop') {
        startupRetryUsed = false;
        await closeVoice('stop');

        return;
      }

      startupRetryUsed = false;
      await startVoice(ctx);
    },
  });

  pi.on('session_start', async (_event, ctx) => {
    currentCtx = ctx;
    lastFooterCtx = undefined;
    lastFooterStatus = undefined;
    startupRetryUsed = false;
    stopMenu?.();
    stopMenu = subscribeVoiceMenu(pi.events);
    footerSlot.register();
    await closeVoice();
    turnOwner = undefined;
  });
  pi.on('input', (event, ctx) => {
    currentCtx = ctx;

    if (event.source !== 'interactive') return;

    turnIsVoice = false;
    replyStreaming = false;

    if (!loop || loop.state.phase !== 'active') return;

    loop.typed(event.text);

    return undefined;
  });
  pi.on('context', event => {
    const offer = turnIsVoice && loop?.state.phase === 'active';
    let lastIndex = -1;

    event.messages.forEach((message, index) => {
      // Pi already types these messages. Narrow its string-or-block content without decoding or dropping host fields.
      // oxlint-disable-next-line anti-slop/no-runtime-typeof
      if (message.role === 'custom' && message.customType === DELEGATION_CUSTOM_TYPE && typeof message.content === 'string') lastIndex = index;
    });

    let changed = false;

    const messages = event.messages.map((message, index) => {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Pi's typed content union needs string narrowing only
      if (message.role !== 'custom' || message.customType !== DELEGATION_CUSTOM_TYPE || typeof message.content !== 'string') return message;

      const content = delegationContentForModel(message.content, offer && index === lastIndex);

      if (content === message.content) return message;

      changed = true;

      return { ...message, content };
    });

    return changed ? { messages } : undefined;
  });
  pi.on('message_start', event => {
    if (!isVoiceDelegationMessage(event.message)) {
      if (event.message.role === 'user') {
        turnIsVoice = false;
        replyStreaming = false;
      } else if (event.message.role === 'assistant' && turnIsVoice) {
        replyStreaming = true;

        if (currentCtx && loop) publishStatus(currentCtx, loop.state);
      }

      return;
    }

    turnIsVoice = true;
    replyStreaming = false;
    turnOwner = loop;
  });
  pi.on('message_end', event => {
    // The model ends voice turns with a <voice_result> block. Capture raw text for agent_end before hiding tags in the transcript.
    const message = event.message;

    if (message.role === 'assistant' && replyStreaming) {
      replyStreaming = false;

      if (currentCtx && loop) publishStatus(currentCtx, loop.state);
    }

    if (message.role !== 'assistant' || !Array.isArray(message.content)) return undefined;

    let changed = false;
    const rawParts: string[] = [];

    const content = message.content.map(part => {
      if (part.type !== 'text') return part;

      if (part.text) rawParts.push(part.text);

      if (!part.text.includes('<voice_result')) return part;
      const cleaned = displayedReply(part.text);

      if (cleaned === part.text) return part;
      changed = true;

      return { ...part, text: cleaned };
    });

    if (changed) {
      rawVoiceReplies.set(message, rawParts.join('\n\n'));

      return { message: { ...message, content } };
    }

    return undefined;
  });
  pi.on('agent_end', event => {
    const marked = turnIsVoice || isVoiceDelegationTurn(event);
    const owner = turnOwner ?? loop;
    turnIsVoice = false;
    replyStreaming = false;
    turnOwner = undefined;

    const extracted = extractSpeakableAssistant(event);
    const lastAssistant = extractLastAssistantMessage(event);
    const savedRaw = lastAssistant ? rawVoiceReplies.get(lastAssistant) : undefined;
    const speakable = extracted === undefined ? undefined : (savedRaw ?? extracted);

    if (marked) {
      pendingSettlements.push({ owner, text: speakable ?? '' });

      return;
    }

    const pending = pendingSettlements.at(-1);

    if (!pending || speakable === undefined) return;

    pending.text = speakable;
  });
  pi.on('agent_settled', (_event, ctx) => {
    currentCtx = ctx;

    if (!loop) {
      pendingSettlements.length = 0;

      return;
    }

    while (pendingSettlements.length > 0) {
      const pending = pendingSettlements.shift();

      if (!pending || pending.owner !== loop) continue;

      const reply = pending.text ? voiceReply(pending.text) : undefined;

      if (showBackendMessages && reply) {
        pi.appendEntry(BACKEND_ENTRY_TYPE, reply.summary
          ? { answer: reply.answer, summary: reply.summary, returnedToVoice: reply.returnedToVoice }
          : { answer: reply.answer, returnedToVoice: reply.returnedToVoice });
      }

      loop.settled(reply?.returnedToVoice ? reply.answer : '');
    }
  });
  pi.on('session_shutdown', async () => {
    stopMenu?.();
    stopMenu = undefined;
    await closeVoice();
    turnOwner = undefined;
    footerSlot.dispose();
    lastFooterCtx = undefined;
    lastFooterStatus = undefined;
    currentCtx = undefined;
  });
}
