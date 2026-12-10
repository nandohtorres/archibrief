"""Deterministic input and cost bound for the review's paid safety screen."""

import json

SCREEN_CHARS = 8000
SCREEN_OVERLAP = 256
# Reserve 150 microdollars per 1,000 UTF-8 bytes, conservatively above
# AWS's published prompt-attack rate per 1,000 characters.
PROMPT_ATTACK_MICRO_USD_PER_UNIT = 150


def prompt_attack_cost(text: str) -> int:
    units = max(1, (len(text.encode("utf-8")) + 999) // 1000)
    return units * PROMPT_ATTACK_MICRO_USD_PER_UNIT


def review_screen_chunks(payload: dict) -> list[str]:
    answers = payload.get("baseline_answers") or {
        key: field.get("value")
        for key, field in (payload.get("preflight_fields") or {}).items()
        if isinstance(field, dict) and field.get("outcome") == "answered"
    }
    # Only data already derived by the review pipeline. Never unpack or
    # forward the contents of the uploaded archive here.
    content = json.dumps(
        {
            "workload_brief": payload.get("workload_brief", ""),
            "answered_fields": answers,
            "terraform_resources": payload.get("terraform_resources") or {},
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )
    chunks = []
    step = SCREEN_CHARS - SCREEN_OVERLAP
    for offset in range(0, len(content), step):
        chunks.append(content[offset : offset + SCREEN_CHARS])
        if offset + SCREEN_CHARS >= len(content):
            break
    return chunks


def review_screen_cost(payload: dict) -> int:
    return sum(prompt_attack_cost(chunk) for chunk in review_screen_chunks(payload))
