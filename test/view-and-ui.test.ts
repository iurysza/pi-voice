import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { initialCaptionState, reduceCaptions } from '../src/core/captions.ts';
import { initialSessionState, reduceSession } from '../src/core/session.ts';
import { initialLedgerState, reduceLedger } from '../src/core/task-ledger.ts';
import {
  BRAILLE_QUIET_GLYPH,
  DUPLEX_BRIDGE_ACTIVE,
  DUPLEX_BRIDGE_IDLE,
  brailleWaveformGlyph,
  buildBrailleWaveform,
  emptyAudioLevels,
  isDuplexOverlap,
  projectVoiceStrip,
  quantizeWaveformLevel,
  sampleAudioLevels,
} from '../src/core/view-model.ts';
import { renderDelegation } from '../src/shell/ui/delegation-renderer.ts';
import { showVoiceSettings } from '../src/shell/ui/voice-settings-panel.ts';
import { renderVoiceStrip } from '../src/shell/ui/voice-strip.ts';
import { runScriptedCustom } from './overlay-driver.ts';

const ESC = '\x1b';

const BG_OPEN = `${ESC}[48;2;35;45;38m`;

const BG_CLOSE = `${ESC}[49m`;

const COLOR_SGR: Record<string, string> = {
  dim: '90',
  accent: '36',
  success: '32',
  warning: '33',
  error: '31',
};

const ansiTheme = {
  fg: (color: string, text: string) => `${ESC}[${COLOR_SGR[color] ?? '37'}m${text}${ESC}[39m`,
  bg: (_color: string, text: string) => `${BG_OPEN}${text}${BG_CLOSE}`,
  bold: (text: string) => `${ESC}[1m${text}${ESC}[22m`,
};

function fgOf(color: string, text: string): string {
  return ansiTheme.fg(color, text);
}

const WIDTHS = [10, 20, 40, 60, 72, 80, 120] as const;

function assertLinesFit(lines: readonly string[], width: number, label: string, cardBackground = false): void {
  for (const [index, line] of lines.entries()) {
    assert.equal(/[\r\n]/.test(line), false, `${label} width=${width} line=${index} has newline`);
    const measured = visibleWidth(line);
    assert.ok(measured <= width, `${label} width=${width} line=${index} overflowed (${measured} > ${width})`);

    if (cardBackground && width > 0) {
      assert.ok(line.startsWith(BG_OPEN) && line.endsWith(BG_CLOSE));
      const inner = line.slice(BG_OPEN.length, line.length - BG_CLOSE.length);
      assert.equal(inner.includes(`${ESC}[0m`), false);
    }
  }
}

test('voice strip renders 2-line captions, task step pill, and live cost safely across widths 10..120', () => {
  let session = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  session = reduceSession(session, { tag: 'host_ready' }, 1_050).state;
  session = reduceSession(session, { tag: 'interaction_created', interactionId: 'ix_1' }, 1_100).state;
  session = reduceSession(session, { tag: 'usage_updated', audioSeconds: 102 }, 103_100).state;

  let ledger = reduceLedger(initialLedgerState(), {
    tag: 'tool_call',
    callId: 'c1',
    name: 'pi_run',
    args: { summary: 'Fix tests', request: 'Run vitest' },
  }, 89_100, { midSessionText: false }).state;

  ledger = reduceLedger(ledger, { tag: 'pi_step_started', tool: 'bash', label: 'running vitest' }, 90_000, { midSessionText: false }).state;

  let captions = reduceCaptions(initialCaptionState(), { tag: 'transcript_start', transcriptId: 'u1', source: 'user' }, 100_000);
  captions = reduceCaptions(captions, { tag: 'transcript_delta', transcriptId: 'u1', text: 'Can you run vitest now?', interim: false }, 100_100);
  captions = reduceCaptions(captions, { tag: 'transcript_start', transcriptId: 'm1', source: 'model' }, 100_200);
  captions = reduceCaptions(captions, { tag: 'transcript_delta', transcriptId: 'm1', text: 'Running vitest now, hang on.', interim: false }, 100_300);

  const levels = sampleAudioLevels(emptyAudioLevels(), 0.4, 0.3);
  const view = projectVoiceStrip(session, ledger, captions, levels, { nowMs: 103_100, muteHint: 'alt+m', animations: true });
  assert.ok(view);
  assert.equal(view.taskPill, 'running vitest · 14s');
  assert.equal(view.costReadout, '1m 42s · $0.15');
  assert.equal(view.captions.length, 2);

  for (const width of WIDTHS) {
    const lines = renderVoiceStrip(view, width, 103_100, ansiTheme);
    assertLinesFit(lines, width, 'voice-strip');
  }

  const wide = renderVoiceStrip(view, 96, 103_100, ansiTheme).map(stripTerminalSequences);
  assert.equal(wide.length, 4);
  assert.match(wide[0] ?? '', /running vitest · 14s/);
  assert.match(wide[1] ?? '', /you .*⇄.* pi/);
  assert.match(wide[1] ?? '', /duplex · 1m 42s · \$0\.15/);
  assert.equal(/[▁▂▃▄▅▆▇█]/.test(wide[1] ?? ''), false);
  assert.match(wide[2] ?? '', /You: Can you run vitest now\?/);
  assert.match(wide[3] ?? '', /Voice: Running vitest now, hang on\./);
});

