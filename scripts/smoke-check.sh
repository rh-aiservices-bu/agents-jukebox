#!/usr/bin/env bash
# End-to-end smoke (#609). Requires Python 3, kubectl and an authenticated
# OpenShell CLI pointed at the same instance. Run one smoke per workspace.
#   CONSOLE_URL=https://agents-jukebox-aj-dev.APPS_DOMAIN \
#   KEYCLOAK_URL=https://sso.APPS_DOMAIN TEST_PASSWORD=... ./scripts/smoke-check.sh
# AJ_NS defaults to aj-dev; use KUBECONFIG and OPENSHELL_GATEWAY for other
# instances. URLs and REALM also come from .dev-install/$AJ_NS.env (override with SMOKE_PARAMS=<file>).
# TEST_USER defaults to console-user. The reserved agent (SMOKE_AGENT_NAME,
# default smoke-check) uses SMOKE_HARNESS (default ocbox). Both the agent and
# the dedicated egress probe are stopped, not deleted, for reuse on the next run.
set +x
exec python3 - <<'PY'
import base64
import hashlib
import http.client
import http.cookiejar
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from html.parser import HTMLParser
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import HTTPCookieProcessor, HTTPRedirectHandler, Request, build_opener

# The preflight policy from docs/architecture/deployment.md (both bash paths).
POLICY = """version: 1
filesystem_policy:
  include_workdir: true
  read_only: [/usr, /bin, /lib, /lib64, /etc, /proc, /dev/urandom, /var/log]
  read_write: [/sandbox, /tmp, /dev/null]
landlock:
  compatibility: best_effort
network_policies:
  allow_cloudflare:
    name: allow-cloudflare
    endpoints:
      - {host: example.com, port: 443, protocol: tcp}
    binaries:
      - {path: /bin/bash}
      - {path: /usr/bin/bash}
"""
PROBE = "aj-smoke-egress"
PROBE_LABEL = "agents-jukebox.io/smoke-probe=true"


class SmokeError(Exception):
    pass


def fail(message):
    raise SmokeError(message)


def origin(url):
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username is not None:
        fail("expected an HTTPS URL without credentials")
    return f"https://{parts.netloc}"


class Redirects(HTTPRedirectHandler):
    def __init__(self, allowed):
        self.allowed = allowed

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if origin(newurl) not in self.allowed:
            fail("unexpected redirect origin")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class Forms(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.forms = []
        self.fields = None
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "form":
            self.fields = {}
            self.forms.append((a.get("action", ""), self.fields))
        elif tag == "input" and self.fields is not None and a.get("type") == "hidden" and a.get("name"):
            self.fields[a["name"]] = a.get("value", "")

    def handle_endtag(self, tag):
        if tag == "form":
            self.fields = None


def login(opener, jar, base, sso, realm, user, password):
    def page(url, fields=None):
        with opener.open(url, None if fields is None else urlencode(fields).encode(), timeout=15) as response:
            return response.geturl(), response.read().decode()

    def form(current, action_name):
        url, html = current
        for action, fields in Forms(html).forms:
            target = urljoin(url, action)
            if origin(target) == sso and urlsplit(target).path == f"/realms/{realm}/login-actions/{action_name}":
                return target, fields
        return None

    auth = form(page(base + "/api/auth/login"), "authenticate")
    if auth is None:
        fail("Keycloak login form not found")
    action, fields = auth
    consent = form(page(action, {**fields, "username": user, "password": password, "credentialId": ""}), "consent")
    if consent is not None:
        action, fields = consent
        page(action, {**fields, "accept": "Yes"})
    if not any(c.name in {"aj_session", "__Host-aj_session"} and c.value for c in jar):
        fail("OIDC callback did not set a console session")


def command(args, seconds, label, check=True):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=seconds, check=False)
    except subprocess.TimeoutExpired:
        fail(f"{label}: timed out")
    if check and result.returncode:
        fail(f"{label}: exit {result.returncode}")
    return result


def wait_for(check, label, seconds=120):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(2)
    fail(f"{label}: timed out")


