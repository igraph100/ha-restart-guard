"""Restart Guard - warn before restarting if an automation is about to run."""

from __future__ import annotations

import datetime as dt
import hashlib
import logging
from pathlib import Path
from typing import Any

import voluptuous as vol
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EVENT_HOMEASSISTANT_STARTED, Platform
from homeassistant.core import CoreState, HomeAssistant, ServiceCall, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.script import script_stack_cv
from homeassistant.helpers.service import async_register_admin_service
from homeassistant.helpers.start import async_at_started
from homeassistant.util import dt as dt_util

from .calc import active_block_window
from .const import (
    CONF_BLOCK_WINDOWS,
    CONF_OPEN_ON_TAP,
    CONF_TAP_ANSWERED,
    DEFAULT_BLOCK_WINDOWS,
    DISPLAY_OPTIONS,
    DOMAIN,
    FRONTEND_FILE,
    FRONTEND_URL,
    OVERRIDE_UNTIL_KEY,
    SERVICE_ALLOW_OVERRIDE,
    SERVICE_SET_OPEN_ON_TAP,
    SIGNAL_OPTIONS,
    STARTED_AT,
    VERSION,
)

_LOGGER = logging.getLogger(__name__)

PLATFORMS: list[Platform] = [Platform.SENSOR]
_STATIC_FLAG = f"{DOMAIN}_static_path_registered"
_URL_KEY = f"{DOMAIN}_module_url"
_STARTED_AT = STARTED_AT


def _module_url(hass: HomeAssistant) -> str:
    """The frontend module URL, cache-busted by the file's own contents.

    Versioning the URL alone is not enough: the version can go *down* (a
    pre-release renumbered before publishing), and then the browser already has
    something different cached under that exact URL and never refetches. A
    digest of the file changes whenever the file does, in either direction.
    """
    cached = hass.data.get(_URL_KEY)
    if cached:
        return cached

    source = Path(__file__).parent / "frontend" / FRONTEND_FILE
    try:
        digest = hashlib.sha256(source.read_bytes()).hexdigest()[:10]
    except OSError:
        digest = "nohash"
    url = f"{FRONTEND_URL}?v={VERSION}-{digest}"
    hass.data[_URL_KEY] = url
    return url


def _mark_started(hass: HomeAssistant) -> None:
    """Record when Home Assistant finished starting, once per run.

    A `state ... for:` trigger only arms when Home Assistant *observes* the
    change. A state restored at startup was never observed, so no countdown is
    running for it - and predicting one produces a phantom run for the whole
    `for:` duration after every restart.

    Two things this must not be. Not the moment this integration set up:
    changing an option reloads the entry while Home Assistant keeps running,
    and moving the mark forward would suppress a countdown that really is
    armed - a missed warning, which is worse than the phantom. And not the
    moment setup *began* at a cold start either, because entities are still
    being restored then; waiting for the started event puts the mark after the
    last of them.
    """
    if _STARTED_AT in hass.data:
        return  # a reload: the original mark is the one that means anything
    hass.data[_STARTED_AT] = dt_util.now()
    if hass.state is not CoreState.running:
        hass.bus.async_listen_once(
            EVENT_HOMEASSISTANT_STARTED,
            lambda _event: hass.data.__setitem__(_STARTED_AT, dt_util.now()),
        )


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Restart Guard from a config entry."""
    _mark_started(hass)
    await _async_register_static_path(hass)
    url = await hass.async_add_executor_job(_module_url, hass)
    _add_module_url(hass, url)
    _register_services(hass, entry)
    _async_install_service_guard(hass, entry)
    # the snapshot the next option change is diffed against
    hass.data[f"{DOMAIN}_options_{entry.entry_id}"] = dict(entry.options)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_on_unload(entry.add_update_listener(_async_options_updated))
    return True


@callback
def _register_services(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Let the banner record the answer to its own prompt.

    The prompt used to write to `localStorage`, which meant answering it once
    per browser, per phone, per person - and no way to change your mind except
    to find the same prompt again. Writing it to the config entry instead makes
    one answer the answer everywhere, and puts it beside the toggle in the
    options form where it can be flipped back.
    """

    async def _set(call: ServiceCall) -> None:
        enabled = bool(call.data["enabled"])
        hass.config_entries.async_update_entry(
            entry,
            options={
                **entry.options,
                CONF_OPEN_ON_TAP: enabled,
                CONF_TAP_ANSWERED: True,
            },
        )

    # Admin-only: the service rewrites the config entry's options, which is an
    # admin's decision - and the prompt that calls it only appears in the
    # update and restart dialogs, which only admins can open anyway.
    async_register_admin_service(
        hass,
        DOMAIN,
        SERVICE_SET_OPEN_ON_TAP,
        _set,
        schema=vol.Schema({vol.Required("enabled"): cv.boolean}),
    )

    async def _allow_override(call: ServiceCall) -> None:
        """Let a restart through a restricted window for a few seconds.

        The dialog calls this once somebody has confirmed, since the refusal
        itself happens in the backend, where it cannot see that they did.
        """
        seconds = int(call.data.get("seconds", 15))
        hass.data[OVERRIDE_UNTIL_KEY] = dt_util.now() + dt.timedelta(seconds=seconds)

    async_register_admin_service(
        hass,
        DOMAIN,
        SERVICE_ALLOW_OVERRIDE,
        _allow_override,
        schema=vol.Schema(
            {vol.Optional("seconds", default=15): vol.All(int, vol.Range(min=5, max=60))}
        ),
    )


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a config entry.

    The static route stays registered - aiohttp cannot unregister one - but the
    module is dropped from the frontend so the banner stops appearing.
    """
    _remove_module_url(hass, _module_url(hass))
    # Forget the cached URL, so setting up again re-reads the file and hashes
    # whatever is there now.
    #
    # Without this the digest was computed once per Home Assistant process and
    # kept for its lifetime. Drop a new restart_guard.js in place and reload the
    # integration, and the frontend was still handed the old URL - which the
    # browser already had cached, so it kept running the old file no matter how
    # hard anyone refreshed. The one thing the hash exists to prevent, arrived
    # at from the other side.
    hass.data.pop(_URL_KEY, None)
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)


async def _async_options_updated(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Reload when the user changes options - unless nothing needs reloading.

    Most options change what gets computed, so the entry has to come back up
    with them. The display ones do not, and reloading for those would be
    actively harmful: it takes the sensor away for a moment, and the moment is
    while somebody is standing in the restart dialog reading it. Worse, the
    prompt that sets one of them lives *in* that dialog, so answering it would
    blank the very thing being answered.
    """
    key = f"{DOMAIN}_options_{entry.entry_id}"
    before = hass.data.get(key) or {}
    after = dict(entry.options)
    hass.data[key] = after

    changed = {
        name
        for name in set(before) | set(after)
        if before.get(name) != after.get(name)
    }
    # an empty set is a subset too, which is the answer we want: the entry was
    # updated without any option actually changing, so there is nothing to do
    if changed.issubset(DISPLAY_OPTIONS):
        async_dispatcher_send(hass, SIGNAL_OPTIONS)
        return

    await hass.config_entries.async_reload(entry.entry_id)


