import { Effect, Option } from 'effect';
import { THINKING_LEVELS, type ThinkingLevel } from '../../core/live-interactions.ts';
import { DUPLEX_STYLES, effectiveBasePrompt, storedBasePrompt, type DuplexStyle } from '../../core/prompt.ts';
import { GEMINI_VOICES, VOICE_MODES, capabilitiesForMode, type VoiceMode } from '../../core/session.ts';
import { listAudioDevicesAsync, type AudioDeviceInfo } from '../audio-client.ts';
import {
  DEFAULT_SETTINGS,
  DEFAULT_SETTINGS_PATH,
  loadSettings,
  parseIdleTimeoutMin,
  saveVoiceSettings,
  type SaveablePreferences,
  type VoiceSettings,
} from '../settings.ts';
import { ActionMenu, type ActionItem } from './action-menu.ts';
import { OVERLAY_FOOTER, PromptOverlay, presentOverlay, type OverlayUi } from './overlay.ts';

export const VOICE_STYLES = [
  { label: 'Natural', instructions: '' },
  { label: 'Warm conversational', instructions: 'Use a warm, relaxed conversational delivery with natural intonation. Keep replies concise.' },
  { label: 'Calm and concise', instructions: 'Use a calm, even delivery and a measured pace. Be brief and direct, without filler.' },
  { label: 'British older gentleman', instructions: 'Use a British English accent and the delivery of an older gentleman: warm, measured, articulate, and understated. Keep replies concise. Avoid exaggerated mannerisms and do not claim a real age or identity.' },
] as const;

type SettingsUi = OverlayUi & {
  editor(title: string, prefill?: string): Promise<string | undefined>;
  notify(message: string, level?: 'info' | 'warning' | 'error'): void;
};

type DraftPreferences = { -readonly [K in keyof SaveablePreferences]: SaveablePreferences[K] };

type TopLevelAction =
  | 'mode'
  | 'voice'
  | 'conversation'
  | 'audioDevices'
  | 'persona'
  | 'advanced'
  | 'save';

type AudioDeviceAction = 'inputDevice' | 'outputDevice';

type AdvancedAction =
  | 'thinkingLevel'
  | 'idleTimeout'
  | 'googleSearch'
  | 'prompt'
  | 'uiShortcut'
  | 'resetDefaults';

type UiShortcutAction = 'shortcut' | 'showStrip' | 'showStatusLine';

export interface VoiceSettingsResult {
  readonly saved: boolean;
  readonly restart: boolean;
}

export interface VoiceSettingsOptions {
  readonly sessionLive?: boolean;
  readonly listDevices?: () => AudioDeviceInfo | undefined;
}

const DUPLEX_STYLE_DESCRIPTIONS: Readonly<Record<DuplexStyle, string>> = {
  balanced: 'model default backchannel & interruption',
  warm: 'high backchannel, low interruption (attentive listener)',
  sparring: 'high backchannel, high interruption (active critique)',
  quiet: 'low backchannel, low interruption (silent while you speak)',
};

const THINKING_LEVEL_DESCRIPTIONS: Readonly<Record<ThinkingLevel, string>> = {
  low: 'fastest, avoids extra thinking tokens',
  medium: 'balanced reasoning depth',
  high: 'deeper reasoning (higher token cost)',
};

const IDLE_PRESETS = [
  { key: 'o', label: 'Off (0 min)', value: 0, description: 'never auto-stop duplex sessions' },
  { key: '2', label: '2 min [default]', value: 2, description: 'safe cost guard (~$0.18 max idle)' },
  { key: '5', label: '5 min', value: 5, description: 'longer idle guard (~$0.45 max idle)' },
  { key: 't', label: '10 min', value: 10, description: 'longer quiet thinking windows' },
] as const;

function titleCase(value: string): string {
  return value.length === 0 ? value : `${value[0]!.toUpperCase()}${value.slice(1)}`;
}

function onOff(value: boolean): string {
  return value ? 'On' : 'Off';
}

function styleLabel(instructions: string): string {
  return VOICE_STYLES.find(preset => preset.instructions === instructions)?.label ?? 'Custom';
}

function promptLabel(instructions: string): string {
  return storedBasePrompt(instructions) ? 'Custom' : 'Default peer prompt';
}

