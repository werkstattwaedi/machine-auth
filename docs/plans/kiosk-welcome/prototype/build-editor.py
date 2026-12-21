#!/usr/bin/env python3
# Copyright Offene Werkstatt Wädenswil
# SPDX-License-Identifier: MIT
"""Builds editor.html from editor.src.html, the motif blocks of the seed (scripts/seed-data/greetings), the logo
of ablauf.html and the greeting catalog. Usage: build-editor.py <lucide icons dir>"""
import json, pathlib, re, sys
here = pathlib.Path(__file__).parent
seed = here / "../../../../scripts/seed-data/greetings"
src, mot = (here / "editor.src.html").read_text(), (seed / "motive.html").read_text()
css = [m for m in re.findall(r"<style>\n?(.*?)</style>", mot, re.S) if "@keyframes ga-pop" in m]
js = re.search(r"<script>\n?(.*?)</script>\s*<script>", mot, re.S)[1]
logo = re.search(r'const LOGO = "([^"]+)"', (here / "ablauf.html").read_text())[1]
g = json.loads((seed / "greetings.json").read_text())

NAMES = {"membership": "Mitgliedschaft", "new-badge": "Neues Badge", "milestone-5": "5. Besuch", "milestone-10": "10. und 25. Besuch", "milestone-50": "50. und 75. Besuch", "milestone-100": "Ab 100 Besuchen",
  "day-keramik": "Welttag der Keramik", "day-holz": "Welttag des Holzes", "day-kunst": "Welttag der Kunst", "day-idee": "Tag der Kreativität", "day-licht": "Tag des Lichts", "day-handwerk": "Welttag des Handwerks", "day-stricken": "Tag des Strickens", "day-stein": "Tag der Geodiversität", "day-reparatur": "Reparaturtag", "day-freiwillige": "Tag der Freiwilligen",
  "weather-rain": "Regen", "weather-heat": "Hitze", "weather-snow": "Schnee", "weather-frost": "Frost", "default": "Immer", "early": "Früh am Morgen", "morning": "Vormittag", "noon": "Mittag", "afternoon": "Nachmittag", "evening-1": "Feierabend", "evening-2": "Abend", "late": "Später Abend",
  "monday": "Montag", "friday": "Freitag", "saturday": "Samstag", "sunday": "Sonntag", "spring": "Frühling", "summer": "Sommer", "autumn": "Herbst", "holz": "Holz", "metall": "Metall", "keramik": "Keramik", "textil": "Textil", "glas": "Glas", "stein": "Stein", "schmuck": "Schmuck", "malen": "Malen & Basteln", "maker": "Makerspace"}
PICS = {"default": "Werkzeugwand", "holz": "Hobel", "metall": "Hammer und Amboss", "keramik": "Töpferscheibe", "textil": "Nähmaschine", "glas-perle": "Glasperle am Brenner", "stein-schleifen": "Schleifrad", "schmuck": "Ring", "malen": "Pinsel und Leinwand", "makerspace": "3D-Drucker", "first-badge": "Badge", "membership": "Mitgliedschaft", "milestone": "Pokal", "kurs": "Kurs",
  "tag-keramik": "Glasierte Schale", "tag-holz": "Baumscheibe", "tag-kunst": "Farbpalette", "tag-idee": "Glühbirne", "tag-licht": "Prisma", "tag-handwerk": "Werkzeug im Topf", "tag-stricken": "Wollknäuel", "tag-stein": "Geode", "tag-reparatur": "Geflickte Tasse", "tag-freiwillige": "Hände mit Herz", "regen": "Regen", "hitze": "Glacé", "schnee": "Schneemann", "frost": "Eiszapfen"}

def when(w):
    o = {}
    for k, v in w.items():
        if k == "event": o["situation"] = v
        elif k == "milestone": o["dayNumber"] = v
        elif k == "hour": o["hour"] = [v.get("min", 0), v.get("max", 23) + 1]
        elif k == "date": o["date"] = {"kind": "range", "from": v[0], "to": v[1]}
        elif k == "worldDay":
            d = g["worldDays"][v]
            o["date"] = {"kind": "day", "from": d["date"]} if "date" in d else {"kind": "nth", "nth": d["nth"], "weekday": d["weekday"], "month": d["month"]}
        else: o[k] = v
    return o
ph = lambda t: t.replace("{name}", "{Vorname}").replace("{n}", "{Anzahl}")
RANK = {7: 2, 6: 3, 5: 4, 3: 5, 2: 6, 1: 7}
fb = g["fixedScreens"]["firstBadge"]
rules = [{"id": "first-badge", "name": "Erstes Badge", "when": {"situation": "first"}, "rank": 1, "layout": "steps", "pic": "first-badge", "texts": [{"title": ph(fb["title"]), "line": fb["line"], "tiles": fb["tiles"]}], "active": True}]
seen = {}
for x in g["greetings"]:
    if "deferred" in x: continue
    key = json.dumps(x["when"], sort_keys=True)
    if key not in seen:
        rid = x["id"] if x["id"] in NAMES else re.sub(r"-\d+$", "", x["id"])
        seen[key] = {"id": rid, "name": NAMES[rid], "when": when(x["when"]), "rank": RANK[x["tier"]], "layout": "wimpel" if x["tier"] in (5, 6, 7) else "standard", "pic": x["illustration"], "texts": [], "active": x.get("active", True)}
        rules.append(seen[key])
    seen[key]["texts"].append({"title": ph(x["title"]), "line": x["line"]})
assert len({r["id"] for r in rules}) == len(rules) == 45
icons = {}
for n in re.findall(r'ic\("([a-z0-9-]+)"\)', src) + ["list", "image", "eye", "settings", "users", "cpu", "package", "receipt", "clipboard-list", "history", "hand", "file-text", "server"]:
    t = (pathlib.Path(sys.argv[1]) / f"{n}.mjs").read_text()
    if alias := re.search(r"from '\./([a-z0-9-]+)\.mjs'", t): t = (pathlib.Path(sys.argv[1]) / f"{alias[1]}.mjs").read_text()
    icons[n] = "".join("<%s %s/>" % (tag, " ".join(f'{k}="{v}"' for k, v in re.findall(r'(\w+): "([^"]*)"', at) if k != "key")) for tag, at in re.findall(r'\[\s*"(\w+)",\s*\{(.*?)\}\s*\]', t, re.S))
    assert icons[n], n
j = lambda o: json.dumps(o, ensure_ascii=False).replace("</", "<\\/")
for k, v in {"/*MOTIF_CSS*/": "\n".join(css), "/*MOTIF_JS*/": js, "/*LOGO*/": logo, "/*ICONS*/": j(icons), "/*SEED*/": j(rules), "/*PICS*/": j([{"id": i, "name": n} for i, n in PICS.items()])}.items():
    assert src.count(k) == 1, k
    src = src.replace(k, v)
(here / "editor.html").write_text(src)
print(len(rules), "rules", sum(len(r["texts"]) for r in rules), "texts", len(css), "css blocks", len(src) // 1024, "KB")
