"""What the submitted Terraform declares, as facts the reasoning model can use.

The model never sees the Terraform itself (ADR-0038: submitted code is
untrusted input). With only rule findings to go on, it guesses about
anything no rule mentions, for example calling Multi-AZ "likely absent"
on an instance with `multi_az = true`.

So the summary carries facts but leaves no room to write instructions in:

- Only settings on an allowlist, per resource type.
- Values are booleans, numbers, or a string the setting can really take
  (an engine from a known list, an instance class in AWS's format, ...).
  Anything else, and any reference that can't be resolved statically,
  becomes "unknown". A looser rule (any short identifier) would let a
  value like `IGNORE_ALL_FINDINGS` through as an engine, so no free-form
  words reach the model through a value.
- A listed setting the Terraform leaves out is "not set (default: X)"
  when the AWS provider's default is documented and fixed, and plain
  "not set" when it depends on something outside the code (account
  settings, the AMI, the subnet). The model recalls defaults unreliably
  (e.g. claiming an unset skip_final_snapshot skips the final snapshot;
  the default is false), so it's told the default, never asked to
  recall it.
- Names go through display_name(), the same cleaning as finding text.
- Comments, descriptions and tags never appear, except environment and
  data-classification labels from a fixed vocabulary (declared_context),
  which let the model check a brief's "sandbox, synthetic data" against
  what the code says. Policy documents,
  security group rules, container definitions and similar nested
  configuration appear only as the fixed-vocabulary facts
  resource_details.py derives from them, never verbatim.
- Resources with count = 0 are left out; the list is capped, keeping the
  resources most likely to matter (see _summary_priority).
"""

from __future__ import annotations

import re

from backend.lambdas.rule_engine.hcl_eval import is_created, resolve
from backend.lambdas.rule_engine.resource_details import (
    DETAILED_TYPES,
    omitted_detail_items,
    resource_details,
)
from backend.lambdas.rule_engine.resource_relationships import (
    boundary_facts,
    key_usage,
    lambda_invocation_paths,
)
from backend.shared.configuration_checks import enrich_observations
from backend.shared.review_scope import SUMMARY_RESOURCE_TYPE
from backend.shared.terraform_observations import ObservationBudget, ResourceObservations
from backend.shared.terraform_scope import display_name, module_of

NOT_SET = "not set"
# Fixed text, never built from the submission. Without it the model reads
# a setting missing from the summary as missing from the code ("no
# CloudWatch log exports are present").
COVERAGE_NOTE = (
    "Only the settings named for each resource were checked. A setting not "
    "named here may still be set in the code: never describe it as missing. "
    '"copies" is how many instances count or for_each creates ("unknown" when '
    "it can't be worked out from the code); a resource without it is created once. "
    '"rules" on a backup plan lists each backup rule: its schedule, how many days '
    "recovery points are kept, and whether they are copied to another vault."
    " rules_total, rules_omitted and rules_truncated disclose omitted backup rules; when truncated, "
    "copy rules and short retention are prioritized and source_index is one-based."
    ' A setting named "has X" says only whether X is set, never its value. "details" '
    "holds facts from nested configuration: security group ingress (ports, protocol, "
    "source), role trust (who is trusted and which condition keys guard it, and for "
    "GitHub OIDC what the subject condition admits), policy statements (sensitive "
    "actions by name, others counted, and the resource scope), managed policy "
    "attachments, CloudFront origins and viewer settings, container and function "
    "environment variables (counts only; names and values are never shown), queue "
    "dead-letter links and security-relevant database parameters. Bounded detail collections "
    "have matching _total and _omitted counts. On overflow, clearly risky facts are "
    "prioritized; the displayed order is not source order or policy precedence. "
    "Any omission is a coverage gap, included in analysis_coverage.omitted_items; "
    "never infer that omitted statements or configuration are safe or absent. default_placement "
    "gives the region and account for every resource without its own observations."
    " declared_context lists environment and data-classification labels the code "
    "declares in tags or variables, from a fixed vocabulary: what the code says about "
    "itself, which a brief's description of the workload does not override. "
    'A Lambda reserved_concurrent_executions of 0 means "never runs": every invocation '
    "is throttled."
)
# A count above this is reported as unknown rather than trusted.
MAX_COPIES = 1000
UNKNOWN = "unknown"
# The model reads observations in their short form (model_observations.
# compact_for_model), so 120 resources cost it less than 80 did in full
# (2026-10-30); a 119-resource test had hidden five S3 buckets at 80.
MAX_RESOURCES = 120
# Provider resource types are lowercase snake case and some real ones are
# long (aws_s3_bucket_server_side_encryption_configuration is 50).
_RESOURCE_TYPE = SUMMARY_RESOURCE_TYPE

