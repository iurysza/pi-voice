# Pi dependency policy and the 1.5 update

## Current policy

Pi Voice v2 supports Pi `>=1.0.0` and is tested on Pi `1.11.0`.

- The peer range for `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and `@earendil-works/pi-tui` is `>=1.0.0`.
- The matching development dependencies are pinned to `1.11.0` for repeatable builds and tests.
- There is no `PI_VERSION` constant or exact-version startup guard.
- The lockfile contains one copy of Undici, version `8.12.4`.

[`test/dependency-contract.test.ts`](../test/dependency-contract.test.ts) checks the peer ranges, development pins, installed Pi packages, and Undici version. When you update the Pi development pins, update that test and the tested version in the README too.

## Historical: the 1.5 and 1.6 exact pins

This section describes v1. It does not apply to the current code.

[Dependabot run 41224910972](https://github.com/iurysza/pi-voice/actions/runs/41224910972) failed with `security_update_not_possible`. Pi coding-agent 1.4.0 required Undici 8.10.2 exactly, while the reported alerts required at least 8.12.2. Refreshing the lockfile could not get past that parent pin.

Moving the Pi packages to 1.5.0 brought in Undici 8.12.3 without an override. At the time, Pi Voice pinned its Pi peer dependencies exactly and rejected other Pi versions at startup.

Pi Voice later moved its exact pin through 1.5.2 to 1.6.0, which required Undici 8.12.4. The v2 work replaced exact peer pins with the current open range and removed the startup guard.
