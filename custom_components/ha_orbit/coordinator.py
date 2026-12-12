"""Data coordinator for HA Orbit."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta
from typing import Any

import aiohttp
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from homeassistant.util import dt as dt_util

from .const import (
    CELESTRAK_GP_URL,
    CONF_API_TOKEN,
    CONF_BASE_URL,
    CONF_SATELLITES,
    CONF_TLE_INTERVAL,
    CONF_TRACKERS,
    CONF_UPDATE_INTERVAL,
    DEFAULT_TLE_INTERVAL,
    DEFAULT_UPDATE_INTERVAL,
    DOMAIN,
    MAX_UPDATE_INTERVAL,
    MIN_UPDATE_INTERVAL,
    SAT_COLORS,
    TRACKER_COLORS,
)
from .orbit import (
    SatelliteRecord,
    build_snapshot,
    parse_satellite_config,
    parse_tle_text,
)

_LOGGER = logging.getLogger(__name__)

RETRY_AFTER_FAILURE = timedelta(minutes=5)


class OrbitCoordinator(DataUpdateCoordinator[dict[str, Any]]):
    """Fetch TLEs from CelesTrak and build orbit snapshots."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        config = {**entry.data, **entry.options}
        self._sat_configs = parse_satellite_config(config.get(CONF_SATELLITES, ""))
        self._tracker_ids = [str(item) for item in (config.get(CONF_TRACKERS) or [])]
        self.api_token = str(config.get(CONF_API_TOKEN) or "")
        self.base_url = str(config.get(CONF_BASE_URL) or "").strip() or CELESTRAK_GP_URL
        self._tle_interval = timedelta(
            hours=float(config.get(CONF_TLE_INTERVAL, DEFAULT_TLE_INTERVAL))
        )
        self._records: dict[int, SatelliteRecord] = {}
        self._last_tle_fetch: datetime | None = None
        self._last_failure: datetime | None = None
        self._fetch_lock = asyncio.Lock()
        self._colors = {
            catnr: SAT_COLORS[index % len(SAT_COLORS)]
            for index, (catnr, _name) in enumerate(self._sat_configs)
        }

        interval = max(
            MIN_UPDATE_INTERVAL,
            min(MAX_UPDATE_INTERVAL, int(config.get(CONF_UPDATE_INTERVAL, DEFAULT_UPDATE_INTERVAL))),
        )
        super().__init__(
            hass,
            _LOGGER,
            name=DOMAIN,
            update_interval=timedelta(seconds=interval),
        )

    # ------------------------------------------------------------------ #
    # Public helpers
    # ------------------------------------------------------------------ #
    @property
    def sat_configs(self) -> list[tuple[int, str]]:
        return list(self._sat_configs)

    @property
    def tracker_ids(self) -> list[str]:
        return list(self._tracker_ids)

    @property
    def records(self) -> dict[int, SatelliteRecord]:
        return dict(self._records)

    @property
    def satellites(self) -> list[SatelliteRecord]:
        """Records in the order the user configured them."""
        return [
            self._records[catnr]
            for catnr, _name in self._sat_configs
            if catnr in self._records
        ]

    def record_for(self, catnr: int) -> SatelliteRecord | None:
        return self._records.get(catnr)

    # ------------------------------------------------------------------ #
    # Coordinator API
    # ------------------------------------------------------------------ #
    async def _async_update_data(self) -> dict[str, Any]:
        now = dt_util.utcnow()
        await self._async_ensure_tle(now)

        records = self.satellites
        if not records:
            raise UpdateFailed("No TLE available for any configured satellite")

        return build_snapshot(
            records,
            now,
            self._collect_trackers(),
            self._colors,
        )

    # ------------------------------------------------------------------ #
    # TLE fetching
    # ------------------------------------------------------------------ #
    async def _async_ensure_tle(self, now: datetime) -> None:
        if not self._sat_configs:
            return

        fresh = (
            self._last_tle_fetch is not None
            and now - self._last_tle_fetch < self._tle_interval
            and self._records
        )
        if fresh:
            return

        if self._last_failure is not None and now - self._last_failure < RETRY_AFTER_FAILURE:
            return

        async with self._fetch_lock:
            # Another caller may have refreshed while we waited for the lock.
            fresh = (
                self._last_tle_fetch is not None
                and now - self._last_tle_fetch < self._tle_interval
                and self._records
            )
            if fresh:
                return

            if self._last_failure is not None and now - self._last_failure < RETRY_AFTER_FAILURE:
                return

            results = await asyncio.gather(
                *(
                    self._async_fetch_record(catnr, name)
                    for catnr, name in self._sat_configs
                ),
                return_exceptions=True,
            )

            updated = 0
            for (catnr, name), result in zip(self._sat_configs, results, strict=True):
                if isinstance(result, SatelliteRecord):
                    self._records[catnr] = result
                    updated += 1
                elif isinstance(result, BaseException):
                    _LOGGER.warning(
                        "Could not update TLE for %s (%s): %s",
                        name or catnr,
                        catnr,
                        result,
                    )

            if updated:
                self._last_tle_fetch = now
                self._last_failure = None
                _LOGGER.debug("Updated %d TLE(s) from %s", updated, self.base_url)
            else:
                self._last_failure = now

    async def _async_fetch_record(self, catnr: int, name_hint: str) -> SatelliteRecord:
        session = async_get_clientsession(self.hass)
        timeout = aiohttp.ClientTimeout(total=25)

        url = self.base_url
        params: dict[str, str] | None = {"CATNR": str(catnr), "FORMAT": "TLE"}
        if "{catnr}" in url:
            url = url.replace("{catnr}", str(catnr))
            params = None

        async with session.get(
            url,
            params=params,
            timeout=timeout,
            headers={"User-Agent": "ha-orbit/1.0 (+homeassistant)"},
        ) as response:
            if response.status != 200:
                raise UpdateFailed(f"TLE endpoint returned HTTP {response.status}")
            text = await response.text()

        parsed = parse_tle_text(catnr, text)
        if parsed is None:
            raise UpdateFailed("TLE endpoint returned no usable element set")

        name, line1, line2 = parsed
        try:
            return SatelliteRecord.from_tle(
                catnr,
                name or name_hint,
                line1,
                line2,
                dt_util.utcnow(),
                text,
            )
        except Exception as err:  # sgp4 raises ValueError for malformed TLEs
            raise UpdateFailed(f"Invalid TLE for {catnr}: {err}") from err

    # ------------------------------------------------------------------ #
    # Device trackers
    # ------------------------------------------------------------------ #
    def _collect_trackers(self) -> list[dict[str, Any]]:
        trackers: list[dict[str, Any]] = []
        for index, entity_id in enumerate(self._tracker_ids):
            state = self.hass.states.get(entity_id)
            if state is None or state.state in ("unknown", "unavailable"):
                continue
            attributes = state.attributes
            try:
                latitude = float(attributes.get("latitude"))
                longitude = float(attributes.get("longitude"))
            except (TypeError, ValueError):
                continue
            if not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
                continue
            trackers.append(
                {
                    "entity_id": entity_id,
                    "name": attributes.get("friendly_name") or entity_id.split(".", 1)[-1],
                    "lat": round(latitude, 5),
                    "lon": round(longitude, 5),
                    "state": state.state,
                    "color": TRACKER_COLORS[index % len(TRACKER_COLORS)],
                }
            )
        return trackers
