"""Which model writes the script.

Config ``llm`` names the primary and ``fallback_llm`` the model used when the primary fails.
Each may name a krepis router group; the router then picks the model and its own fallbacks.
A self-hosted install without a router names a provider directly, or nothing at all.
"""

from __future__ import annotations

import json
import logging
import os
import re

from krepis.llm_config import LLMConfigError, ModelSpec, parse_model_spec
from krepis.router import resolve_group_spec

from morning_signal import problems

log = logging.getLogger("morning-signal")

# Runs exactly this model, without a fallback. Wins over the config.
LLM_ENV_VAR = "MORNING_SIGNAL_LLM"

# Provider names that mean "a router group". ``litellm`` is the older spelling, still in use in
# configs. Going through ``parse_model_spec`` with it would select krepis's in-process router,
# which calls providers directly and skips the router edge.
_ROUTER_GROUP_PROVIDERS = frozenset({"router", "litellm"})

# The routes a group may be served on: the router edge, or the egress proxy krepis falls back to
# when the edge is unhealthy. A group that resolves to anything else would call a provider directly.
_ALLOWED_ROUTES = frozenset({"litellm_proxy", "egress_proxy"})

# Statuses that say this request can never be served: its credential, its address or its model
# name is wrong, and the next run sends the same one. 402 (credit), 408 and 429 are left out:
# they are about the provider's account or load, which is what the fallback is for.
_DEPLOYMENT_STATUSES = frozenset({400, 401, 403, 404, 405, 422})
_STATUS_IN_MESSAGE = re.compile(r"\bError code:\s*(\d{3})\b")


class RouterGroupUnresolvable(RuntimeError):
    """The configured router group gives no callable address from this machine."""


def _router_group(raw: str) -> str | None:
    """The group's name when ``raw`` names a router group, else ``None``."""
    text = raw.strip()
    provider = model = None
    if text.startswith("{"):
        try:
            obj = json.loads(text)
        except ValueError:
            return None
        provider, model = obj.get("provider"), obj.get("model")
    elif text.count(":") == 1:
        provider, _, model = text.partition(":")
    return str(model) if provider in _ROUTER_GROUP_PROVIDERS and model else None


def _group_spec(group: str, config: dict) -> ModelSpec:
    # ``ModelSpec`` requires a max_tokens; ``resolve_router_group`` reads the config instead.
    return ModelSpec("router", group, max_tokens=config.get("max_tokens", 4096))


def declared_llm_spec(config: dict) -> ModelSpec:
    """The primary exactly as configured, before the router resolves it. This is what the
    decision record names when the router group could not be resolved."""
    raw = os.environ.get(LLM_ENV_VAR)
    source = f"env {LLM_ENV_VAR}"
    if not raw:
        source = "config 'llm'"
        raw = str(config.get("llm") or "")
    if not raw:
        if os.environ.get("MORNING_SIGNAL_USE_SSM") == "1":
            raise LLMConfigError(
                "config 'llm' is unset on a MORNING_SIGNAL_USE_SSM=1 deployment. There is no "
                'default there: set it to a router group, e.g. {"provider": "router", "model": "med"}.'
            )
        # A self-hosted install has no router, so it gets a plain default.
        return ModelSpec(
            "anthropic",
            config.get("claude_model", "claude-sonnet-4-6"),
            max_tokens=config.get("max_tokens", 4096),
        )
    group = _router_group(raw)
    return _group_spec(group, config) if group else parse_model_spec(raw, source=source)


def resolve_llm_spec(config: dict) -> ModelSpec:
    """The primary model to call.

    :raises RouterGroupUnresolvable: it names a router group with no callable address.
    """
    declared = declared_llm_spec(config)
    return resolve_router_group(declared, config) if declared.provider == "router" else declared


def resolve_fallback_spec(config: dict) -> ModelSpec:
    """The model to call when the primary failed. Always a router group: there is no provider
    this package falls back to by itself.

    :raises LLMConfigError: ``fallback_llm`` is unset or names a provider.
    :raises RouterGroupUnresolvable: the group has no callable address.
    """
    configured = config.get("fallback_llm")
    if not configured:
        raise LLMConfigError(
            "config 'fallback_llm' is unset, and there is no default provider. Set it to a "
            'router group, e.g. {"provider": "router", "model": "med"}.'
        )
    group = _router_group(str(configured))
    if group is None:
        raise LLMConfigError(
            f"config 'fallback_llm' = {configured!r} names a bare provider, not a router group. "
            'Set it to e.g. {"provider": "router", "model": "med"}.'
        )
    return resolve_router_group(_group_spec(group, config), config)


def resolve_router_group(spec: ModelSpec, config: dict) -> ModelSpec:
    """Turn a router group into the address and credential to call it with.

    :raises RouterGroupUnresolvable: there is none, or only one that calls a provider directly.
    """
    exec_context = os.environ.get("KREPIS_EXEC_CONTEXT") or None
    try:
        edge_spec, route = resolve_group_spec(
            spec.model,
            exec_context=exec_context,
            # krepis defaults to the anthropic wire, which the router edge does not speak.
            wire="openai",
            # None unless the operator set it: the router then uses the served model's own
            # budget. A default here would shadow it and can starve a reasoning model.
            max_tokens=config.get("max_tokens"),
        )
    except Exception as exc:
        raise RouterGroupUnresolvable(
            f"router group {spec.model!r} did not resolve (exec_context={exec_context!r}): {exc}"
        ) from exc

    # krepis skips a route whose health check or credential fails and may end at a direct
    # provider. That must read as "unresolvable", not as success.
    resolved_route = route.get("route")
    if resolved_route not in _ALLOWED_ROUTES:
        raise RouterGroupUnresolvable(
            f"router group {spec.model!r} resolved to route {resolved_route!r} "
            f"(provider={edge_spec.provider!r}), which is not a compelled path: refusing to call "
            f"a provider directly. Allowed routes: {sorted(_ALLOWED_ROUTES)}"
        )
    if resolved_route != "litellm_proxy":
        problems.report(
            f"Running DEGRADED: router group {spec.model!r} was served on route "
            f"{resolved_route!r} (provider={edge_spec.provider!r} model={edge_spec.model!r}) "
            f"because the router edge is not healthy. The episode ships; this recurs until the "
            f"edge is healthy again."
        )
    log.info(
        "router group %r resolved to provider=%r model=%r route=%r",
        spec.model, edge_spec.provider, edge_spec.model, resolved_route,
    )
    return edge_spec


def _status(exc: BaseException) -> int | None:
    status = getattr(exc, "status_code", None)
    if isinstance(status, int):
        return status
    # Some layers re-raise with the status only in the message.
    found = _STATUS_IN_MESSAGE.search(str(exc))
    return int(found.group(1)) if found else None


def is_deployment_failure(exc: BaseException) -> bool:
    """True when the model could not be called from this machine at all, so every run will fail
    the same way until something here changes: a missing package, a group that does not resolve,
    a wrong credential or address. A timeout, a 5xx or an exhausted credit is not one: the
    fallback exists for those, and reporting them would cry wolf.
    """
    seen: set[int] = set()
    cursor: BaseException | None = exc
    while cursor is not None and id(cursor) not in seen:
        seen.add(id(cursor))
        if isinstance(cursor, (ImportError, RouterGroupUnresolvable, LLMConfigError)):
            return True
        if _status(cursor) in _DEPLOYMENT_STATUSES:
            return True
        cursor = cursor.__cause__ or cursor.__context__
    return False