def preflight(namespace, workspace):
    shell = ["openshell", "sandbox"]
    kube = ["kubectl", "-n", namespace, "--request-timeout=12s"]
    selector = ["--selector", PROBE_LABEL, "--names", "--workspace", workspace]
    pod = f"{workspace}--{PROBE}"

    def exists():
        listed = command(shell + ["list", *selector], 15, "list egress probe (check OpenShell login)")
        return PROBE in listed.stdout.splitlines()

    managed = exists()
    try:
        if managed:
            command(shell + ["start", PROBE, "--workspace", workspace], 90, "start egress probe")
        else:
            with tempfile.TemporaryDirectory(prefix="aj-smoke-") as directory:
                policy = Path(directory) / "policy.yaml"
                policy.write_text(POLICY, encoding="utf-8")
                command(shell + ["create", "--name", PROBE, "--label", PROBE_LABEL, "--policy", str(policy),
                                 "--no-auto-providers", "--no-tty", "--detach", "--timeout", "90", "--workspace", workspace,
                                 "--", "bash", "-c", "exec sleep infinity"], 110, "create egress probe")
                managed = True
        command(kube + ["wait", "--for=condition=Ready", "--timeout=60s", "pod/" + pod], 65, "wait for egress pod")
        probe = command(shell + ["exec", "--name", PROBE, "--workspace", workspace, "--", "bash", "-lc",
                                 "exec 3<>/dev/tcp/example.com/443 && echo CONNECTED && "
                                 "exec 3<>/dev/tcp/policy.local/80 && echo POLICY_LOCAL"], 20, "egress connections", check=False)
        log = command(kube + ["logs", pod, "--tail=40"], 15, "read egress pod logs").stdout
        if "panicked" in log.lower():
            fail("egress pod logged a panic")
        if probe.returncode or not {"CONNECTED", "POLICY_LOCAL"} <= set(probe.stdout.splitlines()):
            fail("egress probe did not connect to example.com:443 and policy.local:80")
    finally:
        failed = sys.exc_info()[0] is not None
        try:
            if managed or exists():
                command(shell + ["stop", PROBE, "--workspace", workspace], 45, "stop egress probe")
                wait_for(lambda: not command(kube + ["get", "pod", pod, "--ignore-not-found", "-o", "name"],
                                             15, "verify egress pod stopped").stdout.strip(), "stop egress probe", 60)
        except (SmokeError, OSError):
            if not failed:
                raise
            print("# could not confirm egress probe stopped after failure", file=sys.stderr)


def api(opener, base, path, expected, payload=None):
    headers = {"Accept": "application/json"}
    data = None
    if payload is not None:
        headers.update({"Origin": base, "Content-Type": "application/json"})
        data = json.dumps(payload).encode()
    try:
        with opener.open(Request(base + path, data=data, headers=headers), timeout=15) as response:
            if response.status not in expected:
                fail(f"unexpected HTTP {response.status}")
            return {} if response.status == 204 else json.load(response)
    except HTTPError as error:
        # Report only the status and a fixed API error code, never a body.
        try:
            code = json.load(error).get("code")
        except (ValueError, AttributeError):
            code = None
        suffix = f" ({code})" if isinstance(code, str) and re.fullmatch(r"[a-z][a-z_0-9]{0,60}", code) else ""
        fail(f"HTTP {error.code}{suffix}")


