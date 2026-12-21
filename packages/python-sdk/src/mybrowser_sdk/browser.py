"""Independent Playwright Chromium lifecycle for local, authorized automation."""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
import shutil
import tempfile
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from playwright.async_api import async_playwright, BrowserContext as AsyncContext, Playwright as AsyncPlaywright
from playwright.sync_api import sync_playwright, BrowserContext as SyncContext, Playwright as SyncPlaywright

STANDARD_VERSION = "159.0.8154.6"
STANDARD_REVISION = "1255"
_LOCALE_PATTERN = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$")
_TIMEZONE_PATTERN = re.compile(r"^(?:UTC|GMT|[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)+)$")


class BrowserConfigError(ValueError):
    pass


class BrowserLaunchError(RuntimeError):
    pass


class BrowserLimitError(RuntimeError):
    pass


@dataclass(frozen=True)
class BrowserConfig:
    headless: bool = True
    executable_path: str | None = None
    profile_path: str | None = None
    persistent: bool = False
    timeout_ms: int = 30_000
    locale: str | None = None
    timezone_id: str | None = None
    color_scheme: str | None = None
    viewport: dict[str, int] | None = None
    policy: dict[str, Any] | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.headless, bool) or not isinstance(self.persistent, bool):
            raise BrowserConfigError("headless and persistent must be booleans")
        if not isinstance(self.timeout_ms, int) or not 1000 <= self.timeout_ms <= 120000:
            raise BrowserConfigError("timeout_ms must be 1000..120000")
        if self.persistent and not self.profile_path:
            raise BrowserConfigError("persistent sessions require profile_path")
        for value in (self.executable_path, self.profile_path):
            if value is not None and (not isinstance(value, str) or not value.strip()):
                raise BrowserConfigError("Paths must be nonempty strings")
        if self.locale is not None and (
            not isinstance(self.locale, str) or len(self.locale) > 35 or not _LOCALE_PATTERN.fullmatch(self.locale)
        ):
            raise BrowserConfigError("locale must be a BCP 47 language tag such as en-US")
        if self.timezone_id is not None and (
            not isinstance(self.timezone_id, str) or len(self.timezone_id) > 64
            or not _TIMEZONE_PATTERN.fullmatch(self.timezone_id)
        ):
            raise BrowserConfigError("timezone_id must be an IANA timezone identifier such as Asia/Singapore")
        if self.color_scheme is not None and self.color_scheme not in ("light", "dark"):
            raise BrowserConfigError("color_scheme must be light or dark")
        if self.viewport is not None:
            if not isinstance(self.viewport, dict) or set(self.viewport) != {"width", "height"}:
                raise BrowserConfigError("viewport must contain only width and height")
            width, height = self.viewport["width"], self.viewport["height"]
            if (type(width) is not int or type(height) is not int or not 320 <= width <= 3840
                    or not 240 <= height <= 2160):
                raise BrowserConfigError("viewport must use integer width 320..3840 and height 240..2160")
        if self.policy is not None and not isinstance(self.policy, dict):
            raise BrowserConfigError("policy must be a dict")


@dataclass(frozen=True)
class BrowserInfo:
    id: str
    version: str
    executable_path: str
    profile_path: str
    persistent: bool
    connected: bool
    page_count: int
    started_at: str
    source: str
    environment: dict[str, Any]
    integrity: str = "unchecked"


def _environment(config: BrowserConfig) -> dict[str, Any]:
    environment: dict[str, Any] = {"viewport": {"width": 1280, "height": 800}}
    if config.locale is not None:
        environment["locale"] = config.locale
    if config.timezone_id is not None:
        environment["timezoneId"] = config.timezone_id
    if config.color_scheme is not None:
        environment["colorScheme"] = config.color_scheme
    if config.viewport is not None:
        environment["viewport"] = dict(config.viewport)
    return environment


def _launch_options(config: BrowserConfig, executable_path: str, environment: dict[str, Any]) -> dict[str, Any]:
    options: dict[str, Any] = {
        "executable_path": executable_path,
        "headless": config.headless,
        "chromium_sandbox": os.environ.get("MYBROWSER_CHROMIUM_SANDBOX") != "0",
        "args": ["--site-per-process"],
        "timeout": config.timeout_ms,
        "accept_downloads": False,
        "permissions": [],
        "viewport": environment["viewport"],
    }
    if "locale" in environment:
        options["locale"] = environment["locale"]
    if "timezoneId" in environment:
        options["timezone_id"] = environment["timezoneId"]
    if "colorScheme" in environment:
        options["color_scheme"] = environment["colorScheme"]
    return options


