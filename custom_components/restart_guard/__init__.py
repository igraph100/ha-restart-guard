"""Restart Guard - warn before restarting if an automation is about to run."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
from pathlib import Path

import voluptuous as vol
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EVENT_HOMEASSISTANT_STARTED, Platform
from homeassistant.core import CoreState, HomeAssistant, ServiceCall, callback
from homeassistant.exceptions import Unauthorized
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.script import script_stack_cv
from homeassistant.helpers.service import async_register_admin_service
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
    """The frontend module URL, cache-busted by the file's own contents."""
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
    """Record when Home Assistant finished starting, once per run."""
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
    """Register integration services."""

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

    async_register_admin_service(
        hass,
        DOMAIN,
        SERVICE_SET_OPEN_ON_TAP,
        _set,
        schema=vol.Schema({vol.Required("enabled"): cv.boolean}),
    )

    async def _allow_override(call: ServiceCall) -> None:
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
    """Unload a config entry."""
    _remove_module_url(hass, _module_url(hass))
    hass.data.pop(_URL_KEY, None)
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)


async def _async_options_updated(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Reload when the user changes options - unless nothing needs reloading."""
    key = f"{DOMAIN}_options_{entry.entry_id}"
    before = hass.data.get(key) or {}
    after = dict(entry.options)
    hass.data[key] = after

    changed = {
        name
        for name in set(before) | set(after)
        if before.get(name) != after.get(name)
    }
    if changed.issubset(DISPLAY_OPTIONS):
        async_dispatcher_send(hass, SIGNAL_OPTIONS)
        return

    await hass.config_entries.async_reload(entry.entry_id)


# ---------------------------------------------------------------------------
# frontend module: served from inside the integration, registered on every page
# ---------------------------------------------------------------------------
async def _async_register_static_path(hass: HomeAssistant) -> None:
    """Serve the bundled restart_guard.js over HTTP."""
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
    """Load an ES module on every frontend page."""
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

def _load_notification_text(
    hass: HomeAssistant, service: str, window: str
) -> tuple[str, str]:
    """Load localized blocked-restart notification strings from integration JSON."""
    lang = str(getattr(hass.config, "language", "en") or "en").lower().split("-")[0]
    base = Path(__file__).parent
    candidates = [base / "translations" / f"{lang}.json", base / "strings.json"]
    for path in candidates:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            notif = data.get("notifications", {}).get("restart_blocked", {})
            title = notif.get("title")
            template = notif.get("message")
            if title and template:
                return title, template.format(service=service, window=window)
        except Exception:  # noqa: BLE001 - fall back to default English text
            continue
    return (
        "⚠️ Restart blocked by schedule",
        f"Execution of `{service}` was blocked because the restricted time window **{window}** is currently active.",
    )


@callback
def _async_install_service_guard(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Wrap core restart/shutdown service handlers and restore them on unload."""
    originals: list[tuple[str, str, object, object, object]] = []

    def _wrap_service(domain: str, service: str, check_button: bool = False) -> None:
        services_map = getattr(hass.services, "_services", {})
        svc_obj = services_map.get(domain, {}).get(service)
        if svc_obj is None or getattr(svc_obj.job.target, "__rg_wrapped__", False):
            return

        orig_job = svc_obj.job
        orig_schema = svc_obj.schema
        orig_supports_response = getattr(svc_obj, "supports_response", None)
        originals.append((domain, service, orig_job, orig_schema, orig_supports_response))

        async def _guarded_handler(call: ServiceCall):
            should_check = True
            if check_button:
                entities: list[str] = []
                val = call.data.get("entity_id")
                if isinstance(val, str):
                    entities.append(val)
                elif isinstance(val, list):
                    entities.extend(str(v) for v in val)
                should_check = any(
                    e.lower()
                    in (
                        "button.homeassistant_restart",
                        "button.home_assistant_restart",
                        "button.host_reboot",
                        "button.host_shutdown",
                    )
                    for e in entities
                )

            # Allow Home Assistant's own internal recovery restarts (no user and not from a script/automation)
            is_system_recovery = (
                call.context.user_id is None and not script_stack_cv.get()
            )

            if should_check and not is_system_recovery:
                # Non-admin users must receive Unauthorized rather than a silent success
                if call.context.user_id is not None:
                    user = await hass.auth.async_get_user(call.context.user_id)
                    if user is None or not user.is_admin:
                        raise Unauthorized(context=call.context)

                now = dt_util.now()
                options = {**entry.data, **entry.options}
                raw_windows = options.get(CONF_BLOCK_WINDOWS, DEFAULT_BLOCK_WINDOWS)
                window = active_block_window(raw_windows, now)
                override_until = hass.data.get(OVERRIDE_UNTIL_KEY)
                allowed = override_until is not None and now <= override_until

                if window and not allowed:
                    title, message = await hass.async_add_executor_job(
                        _load_notification_text, hass, f"{domain}.{service}", window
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
                    return None

            return await hass.async_run_hass_job(orig_job, call)

        _guarded_handler.__rg_wrapped__ = True  # type: ignore[attr-defined]
        kwargs = {}
        if orig_supports_response is not None:
            kwargs["supports_response"] = orig_supports_response
        hass.services.async_register(
            domain, service, _guarded_handler, schema=orig_schema, **kwargs
        )

    @callback
    def _apply_all(_event=None) -> None:
        _wrap_service("homeassistant", "restart")
        _wrap_service("homeassistant", "stop")
        _wrap_service("hassio", "host_reboot")
        _wrap_service("hassio", "host_shutdown")
        _wrap_service("button", "press", check_button=True)

    @callback
    def _restore_all() -> None:
        for domain, service, orig_job, orig_schema, orig_supports_response in originals:
            kwargs = {}
            if orig_supports_response is not None:
                kwargs["supports_response"] = orig_supports_response
            hass.services.async_register(
                domain, service, orig_job.target, schema=orig_schema, **kwargs
            )
        originals.clear()

    _apply_all()
    if hass.state is not CoreState.running:
        unsub_start = hass.bus.async_listen_once(
            EVENT_HOMEASSISTANT_STARTED, _apply_all
        )
        entry.async_on_unload(unsub_start)

    entry.async_on_unload(_restore_all)