def terminal(base, agent_id, ticket):
    # This read-only probe needs one server text frame, not a WebSocket stack.
    nonce = base64.b64encode(os.urandom(16)).decode()
    accept = base64.b64encode(hashlib.sha1((nonce + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
    conn = http.client.HTTPSConnection(urlsplit(base).netloc, timeout=20)
    try:
        conn.request("GET", f"/term/{agent_id}?" + urlencode({"ticket": ticket}), headers={
            "Origin": base, "Upgrade": "websocket", "Connection": "Upgrade",
            "Sec-WebSocket-Key": nonce, "Sec-WebSocket-Version": "13",
        })
        with conn.getresponse() as response:
            if response.status != 101 or response.getheader("Sec-WebSocket-Accept") != accept:
                fail(f"terminal upgrade failed (HTTP {response.status})")
            frame = response.fp.read(2)
            if len(frame) != 2 or frame[0] != 0x81 or frame[1] & 0x80:
                fail("terminal closed or sent an unexpected first frame")
            size = frame[1]
            if size in (126, 127):
                size = int.from_bytes(response.fp.read(2 if size == 126 else 8), "big")
            if not 0 < size <= 1_048_576:
                fail("terminal sent an invalid frame length")
            output = json.loads(response.fp.read(size))
            if output.get("type") != "output" or not output.get("data"):
                fail("terminal did not stream output")
    finally:
        conn.close()


def main():
    env = os.environ
    namespace = env.get("AJ_NS", "aj-dev")
    workspace = env.get("OPENSHELL_WORKSPACE", "default")
    step = 0
    label = "configuration"
    agent_path = None
    stop_needed = False
    result = 0

    def ok(message):
        nonlocal step
        step += 1
        print(f"ok {step} - {message}", flush=True)

    def stop():
        api(opener, base, agent_path + "/stop", {200, 202, 204}, {})
        wait_for(lambda: api(opener, base, agent_path, {200})["status"] == "off", "agent off")

    try:
        local = {}
        params = Path(os.environ.get("SMOKE_PARAMS", f".dev-install/{namespace}.env"))
        if params.is_file():
            with params.open() as lines:
                for line in lines:
                    key, _, value = line.rstrip("\r\n").partition("=")
                    if key in {"PUBLIC_URL", "KEYCLOAK_URL", "REALM"}:
                        local[key] = value
        console_url = env.get("CONSOLE_URL") or env.get("PUBLIC_URL") or env.get("APP_PUBLIC_URL") or local.get("PUBLIC_URL")
        keycloak_url = env.get("KEYCLOAK_URL") or env.get("SSO_URL") or local.get("KEYCLOAK_URL")
        if not console_url or not keycloak_url:
            fail("set CONSOLE_URL and KEYCLOAK_URL or supply dev-install parameters")
        base, sso = origin(console_url), origin(keycloak_url)
        realm = env.get("REALM") or local.get("REALM") or "agents-jukebox"
        password = env.pop("TEST_PASSWORD", "")
        if not password:
            fail("set TEST_PASSWORD for the test account")
        for tool in ("openshell", "kubectl"):
            if not shutil.which(tool):
                fail(f"{tool} is required for the egress preflight")
        if not env.get("KUBECONFIG") and Path(".kubeconfig").is_file():
            env["KUBECONFIG"] = str(Path(".kubeconfig").resolve())
        label = "egress preflight"
        preflight(namespace, workspace)
        ok("egress preflight (CONNECTED, POLICY_LOCAL, no panic; probe stopped)")

        label = "OIDC session"
        jar = http.cookiejar.CookieJar()
        opener = build_opener(Redirects({base, sso}), HTTPCookieProcessor(jar))
        login(opener, jar, base, sso, realm, env.get("TEST_USER", "console-user"), password)
        del password
        ok("OIDC session")

        label = "list agents"
        listing = api(opener, base, "/api/agents", {200})
        ok("list agents")
        label = "reserve smoke agent"
        name = env.get("SMOKE_AGENT_NAME", "smoke-check")
        harness = env.get("SMOKE_HARNESS", "ocbox")
        matching = [agent for agent in listing["agents"] if agent["name"] == name and agent["role"] == "owner"]
        if len(matching) > 1:
            fail("more than one owned agent has the reserved name")
        if matching:
            agent = matching[0]
            if agent["harness"] != harness:
                fail("reserved agent uses a different harness; set SMOKE_HARNESS or SMOKE_AGENT_NAME")
        else:
            if listing.get("truncated"):
                fail("agent list is truncated; cannot verify the reserved name is unused")
            agent = api(opener, base, "/api/agents", {201}, {"name": name, "harness": harness})
        agent_id = agent["id"]
        agent_path = "/api/agents/" + agent_id
        ok(f"{'reuse' if matching else 'create'} reserved agent ({agent_id[:8]})")

        label = "start agent"
        stop_needed = True
        api(opener, base, agent_path + "/start", {200, 202}, {})
        ok("start agent")
        label = "wait for agent and chat channel"

        def connected():
            detail = api(opener, base, agent_path, {200})
            if detail["status"] == "error":
                fail("agent entered error")
            return detail["status"] == "running" and detail.get("channelState") == "connected"

        wait_for(connected, label)
        ok("agent running; chat channel connected")

        label = "create chat session"
        session = agent_path + "/sessions/" + api(opener, base, agent_path + "/sessions", {201}, {})["id"]
        ok(label)
        label = "send chat message"
        after = api(opener, base, session + "/messages", {202}, {"text": "Say hello in one short sentence."})["seq"]
        ok(label)
        label = "receive chat reply"

        def replied():
            nonlocal after
            page = api(opener, base, f"{session}/events?after={after}", {200})
            after = page["nextSeq"]
            for event in page["events"]:
                payload = event["payload"]
                if event["type"] == "status" and payload.get("state") == "error":
                    fail("chat session reported an error")
                if (event["type"] == "message" and payload["role"] == "agent" and payload.get("final")
                        and payload.get("kind") != "thinking" and payload["text"].strip()):
                    return True
            return False

        wait_for(replied, label)
        ok(label)
        label = "open terminal"
        ticket = api(opener, base, agent_path + "/term/ticket", {200}, {})["ticket"]
        if not ticket:
            fail("terminal ticket missing")
        terminal(base, agent_id, ticket)
        ok("terminal opened and streamed output")

        label = "stop agent"
        stop()
        stop_needed = False
        ok("agent off")
    except SmokeError as error:
        print(f"not ok {step + 1} - {label}: {error}", file=sys.stderr)
        result = 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError, http.client.HTTPException) as error:
        # Do not include exception text: HTTP and decoding errors may contain
        # the ticket-bearing URL, an HTML form, or a conversation frame.
        print(f"not ok {step + 1} - {label}: {type(error).__name__}", file=sys.stderr)
        result = 1
    finally:
        if stop_needed and label != "stop agent":
            try:
                stop()
                print("# agent stopped after failure", flush=True)
            except (SmokeError, OSError, ValueError, KeyError, TypeError, AttributeError, http.client.HTTPException):
                print("# could not confirm stop after failure", file=sys.stderr)
    if not result:
        print(f"# smoke-check PASS {step} steps")
    return result


# Normal termination runs the same stop cleanup as a failed check.
def interrupted(signum, _frame):
    fail(f"interrupted (signal {signum})")


signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)
sys.exit(main())
PY