function idleLabel(minutes: number): string {
  return minutes === 0 ? 'Off' : `${minutes} min`;
}

function audioDevicesSummary(
  draft: Pick<SaveablePreferences, 'inputDevice' | 'outputDevice'>,
  detected: AudioDeviceInfo | undefined,
): string {
  const input = draft.inputDevice || detected?.inputName || '';
  const output = draft.outputDevice || detected?.outputName || '';

  if (!input && !output) return 'System default';

  if (input === 'System default' && output === 'System default') return 'System default';

  return `${input || 'System default'} → ${output || 'System default'}`;
}

function advancedSummary(draft: SaveablePreferences): string {
  return `Thinking ${titleCase(draft.thinkingLevel)} · Idle ${idleLabel(draft.duplexIdleTimeoutMin)} · Search ${onOff(draft.googleSearch)}`;
}

function menu<T>(ui: SettingsUi, title: string, items: readonly ActionItem<T>[], options?: { subtitle?: string; footer?: string }): Promise<T | undefined> {
  return presentOverlay(ui, (theme, done) => new ActionMenu(title, items, theme, done, { footer: OVERLAY_FOOTER, ...options }));
}

function prompt(ui: SettingsUi, title: string, initial: string, subtitle?: string): Promise<string | undefined> {
  return presentOverlay(ui, (theme, done) => new PromptOverlay(title, initial, theme, done, subtitle));
}

function draftFrom(settings: VoiceSettings): DraftPreferences {
  return {
    mode: settings.mode,
    model: settings.model,
    voice: settings.voice,
    thinkingLevel: settings.thinkingLevel,
    duplexStyle: settings.duplexStyle,
    googleSearch: settings.googleSearch,
    duplexIdleTimeoutMin: settings.duplexIdleTimeoutMin,
    inputDevice: settings.inputDevice,
    outputDevice: settings.outputDevice,
    liveInstructions: storedBasePrompt(settings.liveInstructions),
    voiceInstructions: settings.voiceInstructions,
    muteShortcut: settings.muteShortcut,
    showStrip: settings.showStrip,
    showStatusLine: settings.showStatusLine,
  };
}

function applyDraftValues(target: DraftPreferences, source: SaveablePreferences): void {
  target.mode = source.mode;
  target.model = source.model;
  target.voice = source.voice;
  target.thinkingLevel = source.thinkingLevel;
  target.duplexStyle = source.duplexStyle;
  target.googleSearch = source.googleSearch;
  target.duplexIdleTimeoutMin = source.duplexIdleTimeoutMin;
  target.inputDevice = source.inputDevice;
  target.outputDevice = source.outputDevice;
  target.liveInstructions = source.liveInstructions;
  target.voiceInstructions = source.voiceInstructions;
  target.muteShortcut = source.muteShortcut;
  target.showStrip = source.showStrip;
  target.showStatusLine = source.showStatusLine;
}

function sessionFieldsChanged(draft: SaveablePreferences, original: SaveablePreferences): boolean {
  return draft.mode !== original.mode
    || draft.model !== original.model
    || draft.voice !== original.voice
    || draft.thinkingLevel !== original.thinkingLevel
    || draft.duplexStyle !== original.duplexStyle
    || draft.googleSearch !== original.googleSearch
    || draft.duplexIdleTimeoutMin !== original.duplexIdleTimeoutMin
    || draft.inputDevice !== original.inputDevice
    || draft.outputDevice !== original.outputDevice
    || draft.liveInstructions !== original.liveInstructions
    || draft.voiceInstructions !== original.voiceInstructions;
}

function hasDraftChanges(draft: SaveablePreferences, original: SaveablePreferences): boolean {
  return sessionFieldsChanged(draft, original)
    || draft.muteShortcut !== original.muteShortcut
    || draft.showStrip !== original.showStrip
    || draft.showStatusLine !== original.showStatusLine;
}

async function confirmRestart(ui: SettingsUi): Promise<boolean> {
  const choice = await menu<'restart' | 'keep'>(ui, 'Restart Voice?', [
    { key: 'r', label: 'Restart now', description: 'end this session and apply the new settings', value: 'restart' },
    { key: 'k', label: 'Keep editing', description: 'leave the session running', value: 'keep' },
  ], { subtitle: 'These settings take effect only after Voice restarts' });

  return choice === 'restart';
}