def _environment_report(expected: dict[str, Any], observed: dict[str, Any]) -> dict[str, Any]:
    matches = True
    for key in ("locale", "timezoneId", "colorScheme"):
        if key in expected and observed.get(key) != expected[key]:
            matches = False
    if observed.get("viewport") != expected["viewport"]:
        matches = False
    return {
        "expected": {**expected, "viewport": dict(expected["viewport"])},
        "observed": observed,
        "matches": matches,
    }


def _profile(config: BrowserConfig) -> tuple[Path, bool]:
    if config.profile_path:
        path = Path(config.profile_path).expanduser().resolve()
        path.mkdir(parents=True, exist_ok=True)
        return path, False
    return Path(tempfile.mkdtemp(prefix="mybrowser-profile-")), True


def standard_path(default: str) -> Path:
    # Playwright's two 1.65.1 releases disagree about the bundled revision.
    # Keep the registry root and platform suffix, and require the tested pin.
    path = Path(default)
    for parent in path.parents:
        if re.fullmatch(r"chromium-[0-9]+", parent.name):
            return (parent.with_name(f"chromium-{STANDARD_REVISION}") / path.relative_to(parent)).resolve()
    raise BrowserConfigError("Unknown Playwright cache layout. Specify a browser executable explicitly.")


def _binary(config: BrowserConfig, default: str) -> tuple[str, str]:
    if any(name in os.environ for name in ("MYBROWSER_BUNDLE_ROOT", "MYBROWSER_BUNDLE_KEY", "MYBROWSER_BUNDLE_PURPOSE")):
        raise BrowserConfigError("Use ManagerClient for signed bundles. Direct launch is disabled in bundle mode.")
    path = Path(config.executable_path).expanduser().resolve() if config.executable_path else standard_path(default)
    if not path.is_file():
        raise BrowserConfigError(f"Browser executable not found: {path}")
    try:
        standard = path == standard_path(default)
    except BrowserConfigError:
        standard = False
    return str(path), "playwright-standard" if standard else "external-chromium"


