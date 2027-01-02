# Contributing to Morning Signal

Morning Signal is an open-source engine for generating a daily briefing podcast — Claude (with web search) writes the script, a TTS engine narrates it, and the MP3 + RSS feed publish to S3. Bug reports, PRs, and design discussion are all welcome. Issues that reproduce on a fresh `pip install` get prioritized.

## Quick start

```bash
git clone https://github.com/nousergon/morning-signal.git
cd morning-signal
python3 -m venv .venv && source .venv/bin/activate
pip install -e ".[dev,google]"
pytest
```

You should see the suite (250+ tests) pass with coverage above the 80% gate. `[google]` pulls in the optional Google Chirp3 HD TTS engine; the default Amazon Polly path needs no extra.

To run the pipeline locally without publishing:

```bash
morning-signal init                 # interactive setup (AWS, Anthropic key, S3, scheduler)
morning-signal generate --script-only   # generate a script, no TTS / no upload
morning-signal generate --no-publish    # generate audio too, but don't upload to S3
```

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the pipeline map and module guide.

## What to work on

The two **most-wanted** contributions both chip away at the same goal — letting someone run Morning Signal with **only an Anthropic key, no AWS or GCP account**:

- **[#60 — Local/offline TTS engine](https://github.com/nousergon/morning-signal/issues/60)** — add a `"local"` engine (e.g. pyttsx3 or Piper) alongside `tts_polly` / `tts_google`. `tts.synthesize()` is a clean dispatcher, so this is a self-contained add.
- **[#61 — Zero-cloud output backend](https://github.com/nousergon/morning-signal/issues/61)** — publish the MP3 + `feed.xml` to a local directory (and serve it) instead of S3.

These are deliberately left for contributors — the maintainer runs the cloud path daily and is keeping the maintained surface small, so local/offline backends are exactly where outside help moves the project most. Both issues describe the seam to build against.

- **Bug fixes** and **test coverage** are always welcome.
- **Other new features:** open an issue first to align on shape. The engine is intentionally small.

## Scope & boundaries

- **This repo is the MIT-licensed generation engine.** Multi-tenant / billing / per-user / hosted-service code is **out of scope** here — it belongs in a separate private service layer, not the public package. PRs that add that kind of logic will be redirected.
- **Never commit secrets or personal prompt content.** Your real `prompt.md` / `prompt_weekend.md` are gitignored — contribute against `prompt.example.md` and the `.example` config. `.env`, `config.yaml`, and AWS/Anthropic/GCP credentials must never be committed.

## Style & requirements

- **Tests:** any behavior change ships with a test. The suite must stay green and coverage must stay ≥ 80%.
- **Fail loud:** the pipeline is wrapped so failures surface (and notify) — don't add silent `except: pass` swallows. If you must degrade, log a WARN and say why.
- **Python:** target the supported matrix (3.9–3.12 today; 3.9 is on its way out — prefer 3.10+ idioms).
- **No new heavy deps** without discussion. The default Polly path should keep working with zero optional extras.
- The PR-affecting **live-API smoke** check makes one tiny real Anthropic call to catch payload-shape regressions; it auto-skips on forks without a key, so don't worry if it shows skipped on your PR.

## Pull requests

Open a PR against `main` with a clear description and the test plan. CI (pytest matrix + coverage + CodeQL) must pass. A maintainer reviews and merges.

## Licensing of contributions (DCO)

All contributions are accepted under the
[Developer Certificate of Origin 1.1](https://developercertificate.org/) —
sign off every commit with `git commit -s`, certifying that you wrote the
code or otherwise have the right to submit it under the project's MIT
license. No separate CLA. Inbound = outbound: contributions are licensed
under the same MIT license that covers the project (see `LICENSE`); do not
submit code you cannot license under MIT.

## The TypeScript version

Morning Signal moves from Python to TypeScript. The Python version in `src/morning_signal/` makes the show until the new one has matched it for five mornings, and then goes. **New work is TypeScript only: `src/*.ts`, with tests in `test/`.** Don't change the Python files.

### This repository is public

Never commit: credentials or where they are kept; account ids, bucket or role names, hostnames; text from a private repository; prices; personal data. The program reads them from its settings. Test data is invented, with dates from 2028.

### Working here

- Use a branch and a pull request. Run `npm run check` before pushing.
- One file per step, and each step gets what it needs from its caller: the clock, the network and the settings are arguments, so a test needs no server.
- Use a dependency only when Node's own library can't do the job. All that are needed are in `package.json`.
- Keep a test only if it is the one that would catch a failure, and name it for that failure.
- Log a key step once, as one JSON line. Never log a secret, the text of an outside service's error, or an argument.
- `test/answers/` holds what the Python version gave for invented input. The new one must give the same.

| File | What it owns |
|---|---|
| `src/main.ts` | The program options, dry run, real outside parts and exit status |
| `test/main.test.ts` | Starts the program with local stand-ins for the services, so that a wrong connection shows |
| `src/run.ts` | The order of the steps of a draft and of an episode, the choice of model, and the log line of each step |
| `test/run.test.ts` | Tests the run with buckets in memory and a false model |
| `src/settings.ts` | Checks the shared YAML file and selects the TypeScript settings |
| `test/settings.test.ts` | Tests the shared settings and dry run |
| `src/day.ts` | The Seattle episode date, edition, filename, and opener |
| `src/market-holidays.json` | Days on which New York doesn't trade |
| `src/script.ts` | Formats the news digest and model request, then checks and cleans the answer |
| `test/script.test.ts` | Tests the episode day and script step, including the opening fixtures |
| `src/alone.ts` | Keeps a second run away while one is at work |
| `test/alone.test.ts` | Tests it with a second process |
| `src/publish.ts` | Publishes the day's episode once, as the show or as a trial in a feed of its own |
| `test/publish.test.ts` | Tests both feeds with a bucket in memory |
| `src/morning_signal/node.py` | Starts the program from the Python package, with its ffmpeg |
