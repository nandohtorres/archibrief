"""Shared AWS client adapters (Bedrock, DynamoDB, S3, S3 Vectors).

Thin wrappers around boto3 so call sites depend on a narrow interface
instead of raw boto3 clients. Unit tests swap in a stub without patching
boto3 globally (they run against botocore.stub.Stubber and moto), and
each AWS surface has one place for retry and error handling.
"""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

import boto3
from boto3.dynamodb.types import TypeSerializer
from botocore.client import BaseClient
from botocore.config import Config
from botocore.exceptions import ClientError

from backend.shared.model_request_budget import (
    REQUEST_MEASUREMENT_VERSION,
    GenerationBudget,
    request_utf8_bytes,
    structured_request,
)


def _dynamodb_safe(value: Any) -> Any:
    """boto3's DynamoDB resource layer rejects native Python floats
    (`TypeError: Float types are not supported`), and Finding dicts carry
    float confidence scores. DynamoDB's Number type is exact, which boto3
    models as Decimal; `Decimal(str(value))` avoids float's binary
    imprecision (`Decimal(0.1) != Decimal("0.1")`)."""
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, dict):
        return {k: _dynamodb_safe(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_dynamodb_safe(v) for v in value]
    return value


def _timeouts(
    read_timeout_seconds: float | None, connect_timeout_seconds: float | None, no_retries: bool
) -> dict[str, Any]:
    """boto3.client kwargs for a bounded call. All unset = botocore's
    defaults (60 s timeouts, retries), which is what the review pipeline
    uses. The chat bounds every call so the sum fits its 28 s Lambda."""
    config_kwargs: dict[str, Any] = {}
    if read_timeout_seconds is not None:
        config_kwargs["read_timeout"] = read_timeout_seconds
    if connect_timeout_seconds is not None:
        config_kwargs["connect_timeout"] = connect_timeout_seconds
    if no_retries:
        # botocore's "max_attempts" counts retries only; "total_max_attempts"
        # counts the first call too.
        config_kwargs["retries"] = {"total_max_attempts": 1, "mode": "standard"}
    return {"config": Config(**config_kwargs)} if config_kwargs else {}


@dataclass
class DynamoDBClient:
    table_name: str
    region_name: str = "us-east-1"

    def __post_init__(self) -> None:
        self._resource = boto3.resource("dynamodb", region_name=self.region_name)
        self._table = self._resource.Table(self.table_name)

    def put_item(self, item: dict[str, Any], **kwargs: Any) -> None:
        self._table.put_item(Item=_dynamodb_safe(item), **kwargs)

    def get_item(self, key: dict[str, Any], *, consistent: bool = False) -> dict[str, Any] | None:
        response = self._table.get_item(Key=key, **({"ConsistentRead": True} if consistent else {}))
        return response.get("Item")

    def query(self, **kwargs: Any) -> list[dict[str, Any]]:
        response = self._table.query(**kwargs)
        return response.get("Items", [])

    def query_all(self, *, max_pages: int = 20, **kwargs: Any) -> list[dict[str, Any]]:
        """Follow every page, including empty filtered pages; fail on bounds.

        Separate from query() so callers requesting one page retain that
        contract. A bounded reader must never silently return half a report.
        """
        items = []
        request = dict(kwargs)
        for _ in range(max_pages):
            response = self._table.query(**request)
            items.extend(response.get("Items", []))
            cursor = response.get("LastEvaluatedKey")
            if not cursor:
                return items
            request["ExclusiveStartKey"] = cursor
        raise ValueError("query pagination limit exceeded")

    def update_item(self, **kwargs: Any) -> None:
        """Field-level update (with an optional ConditionExpression), so
        callers don't overwrite fields written concurrently by others —
        unlike put_item, which replaces the whole item."""
        self._table.update_item(**kwargs)


@dataclass
class S3Client:
    bucket: str
    region_name: str = "us-east-1"

    def __post_init__(self) -> None:
        # Explicit SigV4: the bucket's default encryption is aws:kms
        # (infra/modules/s3/main.tf), and S3 rejects presigned requests to a
        # KMS-encrypted bucket unless they use Signature Version 4. Without
        # this, boto3 can sign a presigned POST for the legacy global
        # endpoint with an older signature.
        self._client = boto3.client(
            "s3",
            region_name=self.region_name,
            config=Config(signature_version="s3v4"),
        )

    def put_object(
        self,
        key: str,
        body: bytes,
        content_type: str = "application/json",
        *,
        if_absent: bool = False,
    ) -> None:
        self._client.put_object(
            Bucket=self.bucket,
            Key=key,
            Body=body,
            ContentType=content_type,
            **({"IfNoneMatch": "*"} if if_absent else {}),
        )

    def get_object(self, key: str, *, version_id: str | None = None) -> bytes:
        response = self._client.get_object(
            Bucket=self.bucket, Key=key, **({"VersionId": version_id} if version_id else {})
        )
        return response["Body"].read()

    def generate_presigned_post(
        self,
        key: str,
        max_bytes: int,
        expires_in: int = 900,
        content_type: str = "application/x-tar",
    ) -> dict[str, Any]:
        """Used by create_upload.handler. A presigned POST rather than a
        presigned PUT because the POST's `Conditions` let S3 itself enforce
        a size ceiling (`content-length-range`) and content type before
        accepting the object, so untrusted input is bounded before it ever
        lands in S3."""
        return self._client.generate_presigned_post(
            Bucket=self.bucket,
            Key=key,
            Fields={"Content-Type": content_type},
            Conditions=[
                {"Content-Type": content_type},
                ["content-length-range", 0, max_bytes],
            ],
            ExpiresIn=expires_in,
        )


@dataclass
class S3VectorsClient:
    """Wraps AWS S3 Vectors (ADR-0007) — a rebuildable index, not source of truth."""

    bucket_name: str
    index_name: str
    region_name: str = "us-east-1"
    read_timeout_seconds: float | None = None
    connect_timeout_seconds: float | None = None
    no_retries: bool = False

    def __post_init__(self) -> None:
        self._client = boto3.client(
            "s3vectors",
            region_name=self.region_name,
            **_timeouts(self.read_timeout_seconds, self.connect_timeout_seconds, self.no_retries),
        )

    def put_vectors(self, vectors: list[dict[str, Any]]) -> None:
        self._client.put_vectors(
            vectorBucketName=self.bucket_name,
            indexName=self.index_name,
            vectors=vectors,
        )

    def query_vectors(
        self, query_vector: list[float], top_k: int, metadata_filter: dict[str, Any] | None = None
    ) -> list[dict[str, Any]]:
        kwargs: dict[str, Any] = {
            "vectorBucketName": self.bucket_name,
            "indexName": self.index_name,
            "queryVector": {"float32": query_vector},
            "topK": top_k,
            "returnMetadata": True,
        }
        if metadata_filter:
            kwargs["filter"] = metadata_filter
        response = self._client.query_vectors(**kwargs)
        return response.get("vectors", [])

    def list_vectors(self, return_metadata: bool = True) -> list[dict[str, Any]]:
        vectors: list[dict[str, Any]] = []
        next_token: str | None = None
        while True:
            kwargs: dict[str, Any] = {
                "vectorBucketName": self.bucket_name,
                "indexName": self.index_name,
                "returnMetadata": return_metadata,
            }
            if next_token:
                kwargs["nextToken"] = next_token
            response = self._client.list_vectors(**kwargs)
            vectors.extend(response.get("vectors", []))
            next_token = response.get("nextToken")
            if not next_token:
                break
        return vectors

    def delete_vectors(self, keys: list[str]) -> None:
        self._client.delete_vectors(
            vectorBucketName=self.bucket_name,
            indexName=self.index_name,
            keys=keys,
        )


@dataclass
class BedrockEmbeddingClient:
    """Titan V2 embeddings — baseline candidate, not a locked final choice (ADR-0035)."""

    model_id: str = "amazon.titan-embed-text-v2:0"
    region_name: str = "us-east-1"
    read_timeout_seconds: float | None = None
    connect_timeout_seconds: float | None = None
    no_retries: bool = False

    def __post_init__(self) -> None:
        self._client = boto3.client(
            "bedrock-runtime",
            region_name=self.region_name,
            **_timeouts(self.read_timeout_seconds, self.connect_timeout_seconds, self.no_retries),
        )

    def embed(self, text: str) -> list[float]:
        response = self._client.invoke_model(
            modelId=self.model_id,
            body=json.dumps({"inputText": text}),
        )
        payload = json.loads(response["body"].read())
        return payload["embedding"]


class ModelOutputTruncated(Exception):
    """Raised when Bedrock reports stopReason == "max_tokens" — the response
    was cut off mid-generation, so anything parsed from it (JSON, a tool
    call) may be silently incomplete rather than absent."""

    def __init__(self, stop_reason: str) -> None:
        self.stop_reason = stop_reason
        super().__init__(f"model response did not complete normally: stopReason={stop_reason!r}")


class UnexpectedStopReason(Exception):
    """Raised when Bedrock's stopReason is anything other than the one
    successful value this call expected — e.g. guardrail_intervened,
    content_filtered, malformed_model_output, malformed_tool_use, or
    model_context_window_exceeded. None of those responses can be
    trusted."""

    def __init__(self, stop_reason: str | None, expected: str) -> None:
        self.stop_reason = stop_reason
        self.expected = expected
        super().__init__(f"expected stopReason={expected!r}, got {stop_reason!r}")


class ToolCallMissing(Exception):
    """Raised when a forced tool-use Converse call didn't come back with
    exactly one matching toolUse content block: none (e.g. the model
    answered in text instead) or more than one (ambiguous which call is
    the real answer)."""


@dataclass
class BedrockReasoningClient:
    """Claude via Bedrock — the core reasoning/synthesis engine (ADR-0006)."""

    model_id: str
    region_name: str = "us-east-1"
    # Both None = botocore's defaults (the review runtime). The chat sets a
    # read timeout under its API's 30 s limit and no retries, since a
    # retried call after a timeout would be a second paid call (ADR-0050).
    read_timeout_seconds: float | None = None
    no_retries: bool = False
    connect_timeout_seconds: float | None = None
    generation_budget: GenerationBudget | None = None
    token_counter: Any = None

    def __post_init__(self) -> None:
        self._client = boto3.client(
            "bedrock-runtime",
            region_name=self.region_name,
            **_timeouts(self.read_timeout_seconds, self.connect_timeout_seconds, self.no_retries),
        )

    @staticmethod
    def _check_stop_reason(response: dict[str, Any], expected: str) -> None:
        # Fails closed unless stopReason is exactly the value this call
        # expects on success. Converse can return end_turn, tool_use,
        # max_tokens, stop_sequence, guardrail_intervened, content_filtered,
        # malformed_model_output, malformed_tool_use or
        # model_context_window_exceeded; checking only for max_tokens would
        # let the abnormal ones through as trustworthy.
        stop_reason = response.get("stopReason")
        if stop_reason == expected:
            return
        if stop_reason == "max_tokens":
            raise ModelOutputTruncated(stop_reason)
        raise UnexpectedStopReason(stop_reason, expected)

    def converse(self, system_prompt: str, user_content: str, max_tokens: int) -> str:
        response = self._client.converse(
            modelId=self.model_id,
            system=[{"text": system_prompt}],
            messages=[{"role": "user", "content": [{"text": user_content}]}],
            inferenceConfig={"maxTokens": max_tokens},
        )
        self._check_stop_reason(response, expected="end_turn")
        content_blocks = response["output"]["message"]["content"]
        for block in content_blocks:
            if "text" in block:
                return block["text"]
        raise ToolCallMissing(f"no text content block in response: {response!r}")

    def converse_structured(
        self,
        system_prompt: str,
        user_content: str,
        max_tokens: int,
        tool_name: str,
        tool_description: str,
        input_schema: dict[str, Any],
    ) -> Any:
        """Forces the model to respond via a single tool call whose input
        must match `input_schema`, instead of free-form text.

        This is the standard Anthropic tool-use pattern, not Bedrock's
        version-specific "structured output" flag: Converse's toolChoice
        can force a specific tool on every Claude model Bedrock exposes, so
        this path isn't tied to the configured model version. The answer
        arrives as boto3's already-parsed dict/list, never a JSON string
        wrapped in a markdown fence.

        `strict: True` (a documented ToolSpecification field) makes Bedrock
        enforce `input_schema` server-side instead of relying on prompt
        compliance, so a variant shape (e.g. {alternative, rationale}
        instead of {option, reason_rejected}) never reaches application
        code. AWS doesn't list exactly which models honor it; if a model
        rejects `strict` with a 400, make it conditional per model.
        """
        request = structured_request(
            self.model_id,
            system_prompt,
            user_content,
            max_tokens,
            tool_name,
            tool_description,
            input_schema,
        )
        if self.generation_budget is not None:
            self.generation_budget.admit(request, self.token_counter or self._client)
        converse_client = self._client
        if self.generation_budget is not None and isinstance(self._client, BaseClient):
            left = self.generation_budget.deadline - self.generation_budget.clock()
            self.generation_budget.check_deadline()
            converse_client = boto3.client(
                "bedrock-runtime",
                region_name=self.region_name,
                **_timeouts(min(self.read_timeout_seconds or 400, max(1, left)), 2, True),
            )
        request_measurement = {
            "request_utf8_bytes": request_utf8_bytes(request),
            "request_measurement_version": REQUEST_MEASUREMENT_VERSION,
            "call_kind": "verification" if tool_name == "verify_findings" else "generation",
        }
        started = time.monotonic()
        try:
            response = converse_client.converse(**request)
        except Exception as exc:
            # A timeout or service error leaves no usage to log, so record
            # how long it ran: otherwise failures are invisible in the
            # timings used to tune max_tokens and the read timeout.
            print(
                json.dumps(
                    {
                        "event": "reasoning_call_failed",
                        **request_measurement,
                        "kind": type(exc).__name__,
                        "elapsed_ms": int((time.monotonic() - started) * 1000),
                        "max_tokens": max_tokens,
                    }
                )
            )
            raise
        # Sizes and timing only, logged before the stop-reason check so a
        # truncated call is measured too. Used to tune max_tokens.
        usage = response.get("usage") or {}
        print(
            json.dumps(
                {
                    "event": "reasoning_call",
                    **request_measurement,
                    "stop_reason": response.get("stopReason"),
                    "input_tokens": usage.get("inputTokens"),
                    "output_tokens": usage.get("outputTokens"),
                    "max_tokens": max_tokens,
                    "latency_ms": (response.get("metrics") or {}).get("latencyMs"),
                    "elapsed_ms": int((time.monotonic() - started) * 1000),
                    # Past this, a longer answer would be cut off and the
                    # whole model step lost, so raise max_tokens before then.
                    "near_max_tokens": (usage.get("outputTokens") or 0) >= 0.8 * max_tokens,
                }
            )
        )
        self._check_stop_reason(response, expected="tool_use")
        content_blocks = response["output"]["message"]["content"]
        matches = [
            block["toolUse"]
            for block in content_blocks
            if block.get("toolUse", {}).get("name") == tool_name
        ]
        if len(matches) == 1:
            return matches[0]["input"]
        if len(matches) == 0:
            raise ToolCallMissing(f"no {tool_name!r} tool call in response: {response!r}")
        # More than one matching call is ambiguous; fail loudly instead of
        # guessing which one is the answer.
        raise ToolCallMissing(
            f"expected exactly one {tool_name!r} tool call, got {len(matches)}: {response!r}"
        )

    def converse_tool_cached(
        self,
        system_prompt: str,
        cached_user_text: str,
        user_text: str,
        max_tokens: int,
        tool_name: str,
        tool_description: str,
        input_schema: dict[str, Any],
        *,
        context_guardrail: tuple[str, str] | None = None,
        model_input_token_limit: int | None = None,
    ) -> tuple[Any, dict[str, int]]:
        """converse_structured for the chat (ADR-0050): the same forced,
        strict tool call, plus prompt caching and token usage.

        Cache points sit after the system prompt and after
        `cached_user_text` (the review block, the same for every question
        on a review), so later questions read that prefix from cache.
        `user_text` (history, retrieved chunks, the question) follows
        uncached in the same user message. A prefix under the model's
        minimum cacheable size simply isn't cached; the call still works.

        Returns (tool input, usage), where usage has inputTokens,
        outputTokens, cacheReadInputTokens and cacheWriteInputTokens
        (0 when absent).
        """
        cached = {"text": cached_user_text}
        if context_guardrail:
            cached = {
                "guardContent": {
                    "text": {"text": cached_user_text, "qualifiers": ["guard_content"]}
                }
            }
        request = {
            "modelId": self.model_id,
            "system": [{"text": system_prompt}, {"cachePoint": {"type": "default"}}],
            "messages": [
                {
                    "role": "user",
                    "content": [
                        cached,
                        {"cachePoint": {"type": "default"}},
                        {"text": user_text},
                    ],
                }
            ],
            "inferenceConfig": {"maxTokens": max_tokens, "temperature": 0},
            "toolConfig": {
                "tools": [
                    {
                        "toolSpec": {
                            "name": tool_name,
                            "description": tool_description,
                            "inputSchema": {"json": input_schema},
                            "strict": True,
                        }
                    }
                ],
                "toolChoice": {"tool": {"name": tool_name}},
            },
        }
        if context_guardrail:
            guardrail_id, version = context_guardrail
            request["guardrailConfig"] = {
                "guardrailIdentifier": guardrail_id,
                "guardrailVersion": version,
            }
        if model_input_token_limit is not None:
            from backend.shared.model_request_budget import (
                RequestBudgetExceeded,
                count_input_tokens,
            )

            foundation = self.model_id.removeprefix("us.").removeprefix("global.")
            tokens = count_input_tokens(self._client, request, foundation_model_id=foundation)
            if tokens > model_input_token_limit:
                raise RequestBudgetExceeded("analysis_cost_limit_exceeded")
        response = self._client.converse(**request)
        self._check_stop_reason(response, expected="tool_use")
        raw_usage = response.get("usage") or {}
        usage = {
            key: int(raw_usage.get(key) or 0)
            for key in (
                "inputTokens",
                "outputTokens",
                "cacheReadInputTokens",
                "cacheWriteInputTokens",
            )
        }
        matches = [
            block["toolUse"]
            for block in response["output"]["message"]["content"]
            if block.get("toolUse", {}).get("name") == tool_name
        ]
        if len(matches) != 1:
            raise ToolCallMissing(
                f"expected exactly one {tool_name!r} tool call, got {len(matches)}"
            )
        return matches[0]["input"], usage


@dataclass
class GuardrailVerdict:
    """What one ApplyGuardrail input check decided. `filters` names what
    fired (e.g. "PROMPT_ATTACK", "topic:OtherUsersData"), never content."""

    blocked: bool
    filters: list[str]


@dataclass
class GuardrailsClient:
    """Bedrock Guardrails prompt-attack classifier (ADR-0033) — production path.

    Does not inspect tool/retrieval results (ADR-0038); only text passed to
    apply_guardrail. Callers must also apply provenance checks on retrieved
    evidence.
    """

    guardrail_id: str
    guardrail_version: str
    region_name: str = "us-east-1"
    read_timeout_seconds: float | None = None
    connect_timeout_seconds: float | None = None
    no_retries: bool = False

    def __post_init__(self) -> None:
        self._client = boto3.client(
            "bedrock-runtime",
            region_name=self.region_name,
            **_timeouts(self.read_timeout_seconds, self.connect_timeout_seconds, self.no_retries),
        )

    def check(self, text: str, source: str = "INPUT") -> bool:
        block: dict[str, Any] = {"text": text}
        if source == "INPUT":
            block["qualifiers"] = ["guard_content"]
        response = self._client.apply_guardrail(
            guardrailIdentifier=self.guardrail_id,
            guardrailVersion=self.guardrail_version,
            source=source,
            content=[{"text": block}],
        )
        return response["action"] == "NONE"

    def assess(self, text: str, *, guard_content: bool = False) -> GuardrailVerdict:
        """check(), plus which filters fired, for the chat's stage-7 log
        (ADR-0050) and the review input screen's log (ADR-0068). Fails
        closed: any action other than NONE is a block. ``guard_content``
        sends the same qualifier check() does for INPUT."""
        block: dict[str, Any] = {"text": text}
        if guard_content:
            block["qualifiers"] = ["guard_content"]
        response = self._client.apply_guardrail(
            guardrailIdentifier=self.guardrail_id,
            guardrailVersion=self.guardrail_version,
            source="INPUT",
            content=[{"text": block}],
        )
        filters: list[str] = []
        for assessment in response.get("assessments") or []:
            for item in (assessment.get("contentPolicy") or {}).get("filters") or []:
                if item.get("action") == "BLOCKED":
                    filters.append(str(item.get("type", "content")))
            for item in (assessment.get("topicPolicy") or {}).get("topics") or []:
                if item.get("action") == "BLOCKED":
                    filters.append(f"topic:{item.get('name', 'unknown')}")
            # Type names only: the matched word or PII value is never kept.
            words = assessment.get("wordPolicy") or {}
            if any(i.get("action") == "BLOCKED" for i in words.get("customWords") or []):
                filters.append("word:custom")
            for item in words.get("managedWordLists") or []:
                if item.get("action") == "BLOCKED":
                    filters.append(f"word:{item.get('type', 'managed')}")
            pii = assessment.get("sensitiveInformationPolicy") or {}
            for item in pii.get("piiEntities") or []:
                if item.get("action") == "BLOCKED":
                    filters.append(f"pii:{item.get('type', 'unknown')}")
            for item in pii.get("regexes") or []:
                if item.get("action") == "BLOCKED":
                    filters.append(f"regex:{item.get('name', 'unknown')}")
        return GuardrailVerdict(blocked=response.get("action") != "NONE", filters=filters)

    def grounding_scores(self, source: str, query: str, answer: str) -> dict[str, float]:
        """Contextual grounding scores for an answer ({"GROUNDING": 0.8,
        "RELEVANCE": 0.9}), for detect-only logging (ADR-0050 §4). The
        caller never blocks on these."""
        response = self._client.apply_guardrail(
            guardrailIdentifier=self.guardrail_id,
            guardrailVersion=self.guardrail_version,
            source="OUTPUT",
            content=[
                {"text": {"text": source, "qualifiers": ["grounding_source"]}},
                {"text": {"text": query, "qualifiers": ["query"]}},
                {"text": {"text": answer, "qualifiers": ["guard_content"]}},
            ],
        )
        scores: dict[str, float] = {}
        for assessment in response.get("assessments") or []:
            policy = assessment.get("contextualGroundingPolicy") or {}
            for item in policy.get("filters") or []:
                if "type" in item and "score" in item:
                    scores[str(item["type"])] = float(item["score"])
        return scores


class TransactionCanceled(Exception):
    """A DynamoDB transaction was cancelled. `reasons` has one code per
    action, in order ("None" for an action that wasn't the cause)."""

    def __init__(self, reasons: list[str]) -> None:
        self.reasons = reasons
        super().__init__(f"transaction cancelled: {reasons}")


@dataclass
class DynamoDBTransactionClient:
    """TransactWriteItems over plain Python values (ADR-0050's chat
    admission: the per-review counter, the question record and the global
    budget reservation succeed or fail together).

    Each action is {"Put"|"Update": {...}} in the low-level API's shape,
    except that Key, Item and ExpressionAttributeValues hold plain Python
    values; they're serialized here.
    """

    region_name: str = "us-east-1"

    def __post_init__(self) -> None:
        self._client = boto3.client("dynamodb", region_name=self.region_name)
        self._serializer = TypeSerializer()

    def _serialize(self, values: dict[str, Any]) -> dict[str, Any]:
        return {k: self._serializer.serialize(_dynamodb_safe(v)) for k, v in values.items()}

    def transact_write(self, actions: list[dict[str, Any]]) -> None:
        items = []
        for action in actions:
            ((kind, body),) = action.items()
            body = dict(body)
            for field in ("Key", "Item", "ExpressionAttributeValues"):
                if field in body:
                    body[field] = self._serialize(body[field])
            items.append({kind: body})
        try:
            self._client.transact_write_items(TransactItems=items)
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") != "TransactionCanceledException":
                raise
            raise TransactionCanceled(_cancellation_reasons(exc, len(items))) from exc


def _cancellation_reasons(exc: Any, count: int) -> list[str]:
    """CancellationReasons from the response, or parsed from the message
    ("... reasons [ConditionalCheckFailed, None]") when only that is set."""
    reasons = exc.response.get("CancellationReasons")
    if reasons:
        return [str(r.get("Code", "None")) for r in reasons]
    message = exc.response.get("Error", {}).get("Message", "")
    match = re.search(r"\[([^\]]*)\]", message)
    if match:
        parsed = [part.strip() for part in match.group(1).split(",")]
        if len(parsed) == count:
            return parsed
    return ["Unknown"] * count


@dataclass
class AgentCoreRuntimeClient:
    """Invokes a deployed Bedrock AgentCore Runtime directly over boto3.

    Used by deeper_review.handler for the "go deeper" path, which bypasses
    Step Functions (ADR-0023/ADR-0039: a scoped per-finding re-run, not a
    full pipeline execution). The review pipeline itself uses Step
    Functions' SDK integration
    (`arn:aws:states:::aws-sdk:bedrockagentcore:invokeAgentRuntime`,
    infra/modules/step-functions-lambda).

    `invoke_agent_runtime` takes `agentRuntimeArn` (string) and `payload`
    (blob); the response's `response` field is a `StreamingBody`, read
    once."""

    agent_runtime_arn: str
    region_name: str = "us-east-1"
    # None = botocore's default. Callers behind a synchronous API set this
    # below their gateway's timeout.
    read_timeout_seconds: int | None = None

    def __post_init__(self) -> None:
        # Never auto-retry: a retried invocation after a read timeout would
        # start a second paid reasoning run for the same request.
        # botocore's "max_attempts" counts retries only; "total_max_attempts"
        # includes the first call, so 1 means exactly one attempt.
        config_kwargs: dict[str, Any] = {"retries": {"total_max_attempts": 1, "mode": "standard"}}
        if self.read_timeout_seconds is not None:
            config_kwargs["read_timeout"] = self.read_timeout_seconds
        self._client = boto3.client(
            "bedrock-agentcore", region_name=self.region_name, config=Config(**config_kwargs)
        )

    def invoke(self, payload: dict[str, Any], runtime_session_id: str) -> dict[str, Any]:
        response = self._client.invoke_agent_runtime(
            agentRuntimeArn=self.agent_runtime_arn,
            runtimeSessionId=runtime_session_id,
            payload=json.dumps(payload).encode("utf-8"),
        )
        return json.loads(response["response"].read())
