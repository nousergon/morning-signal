# Morning Signal — Architecture

A map of the codebase for readers and contributors. Morning Signal is a small pipeline that turns a daily prompt into a published podcast episode: **prompt → language model (with web search) → script → TTS → audio → S3 + RSS feed.** One orchestrator (`episode.py`) wires together single-purpose modules.

> If you just want to understand how an episode gets made, read **The pipeline** below — it's the whole story in seven steps.

---

## The pipeline (end-to-end)

`episode.py::main()` is the orchestrator. One run = one episode:

```
1. Resolve date + edition          (Pacific clock — the box runs UTC)
2. Load config + secrets            config.py  +  aws.py (local files OR SSM/S3 in prod)
3. Dedup / skip checks              already-generated? non-trading-day PM?  (unless --force)
4. Generate the script              script.py  (primary model, then the fallback)
5. Synthesize audio                 tts.py     (Polly or Google → MP3, ffmpeg speed)
6. Publish                          publish.py (MP3 + artwork → S3)  +  feed.py (RSS)
7. Exit status                      problems.py  (0 fine, 1 failed, 3 finished but look at the log)
```

Step 4 is one language model call with web search, or with the news digest where the provider cannot search, driven entirely by the user's prompt. The draft must pass the checks in `checks.py` before it becomes audio.

---

## Modules

| Module | Purpose |
|---|---|
| `episode.py` | **Orchestrator** — the `main()` that runs the 7 steps. |
| `script.py` | **Script generation** (`generate_script`): one draft, a second pass for a required topic it left out, the fallback model when the primary fails, and the record of which model wrote it. |
| `models.py` | Which model that is: the `llm` and `fallback_llm` settings, and how a router group becomes an address. |
| `request.py` | What the model is asked for: edition, opening line, news digest, scheduled topic. |
| `checks.py` | What a draft must pass: no written-out tool call, a minimum length, real web sources. Drops the model's own chatter before the opening line. |
| `tts.py` | **Text → audio.** Engine-agnostic `synthesize()` dispatcher (`polly` \| `google`), chunking, `ffmpeg atempo` speed adjust. **This dispatcher is the main extension seam** (see below). |
| `config.py` | Config + prompt loading (`load_config`, `load_prompt` — selects weekday / weekend prompt). |
| `aws.py` | AWS session + the production bootstrap (AssumeRole, load config/secrets from SSM, prompts from S3, materialize GCP key). The local path skips all of this. |
| `feed.py` | Builds the Apple/iTunes-compatible RSS feed from episode metadata. |
| `publish.py` | Uploads MP3s + artwork + `feed.xml` to S3. |
| `archive.py` | The bucket's `archive/` is the home of every published episode's script and metadata, one file each. A publishing run first makes the machine equal to it. |
| `problems.py` | Collects what a person should look at although the episode came out; `episode.main()` then exits with 3. Nothing here sends a message: the host's scheduler does. |
| `cli.py` | Typer CLI (`generate` / `preview` / `subscribe` / `version` / `init`). |
| `cost_telemetry.py` | Per-edition Anthropic cost JSONL. |
| `search_telemetry.py` | Per-edition web-search query/result JSONL. |
| `init/wizard.py` | **Onboarding** — the interactive `morning-signal init` setup (AWS check, key validation, S3 bootstrap, config+prompt write, scheduler install, smoke test). The front door for a new self-hoster. |

---

## Two ways to run it

| | Local / self-host (the default for OSS users) | Production |
|---|---|---|
| Config | `config.yaml` + `.env` on disk | SSM Parameter Store (`MORNING_SIGNAL_USE_SSM=1`) |
| Prompts | local `prompt*.md` | loaded from S3 |
| Identity | local AWS creds | AssumeRole into a runner role |
| Schedule | cron / launchd / systemd-user (installed by `init`) | systemd timer on EC2 |

A self-hoster only needs the **left column** — `pip install`, `morning-signal init`, done. The SSM/EC2 path (`aws.py`) is an advanced deployment, not required to run.

---

## How to extend

- **Add a TTS engine** → `tts.py`: `synthesize()` is a clean dispatcher on `config.tts.engine`. Add your engine alongside `tts_polly` / `tts_google` and a branch. This is the cleanest seam in the codebase — built for exactly this.
- **Change the script style / topics** → edit the prompt files (`prompt.md`, `prompt_weekend.md`); copy from the `src/morning_signal/data/prompt-*` starters. No code change.
- **Swap the LLM model** → `config.yaml` (`llm`, `fallback_llm`); see `models.py`.
- **Add an output/publish target** (beyond S3) → `publish.py` + `feed.py`.
- **Change scheduling** → `init/wizard.py` installs the scheduler; the run is just `morning-signal generate`.

Hard rules for contributions: the `pytest` suite stays green (coverage ≥ 80%); no secrets or private prompt content committed (the real prompts are gitignored — use the `.example` files); the fail-loud posture holds (a failure ends the run with status 1, a lesser problem with 3, never silently swallowed). *(A `CONTRIBUTING.md` with the full dev setup is on the open-source-release roadmap.)*
