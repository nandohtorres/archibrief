"""Structured step logging: one entry line and one exit line per step (ADR-0068).

Every Lambda handler and every sub-step inside the review worker writes
``step.entry`` and ``step.exit`` lines, and the worker writes one
``review.finished`` line per review. The schema is versioned
(``schema: "archibrief.obs/v1"``) and documented in docs/observability.md,
so people, saved Logs Insights queries and a future log-reading agent can
rely on it.

Safety is enforced here, not by reviewers:

- Only fields in ``FIELDS`` are written; any other key is dropped.
- Every string field must look like a code (``CODE_PATTERN``); anything
  else, such as free text, a sentence or a Terraform snippet, becomes
  ``"invalid"``. IDs must be UUIDs.
- Exceptions are logged by class name (``error_type``) and AWS error code
  only, never their message: botocore and pydantic messages can echo input.
- One line is at most ``MAX_LINE_BYTES``. Over the cap, optional fields are
  dropped in a fixed order and ``truncated`` is set.
- Logging can never fail a review: every public function swallows its own
  errors.

Lines go through AWS Lambda Powertools Logger when it is importable (it is
bundled in every Lambda zip) and through a plain JSON writer otherwise, with
the same fields. Handlers import this module, never Powertools directly.
Both writers flush each line, so a hard Lambda timeout still leaves the last
line in CloudWatch.
"""

from __future__ import annotations

import contextlib
import functools
import json
import logging
import re
import sys
import time
import uuid
from collections.abc import Callable, Iterator
from typing import Any

SCHEMA = "archibrief.obs/v1"
SERVICE = "archibrief"
MAX_LINE_BYTES = 2048
MAX_LIST_ITEMS = 20
MAX_FILTERS = 10
CODE_PATTERN = re.compile(r"^[A-Za-z0-9_.:/-]{1,128}$")
# Go deeper IDs: job IDs are 32 hex characters (deeper_jobs.job_id_for);
# finding IDs are short identifiers with no dots, slashes or colons.
HEX32_PATTERN = re.compile(r"^[0-9a-f]{32}$")
ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
INVALID = "invalid"

# Field name -> kind. The allowlist: a key not listed here is never written.
#   code   a string matching CODE_PATTERN, else "invalid"
#   uuid   a UUID in canonical form, else "invalid"
#   hex32  32 lowercase hex characters, else "invalid"
#   id     ^[A-Za-z0-9_-]{1,64}$, else "invalid"
#   int    an int (not bool), else dropped
#   bool   a bool, else dropped
#   codes  a list of codes, at most MAX_LIST_ITEMS
#   ms     a map of code -> int (per-step durations)
FIELDS: dict[str, str] = {
    # Envelope.
    "event": "code",
    "schema": "code",
    "step": "code",
    "phase": "code",
    "function_name": "code",
    "function_request_id": "code",
    "cold_start": "bool",
    # Correlation.
    "review_id": "uuid",
    "job_id": "hex32",
    "finding_id": "id",
    "execution_name": "code",
    "parent_request_id": "code",
    "child_request_id": "code",
    "attempt": "int",
    # Outcome.
    "outcome": "code",
    "reason_code": "code",
    "error_type": "code",
    "aws_error_code": "code",
    "http_status": "int",
    "duration_ms": "int",
    "remaining_ms": "int",
    # Counts and step-specific codes.
    "files": "int",
    "resources": "int",
    "scanner_status": "code",
    "scanner_results": "int",
    "findings_in": "int",
    "findings_out": "int",
    "unverified": "int",
    "disproved": "int",
    "rejected": "int",
    "model_id": "code",
    "model_outcome": "code",
    "input_tokens": "int",
    "output_tokens": "int",
    "est_cost_micro_usd": "int",
    "retries": "int",
    "guardrail_filters": "codes",
    "quality_outcome": "code",
    "reason_codes": "codes",
    "stage_ms": "ms",
    "truncated": "bool",
    # Names kept from the events that existed before v1, so old queries and
    # scripts/analyze_review_logs.py keep working.
    "lambda": "code",
    "stage": "code",
    "code": "code",
    "kind": "code",
    "cause": "code",
    "operation": "code",
    "status": "code",
    "mode": "code",
    "reservation": "int",
}

# Dropped first when a line is over MAX_LINE_BYTES, in this order. The
# envelope, IDs, outcome and reason are never dropped.
_DROP_ORDER = (
    "stage_ms",
    "reason_codes",
    "guardrail_filters",
    "parent_request_id",
    "child_request_id",
    "execution_name",
    "function_name",
    "model_id",
    "finding_id",
    "job_id",
)
_KEEP_ALWAYS = (
    "event",
    "schema",
    "step",
    "phase",
    "review_id",
    "outcome",
    "reason_code",
    "error_type",
    "duration_ms",
    "function_request_id",
    "truncated",
)


