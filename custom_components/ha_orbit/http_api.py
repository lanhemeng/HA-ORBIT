"""HTTP views for HA Orbit.

* ``/api/ha_orbit/data``  - full orbit snapshot for the Lovelace card (auth required).
* ``/api/ha_orbit/tle``   - plain TLE / JSON feed for other smart hardware
  (optionally protected by a token configured in the integration options).
"""

from __future__ import annotations

import hmac
import logging
from typing import Any

from aiohttp import web
from homeassistant.components.http import HomeAssistantView
from homeassistant.core import HomeAssistant

from .const import DOMAIN, DATA_URL, TLE_URL
from .coordinator import OrbitCoordinator

_LOGGER = logging.getLogger(__name__)


def _coordinator(hass: HomeAssistant) -> OrbitCoordinator | None:
    coordinator = hass.data.get(DOMAIN, {}).get("coordinator")
    return coordinator if isinstance(coordinator, OrbitCoordinator) else None


def _selected_records(
    coordinator: OrbitCoordinator, catnr_param: str | None
) -> tuple[list[Any], web.Response | None]:
    records = coordinator.satellites
    if catnr_param:
        try:
            wanted = int(catnr_param)
        except ValueError:
            return [], web.json_response({"error": "catnr must be an integer"}, status=400)
        records = [record for record in records if record.catnr == wanted]
        if not records:
            return [], web.json_response(
                {"error": f"satellite {wanted} is not configured"}, status=404
            )
    return records, None


class OrbitDataView(HomeAssistantView):
    """Full orbit snapshot used by the bundled Lovelace card."""

    url = DATA_URL
    name = "api:ha_orbit:data"
    requires_auth = True

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(self, request: web.Request) -> web.Response:
        coordinator = _coordinator(self.hass)
        if coordinator is None or not coordinator.data:
            return self.json_message("HA Orbit is not ready yet", status_code=503)
        return self.json(coordinator.data)


class OrbitTleView(HomeAssistantView):
    """TLE feed for other smart devices (ESP32, displays, ...)."""

    url = TLE_URL
    name = "api:ha_orbit:tle"
    requires_auth = False
    cors_allowed = True

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(self, request: web.Request) -> web.Response:
        coordinator = _coordinator(self.hass)
        if coordinator is None or not coordinator.data:
            return self.json_message("HA Orbit is not ready yet", status_code=503)

        if coordinator.api_token:
            supplied = (
                request.query.get("token")
                or request.headers.get("X-API-Key")
                or ""
            )
            if not hmac.compare_digest(supplied.encode("utf-8"), coordinator.api_token.encode("utf-8")):
                return self.json_message("Invalid API token", status_code=401)

        catnr_param = request.query.get("catnr") or request.query.get("CATNR")
        records, error = _selected_records(coordinator, catnr_param)
        if error is not None:
            return error

        output_format = (
            request.query.get("format") or request.query.get("FORMAT") or "tle"
        ).lower()

        if output_format in ("json", "jsonl"):
            return self.json(self._json_payload(coordinator, records))

        blocks = [record.three_line_element for record in records]
        newline = "\r\n" if any("\r\n" in block for block in blocks) else "\n"
        body = (newline + newline).join(blocks)
        headers = {"Cache-Control": "no-store"}
        return web.Response(
            text=body + newline,
            content_type="text/plain",
            charset="utf-8",
            headers=headers,
        )

    def _json_payload(self, coordinator: OrbitCoordinator, records: list[Any]) -> dict[str, Any]:
        snapshot = coordinator.data or {}
        positions = {
            sat.get("catnr"): sat.get("now") for sat in snapshot.get("sats", [])
        }
        return {
            "generated": snapshot.get("generated"),
            "generated_iso": snapshot.get("generated_iso"),
            "source": coordinator.base_url,
            "satellites": [
                {
                    "catnr": record.catnr,
                    "name": record.name,
                    "tle": [record.line1, record.line2],
                    "epoch": record.epoch.isoformat(),
                    "period_min": round(record.period_min, 3),
                    "position": positions.get(record.catnr),
                }
                for record in records
            ],
        }


def async_register_views(hass: HomeAssistant) -> None:
    """Register both views once per Home Assistant process."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    if domain_data.get("views"):
        return
    hass.http.register_view(OrbitDataView(hass))
    hass.http.register_view(OrbitTleView(hass))
    domain_data["views"] = True
