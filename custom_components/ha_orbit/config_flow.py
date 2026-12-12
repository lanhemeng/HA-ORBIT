"""Config flow for HA Orbit."""

from __future__ import annotations

from typing import Any

import voluptuous as vol
from homeassistant.config_entries import ConfigEntry, ConfigFlow, OptionsFlow
from homeassistant.helpers import selector

from .const import (
    CONF_API_TOKEN,
    CONF_BASE_URL,
    CONF_SATELLITES,
    CONF_TLE_INTERVAL,
    CONF_TRACKERS,
    CONF_UPDATE_INTERVAL,
    DEFAULT_API_TOKEN,
    DEFAULT_SATELLITES,
    DEFAULT_TLE_INTERVAL,
    DEFAULT_UPDATE_INTERVAL,
    DOMAIN,
    MAX_TLE_INTERVAL,
    MAX_UPDATE_INTERVAL,
    MIN_TLE_INTERVAL,
    MIN_UPDATE_INTERVAL,
)
from .orbit import parse_satellite_config


def _schema(defaults: dict[str, Any]) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(
                CONF_SATELLITES,
                default=str(defaults.get(CONF_SATELLITES) or DEFAULT_SATELLITES),
            ): selector.TextSelector(
                selector.TextSelectorConfig(multiline=True)
            ),
            vol.Optional(
                CONF_TRACKERS,
                default=list(defaults.get(CONF_TRACKERS) or []),
            ): selector.EntitySelector(
                selector.EntitySelectorConfig(
                    domain=["device_tracker", "person", "zone"],
                    multiple=True,
                )
            ),
            vol.Optional(
                CONF_UPDATE_INTERVAL,
                default=int(defaults.get(CONF_UPDATE_INTERVAL) or DEFAULT_UPDATE_INTERVAL),
            ): vol.All(
                vol.Coerce(int),
                vol.Range(min=MIN_UPDATE_INTERVAL, max=MAX_UPDATE_INTERVAL),
            ),
            vol.Optional(
                CONF_TLE_INTERVAL,
                default=int(defaults.get(CONF_TLE_INTERVAL) or DEFAULT_TLE_INTERVAL),
            ): vol.All(
                vol.Coerce(int),
                vol.Range(min=MIN_TLE_INTERVAL, max=MAX_TLE_INTERVAL),
            ),
            vol.Optional(
                CONF_BASE_URL,
                default=str(defaults.get(CONF_BASE_URL) or ""),
            ): selector.TextSelector(selector.TextSelectorConfig()),
            vol.Optional(
                CONF_API_TOKEN,
                default=str(defaults.get(CONF_API_TOKEN) or DEFAULT_API_TOKEN),
            ): selector.TextSelector(
                selector.TextSelectorConfig(type=selector.TextSelectorType.PASSWORD)
            ),
        }
    )


class OrbitConfigFlow(ConfigFlow, domain=DOMAIN):
    """Set up HA Orbit."""

    VERSION = 1

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> Any:
        if self._async_current_entries():
            return self.async_abort(reason="single_instance_allowed")

        errors: dict[str, str] = {}
        if user_input is not None:
            if not parse_satellite_config(user_input.get(CONF_SATELLITES, "")):
                errors["base"] = "invalid_satellites"
            else:
                return self.async_create_entry(
                    title="HA Orbit",
                    data={},
                    options=user_input,
                )

        return self.async_show_form(
            step_id="user",
            data_schema=_schema(user_input or {}),
            errors=errors,
        )

    @staticmethod
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return OrbitOptionsFlow()


class OrbitOptionsFlow(OptionsFlow):
    """Edit satellites, trackers and API settings."""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> Any:
        errors: dict[str, str] = {}
        if user_input is not None:
            if not parse_satellite_config(user_input.get(CONF_SATELLITES, "")):
                errors["base"] = "invalid_satellites"
            else:
                return self.async_create_entry(title="", data=user_input)

        defaults = {**self.config_entry.data, **self.config_entry.options}
        return self.async_show_form(
            step_id="init",
            data_schema=_schema(defaults),
            errors=errors,
        )
