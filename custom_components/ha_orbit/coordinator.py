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
from homeassistant.helpers.storage import Store
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from homeassistant.util import dt as dt_util

from .const import (
    AMSAT_BULK_URL,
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
    parse_tle_bulk,
    parse_tle_text,
)

_LOGGER = logging.getLogger(__name__)

RETRY_AFTER_FAILURE = timedelta(minutes=5)
USER_AGENT = "ha-orbit/1.0 (+homeassistant)"
NO_TLE_MESSAGE = "No TLE available for any configured satellite"

# Cached 3LE blocks keep the integration usable across restarts and when the
# network cannot reach any TLE source.
STORAGE_VERSION = 1
STORAGE_KEY = f"{DOMAIN}.tle"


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
        self._retry_at: dict[int, datetime] = {}
        self._no_tle_logged = False
        self._cache_loaded = False
        self._fetch_lock = asyncio.Lock()
        self._store = Store(hass, STORAGE_VERSION, f"{STORAGE_KEY}.{entry.entry_id}")
        self._colors = {
            catnr: SAT_COLORS[index % len(SAT_COLORS)]
            for index, (catnr, _name) in enumerate(self._sat_configs)
        }
        self._labels = {catnr: name for catnr, name in self._sat_configs if name}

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

        snapshot = build_snapshot(
            self.satellites,
            now,
            self._collect_trackers(),
            self._colors,
            labels=self._labels,
        )
        if not snapshot["sats"]:
            # Still a valid snapshot: the globe renders, satellites appear as
            # soon as a source answers. Setup must not fail because of this.
            snapshot["tle_error"] = NO_TLE_MESSAGE
        return snapshot

    # ------------------------------------------------------------------ #
    # TLE cache
    # ------------------------------------------------------------------ #
    async def _async_load_cache(self) -> None:
        """Restore the last known 3LE blocks from disk (once per run)."""
        if self._cache_loaded:
            return
        self._cache_loaded = True
        try:
            payload = await self._store.async_load()
        except Exception as err:  # noqa: BLE001 - never block setup on the cache
            _LOGGER.debug("Could not read the TLE cache: %s", err)
            return
        items = (payload or {}).get("sats") if isinstance(payload, dict) else None
        if not isinstance(items, dict):
            return

        now = dt_util.utcnow()
        restored = 0
        for catnr, _name in self._sat_configs:
            item = items.get(str(catnr))
            if not isinstance(item, dict) or catnr in self._records:
                continue
            line1 = item.get("line1")
            line2 = item.get("line2")
            if not isinstance(line1, str) or not isinstance(line2, str):
                continue
            fetched = dt_util.parse_datetime(str(item.get("fetched") or "")) or now
            try:
                self._records[catnr] = SatelliteRecord.from_tle(
                    catnr,
                    str(item.get("name") or ""),
                    line1,
                    line2,
                    fetched,
                )
                restored += 1
            except Exception as err:  # noqa: BLE001 - stale cache is better than none
                _LOGGER.debug("Ignoring cached TLE for %s: %s", catnr, err)

        if restored:
            age = now - max(record.fetched for record in self._records.values())
            _LOGGER.info(
                "Restored %d cached TLE(s), %.1f h old", restored, age.total_seconds() / 3600.0
            )

    def _cache_payload(self) -> dict[str, Any]:
        return {
            "sats": {
                str(record.catnr): {
                    "name": record.name,
                    "line1": record.line1,
                    "line2": record.line2,
                    "fetched": record.fetched.isoformat(),
                }
                for record in self._records.values()
            }
        }

    async def _async_save_cache(self) -> None:
        try:
            await self._store.async_save(self._cache_payload())
        except Exception as err:  # noqa: BLE001 - a failed cache write is harmless
            _LOGGER.debug("Could not write the TLE cache: %s", err)

    # ------------------------------------------------------------------ #
    # TLE fetching
    # ------------------------------------------------------------------ #
    def _due_satellites(self, now: datetime) -> list[tuple[int, str]]:
        """Satellites that need a fetch right now, honouring per-satellite backoff."""
        refresh_due = (
            self._last_tle_fetch is None
            or now - self._last_tle_fetch >= self._tle_interval
        )
        due: list[tuple[int, str]] = []
        for catnr, name in self._sat_configs:
            retry_at = self._retry_at.get(catnr)
            if retry_at is not None and now < retry_at:
                continue
            if catnr not in self._records or refresh_due:
                due.append((catnr, name))
        return due

    async def _async_ensure_tle(self, now: datetime) -> None:
        if not self._sat_configs:
            return
        await self._async_load_cache()

        if not self._due_satellites(now):
            return

        async with self._fetch_lock:
            # Another caller may have refreshed while we waited for the lock.
            due = self._due_satellites(now)
            if not due:
                return

            results = await asyncio.gather(
                *(self._async_fetch_record(catnr, name) for catnr, name in due),
                return_exceptions=True,
            )

            updated = 0
            missing: list[tuple[int, str]] = []
            for (catnr, name), result in zip(due, results, strict=True):
                if isinstance(result, SatelliteRecord):
                    self._records[catnr] = result
                    self._retry_at.pop(catnr, None)
                    updated += 1
                elif isinstance(result, BaseException):
                    missing.append((catnr, name))
                    _LOGGER.warning(
                        "Could not update TLE for %s (%s) from %s: %s",
                        name or catnr,
                        catnr,
                        self.base_url,
                        result,
                    )

            if missing:
                updated += await self._async_fill_from_bulk(missing, now)

            self._last_tle_fetch = now
            backoff = now + RETRY_AFTER_FAILURE
            for catnr, _name in missing:
                if catnr not in self._records:
                    # Retry only the satellites that are still missing.
                    self._retry_at[catnr] = backoff

            if updated:
                await self._async_save_cache()
                _LOGGER.debug("Updated %d TLE(s)", updated)

            if self._records:
                self._no_tle_logged = False
            elif not self._no_tle_logged:
                self._no_tle_logged = True
                _LOGGER.error(
                    "No TLE received for any configured satellite. Tried %s and the "
                    "fallback %s. Is Home Assistant able to reach the internet? "
                    "HA Orbit keeps retrying every %d minutes; a reachable mirror "
                    "can be set in the integration options.",
                    self.base_url,
                    AMSAT_BULK_URL,
                    int(RETRY_AFTER_FAILURE.total_seconds() // 60),
                )

    async def _async_fill_from_bulk(
        self, missing: list[tuple[int, str]], now: datetime
    ) -> int:
        """Fill satellites that the primary endpoint failed to deliver."""
        session = async_get_clientsession(self.hass)
        try:
            async with session.get(
                AMSAT_BULK_URL,
                timeout=aiohttp.ClientTimeout(total=25),
                headers={"User-Agent": USER_AGENT},
            ) as response:
                if response.status != 200:
                    raise UpdateFailed(f"HTTP {response.status}")
                text = await response.text()
        except Exception as err:  # noqa: BLE001 - fallback is best effort
            _LOGGER.debug("Fallback TLE source %s failed: %s", AMSAT_BULK_URL, err)
            return 0

        blocks = parse_tle_bulk(text)
        filled = 0
        for catnr, name in missing:
            block = blocks.get(catnr)
            if block is None:
                continue
            block_name, line1, line2 = block
            try:
                self._records[catnr] = SatelliteRecord.from_tle(
                    catnr,
                    block_name or name,
                    line1,
                    line2,
                    now,
                    f"{block_name or name}\n{line1}\n{line2}",
                )
                filled += 1
            except Exception as err:  # noqa: BLE001 - skip malformed entries
                _LOGGER.debug("Invalid fallback TLE for %s: %s", catnr, err)

        if filled:
            _LOGGER.info(
                "Filled %d TLE(s) from the fallback source %s", filled, AMSAT_BULK_URL
            )
        return filled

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
            headers={"User-Agent": USER_AGENT},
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
