#!/usr/bin/env python3
"""End-to-end test of ABHost's MCP mode (docs/mcp.md).

Starts `ABHost --mcp` from ENGINE_DIR (an engine directory, or a build's bin/)
and speaks MCP to it over its standard streams, newline-delimited JSON-RPC:
the handshake of the 2025-11-25 era and the stateless 2026-07-28 revision,
tools/list, `browser` cells that open a tab on a data: URL page and read its
title, attach a screenshot, time out, are cancelled and throw, and a clean
exit once the host's input ends. Prints one line per step; exits non-zero on
the first failure.

Usage: e2e-mcp.py ENGINE_DIR [--prelude DIR]

--prelude DIR runs the prelude in DIR (ABHost --mcp-prelude) instead of the
one built into ABHost.
"""
import base64
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time

TIMEOUT = 60
MODERN = "2026-07-28"
LEGACY = "2025-11-25"
META = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": {"name": "e2e-mcp", "version": "1"},
}
PAGE = "data:text/html,<title>MCP e2e</title><body style='background:%23f00'><h1>hello</h1>"


class Failure(Exception):
    pass


class Server:
    def __init__(self, command):
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.next_id = 1
        self.messages = queue.Queue()
        # The host's diagnostics, shown when a step fails.
        self.stderr = []
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._drain_stderr, daemon=True).start()

    def _read(self):
        for line in self.process.stdout:
            try:
                self.messages.put(json.loads(line))
            except ValueError:
                self.messages.put(Failure(f"not JSON on standard output: {line[:200]!r}"))
        self.messages.put(None)

    def _drain_stderr(self):
        for line in self.process.stderr:
            self.stderr.append(line.decode("utf-8", "replace").rstrip())

    def send(self, message):
        self.process.stdin.write((json.dumps(message) + "\n").encode())
        self.process.stdin.flush()

    def request(self, method, params=None):
        """Sends a request; returns its id."""
        request_id = self.next_id
        self.next_id += 1
        message = {"jsonrpc": "2.0", "id": request_id, "method": method}
        if params is not None:
            message["params"] = params
        self.send(message)
        return request_id

    def notify(self, method, params=None):
        message = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        self.send(message)

    def receive(self, timeout=TIMEOUT):
        try:
            message = self.messages.get(timeout=timeout)
        except queue.Empty:
            raise Failure(f"no message in {timeout}s")
        if message is None:
            raise Failure("the host closed its output")
        if isinstance(message, Failure):
            raise message
        return message

    def answer(self, request_id, timeout=TIMEOUT):
        message = self.receive(timeout)
        if message.get("jsonrpc") != "2.0" or message.get("id") != request_id:
            raise Failure(f"expected the answer to {request_id}, got {json.dumps(message)[:400]}")
        return message

    def call(self, method, params=None):
        answer = self.answer(self.request(method, params))
        if "error" in answer:
            raise Failure(f"{method}: {answer['error']}")
        return answer["result"]

    def run(self, code, timeout=None, modern=False):
        """Runs a cell; returns (content, isError)."""
        arguments = {"code": code}
        if timeout is not None:
            arguments["timeout"] = timeout
        params = {"name": "browser", "arguments": arguments}
        if modern:
            params["_meta"] = META
        result = self.call("tools/call", params)
        if modern and result.get("resultType") != "complete":
            raise Failure(f"tools/call: a 2026-07-28 result without resultType: {result}")
        return result["content"], result.get("isError", False)


def text_of(content):
    return "\n".join(item["text"] for item in content if item["type"] == "text")


def check(condition, message):
    if not condition:
        raise Failure(message)


