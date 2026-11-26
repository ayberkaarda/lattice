from __future__ import annotations

import pytest
from django.core.exceptions import ImproperlyConfigured
from pydantic import ValidationError

from config.env import EnvSettings, format_validation_error, require_production_safe

BASE = {
    "secret_key": "s" * 64,
    "allowed_hosts": "api.example.com",
    "database_url": "postgresql://u:p@db:5432/lattice",
    "redis_url": "redis://redis:6379/0",
}


def _env(**overrides: str) -> EnvSettings:
    return EnvSettings.model_validate({**BASE, **overrides})


def test_email_defaults_to_console() -> None:
    env = _env()

    assert env.mailer_settings() == {"BACKEND": "django.core.mail.backends.console.EmailBackend"}
    assert env.email_from == "Lattice <no-reply@localhost>"


@pytest.mark.parametrize(
    ("url", "options"),
    [
        (
            "smtp://mailpit:1025",
            {
                "host": "mailpit",
                "port": 1025,
                "username": "",
                "password": "",
                "use_tls": False,
                "use_ssl": False,
            },
        ),
        (
            "smtp+starttls://user%40x:p%2Fw@smtp.example.com",
            {
                "host": "smtp.example.com",
                "port": 587,
                "username": "user@x",
                "password": "p/w",
                "use_tls": True,
                "use_ssl": False,
            },
        ),
        (
            "smtps://smtp.example.com",
            {
                "host": "smtp.example.com",
                "port": 465,
                "username": "",
                "password": "",
                "use_tls": False,
                "use_ssl": True,
            },
        ),
    ],
)
def test_smtp_urls_map_to_mailer_options(url: str, options: dict[str, object]) -> None:
    mailer = _env(email_url=url).mailer_settings()

    assert mailer["BACKEND"] == "django.core.mail.backends.smtp.EmailBackend"
    assert mailer["OPTIONS"] == {**options, "timeout": 10}


@pytest.mark.parametrize(
    "url",
    [
        "http://mail.example.com",
        "smtp://:25",
        "smtp://mail.example.com/path",
        "smtp://mail.example.com?tls=1",
        "smtp://mail.example.com:notaport",
        "console://somewhere",
    ],
)
def test_invalid_email_urls_are_rejected_without_echoing_them(url: str) -> None:
    with pytest.raises(ValidationError) as error:
        _env(email_url=url)

    message = format_validation_error(error.value)
    assert "LATTICE_EMAIL_URL" in message
    assert url not in message


@pytest.mark.parametrize("sender", ["nobody", "Lattice <a@b.c>\r\nBcc: x@y.z"])
def test_invalid_sender_is_rejected(sender: str) -> None:
    with pytest.raises(ValidationError):
        _env(email_from=sender)


def test_frontend_url_defaults_to_first_origin() -> None:
    assert _env().public_frontend_url == "http://localhost:4200"
    assert (
        _env(allowed_origins="https://app.example.com,https://b.example.com").public_frontend_url
        == "https://app.example.com"
    )
    assert _env(frontend_url="https://web.example.com").public_frontend_url == (
        "https://web.example.com"
    )


def test_frontend_url_must_be_an_origin() -> None:
    with pytest.raises(ValidationError):
        _env(frontend_url="https://web.example.com/app")


def test_production_requires_https_frontend_url() -> None:
    smtp = "smtps://smtp.example.com"
    env = _env(
        allowed_origins="https://app.example.com",
        frontend_url="http://web.example.com",
        email_url=smtp,
    )

    with pytest.raises(ImproperlyConfigured, match="LATTICE_FRONTEND_URL"):
        require_production_safe(env)
    require_production_safe(_env(allowed_origins="https://app.example.com", email_url=smtp))