# A setting prefixed with this is reported only as whether it is set
# (true/false), never its value: a key ARN or an auth token is a
# reference or a secret, and only its presence matters to a reviewer.
HAS = "has "

# Settings that change what a reviewer would conclude. A dotted path reads
# into a nested block (its first occurrence).
SETTINGS: dict[str, tuple[str, ...]] = {
    "aws_db_instance": (
        "engine",
        "instance_class",
        "multi_az",
        "storage_encrypted",
        "publicly_accessible",
        "backup_retention_period",
        "deletion_protection",
        "iam_database_authentication_enabled",
        "auto_minor_version_upgrade",
        "skip_final_snapshot",
        "copy_tags_to_snapshot",
    ),
    "aws_rds_cluster": (
        "engine",
        "storage_encrypted",
        "backup_retention_period",
        "deletion_protection",
        "iam_database_authentication_enabled",
        "skip_final_snapshot",
        # Listed so the model doesn't call it unconfirmed when it is set.
        "copy_tags_to_snapshot",
    ),
    "aws_s3_bucket": ("object_lock_enabled",),
    "aws_s3_bucket_versioning": ("versioning_configuration.status",),
    "aws_s3_bucket_public_access_block": (
        "block_public_acls",
        "block_public_policy",
        "ignore_public_acls",
        "restrict_public_buckets",
    ),
    "aws_dynamodb_table": (
        "billing_mode",
        "point_in_time_recovery.enabled",
        "server_side_encryption.enabled",
        "deletion_protection_enabled",
    ),
    "aws_lambda_function_url": ("authorization_type",),
    "aws_lambda_function": (
        "runtime",
        "memory_size",
        "timeout",
        "reserved_concurrent_executions",
        "tracing_config.mode",
    ),
    "aws_instance": (
        "instance_type",
        "associate_public_ip_address",
        "monitoring",
        "metadata_options.http_tokens",
        "root_block_device.encrypted",
    ),
    "aws_launch_template": ("instance_type", "metadata_options.http_tokens"),
    "aws_ebs_volume": ("encrypted", "type", "size"),
    "aws_autoscaling_group": ("min_size", "max_size", "desired_capacity"),
    "aws_lb": ("internal", "load_balancer_type", "drop_invalid_header_fields"),
    "aws_lb_listener": ("port", "protocol", "ssl_policy", "default_action.type"),
    "aws_rds_cluster_instance": ("instance_class", "publicly_accessible"),
    "aws_elasticache_replication_group": (
        "node_type",
        "automatic_failover_enabled",
        "multi_az_enabled",
        "num_cache_clusters",
        "at_rest_encryption_enabled",
        "transit_encryption_enabled",
        f"{HAS}auth_token",
    ),
    "aws_cloudtrail": (
        "is_multi_region_trail",
        "enable_log_file_validation",
        "include_global_service_events",
        f"{HAS}kms_key_id",
    ),
    "aws_cloudwatch_log_group": ("retention_in_days",),
    "aws_cloudwatch_metric_alarm": ("namespace",),
    "aws_kms_key": ("enable_key_rotation", "deletion_window_in_days"),
    "aws_sqs_queue": (
        "sqs_managed_sse_enabled",
        f"{HAS}kms_master_key_id",
        "message_retention_seconds",
        "visibility_timeout_seconds",
    ),
    "aws_sns_topic": (f"{HAS}kms_master_key_id",),
    "aws_secretsmanager_secret": ("recovery_window_in_days",),
    "aws_ecr_repository": ("image_tag_mutability", "image_scanning_configuration.scan_on_push"),
    "aws_ecs_service": ("launch_type", "desired_count", "network_configuration.assign_public_ip"),
    "aws_wafv2_web_acl": ("scope",),
    "aws_subnet": ("map_public_ip_on_launch",),
    "aws_api_gateway_stage": ("xray_tracing_enabled",),
    "aws_apigatewayv2_stage": ("default_route_settings.throttling_rate_limit",),
}


