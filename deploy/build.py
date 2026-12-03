#!/usr/bin/env python3
"""Build dist/ from deploy/manifest.txt, then refuse to finish if anything private slipped in.

  python3 deploy/build.py
"""
import json
import os
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")
LIMIT = 25 * 1024 * 1024  # Workers static asset per-file limit

entries = [l.strip() for l in open(os.path.join(ROOT, "deploy", "manifest.txt"))
           if l.strip() and not l.lstrip().startswith("#")]

shutil.rmtree(DIST, ignore_errors=True)
for rel in entries:
    src = os.path.join(ROOT, rel)
    if not os.path.isfile(src) or os.path.islink(src):
        sys.exit("build: missing or symlinked file in manifest: " + rel)
    dst = os.path.join(DIST, rel)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copy2(src, dst)

# Safety checks on what's about to ship.
emails = set()
acc = os.path.join(ROOT, "clients", "access.json")
if os.path.exists(acc):
    emails = {e.lower() for e in re.findall(r"[\w.+-]+@[\w-]+\.[\w.-]+", open(acc).read())}
problems = []
for dp, _, files in os.walk(DIST):
    for fn in files:
        p = os.path.join(dp, fn)
        rel = os.path.relpath(p, DIST)
        if os.path.getsize(p) > LIMIT:
            problems.append(rel + ": over 25 MB")
        if re.search(r"(^|/)(media|script|shots|data|server)(/|$)|access\.json|HANDOFF", rel):
            problems.append(rel + ": private path")
        text = open(p, "rb").read().decode("utf-8", "ignore").lower()
        for e in emails:
            if e in text:
                problems.append(rel + ": contains a client email")
if problems:
    shutil.rmtree(DIST, ignore_errors=True)
    sys.exit("build: refused\n  " + "\n  ".join(problems))

print("dist/ built: %d files" % len(entries))
for rel in entries:
    print("  " + rel)
