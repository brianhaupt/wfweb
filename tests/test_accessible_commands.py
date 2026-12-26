"""Every command the accessible page sends is in access.cpp's capability table.

A command the table does not have is Admin-only (test_access_table.py), so a
misspelt or renamed one would work for the admin who tried it and be refused
to every member. Source check, no server needed.
"""

import re
from pathlib import Path

from test_access_table import _classified

WEB = Path(__file__).resolve().parent.parent / "resources" / "web"


def _sent():
    js = (WEB / "accessible.js").read_text(encoding="utf-8")
    html = (WEB / "accessible.html").read_text(encoding="utf-8")
    names = set(re.findall(r"\bcmd: '(\w+)'", js))
    names |= set(re.findall(r'data-cmd="(\w+)"', html))              # the level sliders
    names |= set(re.findall(r"\bseatButton\([^,\n]+, '(\w+)'", js))  # the seat's buttons
    # A command written any other way would slip past the patterns above.
    other = [v for v in re.findall(r"\bcmd: *([^,}\n]+)", js)
             if not re.fullmatch(r"'\w+' *", v) and not v.strip().endswith(".dataset.cmd")]
    assert not other, f"accessible.js builds a command this test cannot read: {other}"
    return names


def test_every_command_the_accessible_page_sends_is_in_the_capability_table():
    sent = _sent()
    assert {"setPTT", "setFrequency", "setRfPower", "seatTake"} <= sent, f"commands not parsed: {sorted(sent)}"
    missing = sorted(sent - _classified())
    assert not missing, f"sent by accessible.js but not in access.cpp's tables: {missing}"