test('braille waveform encodes 2 samples per cell with symmetric levels and asymmetric columns', () => {
  assert.equal(quantizeWaveformLevel(0), 0);
  assert.equal(quantizeWaveformLevel(40), 1);
  assert.equal(quantizeWaveformLevel(120), 2);
  assert.equal(quantizeWaveformLevel(240), 3);

  assert.equal(brailleWaveformGlyph(0, 0), '⠤');
  assert.equal(brailleWaveformGlyph(1, 1), '⠶');
  assert.equal(brailleWaveformGlyph(2, 2), '⣶');
  assert.equal(brailleWaveformGlyph(3, 3), '⣿');

  // Asymmetric left/right column combinations in a single Braille cell.
  assert.equal(brailleWaveformGlyph(0, 3), '⢼');
  assert.equal(brailleWaveformGlyph(3, 0), '⡧');
  assert.equal(brailleWaveformGlyph(1, 3), '⢾');
  assert.equal(brailleWaveformGlyph(3, 1), '⡷');
  assert.equal(brailleWaveformGlyph(1, 2), '⢶');
  assert.equal(brailleWaveformGlyph(2, 1), '⡶');

  const samples = [0, 0, 40, 40, 240, 240, 120, 120, 0, 240];
  const ltr = buildBrailleWaveform(samples, 5, false, 'ltr');
  assert.equal(ltr.map(cell => cell.glyph).join(''), '⠤⠶⣿⣶⢼');
  assert.deepEqual(ltr.map(cell => cell.active), [false, true, true, true, true]);

  const rtl = buildBrailleWaveform(samples, 5, false, 'rtl');
  assert.equal(rtl.map(cell => cell.glyph).join(''), '⡧⣶⣿⠶⠤');
  assert.deepEqual(rtl.map(cell => cell.active), [true, true, true, true, false]);

  const flat = buildBrailleWaveform(samples, 4, true, 'ltr');
  assert.equal(flat.map(cell => cell.glyph).join(''), BRAILLE_QUIET_GLYPH.repeat(4));
  assert.deepEqual(flat.map(cell => cell.active), [false, false, false, false]);
});

