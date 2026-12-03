"""Export Vibe's first-output watchdog observations without changing the journal."""

import asyncio
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import wraps
import hashlib
import json
from pathlib import Path
import tempfile
import time


@dataclass
class CompletionTiming:
    action_id: str
    attempts: list = field(default_factory=list)
    guard: object = None
    started_ns: int = 0

    def start(self, guard):
        self.guard = guard
        self.started_ns = time.perf_counter_ns()
        self.attempts.append({
            "startedAt": time.time_ns() // 1_000_000,
            "firstTokenAt": None,
            "timeToFirstTokenMs": None,
        })

    def output(self, guard):
        if self.guard is not guard:
            return
        attempt = self.attempts[-1]
        if attempt["firstTokenAt"] is None:
            attempt["timeToFirstTokenMs"] = (time.perf_counter_ns() - self.started_ns) // 1_000_000
            attempt["firstTokenAt"] = time.time_ns() // 1_000_000

    def save(self, session_root):
        folder = Path(session_root) / "convertigo-request-timings"
        name = hashlib.sha256(self.action_id.encode("utf-8")).hexdigest()[:16]
        target = folder / (name + ".json")
        # If a recovered action now has no observed HTTP attempt, clear any timing from
        # an earlier execution that wrote its timing but did not commit its result.
        if not self.attempts and not target.is_file():
            return
        folder.mkdir(exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=folder, delete=False) as staged:
            temporary = Path(staged.name)
            try:
                json.dump({"actionId": self.action_id, "attempts": self.attempts}, staged)
                staged.close()
                temporary.replace(target)
            finally:
                temporary.unlink(missing_ok=True)


_current = ContextVar("convertigo_vibe_completion_timing", default=None)


def install():
    from mistralai_vibe_local_harness.vibe._runtime import DurableSessionRuntime, RustLLMCallAction
    from mistralai_vibe_local_harness.vibe.completion_profile.stream_guard import StreamGuard

    resolve_action = DurableSessionRuntime._resolve_action
    record_result = DurableSessionRuntime._record_action_result
    expect_output = StreamGuard.expect_first_output
    mark_output = StreamGuard.mark_output

    @wraps(resolve_action)
    async def resolve(self, action, *args, **kwargs):
        timing = CompletionTiming(action.action_id) if isinstance(action, RustLLMCallAction) else None
        scope = _current.set(timing)
        try:
            return await resolve_action(self, action, *args, **kwargs)
        finally:
            _current.reset(scope)

    @wraps(record_result)
    async def record(self, action, *args, **kwargs):
        timing = _current.get()
        if timing is not None and timing.action_id == action.action_id:
            try:
                # Publish before the result, so even an incremental journal reader sees both.
                await asyncio.to_thread(timing.save, self._store.session_root)
            except (OSError, AttributeError):
                pass
        return await record_result(self, action, *args, **kwargs)

    @wraps(expect_output)
    def start(self):
        timing = _current.get()
        if timing is not None:
            timing.start(self)
        return expect_output(self)

    @wraps(mark_output)
    def first_output(self):
        timing = _current.get()
        if timing is not None:
            timing.output(self)
        return mark_output(self)

    DurableSessionRuntime._resolve_action = resolve
    DurableSessionRuntime._record_action_result = record
    StreamGuard.expect_first_output = start
    StreamGuard.mark_output = first_output