def _code(value: Any) -> str:
    text = value if isinstance(value, str) else str(value)
    return text if CODE_PATTERN.fullmatch(text) else INVALID


def _uuid(value: Any) -> str:
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        return INVALID


def _clean_value(kind: str, value: Any) -> Any:
    if kind == "code":
        if isinstance(value, bool):
            return None
        return _code(value) if isinstance(value, (str, int)) else INVALID
    if kind == "uuid":
        return _uuid(value)
    if kind in ("hex32", "id"):
        pattern = HEX32_PATTERN if kind == "hex32" else ID_PATTERN
        return value if isinstance(value, str) and pattern.fullmatch(value) else INVALID
    if kind == "int":
        return value if isinstance(value, int) and not isinstance(value, bool) else None
    if kind == "bool":
        return value if isinstance(value, bool) else None
    if kind == "codes":
        if not isinstance(value, (list, tuple)):
            return None
        return [_code(item) for item in list(value)[:MAX_LIST_ITEMS]]
    if kind == "ms":
        if not isinstance(value, dict):
            return None
        return {
            _code(key): int(ms)
            for key, ms in list(value.items())[:MAX_LIST_ITEMS]
            if isinstance(ms, int) and not isinstance(ms, bool)
        }
    return None


def clean(fields: dict[str, Any]) -> dict[str, Any]:
    """The allowlisted, validated subset of ``fields``. None values are
    left out; unknown keys are dropped."""
    record: dict[str, Any] = {}
    for key, value in fields.items():
        kind = FIELDS.get(key)
        if kind is None or value is None:
            continue
        cleaned = _clean_value(kind, value)
        if cleaned is not None:
            record[key] = cleaned
    if "guardrail_filters" in record:
        record["guardrail_filters"] = record["guardrail_filters"][:MAX_FILTERS]
    return record


def _compact(record: dict[str, Any]) -> str:
    return json.dumps(record, separators=(",", ":"), default=str, ensure_ascii=True)


def cap_line(record: dict[str, Any], serialize: Callable[[dict], str] = _compact) -> str:
    """Serialize ``record`` in at most MAX_LINE_BYTES, dropping optional
    fields in a fixed order and marking the line ``truncated``."""
    line = serialize(record)
    if len(line.encode("utf-8")) <= MAX_LINE_BYTES:
        return line
    trimmed = {**record, "truncated": True}
    for key in _DROP_ORDER:
        trimmed.pop(key, None)
        line = serialize(trimmed)
        if len(line.encode("utf-8")) <= MAX_LINE_BYTES:
            return line
    # Still too big: keep only the fixed envelope (and Powertools' own keys).
    allowed = set(_KEEP_ALWAYS)
    minimal = {k: v for k, v in trimmed.items() if k in allowed or k not in FIELDS}
    line = serialize(minimal)
    if len(line.encode("utf-8")) <= MAX_LINE_BYTES:
        return line
    return serialize({k: v for k, v in minimal.items() if k in allowed})


class _StdoutHandler(logging.StreamHandler):
    """Writes to whatever sys.stdout is now (tests swap it), flushing each line."""

    def __init__(self) -> None:
        super().__init__()

    @property  # type: ignore[override]
    def stream(self):
        return sys.stdout

    @stream.setter
    def stream(self, _value) -> None:
        pass


_logger: Any = None
_logger_ready = False


def _powertools_logger() -> Any:
    """Powertools Logger with our capped, compact formatter, or None."""
    global _logger, _logger_ready
    if _logger_ready:
        return _logger
    _logger_ready = True
    try:
        from aws_lambda_powertools import Logger
        from aws_lambda_powertools.logging.formatter import LambdaPowertoolsFormatter

        class _CappedFormatter(LambdaPowertoolsFormatter):
            # Compact one-line JSON always (POWERTOOLS_DEV would indent it),
            # never longer than MAX_LINE_BYTES.
            def serialize(self, log: dict) -> str:  # type: ignore[override]
                return cap_line(log)

        _logger = Logger(
            service=SERVICE,
            level="INFO",
            logger_formatter=_CappedFormatter(),
            logger_handler=_StdoutHandler(),
            # A traceback can echo payload text.
            log_uncaught_exceptions=False,
            utc=True,
        )
        # One line per event: never also through the root logger, which the
        # Lambda runtime gives its own handler.
        logging.getLogger(SERVICE).propagate = False
    except Exception:  # noqa: BLE001 - fall back to the plain writer
        _logger = None
    return _logger


