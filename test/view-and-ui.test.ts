import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { initialCaptionState, reduceCaptions } from '../src/core/captions.ts';
import { initialSessionState, reduceSession } from '../src/core/session.ts';
import { initialLedgerState, reduceLedger } from '../src/core/task-ledger.ts';
import { emptyAudioLevels, projectVoiceStrip, sampleAudioLevels } from '../src/core/view-model.ts';
import { renderDelegation } from '../src/shell/ui/delegation-renderer.ts';
import { showVoiceSettings } from '../src/shell/ui/voice-settings-panel.ts';
import { renderVoiceStrip } from '../src/shell/ui/voice-strip.ts';
import { runScriptedCustom } from './overlay-driver.ts';

const ESC = '\x1b';

const BG_OPEN = `${ESC}[48;2;35;45;38m`;

const BG_CLOSE = `${ESC}[49m`;

const ansiTheme = {
  fg: (_color: string, text: string) => `${ESC}[38;2;200;200;200m${text}${ESC}[39m`,
  bg: (_color: string, text: string) => `${BG_OPEN}${text}${BG_CLOSE}`,
  bold: (text: string) => `${ESC}[1m${text}${ESC}[22m`,
};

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
  assert.match(wide[1] ?? '', /duplex · 1m 42s · \$0\.15/);
  assert.match(wide[2] ?? '', /You: Can you run vitest now\?/);
  assert.match(wide[3] ?? '', /Voice: Running vitest now, hang on\./);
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