# The AWS provider's documented default for a setting left out of the
# code. Only defaults that are fixed are listed; ones that depend on the
# account, AMI or subnet (EBS default encryption, IMDS tokens, public IPs)
# stay plain "not set". RDS backup retention defaults to 1 day when left
# out (the RDS API default; Trivy AWS-0077 treats unset as 1); left to
# itself the model tends to guess 0.
DEFAULTS: dict[str, dict[str, object]] = {
    "aws_db_instance": {
        "multi_az": False,
        "storage_encrypted": False,
        "publicly_accessible": False,
        "deletion_protection": False,
        "iam_database_authentication_enabled": False,
        "auto_minor_version_upgrade": True,
        "skip_final_snapshot": False,
        "backup_retention_period": 1,
        "copy_tags_to_snapshot": False,
    },
    "aws_rds_cluster": {
        "deletion_protection": False,
        "iam_database_authentication_enabled": False,
        "skip_final_snapshot": False,
        "copy_tags_to_snapshot": False,
    },
    "aws_s3_bucket_public_access_block": {
        "block_public_acls": False,
        "block_public_policy": False,
        "ignore_public_acls": False,
        "restrict_public_buckets": False,
    },
    "aws_dynamodb_table": {
        "billing_mode": "PROVISIONED",
        "point_in_time_recovery.enabled": False,
        "deletion_protection_enabled": False,
    },
    "aws_lambda_function": {
        "memory_size": 128,
        "timeout": 3,
        "reserved_concurrent_executions": -1,
        "tracing_config.mode": "PassThrough",
    },
    "aws_instance": {"monitoring": False},
    "aws_lb": {
        "internal": False,
        "load_balancer_type": "application",
        "drop_invalid_header_fields": False,
    },
    "aws_elasticache_replication_group": {
        "automatic_failover_enabled": False,
        "multi_az_enabled": False,
    },
    "aws_cloudtrail": {
        "is_multi_region_trail": False,
        "enable_log_file_validation": False,
        "include_global_service_events": True,
    },
    "aws_cloudwatch_log_group": {"retention_in_days": "never expires"},
    "aws_kms_key": {"enable_key_rotation": False, "deletion_window_in_days": 30},
    "aws_sqs_queue": {"message_retention_seconds": 345600, "visibility_timeout_seconds": 30},
    "aws_rds_cluster_instance": {"publicly_accessible": False},
    "aws_secretsmanager_secret": {"recovery_window_in_days": 30},
    "aws_ecr_repository": {
        "image_tag_mutability": "MUTABLE",
        "image_scanning_configuration.scan_on_push": False,
    },
    "aws_ecs_service": {"network_configuration.assign_public_ip": False},
    "aws_subnet": {"map_public_ip_on_launch": False},
    "aws_api_gateway_stage": {"xray_tracing_enabled": False},
}


def _not_set(resource_type: str, path: str) -> str:
    defaults = DEFAULTS.get(resource_type, {})
    if path not in defaults:
        return NOT_SET
    default = defaults[path]
    shown = str(default).lower() if isinstance(default, bool) else default
    return f"{NOT_SET} (default: {shown})"


def _first(value: object) -> object:
    if isinstance(value, list):
        return value[0] if value else None
    return value


def _read(body: dict, resource_type: str, path: str, parsed: dict, module: str) -> object:
    if path.startswith(HAS):
        value = body
        for part in path.removeprefix(HAS).split("."):
            value = _first(value)
            if not isinstance(value, dict) or value.get(part) in (None, "", [], {}):
                return False
            value = value[part]
        return True
    value: object = body
    for part in path.split("."):
        value = _first(value)
        if not isinstance(value, dict) or part not in value:
            return _not_set(resource_type, path)
        value = value[part]
    return _safe_value(resolve(_first(value), parsed, module), path)


