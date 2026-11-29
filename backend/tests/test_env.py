from typing import TYPE_CHECKING

import pytest
from django.core.exceptions import ImproperlyConfigured

from config.env import EnvSettings, load_env, require_production_safe

if TYPE_CHECKING:
    from pathlib import Path

SECRET = "s3cr3t-value-that-is-long-enough-for-validation-0123456789"
VALID_ENV = {
    "LATTICE_SECRET_KEY": SECRET,
    "LATTICE_DEBUG": "false",
    "LATTICE_ALLOWED_HOSTS": "api.example.com, localhost ,",
    "LATTICE_ALLOWED_ORIGINS": "https://app.example.com,https://admin.example.com:8443",
    "LATTICE_DATABASE_URL": "postgresql://lattice:p%40ss%2Fword@db.internal:6543/lattice",
    "LATTICE_REDIS_URL": "redis://redis.internal:6379/0",
    "LATTICE_LOG_LEVEL": "WARNING",
    "LATTICE_EMAIL_URL": "smtp+starttls://mailer:secret@smtp.example.com",
}


@pytest.fixture
def environ(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    """Start from a LATTICE_* environment populated with valid values."""
    for name, value in VALID_ENV.items():
        monkeypatch.setenv(name, value)
    return monkeypatch


@pytest.mark.usefixtures("environ")
def test_loads_valid_environment() -> None:
    env = load_env(env_file=None)

    assert env.secret_key.get_secret_value() == SECRET
    assert env.debug is False
    assert env.allowed_hosts == ("api.example.com", "localhost")
    assert env.allowed_origins == ("https://app.example.com", "https://admin.example.com:8443")
    assert env.log_level == "WARNING"


@pytest.mark.usefixtures("environ")
def test_database_settings_decode_url_parts() -> None:
    assert load_env(env_file=None).database_settings() == {
        "ENGINE": "django.db.backends.postgresql",
        "NAME": "lattice",
        "USER": "lattice",
        "PASSWORD": "p@ss/word",
        "HOST": "db.internal",
        "PORT": "6543",
    }


def test_database_port_defaults_to_5432(environ: pytest.MonkeyPatch) -> None:
    environ.setenv("LATTICE_DATABASE_URL", "postgres://u:p@db/lattice")

    assert load_env(env_file=None).database_settings()["PORT"] == "5432"


def test_optional_values_have_safe_defaults(environ: pytest.MonkeyPatch) -> None:
    for name in ("LATTICE_DEBUG", "LATTICE_ALLOWED_ORIGINS", "LATTICE_LOG_LEVEL"):
        environ.delenv(name)

    env = load_env(env_file=None)

    assert env.debug is False
    assert env.allowed_origins == ()
    assert env.log_level == "INFO"


def test_missing_required_variables_fail_fast_with_names(environ: pytest.MonkeyPatch) -> None:
    for name in ("LATTICE_SECRET_KEY", "LATTICE_DATABASE_URL", "LATTICE_REDIS_URL"):
        environ.delenv(name)

    with pytest.raises(ImproperlyConfigured) as caught:
        load_env(env_file=None)

    message = str(caught.value)
    assert "LATTICE_SECRET_KEY: Field required" in message
    assert "LATTICE_DATABASE_URL: Field required" in message
    assert "LATTICE_REDIS_URL: Field required" in message


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("LATTICE_SECRET_KEY", "short-secret-hunter2"),
        ("LATTICE_DEBUG", "maybe-hunter2"),
        ("LATTICE_ALLOWED_HOSTS", " , "),
        ("LATTICE_ALLOWED_ORIGINS", "app.example.com"),
        ("LATTICE_ALLOWED_ORIGINS", "https://app.example.com/hunter2"),
        ("LATTICE_DATABASE_URL", "mysql://u:hunter2@db/lattice"),
        ("LATTICE_DATABASE_URL", "postgresql://u:hunter2@db"),
        ("LATTICE_DATABASE_URL", "not a url hunter2"),
        ("LATTICE_REDIS_URL", "http://hunter2@redis:6379"),
        ("LATTICE_LOG_LEVEL", "LOUD-hunter2"),
    ],
)
def test_invalid_values_are_rejected_without_echoing_them(
    environ: pytest.MonkeyPatch, name: str, value: str
) -> None:
    environ.setenv(name, value)

    with pytest.raises(ImproperlyConfigured) as caught:
        load_env(env_file=None)

    message = str(caught.value)
    assert message.startswith("Invalid environment configuration:")
    assert f"{name}:" in message
    assert "hunter2" not in message