def _write(record: dict[str, Any]) -> None:
    logger = _powertools_logger()
    if logger is not None:
        logger.info(record.get("event", "event"), extra=record)
        return
    sys.stdout.write(cap_line(record) + "\n")
    sys.stdout.flush()


# --- Per-invocation state ---------------------------------------------------

_cold_start = True
_bound: dict[str, Any] = {}
_spans: list[_Span] = []
_review: dict[str, Any] = {}


def _reset() -> None:
    _bound.clear()
    _spans.clear()
    _review.clear()


def _snapshot() -> tuple[dict[str, Any], list[_Span], dict[str, Any]]:
    return dict(_bound), list(_spans), dict(_review)


def _restore(state: tuple[dict[str, Any], list[_Span], dict[str, Any]]) -> None:
    """Put back an outer step's state after a nested step (one handler
    calling another in the same process, as tests and local runs do)."""
    bound, spans, review = state
    _bound.clear()
    _bound.update(bound)
    _spans[:] = spans
    _review.clear()
    _review.update(review)


def bind(**fields: Any) -> None:
    """Carry these fields on every later line of this invocation."""
    with contextlib.suppress(Exception):
        _bound.update(clean(fields))


def event(name: str, /, **fields: Any) -> None:
    """Write one line. Unknown fields are dropped; free text becomes "invalid"."""
    with contextlib.suppress(Exception):
        record = {**_bound, **clean(fields)}
        if _spans and "step" not in fields:
            # A line written inside a sub-step names that sub-step.
            record["step"] = _code(_spans[-1].name)
        record["event"] = _code(name)
        record["schema"] = SCHEMA
        _write(_ordered(record))


def _ordered(record: dict[str, Any]) -> dict[str, Any]:
    head = ("event", "schema", "step", "phase", "review_id")
    return {
        **{k: record[k] for k in head if k in record},
        **{k: v for k, v in record.items() if k not in head},
    }


def note(**fields: Any) -> None:
    """Add fields to the exit line of the innermost open step."""
    with contextlib.suppress(Exception):
        if _spans:
            _spans[-1].fields.update(fields)


class StepFailed(Exception):
    """Raised in place of a step's own exception when ``redact_errors`` is on.

    Its message is only the original class name. The Lambda runtime writes
    an unhandled exception's message and traceback to CloudWatch, and Step
    Functions copies it into execution history; a pydantic, botocore or
    parser message there can echo customer input."""


def error_fields(exc: BaseException) -> dict[str, Any]:
    """Class name and AWS error code only; never the message."""
    fields: dict[str, Any] = {"error_type": type(exc).__name__}
    with contextlib.suppress(Exception):
        response = getattr(exc, "response", None)
        if isinstance(response, dict):
            fields["aws_error_code"] = (response.get("Error") or {}).get("Code")
    return fields


class _Span:
    def __init__(self, name: str, fields: dict[str, Any] | None = None) -> None:
        self.name = name
        self.fields: dict[str, Any] = dict(fields or {})
        self.started = time.monotonic()

    def outcome(self, outcome: str, **fields: Any) -> None:
        """Set this step's outcome and extra exit fields."""
        with contextlib.suppress(Exception):
            self.fields.update(fields, outcome=outcome)

    def elapsed_ms(self) -> int:
        return int((time.monotonic() - self.started) * 1000)


def _remaining_ms(context: object) -> int | None:
    with contextlib.suppress(Exception):
        remaining = getattr(context, "get_remaining_time_in_millis", None)
        if callable(remaining):
            value = remaining()
            if isinstance(value, int):
                return value
    return None


def _event_ids(raw: object) -> dict[str, Any]:
    """The IDs a step's event already carries, plus the worker's _trace."""
    ids: dict[str, Any] = {}
    if not isinstance(raw, dict):
        return ids
    for key in ("review_id", "job_id", "finding_id", "phase"):
        if key in raw:
            ids[key] = raw[key]
    trace = raw.get("_trace")
    if isinstance(trace, dict):
        for key in ("review_id", "parent_request_id", "execution_name", "attempt"):
            if key in trace:
                ids.setdefault(key, trace[key])
    return ids


def _strip_trace(raw: object) -> object:
    if isinstance(raw, dict) and "_trace" in raw:
        return {k: v for k, v in raw.items() if k != "_trace"}
    return raw


