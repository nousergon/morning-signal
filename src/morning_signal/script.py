"""Writes the episode's script with one language model call, grounded in web search or in the
news digest.

Order of an episode: the primary model (:mod:`.models`) answers the request (:mod:`.request`),
the draft must pass the checks (:mod:`.checks`), and when it does not, the fallback model gets
one try. When that fails too there is no episode: nothing is published from an unchecked draft.
"""

from __future__ import annotations

import json
import logging
import os
import sys
from datetime import datetime, timezone

from krepis.llm import GroundedResult, LLMClient, SearchOptions
from krepis.llm_capture import capture_llm_call
from krepis.llm_config import LLMConfigError, ModelSpec

from morning_signal import config as _config
from morning_signal import models, problems
from morning_signal.aws import _aws_client
from morning_signal.checks import refuse_ungrounded, refuse_unusable, scrub_preamble
from morning_signal.cost_telemetry import record_result_cost
from morning_signal.request import LOAD_SCHEDULE, EpisodeRequest, build_episode_request, coverage_directive
from morning_signal.schedule_override import record_applied
from morning_signal.search_telemetry import record_search_events, unmet_required_topics

log = logging.getLogger("morning-signal")

# Providers that search the web on their side. On every other one the news digest in the user
# message is the only source, and the checks on searches and citations do not apply.
_PROVIDERS_WITH_WEB_SEARCH = frozenset({"anthropic", "openrouter"})

# Where the record of which model wrote an episode is copied to. Not a public prefix.
LLM_DECISION_S3_PREFIX = "ops/llm_decisions/"

_NO_TOOLS_NOTE = (
    "\n\nIMPORTANT: this call has NO web_search tool or any other tool "
    "attached — ignore any instruction above to call one. Write the "
    "script using ONLY the news context already provided. Do not "
    "emit a tool call, function call, or any XML/JSON invoking a "
    "tool by name; there is nothing on the other end to receive it "
    "and doing so will corrupt the aired episode."
)


def _searches_web(client: LLMClient) -> bool:
    return client.spec.provider in _PROVIDERS_WITH_WEB_SEARCH


def _call_model(
    client: LLMClient, config: dict, system_prompt: str, user_content: str, *, force_search: bool
) -> GroundedResult:
    """One call, with web search where the provider has it and without any tool elsewhere."""
    # None unless the operator set it, so that a router group keeps its own model's budget.
    max_tokens = config.get("max_tokens")

    def grounded(force: bool) -> GroundedResult:
        return client.complete_grounded(
            system=system_prompt,
            user_content=user_content,
            search=SearchOptions(max_uses=config.get("web_search_max_uses", 20), force_first=force),
            max_tokens=max_tokens,
            cache_system=True,
        )

    try:
        return grounded(force_search)
    except LLMConfigError:
        if _searches_web(client):
            if not force_search:
                raise
            log.warning(
                f"provider={client.spec.provider!r} cannot be forced to search; asking for it in "
                f"the message only, so coverage on this pass is not guaranteed."
            )
            return grounded(False)
    log.info(f"provider={client.spec.provider!r} has no web search: writing from the news digest only")
    plain = client.complete(
        system=system_prompt,
        # The system prompt is shared with the searching providers and tells the model to search.
        user_content=user_content + _NO_TOOLS_NOTE,
        max_tokens=max_tokens,
        cache_system=True,
        on_unsupported="drop",
    )
    return GroundedResult(
        text=plain.text,
        model=plain.model,
        provider=plain.provider,
        usage=plain.usage,
        raw_request=plain.raw_request,
        raw_response=plain.raw_response,
        searches=[],
        citations=[],
    )


def _draft(
    client: LLMClient, config: dict, request: EpisodeRequest, addendum: str = ""
) -> tuple[GroundedResult, int]:
    """Write one draft and record its cost and searches. Returns it with its number of searches.

    ``addendum`` marks the second pass: it is added to the message, and a search is forced.
    """
    result = _call_model(
        client, config, request.system_prompt, request.user_content + addendum, force_search=bool(addendum)
    )
    cost = record_result_cost(
        result=result,
        date_str=request.date_str,
        edition=request.edition,
        episodes_dir=_config.EPISODES_DIR,
    )
    recorded = record_search_events(
        searches=result.searches,
        date_str=request.date_str,
        edition=request.edition,
        episodes_dir=_config.EPISODES_DIR,
    )
    # Does nothing unless LLM_SFT_CAPTURE_ENABLED=1.
    capture_llm_call(
        result,
        producer="morning_signal",
        sink_path=_config.EPISODES_DIR / f"{request.date_str}-{request.edition}.sft.jsonl",
        cost_usd=cost,
        meta={"date": request.date_str, "edition": request.edition, "recovery_pass": bool(addendum)},
    )
    # Not every provider lists its searches; all of them count them.
    return result, max(recorded, result.usage.web_search_requests)