async function editAudioDevices(ui: SettingsUi, draft: DraftPreferences, detectedDevices: AudioDeviceInfo | undefined): Promise<void> {
  for (;;) {
    const action = await menu<AudioDeviceAction>(ui, 'Voice › Audio devices', [
      { key: 'i', label: 'Input device', description: draft.inputDevice || detectedDevices?.inputName || 'System default', value: 'inputDevice' },
      { key: 'o', label: 'Output device', description: draft.outputDevice || detectedDevices?.outputName || 'System default', value: 'outputDevice' },
    ], { subtitle: 'Leave empty for system default' });

    if (action === undefined) return;

    if (action === 'inputDevice') {
      const edited = await prompt(ui, 'Voice › Input device', draft.inputDevice, `Leave empty for system default (${detectedDevices?.inputName ?? 'macOS default'}).`);

      if (edited !== undefined) draft.inputDevice = edited.trim();
      continue;
    }

    const edited = await prompt(ui, 'Voice › Output device', draft.outputDevice, `Leave empty for system default (${detectedDevices?.outputName ?? 'macOS default'}).`);

    if (edited !== undefined) draft.outputDevice = edited.trim();
  }
}

async function editUiAndShortcut(ui: SettingsUi, draft: DraftPreferences): Promise<void> {
  for (;;) {
    const action = await menu<UiShortcutAction>(ui, 'Voice › UI & shortcut', [
      { key: 'm', label: 'Mute shortcut', description: `${draft.muteShortcut} (restart Pi to apply)`, value: 'shortcut' },
      { key: 'w', label: 'Voice strip', description: onOff(draft.showStrip), value: 'showStrip' },
      { key: 'l', label: 'Status line', description: onOff(draft.showStatusLine), value: 'showStatusLine' },
    ], { subtitle: 'Controls overlay visibility and mute keybinding' });

    if (action === undefined) return;

    if (action === 'showStrip') {
      draft.showStrip = !draft.showStrip;
      continue;
    }

    if (action === 'showStatusLine') {
      draft.showStatusLine = !draft.showStatusLine;
      continue;
    }

    const edited = await prompt(ui, 'Voice › Mute shortcut', draft.muteShortcut, 'Pi key id such as alt+m (never ctrl+m). Restart Pi to apply.');

    if (edited?.trim()) draft.muteShortcut = edited.trim();
  }
}