# ---------------------------------------------------------------------------
# frontend module: served from inside the integration, registered on every page
# ---------------------------------------------------------------------------
async def _async_register_static_path(hass: HomeAssistant) -> None:
    """Serve the bundled restart_guard.js over HTTP.

    Replaces copying the file into /config/www by hand.
    """
    if hass.data.get(_STATIC_FLAG):
        return

    source = Path(__file__).parent / "frontend" / FRONTEND_FILE
    if not await hass.async_add_executor_job(source.is_file):
        _LOGGER.error("Bundled frontend file missing at %s", source)
        return

    try:
        from homeassistant.components.http import StaticPathConfig

        await hass.http.async_register_static_paths(
            [StaticPathConfig(FRONTEND_URL, str(source), False)]
        )
    except ImportError:  # pragma: no cover - very old cores
        hass.http.register_static_path(FRONTEND_URL, str(source), False)
    except Exception:  # noqa: BLE001 - most likely already registered
        _LOGGER.debug("Static path %s already registered", FRONTEND_URL, exc_info=True)

    hass.data[_STATIC_FLAG] = True


def _add_module_url(hass: HomeAssistant, url: str) -> None:
    """Load an ES module on every frontend page.

    Replaces the `frontend: extra_module_url:` entry in configuration.yaml.
    """
    if not _frontend_call("add_extra_js_url", hass, url):
        store = hass.data.get("frontend_extra_module_url")
        if store is None:
            _LOGGER.warning(
                "Could not register %s with the frontend. Add it manually under "
                "frontend: extra_module_url: if the banner never appears.",
                url,
            )
            return
        store.add(url)


def _remove_module_url(hass: HomeAssistant, url: str) -> None:
    """Stop loading the module (on unload)."""
    if not _frontend_call("remove_extra_js_url", hass, url):
        store = hass.data.get("frontend_extra_module_url")
        if store is not None:
            try:
                store.remove(url)
            except (KeyError, ValueError):
                pass


def _frontend_call(name: str, hass: HomeAssistant, url: str) -> bool:
    """Call a frontend helper by name. True if it worked."""
    try:
        from homeassistant.components import frontend

        helper = getattr(frontend, name, None)
        if helper is None:
            return False
        helper(hass, url)
    except Exception:  # noqa: BLE001 - caller falls back to the data store
        _LOGGER.debug("frontend.%s unavailable", name, exc_info=True)
        return False
    return True


# ---------------------------------------------------------------------------
# restricted time windows: the services themselves refuse, not just the dialog
# ---------------------------------------------------------------------------
_GUARDED_SERVICES = (
    ("homeassistant", "restart"),
    ("homeassistant", "stop"),
    ("hassio", "host_reboot"),
    ("hassio", "host_shutdown"),
    ("button", "press"),
)
_GUARDED_BUTTONS = {
    "button.homeassistant_restart",
    "button.home_assistant_restart",
    "button.host_reboot",
    "button.host_shutdown",
}