def _begin(name: str, raw: object, context: object, entry: bool) -> _Span:
    global _cold_start
    _reset()
    cold, _cold_start = _cold_start, False
    _bound.update(
        clean(
            {
                "step": name,
                "function_name": getattr(context, "function_name", None),
                "function_request_id": getattr(context, "aws_request_id", None),
                "cold_start": cold,
                **_event_ids(raw),
            }
        )
    )
    span = _Span(name)
    _spans.append(span)
    if entry:
        event("step.entry", remaining_ms=_remaining_ms(context))
    return span


def _end(span: _Span, context: object = None, /, **fields: Any) -> None:
    with contextlib.suppress(Exception):
        if span in _spans:
            _spans.remove(span)
    exit_fields = {"outcome": "ok", **span.fields, **fields}
    exit_fields["duration_ms"] = span.elapsed_ms()
    if context is not None:
        exit_fields.setdefault("remaining_ms", _remaining_ms(context))
    step_name = exit_fields.pop("step", span.name)
    event("step.exit", step=step_name, **exit_fields)


def step(
    name: str,
    *,
    entry: bool = True,
    result_fields: Callable[[Any], dict[str, Any]] | None = None,
    redact_errors: bool = True,
) -> Callable:
    """Decorate a Lambda handler: ``step.entry``, run, ``step.exit``.

    ``entry=False`` writes the exit line only (frequently polled GETs).
    ``result_fields(result)`` adds exit fields read from the return value.
    The worker's ``_trace`` block is read and removed from the event before
    the handler sees it. An exception is logged by class name and re-raised
    as ``StepFailed(<class name>)`` with no message or chained cause, unless
    ``redact_errors=False`` (only for handlers whose own exceptions carry
    fixed messages and whose callers match on the type).
    """

    def decorate(function: Callable) -> Callable:
        @functools.wraps(function)
        def wrapped(raw_event, context, *args, **kwargs):
            span = outer = None
            with contextlib.suppress(Exception):
                outer = _snapshot() if _spans else None
                span = _begin(name, raw_event, context, entry)
            try:
                result = function(_strip_trace(raw_event), context, *args, **kwargs)
            except BaseException as exc:
                with contextlib.suppress(Exception):
                    if span is not None:
                        _end(span, context, outcome="failed", **error_fields(exc))
                    if outer is not None:
                        _restore(outer)
                if redact_errors and isinstance(exc, Exception):
                    raise StepFailed(type(exc).__name__) from None
                raise
            with contextlib.suppress(Exception):
                if span is not None:
                    extra = result_fields(result) if result_fields else {}
                    _end(span, context, **extra)
                if outer is not None:
                    _restore(outer)
            return result

        # Lets tests prove every deployed handler is wrapped.
        wrapped._obs_step = name  # type: ignore[attr-defined]
        wrapped._obs_entry = entry  # type: ignore[attr-defined]
        wrapped._obs_redacts = redact_errors  # type: ignore[attr-defined]
        return wrapped

    return decorate


@contextlib.contextmanager
def substep(name: str, **entry_fields: Any) -> Iterator[_Span]:
    """A step inside a handler (the worker's stages). Yields a span whose
    ``outcome()`` sets the exit outcome; an exception is logged by class
    name and re-raised. The duration also goes into ``review.finished``."""
    span = _Span(name)
    with contextlib.suppress(Exception):
        _spans.append(span)
        event("step.entry", step=name, **entry_fields)
    try:
        yield span
    except BaseException as exc:
        with contextlib.suppress(Exception):
            span.fields.update(outcome="failed", **error_fields(exc))
        raise
    finally:
        with contextlib.suppress(Exception):
            _review.setdefault("stage_ms", {})[name] = (
                _review.get("stage_ms", {}).get(name, 0) + span.elapsed_ms()
            )
            _end(span)


def review_note(**fields: Any) -> None:
    """Record fields for this invocation's ``review.finished`` line."""
    with contextlib.suppress(Exception):
        _review.update(fields)


def review_finished(duration_ms: int | None = None, **fields: Any) -> None:
    """Write ``review.finished`` once, from what review_note() collected."""
    with contextlib.suppress(Exception):
        record = {**_review, **fields}
        if duration_ms is not None:
            record["duration_ms"] = duration_ms
        event("review.finished", step="review", **record)


def trace(review_id: str, execution_name: str | None = None, attempt: int = 1) -> dict[str, Any]:
    """The ``_trace`` block the worker adds to every child payload, so the
    child's lines carry the review ID and the worker's request ID."""
    block: dict[str, Any] = {"review_id": review_id, "attempt": attempt}
    parent = _bound.get("function_request_id")
    if parent:
        block["parent_request_id"] = parent
    if execution_name:
        block["execution_name"] = execution_name
    return block
