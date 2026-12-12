"""HA Orbit - 3D earth with live satellite orbits for Home Assistant."""

from __future__ import annotations

import inspect
import logging
from pathlib import Path

from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryNotReady
from homeassistant.helpers.typing import ConfigType

from .const import CARD_URL, DOMAIN, URL_BASE, VERSION
from .coordinator import OrbitCoordinator
from .http_api import async_register_views

_LOGGER = logging.getLogger(__name__)

PLATFORMS = ["sensor"]
WWW_DIR = Path(__file__).parent / "www"

OrbitConfigEntry = ConfigEntry


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    hass.data.setdefault(DOMAIN, {})
    return True


async def async_setup_entry(hass: HomeAssistant, entry: OrbitConfigEntry) -> bool:
    domain_data = hass.data.setdefault(DOMAIN, {})

    coordinator = OrbitCoordinator(hass, entry)
    try:
        await coordinator.async_config_entry_first_refresh()
    except ConfigEntryNotReady as err:
        # A network or TLE outage must not block the integration: the card, the
        # sensors and the TLE API stay available and the coordinator retries.
        _LOGGER.warning(
            "HA Orbit started without orbital data yet (%s); retrying in the background",
            err,
        )

    domain_data[entry.entry_id] = coordinator
    domain_data["coordinator"] = coordinator

    await _async_register_static(hass, domain_data)
    await _async_register_frontend(hass, domain_data)
    async_register_views(hass)

    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_on_unload(entry.add_update_listener(_async_update_listener))

    _LOGGER.info(
        "HA Orbit v%s started with %d satellite(s)",
        VERSION,
        len(coordinator.sat_configs),
    )
    return True


async def async_unload_entry(hass: HomeAssistant, entry: OrbitConfigEntry) -> bool:
    unload_ok = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unload_ok:
        domain_data = hass.data.get(DOMAIN, {})
        coordinator = domain_data.pop(entry.entry_id, None)
        if domain_data.get("coordinator") is coordinator:
            domain_data.pop("coordinator", None)
    return unload_ok


async def _async_update_listener(hass: HomeAssistant, entry: OrbitConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def _async_register_static(hass: HomeAssistant, domain_data: dict) -> None:
    if domain_data.get("static"):
        return
    try:
        await hass.http.async_register_static_paths(
            [StaticPathConfig(URL_BASE, str(WWW_DIR), False)]
        )
    except (AttributeError, RuntimeError) as err:
        _LOGGER.debug("Static path fallback (%s)", err)
        hass.http.register_static_path(URL_BASE, str(WWW_DIR), False)
    domain_data["static"] = True


async def _async_register_frontend(hass: HomeAssistant, domain_data: dict) -> None:
    if domain_data.get("frontend"):
        return
    try:
        from homeassistant.components import frontend

        result = frontend.add_extra_js_url(hass, f"{CARD_URL}?v={VERSION}")
        if inspect.isawaitable(result):
            await result
        domain_data["frontend"] = True
    except Exception:  # pragma: no cover - old/new frontend API differences
        domain_data["frontend"] = False
        _LOGGER.warning(
            "Could not auto-load the HA Orbit card. Add %s as a JavaScript module "
            "in Dashboards -> Resources.",
            CARD_URL,
        )
