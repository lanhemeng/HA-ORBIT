"""Satellite sensors for HA Orbit."""

from __future__ import annotations

from typing import Any

from homeassistant.components.sensor import SensorEntity, SensorStateClass
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import DOMAIN
from .coordinator import OrbitCoordinator


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator: OrbitCoordinator = hass.data[DOMAIN][entry.entry_id]
    async_add_entities(
        SatelliteSensor(coordinator, catnr) for catnr, _name in coordinator.sat_configs
    )


class SatelliteSensor(CoordinatorEntity[OrbitCoordinator], SensorEntity):
    """Altitude above the Earth surface plus orbital attributes."""

    _attr_has_entity_name = True
    _attr_translation_key = "altitude"
    _attr_native_unit_of_measurement = "km"
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_icon = "mdi:satellite-variant"

    def __init__(self, coordinator: OrbitCoordinator, catnr: int) -> None:
        super().__init__(coordinator)
        self._catnr = catnr
        record = coordinator.record_for(catnr)
        # The configured alias is stable even when no TLE has arrived yet.
        configured = next(
            (name for cat, name in coordinator.sat_configs if cat == catnr), ""
        )
        name = configured or (record.name if record else "") or f"SAT {catnr}"
        self._attr_unique_id = f"ha_orbit_{catnr}_altitude"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, str(catnr))},
            name=name,
            manufacturer="CelesTrak",
            model="Orbital satellite",
            configuration_url="https://celestrak.org",
        )

    def _payload(self) -> dict[str, Any] | None:
        for sat in (self.coordinator.data or {}).get("sats", []):
            if sat.get("catnr") == self._catnr:
                return sat
        return None

    @property
    def available(self) -> bool:
        return super().available and self._payload() is not None

    @property
    def native_value(self) -> float | None:
        payload = self._payload()
        if payload is None:
            return None
        return payload.get("now", {}).get("alt_km")

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        payload = self._payload()
        record = self.coordinator.record_for(self._catnr)
        if payload is None or record is None:
            return {}
        now = payload.get("now") or {}
        country = now.get("country") or {}
        return {
            "catnr": self._catnr,
            "satellite": payload.get("name"),
            "latitude": now.get("lat"),
            "longitude": now.get("lon"),
            "speed_kms": now.get("speed_kms"),
            "sunlit": now.get("sunlit"),
            "country": country.get("name"),
            "country_zh": country.get("name_zh"),
            "country_code": country.get("id"),
            "period_min": round(record.period_min, 3),
            "tle_epoch": payload.get("epoch"),
            "tle_line1": record.line1,
            "tle_line2": record.line2,
        }