def _is_internal_call(call: ServiceCall) -> bool:
    """True when Home Assistant's own code made this call, not a person or a rule.

    Core restarts itself for its own safety: change the network settings, lose
    the connection, and five minutes later it reverts and restarts so you can
    get back in. It tries once. Holding that back would lock somebody out.

    Such a call has no user behind it and is not a step of anything. Everything
    an automation or script does runs with the script stack set, so those are
    still held back.
    """
    return call.context.user_id is None and not script_stack_cv.get()


@callback
def _async_install_service_guard(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Hold back restarts and shutdowns during a restricted time window.

    Undone when the entry unloads. Leaving the wrappers behind would go on
    blocking restarts, by the old settings, after the integration was disabled
    or removed - with nothing left on screen to override it.
    """
    wrapped: dict[tuple[str, str], tuple[Any, Any]] = {}

    def _register(domain: str, service: str, target: Any, like: Any) -> None:
        extra = {}
        if getattr(like, "description_placeholders", None) is not None:
            extra["description_placeholders"] = like.description_placeholders
        hass.services.async_register(
            domain, service, target, like.schema, like.supports_response, **extra
        )

    def _wrap(domain: str, service: str) -> None:
        current = hass.services.async_services_for_domain(domain).get(service)
        if current is None or (domain, service) in wrapped:
            return
        original = current.job

        async def _guarded(call: ServiceCall) -> Any:
            window = await _held_back_by(call)
            if window is not None:
                _notify_blocked(hass, domain, service, window)
                # An error, not a quiet "done": otherwise an automation that
                # restarts and then reports back would carry on and say it had.
                raise ServiceValidationError(
                    f"{domain}.{service} was blocked by Restart Guard: the "
                    f"restricted time window {window} is active",
                    translation_domain=DOMAIN,
                    translation_key="restart_blocked",
                    translation_placeholders={
                        "action": f"{domain}.{service}",
                        "window": window,
                    },
                )
            task = hass.async_run_hass_job(original, call)
            return await task if task is not None else None

        async def _held_back_by(call: ServiceCall) -> str | None:
            """The window this call has to wait out, or None to let it through."""
            if domain == "button":
                entities = call.data.get("entity_id") or []
                if isinstance(entities, str):
                    entities = [entities]
                if not any(str(e).lower() in _GUARDED_BUTTONS for e in entities):
                    return None
            options = {**entry.data, **entry.options}
            now = dt_util.now()
            window = active_block_window(
                options.get(CONF_BLOCK_WINDOWS, DEFAULT_BLOCK_WINDOWS), now
            )
            if window is None or _is_internal_call(call):
                return None
            override_until = hass.data.get(OVERRIDE_UNTIL_KEY)
            if override_until is not None and now <= override_until:
                return None
            if domain != "button" and call.context.user_id:
                user = await hass.auth.async_get_user(call.context.user_id)
                if user is None or not user.is_admin:
                    # Not ours to refuse: the service is admin-only and says so
                    # itself. Buttons are not, so those are still held back.
                    return None
            return window

        _register(domain, service, _guarded, current)
        wrapped[(domain, service)] = (_guarded, current)

    @callback
    def _wrap_all(_hass: HomeAssistant | None = None) -> None:
        for domain, service in _GUARDED_SERVICES:
            _wrap(domain, service)

    @callback
    def _unwrap_all() -> None:
        for (domain, service), (guarded, original) in wrapped.items():
            current = hass.services.async_services_for_domain(domain).get(service)
            # somebody else may have replaced it since: then it isn't ours to undo
            if current is not None and current.job.target is guarded:
                _register(domain, service, original.job.target, original)
        wrapped.clear()
        hass.data.pop(OVERRIDE_UNTIL_KEY, None)

    _wrap_all()
    # some of these services are registered later in startup than we are
    entry.async_on_unload(async_at_started(hass, _wrap_all))
    entry.async_on_unload(_unwrap_all)


@callback
def _notify_blocked(
    hass: HomeAssistant, domain: str, service: str, window: str
) -> None:
    """Say that a restart was held back.

    The error only reaches whoever made the call, and for an automation that is
    a line in the log nobody is reading.
    """
    if str(hass.config.language or "en").lower().startswith("es"):
        title = "⚠️ Reinicio bloqueado por horario"
        message = (
            f"Se ha bloqueado la ejecución de `{domain}.{service}` porque "
            f"está activa la franja horaria restringida **{window}**."
        )
    else:
        title = "⚠️ Restart blocked by schedule"
        message = (
            f"Execution of `{domain}.{service}` was blocked because "
            f"the restricted time window **{window}** is currently active."
        )
    hass.async_create_task(
        hass.services.async_call(
            "persistent_notification",
            "create",
            {
                "title": title,
                "message": message,
                "notification_id": f"{DOMAIN}_blocked_{domain}_{service}",
            },
        )
    )
