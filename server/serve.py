#!/usr/bin/env python3
"""Local preview server for vfxamp-website (Tailscale only).

Serves the site as static files, plus the client-zone events API with the same
routes and data shape as the Cloudflare Worker (deploy/worker/src/index.js), so
moving to Worker + D1 is a straight swap.

  GET  /api/zones/<zone>/events   -> {"zone": .., "events": [..]}
  POST /api/zones/<zone>/events   body {"shot", "kind", "frame"?, "body"?, "ref"?} -> 201 {"event": ..}

Event fields: id, zone, shot, kind (approve | note | withdraw), ref, frame, body, author, created_at.
Events are append-only. "withdraw" cancels an earlier event named by ref (that's the Undo button).

Storage: data/events/<zone>.jsonl (gitignored). Wiping a zone = deleting its file.

Run:  python3 server/serve.py --bind 100.103.247.63 --port 8421
"""
import argparse
import json
import os
import re
import uuid
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data", "events")
ZONES = json.load(open(os.path.join(ROOT, "deploy", "zones.json")))
ZONES.pop("_comment", None)
KINDS = {"approve", "note", "withdraw"}
MAX_BODY = 4000
LOCAL_AUTHOR = "preview@local"  # the Worker uses the signed-in Access email instead

# Never served, even on Tailscale.
BLOCKED = re.compile(r"^/(\.git|data|server|deploy|HANDOFF\.md|clients/access\.json|\.gitignore)(/|$)")
API = re.compile(r"^/api/zones/([a-z0-9-]+)/events/?$")


def now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def read_events(zone):
    path = os.path.join(DATA, zone + ".jsonl")
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return [json.loads(line) for line in f if line.strip()]


def validate(zone, data, existing):
    if not isinstance(data, dict):
        return "Body must be a JSON object."
    shot, kind = data.get("shot"), data.get("kind")
    if shot not in ZONES[zone]["shots"]:
        return "Unknown shot."
    if kind not in KINDS:
        return "Unknown kind."
    frame = data.get("frame")
    if frame is not None and (not isinstance(frame, int) or frame < 1 or frame > 100000):
        return "Bad frame."
    body = data.get("body")
    if kind == "note":
        if not isinstance(body, str) or not body.strip():
            return "A note needs text."
        if len(body) > MAX_BODY:
            return "Note is too long."
    elif body is not None:
        return "Only notes carry text."
    ref = data.get("ref")
    if kind == "withdraw":
        target = next((e for e in existing if e["id"] == ref), None)
        if not target or target["shot"] != shot or target["kind"] == "withdraw":
            return "Nothing to undo."
    elif ref is not None:
        return "Only withdraw carries ref."
    return None


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def json(self, code, obj):
        raw = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def api_zone(self):
        m = API.match(self.path.split("?")[0])
        if not m:
            return None
        zone = m.group(1)
        return zone if zone in ZONES else ""

    def do_GET(self):
        path = self.path.split("?")[0]
        if BLOCKED.match(path):
            return self.send_error(404)
        zone = self.api_zone()
        if zone is not None:
            if not zone:
                return self.json(404, {"error": "Unknown zone."})
            return self.json(200, {"zone": zone, "events": read_events(zone)})
        if self.headers.get("Range") and self.serve_range(path):
            return
        super().do_GET()

    def do_HEAD(self):
        if BLOCKED.match(self.path.split("?")[0]):
            return self.send_error(404)
        super().do_HEAD()

    def do_POST(self):
        zone = self.api_zone()
        if zone is None:
            return self.send_error(405)
        if not zone:
            return self.json(404, {"error": "Unknown zone."})
        try:
            n = int(self.headers.get("Content-Length", 0))
            if n > 16384:
                return self.json(413, {"error": "Too large."})
            data = json.loads(self.rfile.read(n) or b"null")
        except (ValueError, json.JSONDecodeError):
            return self.json(400, {"error": "Bad JSON."})
        existing = read_events(zone)
        err = validate(zone, data, existing)
        if err:
            return self.json(400, {"error": err})
        event = {
            "id": str(uuid.uuid4()), "zone": zone, "shot": data["shot"], "kind": data["kind"],
            "ref": data.get("ref"), "frame": data.get("frame"),
            "body": data.get("body").strip() if data["kind"] == "note" else None,
            "author": LOCAL_AUTHOR, "created_at": now(),
        }
        os.makedirs(DATA, exist_ok=True)
        with open(os.path.join(DATA, zone + ".jsonl"), "a") as f:
            f.write(json.dumps(event) + "\n")
        self.json(201, {"event": event})

    def serve_range(self, path):
        """Single byte-range support so Safari/iOS can play and seek video."""
        fs = self.translate_path(path)
        if not os.path.isfile(fs):
            return False
        m = re.match(r"bytes=(\d*)-(\d*)$", self.headers["Range"].strip())
        if not m:
            return False
        size = os.path.getsize(fs)
        if m.group(1):
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else size - 1
        else:
            start, end = max(0, size - int(m.group(2))), size - 1
        end = min(end, size - 1)
        if start > end:
            self.send_response(416)
            self.send_header("Content-Range", "bytes */%d" % size)
            self.end_headers()
            return True
        self.send_response(206)
        self.send_header("Content-Type", self.guess_type(fs))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        with open(fs, "rb") as f:
            f.seek(start)
            left = end - start + 1
            try:
                while left:
                    chunk = f.read(min(1 << 20, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass
        return True


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--bind", default="100.103.247.63")
    ap.add_argument("--port", type=int, default=8421)
    a = ap.parse_args()
    Handler.extensions_map.update({".mp4": "video/mp4", ".mov": "video/quicktime"})
    print("Serving %s on http://%s:%d/" % (ROOT, a.bind, a.port))
    ThreadingHTTPServer((a.bind, a.port), Handler).serve_forever()