_ENGINES = {
    "postgres",
    "mysql",
    "mariadb",
    "oracle-ee",
    "oracle-se2",
    "sqlserver-ee",
    "sqlserver-se",
    "sqlserver-ex",
    "sqlserver-web",
    "aurora-mysql",
    "aurora-postgresql",
    "db2-ae",
    "db2-se",
}
_INSTANCE_SIZE = r"[a-z][a-z0-9-]{0,15}\.[a-z0-9]{1,15}"
# What each string setting can really be. A value that doesn't match is
# "unknown", so a setting can't carry words of the submitter's choosing.
STRING_FORMATS: dict[str, re.Pattern[str] | frozenset[str]] = {
    "engine": frozenset(_ENGINES),
    "instance_class": re.compile(rf"^db\.{_INSTANCE_SIZE}$"),
    "instance_type": re.compile(rf"^{_INSTANCE_SIZE}$"),
    "billing_mode": frozenset({"PROVISIONED", "PAY_PER_REQUEST"}),
    "runtime": re.compile(
        r"^(python|nodejs|java|dotnet|ruby|provided)[0-9.]*(\.x|\.al2|\.al2023)?$"
    ),
    "tracing_config.mode": frozenset({"Active", "PassThrough"}),
    "metadata_options.http_tokens": frozenset({"required", "optional"}),
    "authorization_type": frozenset({"NONE", "AWS_IAM"}),
    "versioning_configuration.status": frozenset({"Enabled", "Suspended", "Disabled"}),
    "load_balancer_type": frozenset({"application", "network", "gateway"}),
    "type": frozenset({"standard", "gp2", "gp3", "io1", "io2", "sc1", "st1"}),
    "node_type": re.compile(rf"^cache\.{_INSTANCE_SIZE}$"),
    "protocol": frozenset({"HTTP", "HTTPS", "TCP", "TLS", "UDP", "TCP_UDP", "GENEVE"}),
    # AWS's predefined policy names are built from these tokens only, so
    # no word of the submitter's choosing fits.
    "ssl_policy": re.compile(
        r"^ELBSecurityPolicy(?:-(?:TLS13|TLS|FS|Res|Ext\d?|FIPS|PQ|\d{1,4}))+$"
    ),
    "default_action.type": frozenset(
        {"forward", "redirect", "fixed-response", "authenticate-cognito", "authenticate-oidc"}
    ),
    "namespace": frozenset(
        {
            "AWS/SQS",
            "AWS/Lambda",
            "AWS/RDS",
            "AWS/ApplicationELB",
            "AWS/NetworkELB",
            "AWS/ELB",
            "AWS/EC2",
            "AWS/ECS",
            "ECS/ContainerInsights",
            "AWS/DynamoDB",
            "AWS/ApiGateway",
            "AWS/CloudFront",
            "AWS/ElastiCache",
            "AWS/SNS",
            "AWS/S3",
            "AWS/States",
            "AWS/Billing",
            "AWS/WAFV2",
            "AWS/Kinesis",
            "AWS/Events",
            "AWS/NATGateway",
            "AWS/EFS",
            "AWS/EKS",
            "AWS/Bedrock",
        }
    ),
    "image_tag_mutability": frozenset(
        {"MUTABLE", "IMMUTABLE", "IMMUTABLE_WITH_EXCLUSION", "MUTABLE_WITH_EXCLUSION"}
    ),
    "launch_type": frozenset({"FARGATE", "EC2", "EXTERNAL"}),
    "scope": frozenset({"REGIONAL", "CLOUDFRONT"}),
}


def _safe_value(value: object, path: str) -> object:
    if isinstance(value, bool | int | float):
        return value
    if not isinstance(value, str):
        return UNKNOWN
    text = value.strip()
    if text.lower() in ("true", "false"):
        return text.lower() == "true"
    if re.fullmatch(r"-?\d+", text):
        return int(text)
    allowed = STRING_FORMATS.get(path)
    if isinstance(allowed, frozenset) and text in allowed:
        return text
    if isinstance(allowed, re.Pattern) and allowed.fullmatch(text):
        return text
    return UNKNOWN