def binary_sha256(path: str | Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _web_url(url: str) -> str:
    from urllib.parse import urlparse
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise BrowserConfigError("Only HTTP and HTTPS pages are supported")
    return url


class BrowserInstance:
    def __init__(self, context: SyncContext, source: str, executable_path: str,
                 profile_path: Path, persistent: bool, temporary: bool, environment: dict[str, Any],
                 on_close: Any) -> None:
        self.id = str(uuid.uuid4())
        self.started_at = datetime.now(timezone.utc).isoformat()
        self.context = context
        self.source = source
        self.executable_path = executable_path
        self.profile_path = profile_path
        self.persistent = persistent
        self.environment = environment
        self._temporary = temporary
        self._closed = False
        self._on_close = on_close
        context.on("close", self._context_closed)

    def _context_closed(self, *_args: Any) -> None:
        self._closed = True
        self._on_close(self.id)
        if self._temporary:
            shutil.rmtree(self.profile_path, ignore_errors=True)

    def info(self) -> BrowserInfo:
        browser = self.context.browser
        return BrowserInfo(self.id, browser.version if browser else "unknown", self.executable_path,
                           str(self.profile_path), self.persistent,
                           not self._closed and (browser.is_connected() if browser else True),
                           0 if self._closed else len(self.context.pages), self.started_at, self.source,
                           {**self.environment, "viewport": dict(self.environment["viewport"])})

    def environment_report(self) -> dict[str, Any]:
        if self._closed:
            raise BrowserLaunchError("Browser instance is closed")
        page = self.context.new_page()
        try:
            page.goto("about:blank")
            observed = page.evaluate("""() => ({
                locale: navigator.language,
                languages: Array.from(navigator.languages),
                timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
                colorScheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
                viewport: { width: window.innerWidth, height: window.innerHeight }
            })""")
            return _environment_report(self.environment, observed)
        finally:
            page.close()

    def new_page(self):
        if self._closed:
            raise BrowserLaunchError("Browser instance is closed")
        return self.context.new_page()

    def goto(self, url: str) -> dict[str, str | int | None]:
        page = self.new_page()
        response = page.goto(_web_url(url), wait_until="domcontentloaded")
        return {"title": page.title(), "url": page.url, "status": response.status if response else None}

    def screenshot(self, path: str, url: str | None = None) -> str:
        page = self.new_page() if url else (self.context.pages[0] if self.context.pages else self.new_page())
        if url:
            page.goto(_web_url(url), wait_until="domcontentloaded")
        page.screenshot(path=path, full_page=True)
        return str(Path(path).resolve())

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.context.close()
        finally:
            self._on_close(self.id)
            if self._temporary:
                shutil.rmtree(self.profile_path, ignore_errors=True)


class BrowserManager:
    def __init__(self, max_instances: int = 4) -> None:
        if not isinstance(max_instances, int) or not 1 <= max_instances <= 32:
            raise BrowserConfigError("max_instances must be 1..32")
        self.max_instances = max_instances
        self._instances: dict[str, BrowserInstance] = {}
        self._driver: SyncPlaywright | None = None

    def launch(self, config: BrowserConfig | None = None) -> BrowserInstance:
        if len(self._instances) >= self.max_instances:
            raise BrowserLimitError("Maximum instance count reached")
        config = config or BrowserConfig()
        if config.policy is not None:
            raise BrowserConfigError("policy is enforced by ManagerClient; use ManagerClient.launch")
        if self._driver is None:
            self._driver = sync_playwright().start()
        playwright = self._driver
        try:
            executable_path, source = _binary(config, playwright.chromium.executable_path)
            profile_path, temporary = _profile(config)
            environment = _environment(config)
            try:
                context = playwright.chromium.launch_persistent_context(
                    str(profile_path), **_launch_options(config, executable_path, environment),
                )
                if source == "playwright-standard" and (not context.browser or context.browser.version != STANDARD_VERSION):
                    context.close()
                    raise BrowserConfigError(f"Expected Chromium {STANDARD_VERSION}")
            except Exception:
                if temporary:
                    shutil.rmtree(profile_path, ignore_errors=True)
                raise
            instance = BrowserInstance(context, source, executable_path, profile_path,
                                       not temporary, temporary, environment,
                                       lambda key: self._instances.pop(key, None))
            self._instances[instance.id] = instance
            return instance
        except Exception as error:
            if not self._instances:
                self._driver = None
                playwright.stop()
            if isinstance(error, BrowserConfigError):
                raise
            raise BrowserLaunchError(f"Could not launch Chromium: {error}") from error

    def list(self) -> list[BrowserInfo]:
        return [instance.info() for instance in self._instances.values()]

    def get(self, instance_id: str) -> BrowserInstance | None:
        return self._instances.get(instance_id)

    def stop(self, instance_id: str) -> bool:
        instance = self._instances.get(instance_id)
        if not instance:
            return False
        instance.close()
        return True

    def close(self) -> None:
        try:
            for instance in list(self._instances.values()):
                instance.close()
        finally:
            if self._driver:
                self._driver.stop()
                self._driver = None

    def __enter__(self):
        return self

    def __exit__(self, *_args: Any):
        self.close()


class AsyncBrowserInstance:
    def __init__(self, context: AsyncContext, source: str, executable_path: str,
                 profile_path: Path, persistent: bool, temporary: bool, environment: dict[str, Any],
                 on_close: Any) -> None:
        self.id = str(uuid.uuid4())
        self.started_at = datetime.now(timezone.utc).isoformat()
        self.context = context
        self.source = source
        self.executable_path = executable_path
        self.profile_path = profile_path
        self.persistent = persistent
        self.environment = environment
        self._temporary = temporary
        self._closed = False
        self._on_close = on_close
        context.on("close", self._context_closed)

    def _context_closed(self, *_args: Any) -> None:
        self._closed = True
        self._on_close(self.id)
        if self._temporary:
            shutil.rmtree(self.profile_path, ignore_errors=True)

    def info(self) -> BrowserInfo:
        browser = self.context.browser
        return BrowserInfo(self.id, browser.version if browser else "unknown", self.executable_path,
                           str(self.profile_path), self.persistent,
                           not self._closed and (browser.is_connected() if browser else True),
                           0 if self._closed else len(self.context.pages), self.started_at, self.source,
                           {**self.environment, "viewport": dict(self.environment["viewport"])})

    async def environment_report(self) -> dict[str, Any]:
        if self._closed:
            raise BrowserLaunchError("Browser instance is closed")
        page = await self.context.new_page()
        try:
            await page.goto("about:blank")
            observed = await page.evaluate("""() => ({
                locale: navigator.language,
                languages: Array.from(navigator.languages),
                timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
                colorScheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
                viewport: { width: window.innerWidth, height: window.innerHeight }
            })""")
            return _environment_report(self.environment, observed)
        finally:
            await page.close()

    async def new_page(self):
        if self._closed:
            raise BrowserLaunchError("Browser instance is closed")
        return await self.context.new_page()

    async def goto(self, url: str) -> dict[str, str | int | None]:
        page = await self.new_page()
        response = await page.goto(_web_url(url), wait_until="domcontentloaded")
        return {"title": await page.title(), "url": page.url, "status": response.status if response else None}

    async def screenshot(self, path: str, url: str | None = None) -> str:
        page = await self.new_page() if url else (self.context.pages[0] if self.context.pages else await self.new_page())
        if url:
            await page.goto(_web_url(url), wait_until="domcontentloaded")
        await page.screenshot(path=path, full_page=True)
        return str(Path(path).resolve())

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            await self.context.close()
        finally:
            self._on_close(self.id)
            if self._temporary:
                shutil.rmtree(self.profile_path, ignore_errors=True)


class AsyncBrowserManager:
    def __init__(self, max_instances: int = 4) -> None:
        if not isinstance(max_instances, int) or not 1 <= max_instances <= 32:
            raise BrowserConfigError("max_instances must be 1..32")
        self.max_instances = max_instances
        self._instances: dict[str, AsyncBrowserInstance] = {}
        self._driver: AsyncPlaywright | None = None
        self._lock = asyncio.Lock()

    async def launch(self, config: BrowserConfig | None = None) -> AsyncBrowserInstance:
        async with self._lock:
            if len(self._instances) >= self.max_instances:
                raise BrowserLimitError("Maximum instance count reached")
            config = config or BrowserConfig()
            if config.policy is not None:
                raise BrowserConfigError("policy is enforced by ManagerClient; use ManagerClient.launch")
            if self._driver is None:
                self._driver = await async_playwright().start()
            playwright = self._driver
            try:
                executable_path, source = _binary(config, playwright.chromium.executable_path)
                profile_path, temporary = _profile(config)
                environment = _environment(config)
                try:
                    context = await playwright.chromium.launch_persistent_context(
                        str(profile_path), **_launch_options(config, executable_path, environment),
                    )
                    if source == "playwright-standard" and (not context.browser or context.browser.version != STANDARD_VERSION):
                        await context.close()
                        raise BrowserConfigError(f"Expected Chromium {STANDARD_VERSION}")
                except BaseException:
                    if temporary:
                        shutil.rmtree(profile_path, ignore_errors=True)
                    raise
                instance = AsyncBrowserInstance(context, source, executable_path, profile_path,
                                                 not temporary, temporary, environment,
                                                 lambda key: self._instances.pop(key, None))
                self._instances[instance.id] = instance
                return instance
            except BaseException as error:
                if not self._instances:
                    self._driver = None
                    await playwright.stop()
                if isinstance(error, BrowserConfigError) or not isinstance(error, Exception):
                    raise
                raise BrowserLaunchError(f"Could not launch Chromium: {error}") from error

    def list(self) -> list[BrowserInfo]:
        return [instance.info() for instance in self._instances.values()]

    def get(self, instance_id: str) -> AsyncBrowserInstance | None:
        return self._instances.get(instance_id)

    async def stop(self, instance_id: str) -> bool:
        instance = self._instances.get(instance_id)
        if not instance:
            return False
        await instance.close()
        return True

    async def close(self) -> None:
        async with self._lock:
            try:
                await asyncio.gather(*(instance.close() for instance in list(self._instances.values())))
            finally:
                if self._driver:
                    await self._driver.stop()
                    self._driver = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args: Any):
        await self.close()
