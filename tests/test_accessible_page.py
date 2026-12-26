"""The accessible page (accessible.html), in a browser, on the IC-7300 mock.

It fails when the page itself is broken: it does not connect, a control does
not reach the radio, a change is not spoken, a plain key does something, the
radio is not unkeyed, or axe-core finds a WCAG violation.
tests/accessible_page_browser.mjs has the list.

Needs node, playwright-core and a Chromium, and axe-core for the audit;
each test is skipped without what it needs.
"""

import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def _node(*args, timeout=300, env=None):
    return subprocess.run(["node", str(ROOT / "tests" / "accessible_page_browser.mjs"), *args],
                          check=False, capture_output=True, text=True, timeout=timeout,
                          env=None if env is None else {**os.environ, **env})


@pytest.mark.parametrize("part", ["controls", "axe"])
def test_accessible_page(wfweb_7300_instance, part):
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    probe = _node("--probe", part, timeout=60)
    if probe.returncode != 0:
        pytest.skip("not found: " + probe.stdout.strip())
    _, web_port = wfweb_7300_instance
    result = _node(part, env={"WFWEB_A11Y_URL": f"https://127.0.0.1:{web_port}/accessible.html"})
    assert result.returncode == 0, result.stdout + result.stderr