test('central duplex bridge switches between idle · and highlighted ⇄ only on simultaneous overlap', () => {
  let session = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  session = reduceSession(session, { tag: 'host_ready' }, 1_050).state;
  session = reduceSession(session, { tag: 'interaction_created', interactionId: 'ix_1' }, 1_100).state;

  const ledger = initialLedgerState();
  const captions = initialCaptionState();
  const opts = { nowMs: 2_000, muteHint: 'alt+m', animations: true };

  // Idle (both silent) -> dim ·
  const idleView = projectVoiceStrip(session, ledger, captions, emptyAudioLevels(), opts);
  assert.ok(idleView);
  const idleRow2 = renderVoiceStrip(idleView, 80, 2_000, ansiTheme)[1] ?? '';
  assert.equal(idleRow2.includes(fgOf('dim', DUPLEX_BRIDGE_IDLE)), true);
  assert.equal(idleRow2.includes(DUPLEX_BRIDGE_ACTIVE), false);

  // Mic only -> dim ·
  const micOnlyLevels = sampleAudioLevels(emptyAudioLevels(), 0.4, 0);
  assert.equal(isDuplexOverlap(micOnlyLevels.micHistory, micOnlyLevels.speakerHistory, true), false);
  const micOnlyView = projectVoiceStrip(session, ledger, captions, micOnlyLevels, opts);
  assert.ok(micOnlyView);
  const micOnlyRow2 = renderVoiceStrip(micOnlyView, 80, 2_000, ansiTheme)[1] ?? '';
  assert.equal(micOnlyRow2.includes(fgOf('dim', DUPLEX_BRIDGE_IDLE)), true);
  assert.equal(micOnlyRow2.includes(fgOf('accent', '⢼')), true);

  // Turn-taking (speaker only on next tick) -> still dim ·
  const turnTakingLevels = sampleAudioLevels(micOnlyLevels, 0, 0.4);
  assert.equal(isDuplexOverlap(turnTakingLevels.micHistory, turnTakingLevels.speakerHistory, true), false);
  const speakerOnlyView = projectVoiceStrip(session, ledger, captions, turnTakingLevels, opts);
  assert.ok(speakerOnlyView);
  const speakerOnlyRow2 = renderVoiceStrip(speakerOnlyView, 80, 2_000, ansiTheme)[1] ?? '';
  assert.equal(speakerOnlyRow2.includes(fgOf('dim', DUPLEX_BRIDGE_IDLE)), true);
  assert.equal(speakerOnlyRow2.includes(fgOf('success', '⡧')), true);

  // Simultaneous mic + speaker overlap -> bold accent ⇄
  const overlapLevels = sampleAudioLevels(turnTakingLevels, 0.45, 0.45);
  assert.equal(isDuplexOverlap(overlapLevels.micHistory, overlapLevels.speakerHistory, true), true);
  const overlapView = projectVoiceStrip(session, ledger, captions, overlapLevels, opts);
  assert.ok(overlapView);
  const overlapRow2 = renderVoiceStrip(overlapView, 80, 2_000, ansiTheme)[1] ?? '';
  assert.equal(overlapRow2.includes(ansiTheme.bold(fgOf('accent', DUPLEX_BRIDGE_ACTIVE))), true);
  assert.equal(overlapRow2.includes(`${ESC}[36m`), true);
  assert.equal(overlapRow2.includes(`${ESC}[32m`), true);
});

test('muted mic shows muted indicator with flat dots while speaker waveform stays live', () => {
  let session = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  session = reduceSession(session, { tag: 'host_ready' }, 1_050).state;
  session = reduceSession(session, { tag: 'interaction_created', interactionId: 'ix_1' }, 1_100).state;
  session = reduceSession(session, { tag: 'toggle_mute' }, 1_200).state;

  const levels = sampleAudioLevels(sampleAudioLevels(emptyAudioLevels(), 0.45, 0.45), 0.45, 0.45);

  const view = projectVoiceStrip(session, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 2_000,
    muteHint: 'alt+m',
    animations: true,
  });

  assert.ok(view);
  assert.equal(view.micMuted, true);

  const styledRow2 = renderVoiceStrip(view, 80, 2_000, ansiTheme)[1] ?? '';
  const plainRow2 = stripTerminalSequences(styledRow2);

  assert.match(plainRow2, /⊘ muted ⠤{6}\s+·\s+⣿⠤{5} pi/);
  assert.equal(styledRow2.includes(`${ESC}[36m`), false);
  assert.equal(styledRow2.includes(fgOf('success', '⣿')), true);
  assert.equal(styledRow2.includes(fgOf('dim', DUPLEX_BRIDGE_IDLE)), true);
  assert.equal(styledRow2.includes(DUPLEX_BRIDGE_ACTIVE), false);
});

test('animations=false renders static quiet dots, idle bridge, and non-spinning marker', () => {
  const connecting = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  const levels = sampleAudioLevels(sampleAudioLevels(emptyAudioLevels(), 0.45, 0.45), 0.45, 0.45);

  const connectingView = projectVoiceStrip(connecting, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 1_500,
    muteHint: 'alt+m',
    animations: false,
  });

  assert.ok(connectingView);
  const connectingLines = renderVoiceStrip(connectingView, 80, 1_500, ansiTheme).map(stripTerminalSequences);
  assert.match(connectingLines[0] ?? '', /voice ◌ connecting/);
  assert.match(connectingLines[1] ?? '', /you ⠤{6}\s+·\s+⠤{6} pi/);
  assert.equal((connectingLines[1] ?? '').includes(DUPLEX_BRIDGE_ACTIVE), false);
});

