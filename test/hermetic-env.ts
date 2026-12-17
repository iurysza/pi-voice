import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Preloaded by `npm test`. Ensure developer shell API keys and real voice logs are isolated from deterministic tests.
for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY']) delete process.env[key];

const isolatedLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-voice-test-logs-'));

process.env.PI_VOICE_LOG_DIR = isolatedLogDir;

process.on('exit', () => {
  try {
    fs.rmSync(isolatedLogDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on process exit.
  }
});