def _unmet_topics(result: GroundedResult, request: EpisodeRequest) -> list[str]:
    return unmet_required_topics(
        result.searches,
        request.required_topics,
        edition=request.effective_edition,
        script=result.text,
        citations=result.citations,
    )


def _second_pass(
    client: LLMClient,
    config: dict,
    request: EpisodeRequest,
    first: tuple[GroundedResult, int],
    unmet: list[str],
) -> tuple[GroundedResult, int, list[str]]:
    """Ask once more for the segments the first draft left out, and keep the better draft."""
    log.warning(
        f"DEGRADED COVERAGE on first pass for {request.title}: {', '.join(unmet)}. "
        f"Writing it once more with these segment(s) forced."
    )
    try:
        second = _draft(client, config, request, coverage_directive(unmet, request.required_topics))
        still_unmet = _unmet_topics(second[0], request)
    except Exception:  # noqa: BLE001 - the first draft can still be published
        log.warning("The second pass failed; keeping the first draft.", exc_info=True)
        return (*first, unmet)
    if len(still_unmet) >= len(unmet):
        log.warning(f"The second pass did not improve coverage of {request.title}; keeping the first draft.")
        return (*first, unmet)
    log.info(f"The second pass improved coverage: {len(unmet)} to {len(still_unmet)} segment(s) uncovered")
    return (*second, still_unmet)


def _cover_required_topics(
    client: LLMClient, config: dict, request: EpisodeRequest, result: GroundedResult, n_searches: int
) -> tuple[GroundedResult, int, list[str]]:
    """Make sure each of the operator's ``required_search_topics`` was searched for and written.

    A model with few searches left writes the last segments from memory. The first answer is a
    second pass. A segment that stays uncovered is reported and the episode still ships, because
    every other segment is sound, unless ``required_search_topics_fatal`` is set.
    """
    unmet = _unmet_topics(result, request)
    if unmet and config.get("required_search_topics_recover", True):
        result, n_searches, unmet = _second_pass(client, config, request, (result, n_searches), unmet)
    if not unmet:
        return result, n_searches, unmet
    if config.get("required_search_topics_fatal", False):
        raise RuntimeError(
            f"required search topic(s) not covered: {', '.join(unmet)} "
            f"for {request.date_str}-{request.edition} — aborting before publish"
        )
    problems.report(
        f"{request.edition_label} edition for {request.date_str} ships with DEGRADED COVERAGE. "
        f"Required search topic(s) not covered by live web search (likely written from memory "
        f"rather than today's news): {', '.join(unmet)}. Ran {n_searches} web search(es); budget "
        f"web_search_max_uses={config.get('web_search_max_uses', 20)}. Raise web_search_max_uses, "
        f"revisit the segment prompt, or adjust the required_search_topics keywords. Set "
        f"required_search_topics_fatal=true to abort instead."
    )
    return result, n_searches, unmet


def _attempt(spec: ModelSpec, tier: str, config: dict, request: EpisodeRequest) -> tuple[str, dict]:
    """The script by one model, and what the decision record keeps about the attempt. Raises when
    a check refuses the draft."""
    client = LLMClient(spec, callsite_id=f"morning-signal-episode-{tier}", max_retries=5)
    model = f"provider={spec.provider!r} model={spec.model!r}"
    result, n_searches = _draft(client, config, request)
    refuse_unusable(result.text, config, request, model)
    unmet: list[str] = []
    if _searches_web(client):
        refuse_ungrounded(result, config, request.date_str)
        first = result
        result, n_searches, unmet = _cover_required_topics(client, config, request, result, n_searches)
        if result is not first:
            refuse_unusable(result.text, config, request, model)
    return result.text, {
        "provider": result.provider,
        "model": result.model,
        "n_searches": n_searches,
        "unmet_topics": unmet,
        "script_chars": len(result.text),
    }