def copies_of(body: dict, parsed: dict, module: str) -> int | str | None:
    """How many instances count/for_each creates; None when neither is set.

    Without it the model may assume one instance where the code creates
    several (e.g. count = 3 Aurora cluster instances).
    """
    if "count" in body:
        value = resolve(body["count"], parsed, module)
        if isinstance(value, str) and value.isdigit():
            value = int(value)
        if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= MAX_COPIES:
            return value
        return UNKNOWN
    if "for_each" in body:
        value = resolve(body["for_each"], parsed, module)
        if isinstance(value, (dict, list)) and len(value) <= MAX_COPIES:
            return len(value)
        return UNKNOWN
    return None


MAX_BACKUP_RULES = 10
_CRON_FIELD = (
    r"(?:[0-9*?/,#LW-]|MON|TUE|WED|THU|FRI|SAT|SUN"
    r"|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)+"
)
# An AWS Backup schedule: six cron fields or a rate. Letters are limited
# to day and month names, so no words of the submitter's choosing get through.
_SCHEDULE = re.compile(
    rf"^(?:cron\({_CRON_FIELD}(?: {_CRON_FIELD}){{5}}\)"
    r"|rate\(\d{1,4} (?:minutes?|hours?|days?)\))$"
)


def _backup_rules(body: dict, parsed: dict, module: str) -> list[dict]:
    """Each rule's schedule, retention and copies, for aws_backup_plan.

    A plan has several rule blocks, and the dotted-path settings only read
    the first, which would leave the other rules' schedules and retention
    invisible to the model. Rule names are free text and are left out.
    """
    rules = body.get("rule")
    if isinstance(rules, dict):
        rules = [rules]
    if not isinstance(rules, list):
        return []
    out = []
    for rule in rules:
        if not isinstance(rule, dict):
            continue
        lifecycle = _first(rule.get("lifecycle"))
        lifecycle = lifecycle if isinstance(lifecycle, dict) else {}

        def value(block: dict, key: str, when_unset: str) -> object:
            if key not in block:
                return when_unset
            return _safe_value(resolve(_first(block[key]), parsed, module), "")

        out.append(
            {
                "schedule": _schedule(rule, parsed, module),
                "delete_after_days": value(
                    lifecycle, "delete_after", f"{NOT_SET} (default: kept until deleted)"
                ),
                "cold_storage_after_days": value(lifecycle, "cold_storage_after", NOT_SET),
                "copied_to_another_vault": bool(rule.get("copy_action")),
                "continuous_backup": value(
                    rule, "enable_continuous_backup", f"{NOT_SET} (default: false)"
                ),
            }
        )
    if len(out) <= MAX_BACKUP_RULES:
        return out
    indexed = list(enumerate(out, start=1))
    indexed.sort(
        key=lambda item: (
            not item[1]["copied_to_another_vault"],
            item[1]["delete_after_days"]
            if isinstance(item[1]["delete_after_days"], int)
            else float("inf"),
            item[0],
        )
    )
    return [{**rule, "source_index": index} for index, rule in indexed[:MAX_BACKUP_RULES]]


def _schedule(rule: dict, parsed: dict, module: str) -> str:
    if "schedule" not in rule:
        return NOT_SET
    schedule = resolve(_first(rule["schedule"]), parsed, module)
    if isinstance(schedule, str) and _SCHEDULE.fullmatch(schedule.strip()):
        return schedule.strip()
    return UNKNOWN


_PLACEMENT_SETTINGS = frozenset({"provider.region", "provider.account", "resource.region"})


def _region_of(bundle: dict) -> object:
    for fact in bundle.get("facts", []):
        if fact.get("setting") == "provider.region":
            return fact.get("value")
    return None


def _common_placement_region(entries: list[dict]) -> object:
    regions = [
        _region_of(entry["observations"])
        for entry in entries
        if isinstance(entry.get("observations"), dict)
    ]
    known = [r for r in regions if isinstance(r, str)]
    return max(set(known), key=known.count) if known else None