def test_environment_file_is_read_and_real_environment_wins(
    environ: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    environ.delenv("LATTICE_REDIS_URL")
    environ.setenv("LATTICE_LOG_LEVEL", "ERROR")
    env_file = tmp_path / ".env"
    env_file.write_text(
        "LATTICE_REDIS_URL=redis://from-file:6379/1\nLATTICE_LOG_LEVEL=DEBUG\n", encoding="utf-8"
    )

    env = load_env(env_file=env_file)

    assert env.redis_url.get_secret_value() == "redis://from-file:6379/1"
    assert env.log_level == "ERROR"


@pytest.mark.usefixtures("environ")
def test_missing_environment_file_is_ignored(tmp_path: Path) -> None:
    assert load_env(env_file=tmp_path / "absent.env").log_level == "WARNING"


@pytest.mark.usefixtures("environ")
def test_secrets_are_masked_in_repr() -> None:
    text = repr(load_env(env_file=None))

    assert SECRET not in text
    assert "p%40ss" not in text


def _env(**changes: str) -> EnvSettings:
    values = {key.removeprefix("LATTICE_").lower(): value for key, value in VALID_ENV.items()}
    values.update(changes)
    return EnvSettings.model_validate(values)


def test_production_accepts_safe_configuration() -> None:
    require_production_safe(_env())


@pytest.mark.parametrize(
    ("changes", "problem"),
    [
        ({"debug": "true"}, "LATTICE_DEBUG must be false"),
        ({"secret_key": "x" * 40}, "LATTICE_SECRET_KEY must be at least 50"),
        ({"secret_key": "insecure-" + "x" * 60}, "LATTICE_SECRET_KEY must be at least 50"),
        ({"secret_key": "django-insecure-" + "x" * 60}, "LATTICE_SECRET_KEY must be at least 50"),
        ({"allowed_hosts": "*"}, "LATTICE_ALLOWED_HOSTS must not contain '*'"),
        ({"allowed_origins": "http://app.example.com"}, "LATTICE_ALLOWED_ORIGINS must use https"),
        ({"email_url": "console:"}, "LATTICE_EMAIL_URL must be an smtp://"),
        ({"dev_insecure_cookie": "true"}, "LATTICE_DEV_INSECURE_COOKIE must be false"),
    ],
)
def test_production_rejects_unsafe_configuration(changes: dict[str, str], problem: str) -> None:
    with pytest.raises(ImproperlyConfigured, match="Unsafe production configuration") as caught:
        require_production_safe(_env(**changes))

    assert problem in str(caught.value)


@pytest.mark.usefixtures("environ")
def test_database_url_options_are_honoured(environ: pytest.MonkeyPatch) -> None:
    environ.setenv(
        "LATTICE_DATABASE_URL",
        "postgresql://u:p@db/lattice?sslmode=verify-full&sslrootcert=%2Fcerts%2Fca.pem"
        "&application_name=lattice-api&connect_timeout=3&target_session_attrs=read-write",
    )

    assert load_env(env_file=None).database_options() == {
        "sslmode": "verify-full",
        "sslrootcert": "/certs/ca.pem",
        "application_name": "lattice-api",
        "connect_timeout": "3",
        "target_session_attrs": "read-write",
    }


@pytest.mark.usefixtures("environ")
def test_database_url_without_query_has_no_options() -> None:
    assert load_env(env_file=None).database_options() == {}


@pytest.mark.parametrize(
    ("query", "reason"),
    [
        ("options=-c%20hunter2", "unsupported connection option (allowed: sslmode,"),
        ("hunter2", "unsupported connection option"),
        ("sslmode=hunter2", "sslmode must be one of"),
        ("connect_timeout=hunter2", "connect_timeout must be a positive integer"),
        ("connect_timeout=0", "connect_timeout must be a positive integer"),
        ("target_session_attrs=hunter2", "target_session_attrs must be one of"),
        ("sslmode=require&sslmode=disable", "repeats connection option 'sslmode'"),
        ("sslrootcert=", "sslrootcert must not be empty"),
    ],
)
def test_database_url_rejects_unsupported_or_invalid_options(
    environ: pytest.MonkeyPatch, query: str, reason: str
) -> None:
    environ.setenv("LATTICE_DATABASE_URL", f"postgresql://u:pw@db/lattice?{query}")

    with pytest.raises(ImproperlyConfigured) as caught:
        load_env(env_file=None)

    message = str(caught.value)
    assert "LATTICE_DATABASE_URL:" in message
    assert reason in message
    assert "hunter2" not in message


@pytest.mark.parametrize(
    "url",
    [
        "redis://redis:6379",
        "redis://redis:6379/",
        "redis://:pw@redis:6379/15",
        "rediss://redis:6380/0?ssl_cert_reqs=required&ssl_ca_certs=%2Fcerts%2Fca.pem",
        "rediss://redis:6380/0?ssl_check_hostname=true",
    ],
)
def test_redis_url_accepts_supported_forms(environ: pytest.MonkeyPatch, url: str) -> None:
    environ.setenv("LATTICE_REDIS_URL", url)

    assert load_env(env_file=None).redis_url.get_secret_value() == url


@pytest.mark.parametrize(
    ("url", "reason"),
    [
        ("redis://redis:6379/hunter2", "database must be a non-negative integer"),
        ("redis://redis:6379/0?db=hunter2", "unsupported connection option (allowed: ssl_"),
        ("redis://redis:6379/0?hunter2=1", "unsupported connection option"),
        ("redis://redis:6379/0?socket_timeout=hunter2", "unsupported connection option"),
        ("redis://redis:6379/0?ssl_cert_reqs=required", "TLS options require rediss://"),
        ("rediss://redis:6380/0?ssl_cert_reqs=hunter2", "ssl_cert_reqs must be one of"),
        ("rediss://redis:6380/0?ssl_check_hostname=hunter2", "ssl_check_hostname must be"),
        ("rediss://redis:6380/0?ssl_ca_certs=a&ssl_ca_certs=b", "repeats connection option"),
    ],
)
def test_redis_url_rejects_options_that_would_fail_later(
    environ: pytest.MonkeyPatch, url: str, reason: str
) -> None:
    environ.setenv("LATTICE_REDIS_URL", url)

    with pytest.raises(ImproperlyConfigured) as caught:
        load_env(env_file=None)

    message = str(caught.value)
    assert "LATTICE_REDIS_URL:" in message
    assert reason in message
    assert "hunter2" not in message


@pytest.mark.usefixtures("environ")
def test_database_pool_defaults_fit_one_process() -> None:
    env = load_env(env_file=None)

    assert env.db_pool_min_size == 1
    assert env.db_pool_max_size == 10
    assert env.db_pool_timeout == 5.0
    assert env.database_pool() == {"min_size": 1, "max_size": 10, "timeout": 5.0}


def test_database_pool_is_configurable(environ: pytest.MonkeyPatch) -> None:
    environ.setenv("LATTICE_DB_POOL_MIN_SIZE", "0")
    environ.setenv("LATTICE_DB_POOL_MAX_SIZE", "4")
    environ.setenv("LATTICE_DB_POOL_TIMEOUT", "2.5")

    assert load_env(env_file=None).database_pool() == {
        "min_size": 0,
        "max_size": 4,
        "timeout": 2.5,
    }


@pytest.mark.parametrize(
    ("values", "name", "reason"),
    [
        ({"LATTICE_DB_POOL_MAX_SIZE": "0"}, "LATTICE_DB_POOL_MAX_SIZE", "greater than or equal"),
        ({"LATTICE_DB_POOL_MAX_SIZE": "1000"}, "LATTICE_DB_POOL_MAX_SIZE", "less than or equal"),
        ({"LATTICE_DB_POOL_MIN_SIZE": "-1"}, "LATTICE_DB_POOL_MIN_SIZE", "greater than or equal"),
        ({"LATTICE_DB_POOL_TIMEOUT": "0"}, "LATTICE_DB_POOL_TIMEOUT", "greater than 0"),
        (
            {"LATTICE_DB_POOL_MIN_SIZE": "5", "LATTICE_DB_POOL_MAX_SIZE": "4"},
            "LATTICE_DB_POOL_MAX_SIZE",
            "must not be below LATTICE_DB_POOL_MIN_SIZE",
        ),
    ],
)
def test_database_pool_rejects_impossible_sizes(
    environ: pytest.MonkeyPatch, values: dict[str, str], name: str, reason: str
) -> None:
    for key, value in values.items():
        environ.setenv(key, value)

    with pytest.raises(ImproperlyConfigured) as caught:
        load_env(env_file=None)

    message = str(caught.value)
    assert f"{name}:" in message
    assert reason in message