def _record_llm_decision(
    config: dict,
    request: EpisodeRequest,
    primary_spec: ModelSpec,
    used_spec: ModelSpec,
    primary_outcome: dict | None,
    fallback_outcome: dict | None,
) -> None:
    """Record which model wrote the episode: one JSON file, copied to S3 for the console. A
    failed write never holds the episode back."""
    fell_back = used_spec is not primary_spec
    record = {
        "ts": datetime.now(timezone.utc).isoformat(),
        "date": request.date_str,
        "edition": request.edition,
        "primary_provider": primary_spec.provider,
        "primary_model": primary_spec.model,
        "used_provider": used_spec.provider,
        "used_model": used_spec.model,
        "fell_back": fell_back,
        "primary_outcome": primary_outcome,
        "fallback_outcome": fallback_outcome,
    }
    filename = f"{request.date_str}-{request.edition}.llm_decision.json"
    body = json.dumps(record, indent=2)
    log.info(f"LLM decision: {used_spec.provider}:{used_spec.model} (fell_back={fell_back}) -> {filename}")
    try:
        _config.EPISODES_DIR.mkdir(parents=True, exist_ok=True)
        (_config.EPISODES_DIR / filename).write_text(body)
    except Exception:  # noqa: BLE001
        log.warning("Failed to write LLM decision log (non-fatal)", exc_info=True)

    bucket = config.get("s3_bucket")
    if not bucket:
        return
    try:
        _aws_client("s3", region_name=config.get("s3_region", "us-west-2")).put_object(
            Bucket=bucket,
            Key=f"{LLM_DECISION_S3_PREFIX}{filename}",
            Body=body.encode("utf-8"),
            ContentType="application/json",
        )
    except Exception:  # noqa: BLE001
        log.warning("Failed to sync LLM decision log to S3 (non-fatal, local copy intact)", exc_info=True)


def _report_primary_failure(request: EpisodeRequest, spec: ModelSpec, failure: Exception | None) -> None:
    model = f"provider={spec.provider!r} model={spec.model!r}"
    if failure is not None and models.is_deployment_failure(failure):
        problems.report(
            f"{request.title}: the CONFIGURED PRIMARY was never callable from this deployment "
            f"({model}). Error: {failure}. This recurs on every run until the deployment changes, "
            f"and every episode until then airs on the FALLBACK model."
        )
    else:
        reason = f"aborted ({failure})" if failure else "produced no usable content"
        log.error(f"{request.title}: primary {model} {reason} — falling back to the fallback model.")


def _write(config: dict, request: EpisodeRequest, primary_spec: ModelSpec, failure: Exception | None) -> str:
    """The text by the primary model, or by the fallback when the primary fails or returns
    nothing. ``failure`` is set when the primary could not even be resolved."""
    # An operator who pins a model means exactly that one, and an install that calls Anthropic
    # directly has no second model to turn to.
    may_fall_back = primary_spec.provider != "anthropic" and not os.environ.get(models.LLM_ENV_VAR)
    text, outcome, fallback_outcome = "", None, None
    used_spec = primary_spec
    if failure is None:
        try:
            text, outcome = _attempt(primary_spec, "primary", config, request)
        except Exception as exc:
            failure = exc
    if not text and may_fall_back:
        _report_primary_failure(request, primary_spec, failure)
        failure = None
        try:
            used_spec = models.resolve_fallback_spec(config)
            text, fallback_outcome = _attempt(used_spec, "fallback", config, request)
        except Exception as exc:
            failure = exc
        if not text:
            log.error(f"{request.title}: the fallback also failed ({failure}). Failing closed: no episode today.")
    if failure is not None:
        raise failure
    _record_llm_decision(config, request, primary_spec, used_spec, outcome, fallback_outcome)
    return text


def generate_script(
    config: dict,
    date_str: str,
    edition: str,
    schedule_entry: dict | None | object = LOAD_SCHEDULE,
) -> str:
    """Generate the podcast script.

    ``schedule_entry`` is the day's entry from ``schedule_override``: left out, it is loaded
    here; ``None`` means regular programming.
    """
    primary_spec = models.declared_llm_spec(config)
    unresolvable: Exception | None = None
    try:
        primary_spec = models.resolve_llm_spec(config)
    except models.RouterGroupUnresolvable as exc:
        unresolvable = exc

    request = build_episode_request(config, date_str, edition, schedule_entry)
    log.info(f"Generating {request.title}...")
    text = _write(config, request, primary_spec, unresolvable)
    if not text:
        log.error("Model returned no text content.")
        sys.exit(1)

    script = scrub_preamble(text, request.opener)
    if not script.startswith(request.opener):
        log.warning(f"Script did not begin with the opening line; adding it. It began: {script[:80]!r}")
        script = f"{request.opener} {script}"
    words = len(script.split())
    log.info(f"Script: {len(script)} chars, ~{words} words (~{words / 150:.0f} min spoken)")

    if request.schedule_entry:
        record_applied(config, date_str, edition, request.schedule_entry)
    return script
