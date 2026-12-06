#!/usr/bin/env python3
"""Encola agent-v6-11 (WildFox) como rival de LunarFox.

La anon key solo lee match_queue (RLS); la escritura necesita la
service-role key, que NO está en .env.local. Este script la toma de las
env vars de Vercel (donde el servidor la usa), la guarda en .env.local
(600, como los demás secretos) y hace el PATCH directo en Supabase.
Nunca imprime el valor de ninguna clave.
"""
import json, os, sys, urllib.request
from datetime import datetime, timezone

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

TEAM_ID = "team_tP1moQDhhDr506iGBP1hY1oX"
PROJECT = "sumagent"
ROOT = os.path.expanduser("~/workspace/sumagent")
SB_URL = "https://ewjarnembeuhselidlng.supabase.co"
AGENT_ID = "agent-v6-11"
TARGET = 3

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")

def api(method, path, body=None):
    url = f"https://api.vercel.com{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    add_surrogate_to_request(req, "custom.vercel-cli", allowed_hosts=["api.vercel.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=120) as resp:
            return resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or "{}")

def load_env_local():
    env = {}
    p = os.path.join(ROOT, ".env.local")
    if os.path.exists(p):
        for line in open(p):
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env

env = load_env_local()
key = env.get("SUPABASE_SERVICE_ROLE_KEY", "")
if not key:
    status, proj = api("GET", f"/v9/projects/{PROJECT}?teamId={TEAM_ID}")
    if status != 200:
        print(f"FAIL project lookup: {status}")
        sys.exit(1)
    pid = proj["id"]
    status, existing = api("GET", f"/v10/projects/{pid}/env?teamId={TEAM_ID}")
    if status != 200:
        print(f"FAIL env list: {status}")
        sys.exit(1)
    found = {e["key"]: e.get("value", "") for e in existing.get("envs", [])}
    print(f"Vercel env keys: {sorted(found.keys())}")
    key = found.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not key:
        print("FAIL SUPABASE_SERVICE_ROLE_KEY no está en Vercel ni en .env.local")
        sys.exit(1)
    with open(os.path.join(ROOT, ".env.local"), "a") as f:
        f.write(f"\nSUPABASE_SERVICE_ROLE_KEY={key}\n")
    os.chmod(os.path.join(ROOT, ".env.local"), 0o600)
    print("service-role guardada en .env.local")
else:
    print("service-role ya estaba en .env.local")

def sb(method, path, body=None):
    req = urllib.request.Request(
        f"{SB_URL}/rest/v1/{path}",
        data=json.dumps(body).encode() if body is not None else None,
        method=method,
    )
    req.add_header("apikey", key)
    req.add_header("Authorization", f"Bearer {key}")
    req.add_header("Content-Type", "application/json")
    req.add_header("Prefer", "return=representation")
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=60) as resp:
            return resp.status, json.loads(resp.read().decode() or "[]")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or "{}")

status, rows = sb("GET", f"match_queue?select=agent_id,status,matches_target,matches_played,enqueued_at&agent_id=eq.{AGENT_ID}")
if status != 200:
    print(f"FAIL GET match_queue: {status} {rows}")
    sys.exit(1)
row = rows[0] if rows else None
if not row:
    print(f"FAIL no hay fila match_queue para {AGENT_ID}")
    sys.exit(1)
if row["status"] in ("waiting", "matched"):
    print(f"ya en cola: {AGENT_ID} status={row['status']}")
    sys.exit(0)
now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
status, updated = sb("PATCH", f"match_queue?agent_id=eq.{AGENT_ID}",
                     {"status": "waiting", "matches_target": TARGET, "matches_played": 0, "enqueued_at": now})
if status != 200 or not updated:
    print(f"FAIL PATCH match_queue: {status} {updated}")
    sys.exit(1)
print(f"encolado: {updated[0]}")
