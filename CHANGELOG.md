# Changelog

## [0.2.0](https://github.com/iurysza/pi-voice/compare/v0.1.0...v0.2.0) (2026-12-26)


### Features

* add Gemini Live (gemini-4-live) as a second voice provider ([996620b](https://github.com/iurysza/pi-voice/commit/996620b07217a3b026a9d6af9996845a52417306))
* **audio:** honor saved input and output devices ([14ee7f6](https://github.com/iurysza/pi-voice/commit/14ee7f69e0494ceb67693f8caea4451da6d18032))
* carry over last 3 Pi session turns into voice startup ([93cac90](https://github.com/iurysza/pi-voice/commit/93cac90ba09cac8e09c4fdec4fccd96bf91b8278))
* **gemini:** add Gemini Live Duplex 1 and Gemini Live 1 support ([fd12dbb](https://github.com/iurysza/pi-voice/commit/fd12dbb95eac77335e764642d1bef70e64b06290))
* **host:** tighten full-duplex playout, soft-mute, and macOS AEC delay guard ([5cdf498](https://github.com/iurysza/pi-voice/commit/5cdf498508480367bda84b5e2fbd91eb66bccb99))
* **openai:** default to gpt-realtime-2.1 with gpt-live-transcribe ([b0ba776](https://github.com/iurysza/pi-voice/commit/b0ba776ae7cd8021c9b47ca61caa5721befafd8d))
* port Rust AEC host, voice strip and mute shortcut from agents2 snapshot ([f4b4d5e](https://github.com/iurysza/pi-voice/commit/f4b4d5ebbb8b6344b1658c9dcdcb7c6636206f3c))
* **quality:** add anti-slop checks ([3488210](https://github.com/iurysza/pi-voice/commit/34882106b0dce8259818909e2fb7b5cb47f76c2e))
* **settings:** simplify v2 settings, sparse overrides, and 1-key mode switching ([e9a6d14](https://github.com/iurysza/pi-voice/commit/e9a6d14eedea077748c8756f1cbfde6e59bf30e7))
* **shell:** add Pi-session-linked voice transcript and debug JSONL log ([5befdbc](https://github.com/iurysza/pi-voice/commit/5befdbc010eb685153457a536632ad2e031c9cce))
* **ui:** render mirrored Braille waveform and central duplex bridge ([1fd17e9](https://github.com/iurysza/pi-voice/commit/1fd17e9d86759d34280706b7c67492118e654322))
* **voice:** inject call transcript summary into Pi session on call end ([105dd1e](https://github.com/iurysza/pi-voice/commit/105dd1ed7c8ad89a98f29db5ea743e90bc69139c))
* **voice:** rebuild v2 Functional Core and Imperative Shell for Gemini Live Interactions ([addea4a](https://github.com/iurysza/pi-voice/commit/addea4a565d100033a560c0a78b4aa42ebce3114))
* **voice:** redesign full-duplex audio pipeline and Live Interactions core ([4391165](https://github.com/iurysza/pi-voice/commit/4391165617c1bb7d7590a09d84d5980608e5518d))


### Bug Fixes

* **ci:** guard release token through env ([a7bc64e](https://github.com/iurysza/pi-voice/commit/a7bc64ee46f9f3ee35584089730575f9b6c1db98))
* **ci:** skip release action without token ([b2dcde4](https://github.com/iurysza/pi-voice/commit/b2dcde423df2408f2794d8ffe8874cc7f1619932))
* **host:** walk ancestors to resolve host binary across hot-reload ([a023c6e](https://github.com/iurysza/pi-voice/commit/a023c6eab7bc48b0159b07693dd7d35b22c68260))
* **install:** support pi install from the Git URL and repair Linux CI ([e1473fb](https://github.com/iurysza/pi-voice/commit/e1473fbb21b514dfd32a47d946ef0c7901370534))
* **ui:** auto-expire separate-clock warning and deduplicate caption labels ([44c2bdf](https://github.com/iurysza/pi-voice/commit/44c2bdf20663e8959b252995e67bf571983faf80))
* **ui:** clean streaming voice replies, card layout, and TUI width safety ([fb84d62](https://github.com/iurysza/pi-voice/commit/fb84d62ea8305dac4c4e0cfc5b8738971579539f))
* **ui:** remove status bar audio glyph and hide tool steps in task pill ([5de2c43](https://github.com/iurysza/pi-voice/commit/5de2c4313786507cc5ef6c6240635e9c7ae0baa9))
* **ui:** simplify strip header and preserve Duplex USD cost on narrow panes ([20cee36](https://github.com/iurysza/pi-voice/commit/20cee36d34ff801e9db914d7fe2a852f3796d6b1))
* update Pi to unblock Undici security updates ([#21](https://github.com/iurysza/pi-voice/issues/21)) ([ee6a069](https://github.com/iurysza/pi-voice/commit/ee6a0697fec16772ae21a4c2ac8ed274a2079741))
* **voice:** harden playout wakeup, session logger, inline sanitizer, and playback backpressure ([130d44c](https://github.com/iurysza/pi-voice/commit/130d44c5a7a8607aaad97a0fb2588dce79a28a22))


### Performance Improvements

* **voice:** optimize hot paths, Rust audio engine, and wire efficiency ([45c5cfe](https://github.com/iurysza/pi-voice/commit/45c5cfe4ed285105f6b0d7e02d017f941fbf4cf8))