test('voice strip never overflows across every width 10..120 and degrades gracefully', () => {
  let live = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  live = reduceSession(live, { tag: 'host_ready' }, 1_050).state;
  live = reduceSession(live, { tag: 'interaction_created', interactionId: 'ix_1' }, 1_100).state;
  const muted = reduceSession(live, { tag: 'toggle_mute' }, 1_200).state;

  let levels = emptyAudioLevels();

  for (let tick = 0; tick < 12; tick += 1) {
    levels = sampleAudioLevels(levels, 0.1 + (tick % 4) * 0.12, 0.4 - (tick % 4) * 0.1);
  }

  const liveView = projectVoiceStrip(live, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 25_000,
    muteHint: 'alt+m',
    animations: true,
  });

  const mutedView = projectVoiceStrip(muted, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 25_000,
    muteHint: 'alt+m',
    animations: true,
  });

  assert.ok(liveView);
  assert.ok(mutedView);

  for (let width = 10; width <= 120; width += 1) {
    assertLinesFit(renderVoiceStrip(liveView, width, 25_000, ansiTheme), width, 'live-overlap');
    assertLinesFit(renderVoiceStrip(mutedView, width, 25_000, ansiTheme), width, 'muted-speaking');
  }

  // Waveform shrinks first while keeping labels around width 24, then drops labels cleanly at width 14 / 10.
  const row2At24 = stripTerminalSequences(renderVoiceStrip(liveView, 24, 25_000, ansiTheme)[1] ?? '');
  assert.match(row2At24, /you .{4}  ⇄  .{4} pi/);
  assert.equal(row2At24.includes('…'), false);

  const row2At10 = stripTerminalSequences(renderVoiceStrip(liveView, 10, 25_000, ansiTheme)[1] ?? '');
  assert.equal(row2At10.includes('you'), false);
  assert.equal(row2At10.includes('pi'), false);
  assert.equal(row2At10.includes('…'), false);
  assert.equal(row2At10.includes(DUPLEX_BRIDGE_ACTIVE), true);

  const mutedRow2At10 = stripTerminalSequences(renderVoiceStrip(mutedView, 10, 25_000, ansiTheme)[1] ?? '');
  assert.equal(mutedRow2At10.includes('⊘'), true);
  assert.equal(mutedRow2At10.includes('…'), false);
});

test('delegation cards render normal and steered tasks cleanly across widths 10..120', () => {
  const hints = { keyText: () => '', keyHint: () => '' };

  const cards = [
    {
      role: 'custom' as const,
      customType: 'pi-voice.delegation',
      content: 'Update src/core/session.ts and verify tests pass.\nSecond line with emoji 🎙️.',
      display: true,
      details: { taskId: 't1', summary: 'Update session reducer', model: 'gemini-live-duplex-1' },
      timestamp: 0,
    },
    {
      role: 'custom' as const,
      customType: 'pi-voice.delegation',
      content: 'Use bun instead of npm',
      display: true,
      details: { taskId: 't1', summary: 'Steer t1 (v2)', steered: true, model: 'gemini-live-duplex-1' },
      timestamp: 1,
    },
  ];

  for (const card of cards) {
    for (const width of WIDTHS) {
      for (const expanded of [false, true]) {
        const lines = renderDelegation(card, { expanded, outputPad: 1, ...hints }, ansiTheme).render(width);
        assertLinesFit(lines, width, `delegation(expanded=${expanded})`, true);
      }
    }
  }
});

test('settings panel exposes Duplex-native controls with zero dead VAD or OpenAI rows and saves cleanly', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-panel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ halfDuplex: true, vadThreshold: 0.5, voice: 'Aoede' }));

  const ui = {
    overlayKeys: ['g', 'a'], // toggle Google Search, then Save changes
    overlayFrames: [] as string[][],
    notices: [] as Array<{ message: string; level: string }>,
    async custom<A>(factory: Parameters<typeof runScriptedCustom<A>>[0], options?: { overlay?: boolean }) {
      return runScriptedCustom(factory, options, this);
    },
    async editor() { return undefined; },
    notify(message: string, level = 'info') { this.notices.push({ message, level }); },
  };

  const result = await showVoiceSettings(ui, settingsPath, { sessionLive: false });
  assert.equal(result.saved, true);

  const firstFrame = (ui.overlayFrames[0] ?? []).map(stripTerminalSequences).join('\n');
  assert.match(firstFrame, /Mode/);
  assert.match(firstFrame, /Thinking level/);
  assert.match(firstFrame, /Duplex style/);
  assert.match(firstFrame, /Google Search/);
  assert.match(firstFrame, /Duplex idle auto-stop/);
  assert.equal(/Speech threshold|Echo guard|Playback padding|Provider/.test(firstFrame), false);

  const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
  assert.equal(saved.googleSearch, true);
  assert.equal('halfDuplex' in saved, false);
  assert.equal('vadThreshold' in saved, false);
});