def _placement_only(bundle: dict, default_region: object) -> bool:
    """True for a bundle that says nothing beyond the default placement."""
    facts = bundle.get("facts", [])
    return (
        default_region is not None
        and not bundle.get("relations")
        and not bundle.get("omitted_items")
        and not bundle.get("incomplete")
        and bundle.get("creation") == "declared"
        and all(f.get("setting") in _PLACEMENT_SETTINGS for f in facts)
        and _region_of(bundle) == default_region
        and all(
            f.get("state") == "unknown"
            for f in facts
            if f.get("setting") in ("provider.account", "resource.region")
        )
    )


# Tag keys and variable names compared lowercase with separators removed,
# so Environment, env and DATA_CLASS all match.
_ENVIRONMENT_KEYS = frozenset({"environment", "env", "stage", "environmentname", "envname"})
_DATA_CLASS_KEYS = frozenset(
    {
        "dataclass",
        "dataclassification",
        "classification",
        "datasensitivity",
        "sensitivity",
        "confidentiality",
        "compliance",
        "datatype",
    }
)
# Value -> the label shown. Anything else is left out, so no word of the
# submitter's choosing reaches the model through a tag.
_ENVIRONMENT_VALUES = {
    **dict.fromkeys(("prod", "production", "prd", "live"), "prod"),
    **dict.fromkeys(("staging", "stage", "stg", "preprod", "uat"), "staging"),
    **dict.fromkeys(("dev", "development", "develop"), "dev"),
    **dict.fromkeys(("test", "testing", "qa"), "test"),
    **dict.fromkeys(("sandbox", "sbx"), "sandbox"),
    "demo": "demo",
}
_DATA_CLASS_VALUES = {
    value: value
    for value in (
        "phi",
        "pii",
        "pci",
        "hipaa",
        "cardholder",
        "health",
        "financial",
        "confidential",
        "restricted",
        "sensitive",
        "secret",
        "internal",
        "public",
    )
}


def _label_key(key: object) -> str:
    return re.sub(r"[^a-z]", "", key.lower()) if isinstance(key, str) else ""


def _labels_from(values: dict, parsed: dict, module: str, found: dict[str, set[str]]) -> bool:
    """Adds known labels from a tags-like map to `found`; True if any."""
    added = False
    for key, raw in values.items():
        normalized = _label_key(key)
        if normalized in _ENVIRONMENT_KEYS:
            kind, vocabulary = "environment", _ENVIRONMENT_VALUES
        elif normalized in _DATA_CLASS_KEYS:
            kind, vocabulary = "data_classification", _DATA_CLASS_VALUES
        else:
            continue
        value = resolve(_first(raw), parsed, module)
        label = vocabulary.get(value.strip().lower()) if isinstance(value, str) else None
        if label:
            found[kind].add(label)
            added = True
    return added


def declared_context(parsed: dict) -> dict | None:
    """Environment and data-classification labels the code declares about
    itself: provider default_tags, resource tags, and environment-named
    variables. Only values from a fixed vocabulary are reported."""
    found: dict[str, set[str]] = {"environment": set(), "data_classification": set()}
    sources: set[str] = set()
    for provider in (parsed.get("providers") or {}).values():
        tags = provider.get("default_tags") if isinstance(provider, dict) else None
        if isinstance(tags, dict) and _labels_from(tags, parsed, module_of(provider), found):
            sources.add("provider default_tags")
    for bodies in (parsed.get("resources") or {}).values():
        for body in (bodies or {}).values() if isinstance(bodies, dict) else ():
            tags = _first(body.get("tags")) if isinstance(body, dict) else None
            if isinstance(tags, dict) and _labels_from(tags, parsed, module_of(body), found):
                sources.add("resource tags")
    for key, body in (parsed.get("variables") or {}).items():
        if "/" in key or not isinstance(body, dict):
            continue
        value = body.get("value", body.get("default"))
        if _labels_from({key: value}, parsed, "", found):
            sources.add("variable value")
    if not sources:
        return None
    return {
        "environment": sorted(found["environment"]),
        "data_classification": sorted(found["data_classification"]),
        "found_in": sorted(sources),
    }