async function editAdvanced(ui: SettingsUi, draft: DraftPreferences): Promise<void> {
  for (;;) {
    const thinkingSuffix = draft.thinkingLevel === DEFAULT_SETTINGS.thinkingLevel ? ' [default]' : '';
    const idleSuffix = draft.duplexIdleTimeoutMin === DEFAULT_SETTINGS.duplexIdleTimeoutMin ? ' [default]' : '';

    const action = await menu<AdvancedAction>(ui, 'Voice › Advanced', [
      { key: 't', label: 'Thinking level', description: `${titleCase(draft.thinkingLevel)}${thinkingSuffix}`, value: 'thinkingLevel' },
      { key: 'i', label: 'Duplex idle auto-stop', description: `${idleLabel(draft.duplexIdleTimeoutMin)}${idleSuffix}`, value: 'idleTimeout' },
      { key: 'g', label: 'Google Search', description: onOff(draft.googleSearch), value: 'googleSearch' },
      { key: 'p', label: 'Base prompt', description: promptLabel(draft.liveInstructions), value: 'prompt' },
      { key: 'u', label: 'UI & shortcut', description: `${draft.muteShortcut} · strip ${onOff(draft.showStrip)} · status ${onOff(draft.showStatusLine)}`, value: 'uiShortcut' },
      { key: 'r', label: 'Reset all to defaults', description: 'restore default settings in draft', value: 'resetDefaults' },
    ], { subtitle: 'Power controls · Esc to return' });

    if (action === undefined) return;

    if (action === 'googleSearch') {
      draft.googleSearch = !draft.googleSearch;
      continue;
    }

    if (action === 'thinkingLevel') {
      const picked = await menu<ThinkingLevel>(ui, 'Voice › Thinking level', THINKING_LEVELS.map((level, index) => ({
        key: String(index + 1),
        label: level === DEFAULT_SETTINGS.thinkingLevel ? `${titleCase(level)} [default]` : titleCase(level),
        description: level === draft.thinkingLevel ? `current · ${THINKING_LEVEL_DESCRIPTIONS[level]}` : THINKING_LEVEL_DESCRIPTIONS[level],
        value: level,
      })), { subtitle: 'Controls reasoning depth on Live Interactions' });

      if (picked) draft.thinkingLevel = picked;
      continue;
    }

    if (action === 'idleTimeout') {
      const picked = await menu<string>(ui, 'Voice › Duplex idle auto-stop', [
        ...IDLE_PRESETS.map(preset => ({
          key: preset.key,
          label: preset.value === draft.duplexIdleTimeoutMin ? `${preset.label} (current)` : preset.label,
          description: preset.description,
          value: String(preset.value),
        })),
        { key: 'c', label: 'Custom', description: idleLabel(draft.duplexIdleTimeoutMin), value: 'custom' },
      ], { subtitle: 'Pauses Duplex 1 when quiet and no Pi task is running (0 = off)' });

      if (picked === undefined) continue;

      if (picked !== 'custom') {
        draft.duplexIdleTimeoutMin = Number(picked);
        continue;
      }

      const edited = await prompt(ui, 'Voice › Idle auto-stop (minutes)', String(draft.duplexIdleTimeoutMin), 'Enter 0 to disable or 1..120 minutes.');

      if (edited === undefined) continue;
      const parsed = parseIdleTimeoutMin(edited);

      if (Option.isNone(parsed)) {
        ui.notify(`Enter an integer from 0 to 120. Keeping ${idleLabel(draft.duplexIdleTimeoutMin)}.`, 'warning');
      } else {
        draft.duplexIdleTimeoutMin = parsed.value;
      }

      continue;
    }

    if (action === 'prompt') {
      const edited = await ui.editor('Voice base prompt', effectiveBasePrompt(draft.liveInstructions));

      if (edited !== undefined) draft.liveInstructions = storedBasePrompt(edited);
      continue;
    }

    if (action === 'uiShortcut') {
      await editUiAndShortcut(ui, draft);
      continue;
    }

    applyDraftValues(draft, draftFrom(DEFAULT_SETTINGS));
    ui.notify('Draft reset to defaults. Save changes to persist.', 'info');
  }
}

