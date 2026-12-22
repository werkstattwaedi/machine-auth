# Copyright Offene Werkstatt Wädenswil
# SPDX-License-Identifier: MIT
"""Inlines the logo into the prototype: python3 build.py <output.html>."""
import base64
import pathlib
import sys

here = pathlib.Path(__file__).parent
logo = here.parents[2] / "web/apps/checkout/public/logo_oww.png"
data = "data:image/png;base64," + base64.b64encode(logo.read_bytes()).decode()
src = (here / "prototype.src.html").read_text()
pathlib.Path(sys.argv[1]).write_text(src.replace("@@LOGO@@", data))
