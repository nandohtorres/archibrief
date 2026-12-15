"""Response headers and the CORS wrapper every API Lambda uses.

API Gateway can't add response headers itself, so each handler sends them.
The API only ever returns JSON, so the headers are strict: no MIME sniffing,
HTTPS only, nothing cached and no referrer leaked. api_handler answers CORS
preflight, rejects untrusted origins before application code runs, and adds
these headers to every response it returns.

It also writes the step.entry and step.exit lines (ADR-0068) for every API
Lambda: the HTTP status and the response's error code, never a body.
Frequently polled routes (GET /reviews/{id}) log the exit line only.
"""

from __future__ import annotations

import json
import os
import re
from functools import wraps

from backend.shared import obs

JSON_HEADERS: dict[str, str] = {
    "content-type": "application/json",
    "x-content-type-options": "nosniff",
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
}


# Every error code this API returns is snake_case. Anything else in an
# "error" field (a ValueError message, a sentence) is logged as "invalid".
_ERROR_CODE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
# Polled every few seconds by the review page: exit line only.
_EXIT_ONLY_STEPS = frozenset({"get_review"})
# Modules whose step name isn't the Lambda package name.
_STEP_NAMES = {"backend.shared.uploads": "create_upload"}


def _step_name(function) -> str:
    module = getattr(function, "__module__", "") or ""
    if module in _STEP_NAMES:
        return _STEP_NAMES[module]
    parts = module.split(".")
    if "lambdas" in parts and parts.index("lambdas") + 1 < len(parts):
        return parts[parts.index("lambdas") + 1]
    return "api"


def _error_code(result: object) -> str | None:
    try:
        body = json.loads(result.get("body") or "{}")
    except (ValueError, TypeError, AttributeError):
        return None
    error = body.get("error") if isinstance(body, dict) else None
    if error is None:
        return None
    return error if isinstance(error, str) and _ERROR_CODE.fullmatch(error) else obs.INVALID


def _path_ids(event: dict) -> dict:
    params = event.get("pathParameters") if isinstance(event, dict) else None
    if not isinstance(params, dict):
        return {}
    ids = {}
    if "reviewId" in params:
        ids["review_id"] = params["reviewId"]
    if "findingId" in params:
        ids["finding_id"] = params["findingId"]
    return ids


def _exit_fields(result: object) -> dict:
    status = result.get("statusCode") if isinstance(result, dict) else None
    fields: dict = {"http_status": status}
    if isinstance(status, int) and status >= 400:
        fields["outcome"] = "refused" if status < 500 else "failed"
        code = _error_code(result)
        if code is not None:
            fields["reason_code"] = code
    return fields


def api_handler(function):
    step = _step_name(function)

    @wraps(function)
    @obs.step(step, entry=step not in _EXIT_ONLY_STEPS, result_fields=_exit_fields)
    def wrapped(event, context, *args, **kwargs):
        obs.bind(**_path_ids(event))
        headers = {str(k).lower(): v for k, v in (event.get("headers") or {}).items()}
        origin = headers.get("origin")
        try:
            allowed = json.loads(os.environ.get("CORS_ALLOWED_ORIGINS", "[]"))
        except ValueError:
            allowed = []
        if origin and origin not in allowed:
            obs.note(reason_code="origin_not_allowed")
            return {"statusCode": 403, "headers": dict(JSON_HEADERS), "body": ""}
        method = event.get("httpMethod") or (event.get("requestContext", {}).get("http") or {}).get(
            "method"
        )
        result = (
            {"statusCode": 204, "body": ""}
            if method == "OPTIONS"
            else function(event, context, *args, **kwargs)
        )
        response_headers = result.setdefault("headers", {})
        for name, value in JSON_HEADERS.items():
            response_headers.setdefault(name, value)
        if origin:
            response_headers.update(
                {
                    "access-control-allow-origin": origin,
                    "vary": "Origin",
                    "access-control-allow-methods": "GET,POST,OPTIONS",
                    "access-control-allow-headers": "content-type,x-review-read-token,x-review-write-token",
                    "access-control-max-age": "300",
                }
            )
        return result

    return wrapped
