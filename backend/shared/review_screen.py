"""Screen free text only after a worker has stored scope and budget admission."""

import os
from dataclasses import dataclass, field

from backend.shared.admission import AdmissionDenied
from backend.shared.clients import GuardrailsClient
from backend.shared.scope_admission import claim_input_screen, finish_input_screen
from backend.shared.screening_budget import review_screen_chunks


@dataclass(frozen=True)
class ScreenVerdict:
    """The input screen's decision. True when the text may go to the model.

    ``filters`` names the Guardrails filter types that fired (for example
    "PROMPT_ATTACK" or "topic:<name>"), never content. They go to the logs
    and the audit row only: the public report keeps just the reason code,
    so nobody can tune an input around a named filter.
    """

    allowed: bool
    filters: tuple[str, ...] = field(default_factory=tuple)

    def __bool__(self) -> bool:
        return self.allowed


def screen_review(payload: dict, guardrails_client: object = None) -> ScreenVerdict:
    context = claim_input_screen(payload)
    guard = guardrails_client
    if guard is None:
        guardrail_id = os.environ.get("GUARDRAIL_ID")
        version = os.environ.get("GUARDRAIL_VERSION")
        if not guardrail_id or not version:
            raise AdmissionDenied("input_screen_unavailable")
        guard = GuardrailsClient(
            guardrail_id=guardrail_id, guardrail_version=version, no_retries=True
        )
    allowed, filters = True, ()
    for chunk in review_screen_chunks(payload):
        verdict = guard.assess(chunk, guard_content=True)
        if verdict.blocked:
            # Stop at the first block: every further chunk is another billed call.
            allowed, filters = False, tuple(verdict.filters)
            break
    finish_input_screen(context, allowed)
    return ScreenVerdict(allowed=allowed, filters=filters)