export async function showVoiceSettings(
  ui: SettingsUi,
  path = DEFAULT_SETTINGS_PATH,
  options: VoiceSettingsOptions = {},
): Promise<VoiceSettingsResult> {
  const sessionLive = options.sessionLive === true;
  const loaded = await Effect.runPromise(loadSettings(path));

  for (const diagnostic of loaded.diagnostics) ui.notify(diagnostic, 'warning');
  const draft = draftFrom(loaded.settings);
  const original: SaveablePreferences = { ...draft };
  const detectedDevices = options.listDevices ? options.listDevices() : await listAudioDevicesAsync();

  for (;;) {
    const caps = capabilitiesForMode(draft.mode, draft.model || undefined);
    const modified = hasDraftChanges(draft, original);

    const modeDescription = draft.mode === 'duplex'
      ? `Duplex (${caps.model} · full-duplex)`
      : `Live (${caps.model} · low-cost / 70+ langs)`;

    const items: ActionItem<TopLevelAction>[] = [
      { key: 'd', label: 'Mode', description: modeDescription, value: 'mode' },
      { key: 'v', label: 'Voice', description: draft.voice, value: 'voice' },
      ...(draft.mode === 'duplex'
        ? [{ key: 'c', label: 'Conversation', description: `${titleCase(draft.duplexStyle)} · ${DUPLEX_STYLE_DESCRIPTIONS[draft.duplexStyle]}`, value: 'conversation' as const }]
        : []),
      { key: 'a', label: 'Audio devices', description: audioDevicesSummary(draft, detectedDevices), value: 'audioDevices' },
      { key: 'p', label: 'Persona', description: styleLabel(draft.voiceInstructions), value: 'persona' },
      { key: 'x', label: 'Advanced ›', description: advancedSummary(draft), value: 'advanced' },
      { key: 's', label: modified ? 'Save changes *' : 'Save changes', description: modified ? '(modified)' : 'no changes', value: 'save' },
    ];

    const action = await menu<TopLevelAction>(ui, 'Voice settings', items, {
      subtitle: sessionLive ? 'Session changes restart a live session' : 'Google Live Interactions · GEMINI_API_KEY from env only',
    });

    if (action === undefined) return { saved: false, restart: false };

    if (action === 'mode') {
      const picked = await menu<VoiceMode>(ui, 'Voice › Mode', VOICE_MODES.map((mode, index) => ({
        key: String(index + 1),
        label: titleCase(mode),
        description: mode === 'duplex'
          ? `${mode === draft.mode ? 'current · ' : ''}gemini-live-duplex-1 · full-duplex overlap ($0.09/min)`
          : `${mode === draft.mode ? 'current · ' : ''}gemini-live-1 · low-cost / 70+ langs (~$0.023/min)`,
        value: mode,
      })), { subtitle: 'Both modes share /v1beta/interactions/live' });

      if (picked) {
        draft.mode = picked;
        draft.model = '';
      }

      continue;
    }

    if (action === 'voice') {
      const picked = await menu<string>(ui, 'Voice › Gemini voice', GEMINI_VOICES.map((voice, index) => ({
        key: String.fromCharCode(97 + index),
        label: voice,
        description: voice === draft.voice ? 'current' : '',
        value: voice,
      })), { subtitle: 'Prebuilt Gemini Live voices' });

      if (picked) draft.voice = picked;
      continue;
    }

    if (action === 'conversation') {
      const picked = await menu<DuplexStyle>(ui, 'Voice › Conversation', DUPLEX_STYLES.map((style, index) => ({
        key: ['b', 'w', 's', 'q'][index]!,
        label: titleCase(style),
        description: style === draft.duplexStyle ? `current · ${DUPLEX_STYLE_DESCRIPTIONS[style]}` : DUPLEX_STYLE_DESCRIPTIONS[style],
        value: style,
      })), { subtitle: 'Uses Google verbatim Backchannel / Interruption tuning blocks' });

      if (picked) draft.duplexStyle = picked;
      continue;
    }

    if (action === 'audioDevices') {
      await editAudioDevices(ui, draft, detectedDevices);
      continue;
    }

    if (action === 'persona') {
      const picked = await menu<string>(ui, 'Voice › Persona', [
        ...VOICE_STYLES.map((preset, index) => ({
          key: ['n', 'w', 'c', 'b'][index]!,
          label: preset.label,
          description: preset.instructions === draft.voiceInstructions ? 'current' : '',
          value: preset.label,
        })),
        { key: 'u', label: 'Custom', description: styleLabel(draft.voiceInstructions) === 'Custom' ? 'current' : '', value: 'Custom' },
      ], { subtitle: 'Optional speaking vibe layered above the peer prompt' });

      if (picked === undefined) continue;

      if (picked === 'Custom') {
        const edited = await ui.editor('Persona instructions', draft.voiceInstructions);

        if (edited !== undefined) draft.voiceInstructions = edited.trim();
      } else {
        const preset = VOICE_STYLES.find(value => value.label === picked);

        if (preset) draft.voiceInstructions = preset.instructions;
      }

      continue;
    }

    if (action === 'advanced') {
      await editAdvanced(ui, draft);
      continue;
    }

    const restart = sessionLive && sessionFieldsChanged(draft, original);

    if (restart && !await confirmRestart(ui)) continue;

    try {
      await Effect.runPromise(saveVoiceSettings(draft, path));

      const notice = restart
        ? 'Voice preferences saved. Restarting.'
        : sessionLive
          ? 'Voice preferences saved.'
          : 'Voice preferences saved. Start /voice to hear the changes.';

      ui.notify(notice, 'info');

      return { saved: true, restart };
    } catch {
      ui.notify('Voice preferences were not saved. Check the settings file for invalid JSON, credentials, or permissions.', 'error');

      return { saved: false, restart: false };
    }
  }
}