def main():
    arguments = sys.argv[1:]
    prelude = None
    if "--prelude" in arguments:
        index = arguments.index("--prelude")
        if index + 1 >= len(arguments):
            sys.exit(__doc__)
        prelude = arguments[index + 1]
        del arguments[index:index + 2]
    if len(arguments) != 1:
        sys.exit(__doc__)
    name = "ABHost.exe" if os.name == "nt" else "ABHost"
    command = [os.path.join(arguments[0], name), "--mcp"] + (["--mcp-prelude", prelude] if prelude else [])
    server = Server(command)
    watchdog = threading.Timer(TIMEOUT * 4, server.process.kill)
    watchdog.start()
    try:
        # The handshake era.
        result = server.call("initialize", {
            "protocolVersion": LEGACY, "capabilities": {}, "clientInfo": {"name": "e2e-mcp", "version": "1"},
        })
        check(result["protocolVersion"] == LEGACY, f"initialize: negotiated {result['protocolVersion']}")
        check("tools" in result["capabilities"], f"initialize: no tools capability: {result}")
        check("resultType" not in result, f"initialize: a handshake-era result with resultType: {result}")
        server.notify("notifications/initialized")
        older = server.call("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "x", "version": "1"}})
        check(older["protocolVersion"] == "2025-06-18", f"initialize: an older revision became {older['protocolVersion']}")
        # 2025-03-26 has batches, which the server does not take: it is not negotiated.
        batches = server.call("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "x", "version": "1"}})
        check(batches["protocolVersion"] == LEGACY, f"initialize: 2025-03-26 became {batches['protocolVersion']}")
        unknown = server.call("initialize", {"protocolVersion": "1999-01-01", "capabilities": {}, "clientInfo": {"name": "x", "version": "1"}})
        check(unknown["protocolVersion"] == LEGACY, f"initialize: an unknown revision became {unknown['protocolVersion']}")
        check(server.call("ping") == {}, "ping")
        info = result["serverInfo"]
        print(f"initialize: {result['protocolVersion']}, {info['name']} {info['version']}")

        # The 2026-07-28 revision.
        discover = server.call("server/discover", {"_meta": META})
        check(discover.get("resultType") == "complete", f"server/discover: resultType: {discover}")
        check(MODERN in discover["supportedVersions"], f"server/discover: versions {discover['supportedVersions']}")
        check("tools" in discover["capabilities"], f"server/discover: no tools capability: {discover}")
        check("io.modelcontextprotocol/serverInfo" in discover.get("_meta", {}), f"server/discover: no serverInfo: {discover}")
        refused = server.answer(server.request("tools/list", {"_meta": dict(META, **{"io.modelcontextprotocol/protocolVersion": "1900-01-01"})}))
        error = refused.get("error", {})
        check(error.get("code") == -32022 and MODERN in error.get("data", {}).get("supported", []),
              f"an unsupported revision: {refused}")
        check(server.call("ping", {"_meta": META}).get("resultType") == "complete", "ping: no resultType")
        missing = server.answer(server.request("no/such/method", {"_meta": META}))
        check(missing.get("error", {}).get("code") == -32601, f"an unknown method: {missing}")
        # Modern requests carry both the revision and the client's capabilities; server/discover is modern only.
        incomplete = {k: v for k, v in META.items() if k != "io.modelcontextprotocol/clientCapabilities"}
        for method, params in (("tools/list", {"_meta": incomplete}), ("server/discover", None), ("server/discover", {})):
            refused = server.answer(server.request(method, params))
            check(refused.get("error", {}).get("code") == -32602, f"{method} {params}: {refused}")
        modern_initialize = server.answer(server.request("initialize", {
            "_meta": META, "protocolVersion": LEGACY, "capabilities": {}, "clientInfo": {"name": "x", "version": "1"},
        }))
        check(modern_initialize.get("error", {}).get("code") == -32601, f"a 2026-07-28 initialize: {modern_initialize}")
        print(f"server/discover: {discover['supportedVersions']}")

        # The JSON-RPC envelope.
        for message, answer_id in (
            ({"id": 900, "method": "ping"}, 900),
            ({"jsonrpc": "1.0", "id": 901, "method": "ping"}, 901),
            ({"jsonrpc": "2.0", "id": 902, "method": 5}, 902),
            ({"jsonrpc": "2.0", "id": None, "method": "ping"}, None),
            ({"jsonrpc": "2.0", "id": [1], "method": "ping"}, None),
            ({}, None),
        ):
            server.send(message)
            answer = server.receive()
            check(answer.get("id") == answer_id and answer.get("error", {}).get("code") == -32600,
                  f"{message}: {json.dumps(answer)[:300]}")
        # Responses and notifications get no answer: the next answer is the ping's.
        server.send({"jsonrpc": "2.0", "id": 903, "result": {}})
        server.notify("notifications/progress", {"progressToken": 1, "progress": 1})
        ping = server.request("ping")
        check(server.receive().get("id") == ping, "a response or notification was answered")
        print("envelope: invalid requests get -32600, responses and notifications nothing")

        for modern in (False, True):
            listed = server.call("tools/list", {"_meta": META} if modern else None)
            tools = listed["tools"]
            check([tool["name"] for tool in tools] == ["browser"], f"tools/list: {[tool['name'] for tool in tools]}")
            schema = tools[0]["inputSchema"]
            check(schema.get("required") == ["code"] and set(schema["properties"]) == {"code", "timeout"}, f"tools/list: schema {schema}")
            check(tools[0]["description"].strip(), "tools/list: the tool has no description")
            check((listed.get("resultType") == "complete") == modern, f"tools/list: resultType {listed.get('resultType')}")
        print(f"tools/list: browser, {len(tools[0]['description'])} characters of description")

        # Cells.
        content, failed = server.run(f"const tab = await browser.open({{ name: 'e2e', url: {json.dumps(PAGE)} }});\n"
                                     "return await tab.title();")
        check(not failed and "MCP e2e" in text_of(content), f"title: {content}")
        print(f"title: {text_of(content)!r}")

        content, failed = server.run("const tab = await browser.open({ name: 'e2e' });\nawait tab.screenshot();", modern=True)
        images = [item for item in content if item["type"] == "image"]
        check(not failed and images, f"screenshot: no image in {[item['type'] for item in content]}, {text_of(content)}")
        data = base64.b64decode(images[0]["data"])
        check(images[0]["mimeType"] in ("image/png", "image/jpeg") and (data[:8] == b"\x89PNG\r\n\x1a\n" or data[:3] == b"\xff\xd8\xff"),
              f"screenshot: {images[0]['mimeType']} starting {data[:8]!r}")
        print(f"screenshot: {images[0]['mimeType']}, {len(data)} bytes")

        content, failed = server.run("print('one'); print('two'); return 40 + 2;")
        check(not failed and "one" in text_of(content) and "42" in text_of(content), f"print: {content}")
        print("print: " + text_of(content).replace("\n", " | "))

        # The tool's input schema.
        for arguments, expected in (
            ({"code": "1", "timeot": 5}, "unknown argument `timeot`"),
            ({"code": "1", "timeout": "5"}, "`timeout` is a number"),
            ({"code": "1", "timeout": None}, "`timeout` is a number"),
            ({"timeout": 5}, "`code` is the JavaScript to run"),
        ):
            result = server.call("tools/call", {"name": "browser", "arguments": arguments})
            check(result.get("isError") and expected in text_of(result["content"]), f"arguments {arguments}: {result}")
        print("arguments: unknown keys and a timeout that is no number are refused")

        # A large completion value shares the text budget, without cutting a UTF-8 character in half.
        content, failed = server.run("print('ab'); '😀'.repeat(1 << 19)")
        text = text_of(content)
        prefix, _, notice = text.rpartition("\n")
        expected_bytes = 3 + (1 << 21)
        spill = re.fullmatch(r"\[output truncated at 1 MiB: all (\d+) bytes are in (.+); the file is removed when this server exits\]", notice)
        check(not failed and spill and int(spill[1]) == expected_bytes and prefix == "ab\n" + "😀" * (((1 << 20) - 3) // 4),
              f"a large result: {len(text)} characters, ending {text[-200:]!r}")
        spill_path = spill[2]
        check(re.fullmatch(r"cell-\d+\.txt", os.path.basename(spill_path)), f"spill path: {spill_path!r}")
        with open(spill_path, "rb") as file:
            check(file.read() == b"ab\n" + "😀".encode() * (1 << 19), f"incomplete output: {spill_path}")
        print(f"large result: {expected_bytes} bytes saved; {len(prefix.encode())} bytes kept inline")

        content, failed = server.run("throw new Error('e2e boom');")
        check(failed and text_of(content).startswith("Error: e2e boom"), f"throw: {content}")
        print(f"throw: {text_of(content).splitlines()[0]}")

        started = time.monotonic()
        content, failed = server.run("print('before'); await sleep(20000); print('after');", timeout=1)
        took = time.monotonic() - started
        check(failed and text_of(content) == "before\ncell timed out after 1s" and took < 10,
              f"timeout: {content} after {took:.1f}s")
        print(f"timeout: {text_of(content).replace(chr(10), ' | ')!r} in {took:.1f}s")

        # A cancelled cell is not answered; the cells after it run.
        cancelled = server.request("tools/call", {"name": "browser", "arguments": {"code": "await sleep(30000); return 'late';"}})
        queued = server.request("tools/call", {"name": "browser", "arguments": {"code": "return 'queued';"}})
        server.notify("notifications/cancelled", {"requestId": queued, "reason": "e2e"})
        time.sleep(0.3)
        server.notify("notifications/cancelled", {"requestId": cancelled, "reason": "e2e"})
        started = time.monotonic()
        content, failed = server.run("return 'next';")
        check(not failed and "next" in text_of(content) and time.monotonic() - started < 10, f"after cancel: {content}")
        ping = server.request("ping")
        answer = server.receive()
        check(answer.get("id") == ping, f"a cancelled request was answered: {json.dumps(answer)[:300]}")
        print("cancel: the running and the queued cell went unanswered")

        # A cell that never lets the host run is stopped at its deadline where the engine allows it.
        if sys.platform == "darwin" or os.name == "nt":
            for code in ("for (;;) await null;", "while (true) {}"):
                started = time.monotonic()
                content, failed = server.run(code, timeout=1)
                took = time.monotonic() - started
                check(failed and "cell timed out after 1s" in text_of(content) and took < 10, f"{code}: {content} after {took:.1f}s")
            content, failed = server.run("return 'alive';")
            check(not failed and "alive" in text_of(content), f"after a stopped cell: {content}")
            check(server.call("ping") == {}, "ping after a stopped cell")
            print("spin: a promise loop and a busy loop time out; the runtime lives on")

        server.process.stdin.close()
        status = server.process.wait(timeout=TIMEOUT)
        check(status == 0, f"the host exited with status {status}")
        check(not os.path.exists(spill_path), f"spill file survived server exit: {spill_path}")
        print("exited: 0")
    except Exception as error:
        print(f"FAILED: {error}", file=sys.stderr)
        server.process.kill()
        server.process.wait()
        print("\n".join(server.stderr[-50:]), file=sys.stderr)
        sys.exit(1)
    finally:
        watchdog.cancel()


if __name__ == "__main__":
    main()
