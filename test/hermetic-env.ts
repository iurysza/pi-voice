// Preloaded by `npm test`. Ensure developer shell API keys never leak into deterministic tests.
for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY']) delete process.env[key];
