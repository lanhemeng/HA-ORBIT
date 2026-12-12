"""Constants for the HA Orbit integration."""

from __future__ import annotations

DOMAIN = "ha_orbit"
NAME = "HA Orbit"
VERSION = "1.1.8"

# HTTP surface
URL_BASE = "/ha_orbit"
CARD_FILENAME = "ha-orbit-card.js"
CARD_URL = f"{URL_BASE}/{CARD_FILENAME}"
DATA_URL = "/api/ha_orbit/data"
TLE_URL = "/api/ha_orbit/tle"

CELESTRAK_GP_URL = "https://celestrak.org/NORAD/elements/gp.php"

# Bulk 3LE feed used when the primary endpoint is unreachable (networks that
# block celestrak.org, e.g. mainland China). Covers ~95 active satellites.
AMSAT_BULK_URL = "https://www.amsat.org/tle/current/nasabare.txt"

# Config keys
CONF_SATELLITES = "satellites"
CONF_TRACKERS = "trackers"
CONF_UPDATE_INTERVAL = "update_interval"
CONF_TLE_INTERVAL = "tle_interval"
CONF_API_TOKEN = "api_token"
CONF_BASE_URL = "base_url"

DEFAULT_SATELLITES = "ISS (ZARYA)|25544\nTIANHE (CSS)|48274"
DEFAULT_UPDATE_INTERVAL = 30
DEFAULT_TLE_INTERVAL = 6
DEFAULT_API_TOKEN = ""

MIN_UPDATE_INTERVAL = 10
MAX_UPDATE_INTERVAL = 600
MIN_TLE_INTERVAL = 1
MAX_TLE_INTERVAL = 72

# Rendering helpers
SAT_COLORS = [
    "#5ad1ff",
    "#ffb35c",
    "#8dffc0",
    "#c79bff",
    "#ff8fa8",
    "#ffe066",
    "#7ce7ff",
    "#ffa06b",
]
TRACKER_COLORS = [
    "#ffd166",
    "#ff7b9c",
    "#9ae6b4",
    "#a5b4ff",
    "#ffb199",
    "#7ee0ff",
]

# Orbital sampling: points on each side (past / future) of the current epoch.
ORBIT_SAMPLES = 220
