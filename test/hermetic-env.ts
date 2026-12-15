// Preloaded by `npm test`. Provider choice reads API keys from the environment, so a developer shell
// with GEMINI_API_KEY would flip `auto` to Gemini and make tests depend on the machine.
for (const key of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) delete process.env[key];
