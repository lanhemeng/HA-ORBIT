"""Orbital mechanics and sampling helpers for HA Orbit.

Coordinate frames
-----------------
* TEME / inertial: SGP4 output in kilometres.
* ECEF: inertial vector rotated by GMST.
* Render model space: y-up planet frame used by the card, i.e.
  ``(x, y, z) = (ecef_x, ecef_z, -ecef_y) / earth_radius_km``.
  In this frame latitude is ``asin(y)`` and longitude is ``atan2(-z, x)``,
  which matches the equirectangular day/night textures used by the shader.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from sgp4.api import Satrec

from .const import ORBIT_SAMPLES
from .countries import country_at

_LOGGER = logging.getLogger(__name__)

EARTH_RADIUS_KM = 6378.137
SECONDS_PER_DAY = 86400.0
JULIAN_UNIX_EPOCH = 2440587.5
J2000 = 2451545.0
GST0_DEG = 280.46061837
GST_RATE_DEG = 360.98564736629

UTC = timezone.utc


# --------------------------------------------------------------------------- #
# Time / frame helpers
# --------------------------------------------------------------------------- #
def julian_date(timestamp: float) -> float:
    """Return the Julian date for a POSIX timestamp (UTC)."""
    return timestamp / SECONDS_PER_DAY + JULIAN_UNIX_EPOCH


def split_jd(jd: float) -> tuple[float, float]:
    """Split a Julian date into a ``(.5)`` integer part plus fraction."""
    base = math.floor(jd - 0.5) + 0.5
    return base, jd - base


def gmst(jd: float) -> float:
    """Greenwich mean sidereal time in radians."""
    days = jd - J2000
    return math.radians((GST0_DEG + GST_RATE_DEG * days) % 360.0)


def eci_to_model(x: float, y: float, z: float, theta: float) -> tuple[float, float, float]:
    """Convert an inertial (TEME) vector to the y-up render frame.

    ``theta`` is GMST: ECEF = Rz(-theta) * ECI.
    """
    ct = math.cos(theta)
    st = math.sin(theta)
    ex = ct * x + st * y
    ey = ct * y - st * x
    return ex, z, -ey


def sun_model(jd: float) -> tuple[float, float, float]:
    """Sub-solar unit vector in render model space (low precision, ~0.01 deg)."""
    n = jd - J2000
    mean_lon = math.radians((280.460 + 0.9856474 * n) % 360.0)
    anomaly = math.radians((357.528 + 0.9856003 * n) % 360.0)
    lam = mean_lon + math.radians(1.915) * math.sin(anomaly) + math.radians(0.020) * math.sin(
        2.0 * anomaly
    )
    eps = math.radians(23.439 - 4.0e-7 * n)
    vx = math.cos(lam)
    vy = math.cos(eps) * math.sin(lam)
    vz = math.sin(eps) * math.sin(lam)
    mx, my, mz = eci_to_model(vx, vy, vz, gmst(jd))
    return mx, my, mz


def tle_epoch(line1: str) -> datetime:
    """Parse the TLE epoch (columns 19-32) as an aware UTC datetime."""
    try:
        year_short = int(line1[18:20])
        day_of_year = float(line1[20:32])
    except (ValueError, IndexError):
        return datetime.now(UTC)
    year = 2000 + year_short if year_short < 57 else 1900 + year_short
    return datetime(year, 1, 1, tzinfo=UTC) + timedelta(days=day_of_year - 1.0)


def period_minutes(line2: str) -> float:
    """Orbital period in minutes from the TLE mean motion."""
    try:
        revs_per_day = float(line2[52:63])
    except (ValueError, IndexError):
        return 90.0
    if revs_per_day <= 0:
        return 90.0
    return 1440.0 / revs_per_day


# --------------------------------------------------------------------------- #
# TLE parsing
# --------------------------------------------------------------------------- #
def parse_satellite_config(raw: str) -> list[tuple[int, str]]:
    """Parse the options text field into ``[(catnr, name), ...]``.

    Accepted per line: ``25544``, ``ISS|25544`` or ``ISS,25544``.
    """
    result: list[tuple[int, str]] = []
    seen: set[int] = set()
    for line in (raw or "").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        name = ""
        catnr_part = line
        for sep in ("|", ",", ";"):
            if sep in line:
                left, _, right = line.partition(sep)
                name, catnr_part = left.strip(), right.strip()
                break
        catnr_part = catnr_part.strip()
        if not catnr_part.isdigit():
            # Maybe the order is "25544|ISS"
            if name.isdigit():
                catnr_part, name = name, catnr_part
            else:
                _LOGGER.warning("Ignoring invalid satellite entry: %s", line)
                continue
        catnr = int(catnr_part)
        if catnr <= 0 or catnr in seen:
            continue
        seen.add(catnr)
        result.append((catnr, name))
    return result


def parse_tle_text(catnr: int, text: str) -> tuple[str, str, str] | None:
    """Extract ``(name, line1, line2)`` from a CelesTrak TLE response."""
    lines = [line.strip() for line in (text or "").splitlines() if line.strip()]
    for index, line in enumerate(lines):
        if line.startswith("1 ") and index + 1 < len(lines) and lines[index + 1].startswith("2 "):
            name = ""
            if index > 0 and not lines[index - 1].startswith("1 "):
                name = lines[index - 1]
            return name[:64], line, lines[index + 1]
    # Some mirrors return a bare two-line element set.
    for index, line in enumerate(lines):
        if line.startswith("2 ") and index > 0 and lines[index - 1].startswith("1 "):
            return "", lines[index - 1], line
    _LOGGER.debug("No usable TLE in response for CATNR %s: %s", catnr, text[:200])
    return None


def parse_tle_bulk(text: str) -> dict[int, tuple[str, str, str]]:
    """Parse a multi-satellite 3LE file into ``{catnr: (name, line1, line2)}``.

    Accepts the AMSAT "nasabare" layout (``NAME`` / line1 / line2) as well as
    files that prefix names with ``0 ``. Blank lines and unknown headers are
    skipped, so a partially corrupt file still yields usable records.
    """
    lines = (text or "").splitlines()
    blocks: dict[int, tuple[str, str, str]] = {}
    pending = ""
    index = 0
    while index < len(lines):
        line = lines[index].strip()
        if line.startswith("1 ") and index + 1 < len(lines):
            line2 = lines[index + 1].strip()
            catnr_text = line[2:7].strip() if len(line) > 7 else ""
            if line2.startswith("2 ") and catnr_text.isdigit():
                blocks.setdefault(int(catnr_text), (pending[:64], line, line2))
                pending = ""
                index += 2
                continue
        if line.startswith("0 "):
            pending = line[2:].strip()
        elif line:
            pending = line
        index += 1
    return blocks


# --------------------------------------------------------------------------- #
# Satellite records
# --------------------------------------------------------------------------- #
@dataclass(slots=True)
class SatelliteRecord:
    """A propagated satellite with its raw TLE."""

    catnr: int
    name: str
    line1: str
    line2: str
    sat: Satrec
    epoch: datetime
    period_min: float
    fetched: datetime
    raw: str = ""

    @classmethod
    def from_tle(
        cls,
        catnr: int,
        name: str,
        line1: str,
        line2: str,
        fetched: datetime,
        raw: str = "",
    ) -> "SatelliteRecord":
        sat = Satrec.twoline2rv(line1, line2)
        return cls(
            catnr=catnr,
            name=name or f"SAT {catnr}",
            line1=line1,
            line2=line2,
            sat=sat,
            epoch=tle_epoch(line1),
            period_min=period_minutes(line2),
            fetched=fetched,
            raw=raw or f"{name}\n{line1}\n{line2}",
        )

    @property
    def three_line_element(self) -> str:
        """The 3LE block exactly as CelesTrak serves it."""
        return self.raw.strip("\r\n")

    @property
    def period_seconds(self) -> float:
        return max(600.0, self.period_min * 60.0)


# --------------------------------------------------------------------------- #
# Propagation / snapshot building
# --------------------------------------------------------------------------- #
def _sample(
    record: SatelliteRecord, jd: float, fr: float
) -> tuple[float, float, float, float, float, float] | None:
    """Propagate one instant and return model position + geo/speed values."""
    error, pos, vel = record.sat.sgp4(jd, fr)
    if error not in (0, 6) or not all(math.isfinite(value) for value in pos):
        return None
    jd_ut = jd + fr
    radius_km = math.sqrt(pos[0] * pos[0] + pos[1] * pos[1] + pos[2] * pos[2])
    if not 0.5 * EARTH_RADIUS_KM < radius_km < 100.0 * EARTH_RADIUS_KM:
        return None

    theta = gmst(jd_ut)
    mx, my, mz = eci_to_model(pos[0], pos[1], pos[2], theta)
    scale = 1.0 / EARTH_RADIUS_KM

    ct = math.cos(theta)
    st = math.sin(theta)
    ecef_x = ct * pos[0] + st * pos[1]
    ecef_y = ct * pos[1] - st * pos[0]
    ecef_z = pos[2]
    lat = math.degrees(math.asin(max(-1.0, min(1.0, ecef_z / radius_km))))
    lon = math.degrees(math.atan2(ecef_y, ecef_x))
    speed = math.sqrt(vel[0] * vel[0] + vel[1] * vel[1] + vel[2] * vel[2])
    return mx * scale, my * scale, mz * scale, lat, lon, speed


def _track(
    record: SatelliteRecord,
    jd: float,
    fr: float,
    offset_s: float,
    samples: int,
) -> list[float | None]:
    """Build a flat ``[t, x, y, z, ...]`` track of ``samples`` points."""
    data: list[float | None] = []
    for index in range(samples):
        t = offset_s + index * (record.period_seconds / (samples - 1))
        state = _sample(record, jd, fr + t / SECONDS_PER_DAY)
        if state is None:
            data.extend((round(t, 1), None, None, None))
        else:
            data.extend(
                (
                    round(t, 1),
                    round(state[0], 6),
                    round(state[1], 6),
                    round(state[2], 6),
                )
            )
    return data


def build_snapshot(
    records: list[SatelliteRecord],
    now: datetime,
    trackers: list[dict[str, Any]],
    colors: dict[int, str],
    samples: int = ORBIT_SAMPLES,
    labels: dict[int, str] | None = None,
) -> dict[str, Any]:
    """Return the payload consumed by the card and the TLE API.

    ``labels`` carries the names the user configured, which the card shows
    instead of the catalogue name from the TLE.
    """
    timestamp = now.timestamp()
    jd_total = julian_date(timestamp)
    jd, fr = split_jd(jd_total)
    labels = labels or {}

    sats: list[dict[str, Any]] = []
    for record in records:
        period = record.period_seconds
        past = _track(record, jd, fr, -period, samples)
        future = _track(record, jd, fr, 0.0, samples)

        state = _sample(record, jd, fr)
        if state is None:
            # Very old or decayed TLE: fall back to the first sampled point.
            if future[1] is not None:
                alt = (
                    math.sqrt(future[1] ** 2 + future[2] ** 2 + future[3] ** 2) - 1.0
                ) * EARTH_RADIUS_KM
                now_info = {
                    "lat": 0.0,
                    "lon": 0.0,
                    "alt_km": round(alt, 1),
                    "speed_kms": 0.0,
                    "sunlit": True,
                }
            else:
                now_info = {
                    "lat": 0.0,
                    "lon": 0.0,
                    "alt_km": 0.0,
                    "speed_kms": 0.0,
                    "sunlit": True,
                }
        else:
            sun = sun_model(jd_total)
            radius = math.sqrt(state[0] ** 2 + state[1] ** 2 + state[2] ** 2) or 1.0
            sunlit = (
                state[0] * sun[0] + state[1] * sun[1] + state[2] * sun[2]
            ) / radius > -0.06
            now_info = {
                "lat": round(state[3], 3),
                "lon": round(state[4], 3),
                "alt_km": round((radius - 1.0) * EARTH_RADIUS_KM, 1),
                "speed_kms": round(state[5], 3),
                "sunlit": sunlit,
            }

        now_info["country"] = country_at(now_info.get("lat"), now_info.get("lon"))

        sats.append(
            {
                "catnr": record.catnr,
                "name": record.name,
                "label": labels.get(record.catnr) or record.name,
                "color": colors.get(record.catnr, "#5ad1ff"),
                "period": round(period, 1),
                "epoch": record.epoch.isoformat(),
                "past": past,
                "future": future,
                "now": now_info,
            }
        )

    sun = sun_model(jd_total)
    newest_fetch = max((record.fetched for record in records), default=now)

    return {
        "generated": int(timestamp * 1000),
        "generated_iso": now.isoformat(),
        "sun": [round(value, 6) for value in sun],
        "radius_km": EARTH_RADIUS_KM,
        "samples": samples,
        "sats": sats,
        "trackers": trackers,
        "tle_updated": newest_fetch.isoformat(),
    }
