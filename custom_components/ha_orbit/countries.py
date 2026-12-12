"""Country lookup for sub-satellite points.

Boundaries come from Natural Earth ``1:110m Admin 0 Countries``
(https://www.naturalearthdata.com/, public domain).  The compacted GeoJSON
lives in ``www/geo/countries.json`` so the Lovelace card can draw the same
borders from ``/ha_orbit/geo/countries.json``.

Ring format
-----------
``polys[i].p`` is a flat ``[lon, lat, lon, lat, ...]`` list in degrees,
longitudes are unwrapped across the antimeridian so a ring never jumps by
more than 180 degrees.  ``polys[i].o == 1`` marks an outer ring, ``0`` a hole.
``polys[i].b`` is ``[min_lon, min_lat, max_lon, max_lat]``.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

_LOGGER = logging.getLogger(__name__)

DATA_PATH = Path(__file__).parent / "www" / "geo" / "countries.json"

_dataset: dict[str, Any] | None = None


def _load() -> dict[str, Any]:
    """Load and index the country dataset once."""
    global _dataset
    if _dataset is not None:
        return _dataset

    dataset: dict[str, Any] = {"countries": [], "by_id": {}}
    try:
        with DATA_PATH.open(encoding="utf-8") as handle:
            payload = json.load(handle)
    except (OSError, ValueError) as err:  # missing or broken file: never break setup
        _LOGGER.warning("Country borders unavailable (%s)", err)
        _dataset = dataset
        return dataset

    for country in payload.get("countries", []):
        bbox = country.get("b") or [0.0, 0.0, 0.0, 0.0]
        entry = {
            "id": country.get("id") or "",
            "en": country.get("en") or country.get("id") or "",
            "zh": country.get("zh") or country.get("en") or "",
            "bbox": tuple(float(value) for value in bbox),
            "rings": [
                (bool(ring.get("o")), tuple(ring.get("b") or ()), ring.get("p") or ())
                for ring in country.get("polys", [])
            ],
        }
        dataset["countries"].append(entry)
        dataset["by_id"][entry["id"]] = entry

    _LOGGER.debug("Loaded %d country borders", len(dataset["countries"]))
    _dataset = dataset
    return dataset


def _point_in_ring(x: float, y: float, flat: list[float] | tuple[float, ...]) -> bool:
    """Ray casting test for one ring (flat lon/lat pairs)."""
    inside = False
    count = len(flat) // 2
    if count < 3:
        return False
    jx = flat[-2]
    jy = flat[-1]
    for index in range(count):
        ix = flat[index * 2]
        iy = flat[index * 2 + 1]
        if (iy > y) != (jy > y):
            cross = ix + (y - iy) * (jx - ix) / (jy - iy)
            if x < cross:
                inside = not inside
        jx, jy = ix, iy
    return inside


def _country_contains(entry: dict[str, Any], lat: float, lon: float) -> bool:
    min_lon, min_lat, max_lon, max_lat = entry["bbox"]
    if not (min_lat - 0.01 <= lat <= max_lat + 0.01):
        return False

    for candidate in (lon, lon + 360.0, lon - 360.0):
        if not (min_lon - 0.01 <= candidate <= max_lon + 0.01):
            continue
        outer = False
        hole = False
        for is_outer, bbox, flat in entry["rings"]:
            if len(bbox) == 4 and not (
                bbox[0] - 0.01 <= candidate <= bbox[2] + 0.01
                and bbox[1] - 0.01 <= lat <= bbox[3] + 0.01
            ):
                continue
            if not _point_in_ring(candidate, lat, flat):
                continue
            if is_outer:
                outer = True
            else:
                hole = True
        if outer and not hole:
            return True
    return False


def country_at(lat: float | None, lon: float | None) -> dict[str, Any] | None:
    """Return ``{"id", "name", "name_zh"}`` for a sub-satellite point."""
    if lat is None or lon is None:
        return None
    lat = float(lat)
    lon = float(lon)
    if not (-90.0 <= lat <= 90.0):
        return None

    for entry in _load()["countries"]:
        if _country_contains(entry, lat, lon):
            return {
                "id": entry["id"],
                "name": entry["en"],
                "name_zh": entry["zh"],
            }
    return None
