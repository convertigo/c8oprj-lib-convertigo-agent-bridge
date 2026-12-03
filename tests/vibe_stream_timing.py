"""Exercise managed ACP stream timing against a local SSE fixture."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
import os
from pathlib import Path
from queue import Queue
import shutil
import subprocess
import sys
import tempfile
from threading import Thread
import time


ROOT = Path(__file__).resolve().parents[1]


class Provider(BaseHTTPRequestHandler):
    attempts = 0

    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert request["model"] == "local-model" and request["stream"] is True
        Provider.attempts += 1
        attempt = Provider.attempts
        if attempt == 1:
            time.sleep(0.9)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        try:
            self.send_chunk({"role": "assistant"})
            time.sleep(0.04)
            if attempt == 3:
                self.send_chunk({"tool_calls": [{"id": "call1", "type": "function", "index": 0,
                                                "function": {"name": "fixture", "arguments": "{"}}]})
                time.sleep(0.9)
            self.send_chunk({"content": "fixture response"})
            self.send_chunk({}, "stop")
            self.wfile.write(b"data: [DONE]\n\n")
        except OSError:
            pass  # The guard has already closed a stalled attempt.

    def send_chunk(self, delta, reason=None):
        chunk = {"id": "local", "object": "chat.completion.chunk", "created": 2, "model": "local-model",
                 "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
        if reason:
            chunk["usage"] = {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}
        self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
        self.wfile.flush()

    def log_message(self, *_args):
        pass


def run(home, port):
    (home / "config.toml").write_text(f'''active_model = "local-model"
api_timeout = 0.4
api_stream_idle_timeout = 0.25
enable_auto_update = false
enable_update_checks = false
enable_telemetry = false
[[providers]]
name = "local"
api_base = "http://127.0.0.1:{port}/v1"
backend = "generic"
api_style = "openai"
api_key_env_var = "BRIDGE_TEST_DUMMY"
[[models]]
name = "local-model"
provider = "local"
alias = "local-model"
''', encoding="utf-8")
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "VIBE_HOME": str(home),
           "PYTHONPATH": str(ROOT / "sandbox/python"), "PYTHONDONTWRITEBYTECODE": "1",
           "C8O_SANDBOX_MOVES": "0", "C8O_VIBE_REQUEST_TIMINGS": "1",
           "VIBE_ENABLE_TELEMETRY": "false", "VIBE_TEST_DISABLE_AUTO_TITLE": "1",
           "BRIDGE_TEST_DUMMY": "synthetic", "HTTP_PROXY": "http://127.0.0.1:1",
           "HTTPS_PROXY": "http://127.0.0.1:1", "NO_PROXY": "127.0.0.1"}
    executable = shutil.which("vibe-acp", path=str(Path(sys.executable).parent))
    assert executable is not None
    with subprocess.Popen([executable], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True, env=env, cwd=home) as process:
        lines = Queue()

        def read():
            for line in process.stdout:
                lines.put(json.loads(line))
            lines.put(None)

        Thread(target=read, daemon=True).start()

        def rpc(rpc_id, method, params):
            process.stdin.write(json.dumps({"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params}) + "\n")
            process.stdin.flush()
            while (reply := lines.get(timeout=12)) is not None:
                if reply.get("id") == rpc_id:
                    assert "error" not in reply, reply
                    return reply["result"]
            raise AssertionError("ACP exited without replying")

        try:
            rpc(1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}})
            session = rpc(2, "session/new", {"cwd": str(home), "mcpServers": []})["sessionId"]
            session_dir = home / "logs/session/unified" / session
            completions = []
            for turn in (3, 4):
                reply = rpc(turn, "session/prompt", {"sessionId": session,
                            "prompt": [{"type": "text", "text": "Run the stream fixture"}]})
                assert reply["stopReason"] == "end_turn", reply
                completions.extend(action for action in completed_actions(session_dir) if action not in completions)
        finally:
            process.terminate()

    assert len(completions) == 2, completions
    assert Provider.attempts == 4, Provider.attempts
    for index, action_id in enumerate(completions):
        name = hashlib.sha256(action_id.encode()).hexdigest()[:16] + ".json"
        timings = json.loads((session_dir / "convertigo-request-timings" / name).read_text(encoding="utf-8"))
        assert timings.keys() == {"actionId", "attempts"} and timings["actionId"] == action_id
        first, retry = timings["attempts"]
        assert first.keys() == retry.keys() == {"startedAt", "firstTokenAt", "timeToFirstTokenMs"}
        assert 0 < first["startedAt"] < retry["startedAt"] < retry["firstTokenAt"], timings
        assert retry["timeToFirstTokenMs"] >= 25, timings  # Ignores the preceding role-only event.
        if index == 0:
            assert first["firstTokenAt"] is None and first["timeToFirstTokenMs"] is None, timings
        else:
            assert first["startedAt"] < first["firstTokenAt"] < retry["startedAt"], timings
            assert first["timeToFirstTokenMs"] >= 25, timings  # An incomplete tool call still counts as output.


def completed_actions(session_dir):
    for segment in sorted((session_dir / "journal").glob("*.jsonl")):
        for line in segment.read_text(encoding="utf-8").splitlines():
            record = json.loads(line)
            if record["type"] == "action_result" and record["payload"]["result"]["type"] == "completion_succeeded":
                yield record["payload"]["action_id"]


if __name__ == "__main__":
    scratch = ROOT / "_private" / "runtime-contract"
    scratch.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch) as home, ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            run(Path(home), server.server_port)
        finally:
            server.shutdown()