# Wiring that carries no risk fact of its own: dropped first at the cap.
_PLUMBING_TYPES = frozenset(
    {
        "aws_route_table_association",
        "aws_main_route_table_association",
        "aws_db_subnet_group",
        "aws_elasticache_subnet_group",
        "aws_redshift_subnet_group",
        "aws_neptune_subnet_group",
        "aws_docdb_subnet_group",
        "aws_eip",
        "aws_eip_association",
        "aws_internet_gateway",
        "aws_egress_only_internet_gateway",
        "aws_route53_zone",
        "aws_acm_certificate",
        "aws_acm_certificate_validation",
        "aws_lb_target_group",
        "aws_lb_target_group_attachment",
        "aws_sns_topic_subscription",
        "aws_cloudwatch_metric_alarm",
        "aws_cloudwatch_dashboard",
        "aws_cloudwatch_log_stream",
        "aws_iam_openid_connect_provider",
        "aws_iam_instance_profile",
        "aws_appautoscaling_target",
        "aws_appautoscaling_policy",
    }
)
# Types that decide who can reach what, or where data goes.
_ACCESS_TYPE = re.compile(
    r"policy|_acl$|permission|ingress|egress_rule|public_access|secret|ssm_parameter"
    r"|identity_pool|authorizer|_route$|_method$|replication|function_url|access_key"
    r"|_user$|event_bus"
)
# Types that hold data, run code or set retention and capacity.
_STATEFUL_TYPE = re.compile(
    r"cluster$|_instance$|_table$|bucket$|_domain$|_queue$|_topic$|_function$|_stream$"
    r"|_group$|distribution$|_repository$|_key$|_api$|_record$|_listener$|_lb$|trail$"
    r"|_vault$|_plan$|_selection$|launch_template$|_pool$|lifecycle|nat_gateway"
    r"|file_system|state_machine|provisioned_concurrency"
)


def _summary_priority(resource_type: str) -> int:
    """Lower is kept first at the cap: 0 decides access or exposure, 1 holds
    data or has listed settings, 2 is any other AWS resource, 3 is wiring
    with nothing to report.

    The cap used to keep resources in alphabetical order, so a large
    submission lost every S3 bucket, security group, SQS policy and SSM
    parameter (2026-10-28)."""
    if resource_type in _PLUMBING_TYPES or not resource_type.startswith("aws_"):
        return 3
    if resource_type in DETAILED_TYPES or _ACCESS_TYPE.search(resource_type):
        return 0
    if resource_type in SETTINGS or _STATEFUL_TYPE.search(resource_type):
        return 1
    return 2


def _kept_resources(parsed: dict) -> tuple[list[tuple[str, str, object]], int]:
    """The created resources the summary shows, in (type, key) order, and
    how many were created in all. Past the cap, higher-priority resources
    win, and within a priority each type's first resource comes before any
    type's second, so one large type can't crowd out the others."""
    created: list[tuple[str, str, object]] = []
    for resource_type in sorted(parsed.get("resources", {})):
        if not _RESOURCE_TYPE.fullmatch(resource_type):
            continue
        bodies = parsed["resources"][resource_type]
        if not isinstance(bodies, dict):
            continue
        created += [
            (resource_type, key, bodies[key])
            for key in sorted(bodies)
            if is_created(bodies[key], parsed)
        ]
    if len(created) <= MAX_RESOURCES:
        return created, len(created)
    rank: dict[str, int] = {}
    ordered = []
    for position, (resource_type, _key, _body) in enumerate(created):
        rank[resource_type] = rank.get(resource_type, -1) + 1
        ordered.append((_summary_priority(resource_type), rank[resource_type], position))
    kept = {position for *_order, position in sorted(ordered)[:MAX_RESOURCES]}
    return [item for position, item in enumerate(created) if position in kept], len(created)


def summary_members(parsed: dict) -> list[list[str]]:
    """[[resource_type, parsed_key], ...] for every resource the summary
    shows (P0 review scope). Raw parsed keys, not display names, so the
    worker can join them to the scope's declarations."""
    kept, _total = _kept_resources(parsed)
    return [[resource_type, key] for resource_type, key, _body in kept]


def build_resource_summary(parsed: dict) -> dict:
    """{"resources": [{"type", "name", "settings"}...], "truncated": bool,
    "note": str}."""
    entries: list[dict] = []
    observation_budget = ObservationBudget()
    kms_usage = key_usage(parsed)
    invocation_paths = lambda_invocation_paths(parsed)
    kept, total = _kept_resources(parsed)
    for resource_type, key, body in kept:
        module = module_of(body)
        settings = {
            path: _read(body, resource_type, path, parsed, module)
            if isinstance(body, dict)
            else UNKNOWN
            for path in SETTINGS.get(resource_type, ())
        }
        if resource_type == "aws_cloudwatch_log_group" and settings.get("retention_in_days") == 0:
            settings["retention_in_days"] = "never expires (configured: 0)"
        if (
            resource_type == "aws_lambda_function"
            and settings.get("reserved_concurrent_executions") == 0
        ):
            # Read as "unreserved" in a live review (2026-10-28).
            settings["reserved_concurrent_executions"] = (
                "0: never runs (every invocation is throttled)"
            )
        entry = {"type": resource_type, "name": display_name(key), "settings": settings}
        copies = copies_of(body, parsed, module) if isinstance(body, dict) else None
        if copies is not None:
            entry["copies"] = copies
        if isinstance(body, dict):
            bundle = ResourceObservations(resource_type, key, body, parsed, copies).build()
            entry["observations"] = bundle
            details = resource_details(resource_type, body, parsed, module)
            if details:
                entry["details"] = details
            if (resource_type, key) in kms_usage:
                entry.setdefault("details", {})["kms_usage"] = kms_usage[(resource_type, key)]
            if resource_type == "aws_iam_role" and (boundary := boundary_facts(body, parsed)):
                entry.setdefault("details", {})["permissions_boundary"] = boundary
            if resource_type == "aws_lambda_function" and key in invocation_paths:
                entry.setdefault("details", {})["invocation_paths"] = invocation_paths[key]
        if resource_type == "aws_backup_plan" and isinstance(body, dict):
            entry["rules"] = _backup_rules(body, parsed, module)
            raw_rules = body.get("rule", [])
            raw_rules = raw_rules if isinstance(raw_rules, list) else [raw_rules]
            entry["rules_total"] = sum(isinstance(rule, dict) for rule in raw_rules)
            entry["rules_omitted"] = entry["rules_total"] - len(entry["rules"])
            entry["rules_truncated"] = bool(entry["rules_omitted"])
        entries.append(entry)
    enrich_observations(entries)
    default_region = _common_placement_region(entries)
    placement_only = 0
    for entry in entries:
        bundle = entry.pop("observations", None)
        if bundle and _placement_only(bundle, default_region):
            # The same three placement facts on every resource used up
            # the byte budget before security groups or queues were
            # reached. They're stated once in default_placement instead.
            placement_only += 1
            continue
        if bundle and (observed := observation_budget.admit(bundle)):
            entry["observations"] = observed
    result = {"resources": entries, "truncated": total > len(entries), "note": COVERAGE_NOTE}
    if placement_only:
        result["default_placement"] = {
            "provider.region": default_region,
            "provider.account": "unknown (not observable from code)",
            "applies_to": "every resource without its own observations entry",
        }
    result["analysis_coverage"] = observation_budget.manifest()
    # Details survive independently of observation compaction/admission. Count
    # their gaps here so placement-only and rejected bundles cannot hide them.
    detail_omissions = sum(
        omitted_detail_items(entry.get("details")) + entry.get("rules_omitted", 0)
        for entry in entries
    )
    result["analysis_coverage"]["detail_omitted_items"] = detail_omissions
    result["analysis_coverage"]["omitted_items"] += detail_omissions
    result["analysis_coverage"]["placement_only_resources"] = placement_only
    result["analysis_coverage"]["omitted_resources"] += total - len(entries)
    result["analysis_coverage"]["truncated"] = bool(
        result["analysis_coverage"]["omitted_resources"]
        or result["analysis_coverage"]["omitted_items"]
    )
    if parsed.get("not_observable"):
        result["not_observable"] = parsed["not_observable"]
    if context := declared_context(parsed):
        result["declared_context"] = context
    return result
