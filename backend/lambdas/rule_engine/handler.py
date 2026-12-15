"""ArchiBrief Lambda: rule-engine.

Deterministic checks against the parsed Terraform resource tree (IAM,
exposure, encryption, availability, recovery, observability, cost). Every
check produces zero or more `Finding` objects of type
deterministic-rule-result, never a raw dict.

Two sources feed it (ADR-0048):
- Trivy's results for the checks ArchiBrief trusts, produced by the Scan
  step and passed in as event["scanner"]. When Trivy ran, it owns those
  concerns and ArchiBrief's own rule for the same concern steps aside.
- ArchiBrief's own rules, below, for everything Trivy misses (IAM
  wildcards in any policy form, database ports open to the internet,
  public bucket policies, ...) and as the fallback when Trivy didn't run.

Resource names reach finding text only through display_name(), which
restricts them to identifier characters and truncates them: rule findings
are part of the reasoning model's input.

It also returns resource_summary (resource_summary.py): what the
Terraform declares and its key settings, so the model reasons from facts
instead of guessing about settings no rule mentions.
"""

from __future__ import annotations

import ipaddress
import json
import re
import uuid
from collections.abc import Callable, Iterable

from backend.lambdas.rule_engine.architecture import build_graph
from backend.lambdas.rule_engine.hcl_eval import (
    is_created,
    policy_statements,
    resolve,
    truthy,
)
from backend.lambdas.rule_engine.resource_details import inline_ingress_rules
from backend.lambdas.rule_engine.resource_relationships import boundary_facts
from backend.lambdas.rule_engine.resource_summary import (
    build_resource_summary,
    copies_of,
    summary_members,
)
from backend.shared import obs
from backend.shared.clients import S3Client
from backend.shared.models.finding import (
    ConfidenceInputs,
    Finding,
    FindingCategory,
    FindingType,
)
from backend.shared.terraform_scope import display_name, module_of, scoped_key
from backend.shared.trivy_checks import (
    EBS_UNENCRYPTED_RISK,
    TRIVY_OWNED_CONCERNS,
    TRUSTED_CHECKS,
)
from backend.shared.unverified import unverified_finding

RULE_VERSION = "rule_engine@2026-11-16a"

ADMIN_PORTS = {22, 3389}
SENSITIVE_PORTS = {22, 3389, 3306, 5432, 1433, 6379, 9200, 27017}
_OPEN_CIDRS = {"0.0.0.0/0", "::/0"}
_PUBLIC_ACCESS_SETTINGS = (
    "block_public_acls",
    "block_public_policy",
    "ignore_public_acls",
    "restrict_public_buckets",
)
# Set by run_rules on its working copy of `parsed` when Trivy's results
# are in use, so a rule can leave Trivy's part of a concern to Trivy.
_TRIVY_RAN = "__trivy_ran__"


def _finding(
    review_id: str,
    category: FindingCategory,
    text: str,
    evidence: str,
    risk_impact: str,
    recommendation: str,
    framework_mapping: list[str],
    rule_version: str = RULE_VERSION,
    finding_type: FindingType = FindingType.DETERMINISTIC_RULE_RESULT,
    concern_name: str | None = None,
) -> Finding:
    return Finding(
        finding_id=str(uuid.uuid4()),
        review_id=review_id,
        category=category,
        type=finding_type,
        finding=text,
        evidence=evidence,
        citation=None,
        confidence=1.0,
        confidence_inputs=ConfidenceInputs(
            evidence_directness=1.0, source_agreement=1.0, rule_determinism=1.0
        ),
        risk_impact=risk_impact,
        recommendation=recommendation,
        framework_mapping=framework_mapping,
        depth_level="lightweight",
        deterministic_rule_version=rule_version,
        concern=concern_name,
    )


def _resources(parsed: dict, resource_type: str) -> Iterable[tuple[str, dict]]:
    """Resources of a type that Terraform would actually create (trap f01)."""
    for key, body in parsed.get("resources", {}).get(resource_type, {}).items():
        if is_created(body, parsed):
            yield key, body


def _referenced_key(value: object, body: dict, parsed: dict, resource_type: str) -> str | None:
    """Which resource of `resource_type` an attribute points at, module-scoped.

    Follows locals and variables first (trap f03), then reads
    `<type>.<name>` out of the reference.
    """
    resolved = resolve(value, parsed, module_of(body))
    if not isinstance(resolved, str):
        return None
    match = re.search(rf"{re.escape(resource_type)}\.([A-Za-z0-9_-]+)", resolved)
    if match:
        return scoped_key(module_of(body), match.group(1))
    return None


def _bucket_keys_referenced_by(companions: Iterable[tuple[str, dict]], parsed: dict) -> set[str]:
    """Which buckets companion resources (public access block, encryption,
    versioning) attach to, by reference or by literal bucket name."""
    buckets = dict(parsed.get("resources", {}).get("aws_s3_bucket", {}))
    by_literal_name = {
        body.get("bucket"): key for key, body in buckets.items() if isinstance(body, dict)
    }
    referenced: set[str] = set()
    for _, body in companions:
        value = body.get("bucket")
        key = _referenced_key(value, body, parsed, "aws_s3_bucket")
        if key:
            referenced.add(key)
        elif isinstance(value, str) and value in by_literal_name:
            referenced.add(by_literal_name[value])
    return referenced


def _first_block(value: dict | list[dict] | None) -> dict:
    if isinstance(value, list):
        return value[0] if value else {}
    return value or {}


# --- Concern ownership ------------------------------------------------------

_RULE_CONCERNS: dict[Callable, str] = {}


def concern(name: str) -> Callable[[Callable], Callable]:
    """Tag a rule with the concern it covers, so Trivy can own it (ADR-0048)."""

    def tag(rule: Callable) -> Callable:
        _RULE_CONCERNS[rule] = name
        return rule

    return tag


# --- S3 ---------------------------------------------------------------------


@concern("s3_public_access")
def rule_s3_public_access_block(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    access_blocks = list(_resources(parsed, "aws_s3_bucket_public_access_block"))
    with_block = _bucket_keys_referenced_by(access_blocks, parsed)
    for key, body in access_blocks:
        # A block that exists but leaves settings off protects nothing (trap t10).
        disabled = [
            setting
            for setting in _PUBLIC_ACCESS_SETTINGS
            if truthy(body.get(setting, False), parsed, module_of(body)) is not True
        ]
        if not disabled:
            continue
        bucket = _referenced_key(body.get("bucket"), body, parsed, "aws_s3_bucket") or key
        name = display_name(bucket)
        findings.append(
            _finding(
                review_id,
                FindingCategory.EXPOSURE,
                f"Public access to S3 bucket '{name}' is not fully blocked",
                f'resource "aws_s3_bucket_public_access_block" "{display_name(key)}" leaves '
                f"{', '.join(disabled)} disabled",
                "A later ACL or bucket-policy change could expose the bucket's contents to the internet.",
                "Set block_public_acls, block_public_policy, ignore_public_acls and "
                "restrict_public_buckets to true.",
                ["AWS Well-Architected: Security Pillar", "SEC08-BP04"],
            )
        )
    for key, _ in _resources(parsed, "aws_s3_bucket"):
        if key not in with_block:
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.EXPOSURE,
                    f"S3 bucket '{name}' has no aws_s3_bucket_public_access_block resource",
                    f'resource "aws_s3_bucket" "{name}" found with no matching public access block',
                    "Bucket contents may be exposed publicly if a future ACL/policy change is misconfigured.",
                    "Attach aws_s3_bucket_public_access_block with all four settings enabled.",
                    ["AWS Well-Architected: Security Pillar", "SEC08-BP04"],
                )
            )
    return findings


@concern("s3_encryption")
def rule_s3_encryption(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    encrypted = _bucket_keys_referenced_by(
        _resources(parsed, "aws_s3_bucket_server_side_encryption_configuration"), parsed
    )
    for key, _ in _resources(parsed, "aws_s3_bucket"):
        if key not in encrypted:
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.ENCRYPTION,
                    f"S3 bucket '{name}' has no server-side encryption configuration",
                    f'resource "aws_s3_bucket" "{name}" found with no matching SSE configuration',
                    "The bucket's encryption is not declared, so it can't be reviewed or kept "
                    "consistent. S3 has encrypted new objects with SSE-S3 by default since "
                    "January 2023, so this alone does not mean data is unencrypted; objects "
                    "written earlier, and any need for a customer-managed KMS key, need checking.",
                    "Attach aws_s3_bucket_server_side_encryption_configuration to declare the "
                    "intended encryption: SSE-S3, or SSE-KMS where you need to control who can "
                    "decrypt.",
                    ["AWS Well-Architected: Security Pillar", "SEC08-BP02"],
                )
            )
    return findings


@concern("s3_versioning")
def rule_s3_versioning(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    enabled_versioning_resources = [
        (key, body)
        for key, body in _resources(parsed, "aws_s3_bucket_versioning")
        if _first_block(body.get("versioning_configuration")).get("status") == "Enabled"
    ]
    versioned = _bucket_keys_referenced_by(enabled_versioning_resources, parsed)
    for key, _ in _resources(parsed, "aws_s3_bucket"):
        if key not in versioned:
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.RECOVERY,
                    f"S3 bucket '{name}' does not have versioning enabled",
                    f'resource "aws_s3_bucket" "{name}" found with no enabled versioning configuration',
                    "Accidental or malicious object deletion/overwrite cannot be recovered.",
                    'Enable aws_s3_bucket_versioning with status = "Enabled".',
                    ["AWS Well-Architected: Reliability Pillar", "REL09-BP01"],
                )
            )
    return findings


def _is_public_principal(principal: object) -> bool:
    if principal == "*":
        return True
    if isinstance(principal, dict):
        aws = principal.get("AWS")
        return aws == "*" or (isinstance(aws, list) and "*" in aws)
    return False


def _restricts_public_access(condition: object) -> bool:
    """Only a proven positive identity/network restriction clears this check.

    This is not a complete IAM evaluator. Unknown, negated, optional, or
    wildcard restrictions cannot establish non-public access.
    """
    if not isinstance(condition, dict):
        return False
    keys = {
        "aws:sourcevpce",
        "aws:sourcevpc",
        "aws:principalorgid",
        "aws:principalaccount",
        "aws:principalarn",
        "aws:sourcearn",
        "aws:sourceaccount",
    }
    for operator, entries in condition.items():
        if not isinstance(entries, dict):
            continue
        for key, raw_values in entries.items():
            values = _as_list(raw_values)
            if not values or not all(
                isinstance(value, str) and value and not any(c in value for c in "*?$%&{}")
                for value in values
            ):
                continue
            if (
                operator in {"StringEquals", "ArnEquals", "StringLike", "ArnLike"}
                and key.lower() in keys
            ):
                return True
            if operator == "IpAddress" and key.lower() == "aws:sourceip":
                try:
                    networks = [ipaddress.ip_network(value) for value in values]
                except ValueError:
                    continue
                collapsed = [
                    network
                    for version in (4, 6)
                    for network in ipaddress.collapse_addresses(
                        n for n in networks if n.version == version
                    )
                ]
                if collapsed and all(network.prefixlen > 0 for network in collapsed):
                    return True
    return False


@concern("s3_public_policy")
def rule_s3_bucket_policy_public(parsed: dict, review_id: str) -> list[Finding]:
    """A bucket policy that allows anyone, whatever the bucket is called (trap t11)."""
    findings = []
    for key, body in _resources(parsed, "aws_s3_bucket_policy"):
        statements = policy_statements(body.get("policy"), parsed, module_of(body)) or []
        public = [
            s
            for s in statements
            if s.get("Effect", "Allow") == "Allow"
            and _is_public_principal(s.get("Principal"))
            and not _restricts_public_access(s.get("Condition"))
        ]
        if not public:
            continue
        bucket_key = _referenced_key(body.get("bucket"), body, parsed, "aws_s3_bucket") or key
        name = display_name(bucket_key)
        actions = sorted({str(a) for s in public for a in _as_list(s.get("Action"))})
        findings.append(
            _finding(
                review_id,
                FindingCategory.EXPOSURE,
                f"S3 bucket '{name}' has a bucket policy that allows anyone (Principal \"*\")",
                f'resource "aws_s3_bucket_policy" "{display_name(key)}" allows Principal "*" '
                f"without a proven identity/network restriction for {', '.join(actions)[:120]}",
                "The shown Allow statement permits public-principal access for matching requests; "
                "effective access also depends on other policies and public-access settings.",
                "Remove the public statement, or restrict it with a condition (for example a "
                "CloudFront origin access control or a specific account).",
                ["AWS Well-Architected: Security Pillar", "SEC08-BP04"],
            )
        )
    return findings


# --- Network ----------------------------------------------------------------


def _as_list(value: object) -> list:
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def _port_range(from_port: object, to_port: object, protocol: object) -> range | None:
    if str(protocol) in ("-1", "all"):
        return range(65536)
    try:
        start, end = int(from_port), int(to_port)
    except (TypeError, ValueError):
        return None
    if start == 0 and end == 0 and str(protocol) in ("-1", "all"):
        return range(65536)
    return range(start, end + 1)


def _exposed_ports(ports: range, trivy_ran: bool) -> set[int]:
    """Sensitive ports in range; SSH/RDP are Trivy's (AWS-0107) when it ran.

    Trivy's finding only names SSH/RDP, so leaving all-traffic rules to it
    would make a database open on every port read as an admin-port issue.
    The database ports are reported here.
    """
    sensitive = SENSITIVE_PORTS - ADMIN_PORTS if trivy_ran else SENSITIVE_PORTS
    return {p for p in sensitive if p in ports}


def _open_ingress_rules(parsed: dict) -> Iterable[tuple[str, str, set[str], range]]:
    """Every internet-open ingress rule, whichever resource type declares it.

    Yields (resource_type, key, open cidrs, ports). Covers inline ingress
    blocks, aws_security_group_rule and aws_vpc_security_group_ingress_rule
    (traps t07, t08), and IPv6 (trap t09).
    """
    for key, body in _resources(parsed, "aws_security_group"):
        module = module_of(body)
        for rule in inline_ingress_rules(body, parsed, module):
            if not isinstance(rule, dict):
                continue
            cidrs = {
                str(c)
                for c in _as_list(resolve(rule.get("cidr_blocks"), parsed, module))
                + _as_list(resolve(rule.get("ipv6_cidr_blocks"), parsed, module))
            } & _OPEN_CIDRS
            ports = _port_range(rule.get("from_port"), rule.get("to_port"), rule.get("protocol"))
            if cidrs and ports:
                yield "aws_security_group", key, cidrs, ports

    for key, body in _resources(parsed, "aws_security_group_rule"):
        if body.get("type") != "ingress":
            continue
        module = module_of(body)
        cidrs = {
            str(c)
            for c in _as_list(resolve(body.get("cidr_blocks"), parsed, module))
            + _as_list(resolve(body.get("ipv6_cidr_blocks"), parsed, module))
        } & _OPEN_CIDRS
        ports = _port_range(body.get("from_port"), body.get("to_port"), body.get("protocol"))
        if cidrs and ports:
            yield "aws_security_group_rule", key, cidrs, ports

    for key, body in _resources(parsed, "aws_vpc_security_group_ingress_rule"):
        module = module_of(body)
        cidrs = {
            str(resolve(body.get("cidr_ipv4"), parsed, module)),
            str(resolve(body.get("cidr_ipv6"), parsed, module)),
        } & _OPEN_CIDRS
        ports = _port_range(body.get("from_port"), body.get("to_port"), body.get("ip_protocol"))
        if cidrs and ports:
            yield "aws_vpc_security_group_ingress_rule", key, cidrs, ports


@concern("sg_open_ingress")
def rule_security_group_open_ingress(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    trivy_ran = bool(parsed.get(_TRIVY_RAN))
    for resource_type, key, cidrs, ports in _open_ingress_rules(parsed):
        exposed = _exposed_ports(ports, trivy_ran)
        if not exposed:
            continue
        name = display_name(key)
        cidr_text = " and ".join(sorted(cidrs))
        span = "all ports" if len(ports) == 65536 else f"ports {ports.start}-{ports.stop - 1}"
        findings.append(
            _finding(
                review_id,
                FindingCategory.EXPOSURE,
                f"Security group rule '{name}' allows {cidr_text} ingress to sensitive port(s) "
                f"{sorted(exposed)}",
                f'resource "{resource_type}" "{name}" allows {cidr_text} for {span}',
                "This rule permits internet-source traffic on sensitive ports if attached to a "
                "resource. Actual reachability also depends on routing and listeners.",
                "Restrict ingress to specific CIDR ranges or a bastion/VPN security group.",
                ["AWS Well-Architected: Security Pillar", "SEC05-BP02", "CIS Controls v8: 4.4"],
            )
        )
    return findings


@concern("subnet_public_ip")
def rule_public_subnet_auto_assign_ip(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for key, body in _resources(parsed, "aws_subnet"):
        if truthy(body.get("map_public_ip_on_launch", False), parsed, module_of(body)):
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.EXPOSURE,
                    f"Subnet '{name}' auto-assigns public IPs on launch",
                    f'resource "aws_subnet" "{name}" has map_public_ip_on_launch = true',
                    "Instances launched into this subnet are publicly reachable by default.",
                    "Set map_public_ip_on_launch = false for subnets not intended to be public-facing.",
                    ["AWS Well-Architected: Security Pillar", "SEC05-BP01"],
                )
            )
    return findings


# --- Encryption, availability, recovery ------------------------------------


@concern("ebs_encryption")
def rule_ebs_encryption(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for key, body in _resources(parsed, "aws_ebs_volume"):
        if not truthy(body.get("encrypted", False), parsed, module_of(body)):
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.ENCRYPTION,
                    f"EBS volume '{name}' is not encrypted",
                    f'resource "aws_ebs_volume" "{name}" has encrypted = false or unset',
                    EBS_UNENCRYPTED_RISK,
                    "Set encrypted = true (and kms_key_id if a CMK is required).",
                    ["AWS Well-Architected: Security Pillar", "SEC08-BP02"],
                )
            )
    return findings


@concern("rds_encryption")
def rule_rds_encryption(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for key, body in _resources(parsed, "aws_db_instance"):
        # Resolved through variable defaults (trap t13).
        if not truthy(body.get("storage_encrypted", False), parsed, module_of(body)):
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.ENCRYPTION,
                    f"RDS instance '{name}' does not have storage_encrypted set",
                    f'resource "aws_db_instance" "{name}" has storage_encrypted = false or unset',
                    "Database storage is unencrypted at rest.",
                    "Set storage_encrypted = true; note this cannot be changed after creation.",
                    ["AWS Well-Architected: Security Pillar", "SEC08-BP02"],
                )
            )
    return findings


@concern("rds_public")
def rule_rds_publicly_accessible(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    # Aurora's per-instance resource carries the same setting.
    instances = [
        (resource_type, key, body)
        for resource_type in ("aws_db_instance", "aws_rds_cluster_instance")
        for key, body in _resources(parsed, resource_type)
    ]
    for resource_type, key, body in instances:
        if truthy(body.get("publicly_accessible", False), parsed, module_of(body)):
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.EXPOSURE,
                    f"RDS instance '{name}' is publicly accessible",
                    f'resource "{resource_type}" "{name}" has publicly_accessible = true',
                    "The database gets a public endpoint and is one security-group mistake "
                    "from the internet.",
                    "Set publicly_accessible = false and reach the database from inside the VPC.",
                    ["AWS Well-Architected: Security Pillar", "SEC05-BP01"],
                )
            )
    return findings


@concern("rds_multi_az")
def rule_rds_multi_az(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for key, body in _resources(parsed, "aws_db_instance"):
        if not truthy(body.get("multi_az", False), parsed, module_of(body)):
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.AVAILABILITY,
                    f"RDS instance '{name}' is not configured multi_az",
                    f'resource "aws_db_instance" "{name}" has multi_az = false or unset',
                    "A single AZ failure causes database unavailability.",
                    "Set multi_az = true if the workload's availability requirement warrants it.",
                    ["AWS Well-Architected: Reliability Pillar"],
                )
            )
    return findings


@concern("dynamodb_pitr")
def rule_dynamodb_pitr(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for key, body in _resources(parsed, "aws_dynamodb_table"):
        pitr = _first_block(body.get("point_in_time_recovery"))
        if not truthy(pitr.get("enabled", False), parsed, module_of(body)):
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.RECOVERY,
                    f"DynamoDB table '{name}' does not have point-in-time recovery enabled",
                    f'resource "aws_dynamodb_table" "{name}" has no enabled point_in_time_recovery block',
                    "Accidental writes/deletes cannot be recovered to a prior point in time.",
                    "Set point_in_time_recovery { enabled = true }.",
                    ["AWS Well-Architected: Reliability Pillar", "REL09-BP01"],
                )
            )
    return findings


# --- IAM --------------------------------------------------------------------

# Every place a Terraform config can carry an IAM permissions policy.
_POLICY_ATTRIBUTES = (
    ("aws_iam_policy", "policy"),
    ("aws_iam_role_policy", "policy"),
    ("aws_iam_user_policy", "policy"),
    ("aws_iam_group_policy", "policy"),
)


def _permission_policies(parsed: dict) -> Iterable[tuple[str, str, list[dict]]]:
    for resource_type, attribute in _POLICY_ATTRIBUTES:
        for key, body in _resources(parsed, resource_type):
            statements = policy_statements(body.get(attribute), parsed, module_of(body))
            if statements:
                yield resource_type, key, statements
    for key, body in _resources(parsed, "aws_iam_role"):
        for inline in _as_list(body.get("inline_policy")):
            if isinstance(inline, dict):
                statements = policy_statements(inline.get("policy"), parsed, module_of(body))
                if statements:
                    yield "aws_iam_role", key, statements


def _wildcard_grants(statements: list[dict]) -> list[str]:
    """Actions an Allow statement grants as a wildcard on every resource."""
    grants: list[str] = []
    for statement in statements:
        if statement.get("Effect", "Allow") != "Allow":
            continue
        resources = {str(r) for r in _as_list(statement.get("Resource"))}
        excluded_resources = _as_list(statement.get("NotResource"))
        excluded_actions = _as_list(statement.get("NotAction"))
        if excluded_resources and "*" not in excluded_resources:
            if excluded_actions and "*" not in excluded_actions:
                grants.append("NotAction on NotResource complement")
            elif any(
                str(a) == "*" or str(a).endswith(":*") for a in _as_list(statement.get("Action"))
            ):
                grants.append("NotResource complement")
        if "*" not in resources:
            continue
        if excluded_actions and "*" not in excluded_actions:
            grants.append("NotAction complement")
        for action in _as_list(statement.get("Action")):
            action = str(action)
            if action == "*" or action.endswith(":*"):
                grants.append(action)
    return sorted(set(grants))


@concern("iam_wildcard")
def rule_iam_policy_wildcard_action_resource(parsed: dict, review_id: str) -> list[Finding]:
    """Wildcard grants in any policy form: heredoc, jsonencode(), policy
    documents, variable defaults, inline role policies (traps t01-t05)."""
    findings = []
    for resource_type, key, statements in _permission_policies(parsed):
        grants = _wildcard_grants(statements)
        if not grants:
            continue
        name = display_name(key)
        if "*" in grants:
            text = f"IAM policy '{name}' grants wildcard Action \"*\" on all resources"
        elif any("NotResource" in grant for grant in grants):
            text = f"IAM policy '{name}' grants broad permissions using a NotResource complement"
        else:
            text = f"IAM policy '{name}' grants wildcard {', '.join(grants)} on all resources"
        scope = (
            "NotResource exclusions" if any("NotResource" in g for g in grants) else 'Resource "*"'
        )
        holder = parsed.get("resources", {}).get(resource_type, {}).get(key, {})
        if resource_type == "aws_iam_role_policy":
            role = _referenced_key(holder.get("role"), holder, parsed, "aws_iam_role")
            holder = parsed.get("resources", {}).get("aws_iam_role", {}).get(role, {})
        boundary = boundary_facts(holder, parsed) if isinstance(holder, dict) else None
        boundary_note = (
            f"; permissions boundary {boundary.get('resource', 'reference unresolved')} "
            f"({boundary['status']}); its presence does not itself establish narrow access"
            if boundary
            else ""
        )
        findings.append(
            _finding(
                review_id,
                FindingCategory.IAM,
                text,
                f'resource "{resource_type}" "{name}" allows {", ".join(grants)} with {scope}'
                + boundary_note,
                "This policy requests broad permissions. Effective access also depends on "
                "permissions boundaries, explicit denies and other applicable policies; "
                "a wildcard identity policy alone does not establish effective administrator access.",
                "Scope the policy to the specific actions and resource ARNs the workload actually needs.",
                ["AWS Well-Architected: Security Pillar", "SEC03-BP02", "CIS Controls v8: 5.4"],
            )
        )
    return findings


_TRUST_CONDITIONS = ("sts:externalid", "aws:multifactorauthpresent", "aws:principalorgid")


@concern("iam_trust")
def rule_iam_role_no_mfa_condition_on_assume(parsed: dict, review_id: str) -> list[Finding]:
    """AWS-account principals trusted with no condition. Service and
    federated trusts are fine (trap f02); an unresolvable policy is not
    flagged, since the rule can't see what it says."""
    findings = []
    for key, body in _resources(parsed, "aws_iam_role"):
        statements = policy_statements(body.get("assume_role_policy"), parsed, module_of(body))
        if not statements:
            continue
        for statement in statements:
            principal = statement.get("Principal")
            if statement.get("Effect", "Allow") != "Allow" or not isinstance(principal, dict):
                continue
            if "AWS" not in principal:
                continue
            condition_keys = json.dumps(statement.get("Condition", {})).lower()
            if any(k in condition_keys for k in _TRUST_CONDITIONS):
                continue
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.IAM,
                    f"IAM role '{name}' assume-role policy has no external-id/federation condition",
                    f'resource "aws_iam_role" "{name}" trusts an AWS principal with no '
                    "sts:ExternalId, MFA or organization condition",
                    "Anyone in the trusted account who can call sts:AssumeRole can use this role.",
                    "Add an sts:ExternalId, aws:MultiFactorAuthPresent or aws:PrincipalOrgID condition.",
                    ["AWS Well-Architected: Security Pillar", "SEC03-BP02"],
                )
            )
            break
    return findings


# --- Credentials reachable by running code ----------------------------------
# Together these two are the attack path publicly reported for the 2019
# Capital One breach: a request forgery on a server reads its role's
# credentials from the instance metadata service (IMDSv1 answers plain
# GETs), and a role with broad permissions turns that into reading every
# bucket. Trivy (AWS-0028) only covers the first half, and not on every
# run (it can be unavailable), so ArchiBrief owns both.

# Principals whose role credentials live inside running code.
_COMPUTE_SERVICES = {
    "ec2.amazonaws.com",
    "lambda.amazonaws.com",
    "ecs-tasks.amazonaws.com",
    "pods.eks.amazonaws.com",
}
# AWS-managed policies broad enough that leaked credentials mean
# account-wide damage. Named ones appear in finding text as-is; any other
# "...FullAccess" policy is described generically, so a made-up policy
# name from the submission never reaches the model.
_BROAD_MANAGED_POLICIES = frozenset(
    {
        "AdministratorAccess",
        "PowerUserAccess",
        "IAMFullAccess",
        "AmazonS3FullAccess",
        "AmazonDynamoDBFullAccess",
        "AmazonEC2FullAccess",
        "AmazonRDSFullAccess",
        "AmazonSQSFullAccess",
        "AmazonSNSFullAccess",
        "AmazonSSMFullAccess",
        "AWSLambda_FullAccess",
        "SecretsManagerReadWrite",
    }
)
_MANAGED_POLICY_ARN = re.compile(
    r":iam::aws:policy/(?:[A-Za-z0-9_+=,.@-]+/)*([A-Za-z0-9_+=,.@-]+)$"
)


def _broad_policy_label(arn: object, parsed: dict, module: str) -> str | None:
    resolved = resolve(arn, parsed, module)
    if not isinstance(resolved, str):
        return None
    match = _MANAGED_POLICY_ARN.search(resolved)
    if not match:
        return None
    name = match.group(1)
    if name in _BROAD_MANAGED_POLICIES:
        return name
    if name.endswith("FullAccess"):
        return "an AWS-managed *FullAccess policy"
    return None


def _trusts_compute(body: dict, parsed: dict) -> bool:
    statements = policy_statements(body.get("assume_role_policy"), parsed, module_of(body)) or []
    for statement in statements:
        principal = statement.get("Principal")
        if statement.get("Effect", "Allow") != "Allow" or not isinstance(principal, dict):
            continue
        if {str(s) for s in _as_list(principal.get("Service"))} & _COMPUTE_SERVICES:
            return True
    return False


def _role_key(value: object, body: dict, parsed: dict) -> str | None:
    """A role referenced by an attachment, by reference or by literal name."""
    key = _referenced_key(value, body, parsed, "aws_iam_role")
    if key:
        return key
    for role_key, role in parsed.get("resources", {}).get("aws_iam_role", {}).items():
        if isinstance(role, dict) and isinstance(value, str) and role.get("name") == value:
            return role_key
    return None


def _broad_compute_roles(parsed: dict) -> dict[str, list[str]]:
    """{role key: [broad policy labels]} for roles that running code assumes."""
    attached: dict[str, list[str]] = {}

    def add(role_key: str | None, arn: object, module: str) -> None:
        label = _broad_policy_label(arn, parsed, module)
        if role_key and label:
            attached.setdefault(role_key, []).append(label)

    for key, body in _resources(parsed, "aws_iam_role"):
        for arn in _as_list(resolve(body.get("managed_policy_arns"), parsed, module_of(body))):
            add(key, arn, module_of(body))
    for _, body in _resources(parsed, "aws_iam_role_policy_attachment"):
        add(_role_key(body.get("role"), body, parsed), body.get("policy_arn"), module_of(body))
    for _, body in _resources(parsed, "aws_iam_policy_attachment"):
        roles = resolve(body.get("roles"), parsed, module_of(body))
        for role in _as_list(roles):
            add(_role_key(role, body, parsed), body.get("policy_arn"), module_of(body))

    roles = dict(_resources(parsed, "aws_iam_role"))
    return {
        key: sorted(set(labels))
        for key, labels in attached.items()
        if key in roles and _trusts_compute(roles[key], parsed)
    }


@concern("iam_compute_broad_managed")
def rule_compute_role_broad_managed_policy(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for key, labels in sorted(_broad_compute_roles(parsed).items()):
        name = display_name(key)
        policies = ", ".join(labels)
        role = parsed.get("resources", {}).get("aws_iam_role", {}).get(key, {})
        boundary = bool(role.get("permissions_boundary"))
        risk = (
            "These attached policies have broad scope. A permissions boundary is configured; "
            "effective permissions require evaluating that boundary and other applicable policies."
            if boundary
            else "Anyone who gets code running on this compute, or tricks it into a "
            "request forgery, can exercise the attached policies subject to other applicable IAM controls."
        )
        findings.append(
            _finding(
                review_id,
                FindingCategory.IAM,
                f"IAM role '{name}' is used by running code and has {policies}",
                f'resource "aws_iam_role" "{name}" trusts a compute service '
                f"(EC2, Lambda, ECS tasks or EKS pods) and has {policies} attached",
                risk,
                "Replace the managed policy with a customer-managed one that names only "
                "the actions and resource ARNs this workload uses.",
                ["AWS Well-Architected: Security Pillar", "SEC03-BP02", "CIS Controls v8: 5.4"],
            )
        )
    return findings


def _profile_role(profile_ref: object, body: dict, parsed: dict) -> str | None:
    profile_key = _referenced_key(profile_ref, body, parsed, "aws_iam_instance_profile")
    profiles = parsed.get("resources", {}).get("aws_iam_instance_profile", {})
    profile = profiles.get(profile_key) if profile_key else None
    if not isinstance(profile, dict):
        return None
    return _role_key(profile.get("role"), profile, parsed)


def _account_requires_imdsv2(parsed: dict, instance: dict) -> bool:
    # The same provider identity and resource-level region prove a shared
    # account/region scope without guessing credentials or provider defaults.
    # Different aliases may share a region, but may also assume other roles.
    if instance.get("__module_provider_unknown__"):
        return False

    def scope(body: dict) -> tuple[object, object, str]:
        module = module_of(body)
        return (
            resolve(body.get("provider", "${aws}"), parsed, module),
            resolve(body.get("region"), parsed, module),
            module,
        )

    return any(
        resolve(body.get("http_tokens"), parsed, module_of(body)) == "required"
        and scope(body) == scope(instance)
        for _, body in _resources(parsed, "aws_ec2_instance_metadata_defaults")
    )


@concern("ec2_imdsv2")
def rule_ec2_imdsv2_required(parsed: dict, review_id: str) -> list[Finding]:
    """Instances and launch templates that don't require IMDSv2 tokens.

    Unset is flagged: whether IMDSv1 then works depends on the AMI and the
    account default, which the code doesn't show, unless the code sets
    that account default itself (aws_ec2_instance_metadata_defaults).
    """
    broad_roles = _broad_compute_roles(parsed)
    findings = []
    for resource_type in ("aws_instance", "aws_launch_template"):
        for key, body in _resources(parsed, resource_type):
            options = _first_block(body.get("metadata_options"))
            module = module_of(body)
            tokens = resolve(options.get("http_tokens"), parsed, module)
            if tokens == "required":
                continue
            if resolve(options.get("http_endpoint"), parsed, module) == "disabled":
                continue
            if tokens is None and _account_requires_imdsv2(parsed, body):
                continue
            name = display_name(key)
            setting = "is not set" if tokens is None else 'is not "required"'
            risk = (
                "IMDSv1 answers plain HTTP GETs, so a request forgery or open proxy on this "
                "server can read its role's temporary credentials."
            )
            if resource_type == "aws_launch_template":
                profile = _first_block(body.get("iam_instance_profile"))
                role_key = _profile_role(profile.get("name") or profile.get("arn"), body, parsed)
            else:
                role_key = _profile_role(body.get("iam_instance_profile"), body, parsed)
            if role_key in broad_roles:
                risk += (
                    f" Its role '{display_name(role_key)}' has "
                    f"{', '.join(broad_roles[role_key])}, so those credentials reach far "
                    "beyond this server."
                )
            kind = "EC2 instance" if resource_type == "aws_instance" else "Launch template"
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.EXPOSURE,
                    f"{kind} '{name}' does not require IMDSv2 tokens",
                    f'resource "{resource_type}" "{name}" metadata_options.http_tokens {setting}',
                    risk,
                    'Set metadata_options { http_tokens = "required" } (or require IMDSv2 '
                    "account-wide with aws_ec2_instance_metadata_defaults).",
                    ["AWS Well-Architected: Security Pillar", "SEC06-BP05"],
                )
            )
    return findings


# --- Observability and cost -------------------------------------------------


@concern("lambda_concurrency")
def rule_lambda_reserved_concurrency(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for key, body in _resources(parsed, "aws_lambda_function"):
        if "reserved_concurrent_executions" not in body:
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.COST,
                    f"Lambda function '{name}' has no reserved_concurrent_executions set",
                    f'resource "aws_lambda_function" "{name}" has no reserved_concurrent_executions attribute',
                    "Unbounded concurrency exposes the function (and downstream cost) to runaway invocation.",
                    "Set reserved_concurrent_executions to a deliberate cap.",
                    ["AWS Well-Architected: Cost Optimization Pillar"],
                )
            )
    return findings


@concern("cloudtrail_present")
def rule_cloudtrail_present(parsed: dict, review_id: str) -> list[Finding]:
    if any(True for _ in _resources(parsed, "aws_cloudtrail")):
        return []
    return [
        _finding(
            review_id,
            FindingCategory.OBSERVABILITY,
            "No aws_cloudtrail resource found in the submitted Terraform",
            "No resource of type aws_cloudtrail present in parsed configuration",
            "This code defines no trail. One may be managed elsewhere, such as an organization "
            "trail. If none exists, CloudTrail keeps only 90 days of management events in Event "
            "history, with no long-term record and no data events (such as S3 object reads) "
            "for audit or incident response.",
            "Confirm whether an organization or account trail already exists. If not, add an "
            "aws_cloudtrail resource covering all regions with log file validation enabled.",
            ["AWS Well-Architected: Operational Excellence Pillar", "CIS Controls v8: 8.5"],
        )
    ]


@concern("cloudtrail_log_validation")
def rule_cloudtrail_log_validation(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for key, body in _resources(parsed, "aws_cloudtrail"):
        if not truthy(body.get("enable_log_file_validation", False), parsed, module_of(body)):
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.OBSERVABILITY,
                    f"CloudTrail '{name}' does not have log file validation enabled",
                    f'resource "aws_cloudtrail" "{name}" has enable_log_file_validation = false or unset',
                    "Log tampering after the fact would not be detectable.",
                    "Set enable_log_file_validation = true.",
                    ["CIS Controls v8: 8.5"],
                )
            )
    return findings


@concern("lambda_secret_env")
def rule_lambda_no_vpc_for_sensitive_env(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for key, body in _resources(parsed, "aws_lambda_function"):
        env_vars = _first_block(body.get("environment")).get("variables", {})
        if not isinstance(env_vars, dict):
            continue
        has_secret_like_env = any(
            k.lower().endswith(("_key", "_secret", "_token", "_password")) for k in env_vars
        )
        if has_secret_like_env and "vpc_config" not in body:
            name = display_name(key)
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.EXPOSURE,
                    f"Lambda function '{name}' has secret-like environment variables and no vpc_config",
                    f'resource "aws_lambda_function" "{name}" environment variables include a key/secret/token/password-named variable with no vpc_config block',
                    "Sensitive values are more exposed to the public network path than in a VPC-scoped deployment.",
                    "Prefer Secrets Manager/SSM Parameter Store for the value, and/or run the function in a VPC.",
                    ["AWS Well-Architected: Security Pillar"],
                )
            )
    return findings


@concern("apigw_throttling")
def rule_api_gateway_no_throttling(parsed: dict, review_id: str) -> list[Finding]:
    stages = list(_resources(parsed, "aws_api_gateway_stage"))
    settings = list(_resources(parsed, "aws_api_gateway_method_settings"))
    if stages and not settings:
        return [
            _finding(
                review_id,
                FindingCategory.COST,
                "API Gateway stage(s) present with no aws_api_gateway_method_settings for throttling",
                'resource "aws_api_gateway_stage" found with no matching aws_api_gateway_method_settings resource',
                "Without throttling limits, a traffic spike or abuse pattern can drive unbounded cost/load.",
                "Add aws_api_gateway_method_settings with throttling_burst_limit/throttling_rate_limit set.",
                ["AWS Well-Architected: Cost Optimization Pillar"],
            )
        ]
    return []


# --- Transport encryption, NAT and queues (2026-10-30) ----------------------
# Each of these was missed by both the rules and the model on a live
# payments test; they are configuration facts, so a rule is the reliable
# place for them.

# Database parameters that make the engine accept unencrypted connections,
# and the values that turn them off. Only an explicit off value counts:
# the default depends on the engine version, which the code may not say.
_TRANSPORT_OFF = {
    "rds.force_ssl": {"0", "false", "off"},
    "require_secure_transport": {"0", "false", "off"},
}


@concern("rds_force_ssl")
def rule_rds_force_ssl_off(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for resource_type in ("aws_db_parameter_group", "aws_rds_cluster_parameter_group"):
        for key, body in _resources(parsed, resource_type):
            module = module_of(body)
            for parameter in _as_list(body.get("parameter")):
                if not isinstance(parameter, dict):
                    continue
                name = resolve(parameter.get("name"), parsed, module)
                value = resolve(parameter.get("value"), parsed, module)
                off = _TRANSPORT_OFF.get(name) if isinstance(name, str) else None
                if off is None or str(value).strip().lower() not in off:
                    continue
                group = display_name(key)
                findings.append(
                    _finding(
                        review_id,
                        FindingCategory.ENCRYPTION,
                        f"Database parameter group '{group}' allows unencrypted connections",
                        f'resource "{resource_type}" "{group}" sets {name} = {value}',
                        "Clients can connect without TLS, so credentials and query results "
                        "can cross the network in clear text.",
                        f"Set {name} to 1 (on) so the database refuses unencrypted connections.",
                        ["AWS Well-Architected: Security Pillar", "SEC09-BP02"],
                    )
                )
    return findings


def _known_copies(body: dict, parsed: dict) -> int | None:
    copies = copies_of(body, parsed, module_of(body))
    if copies is None:
        return 1
    return copies if isinstance(copies, int) else None


@concern("nat_single")
def rule_single_nat_gateway(parsed: dict, review_id: str) -> list[Finding]:
    """One NAT gateway for several subnets: losing its AZ cuts outbound
    access for every private subnet that routes through it. Skipped when
    a count can't be read, rather than guessed."""
    nats = list(_resources(parsed, "aws_nat_gateway"))
    nat_count = [_known_copies(body, parsed) for _, body in nats]
    subnet_count = [_known_copies(body, parsed) for _, body in _resources(parsed, "aws_subnet")]
    if None in nat_count or None in subnet_count or sum(nat_count) != 1 or sum(subnet_count) < 2:
        return []
    name = display_name(nats[0][0])
    return [
        _finding(
            review_id,
            FindingCategory.AVAILABILITY,
            f"NAT gateway '{name}' is the only one for {sum(subnet_count)} subnets",
            f'one resource "aws_nat_gateway" "{name}" and {sum(subnet_count)} aws_subnet copies',
            "If the NAT gateway's Availability Zone fails, private subnets in every zone that "
            "route through it lose outbound access: calls to outside APIs and to AWS services "
            "without VPC endpoints fail.",
            "Create one NAT gateway per Availability Zone and route each private subnet to the "
            "one in its own zone, or add VPC endpoints for the AWS services the workload calls.",
            ["AWS Well-Architected: Reliability Pillar", "REL10-BP01"],
        )
    ]


# SQS keeps a message this long when the queue doesn't say (4 days).
_SQS_DEFAULT_RETENTION = 345600


def _retention_seconds(body: dict, parsed: dict) -> int | None:
    value = body.get("message_retention_seconds")
    if value is None:
        return _SQS_DEFAULT_RETENTION
    value = resolve(value, parsed, module_of(body))
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _redrive_target(policy: object, body: dict, parsed: dict) -> str | None:
    policy = resolve(policy, parsed, module_of(body))
    if isinstance(policy, str):
        try:
            policy = json.loads(policy)
        except ValueError:
            return None
    if not isinstance(policy, dict):
        return None
    return _referenced_key(policy.get("deadLetterTargetArn"), body, parsed, "aws_sqs_queue")


@concern("sqs_dlq_retention")
def rule_sqs_dlq_retention(parsed: dict, review_id: str) -> list[Finding]:
    """A standard queue's message keeps its original enqueue time when it
    moves to the dead-letter queue, so a dead-letter queue that keeps
    messages for less time can delete a failed message soon after it
    lands (AWS SQS developer guide, dead-letter queues)."""
    queues = dict(_resources(parsed, "aws_sqs_queue"))
    pairs = []
    for key, body in queues.items():
        if body.get("redrive_policy") is not None:
            pairs.append((key, body.get("redrive_policy"), body))
    for _, body in _resources(parsed, "aws_sqs_queue_redrive_policy"):
        source = _referenced_key(body.get("queue_url"), body, parsed, "aws_sqs_queue")
        if source in queues:
            pairs.append((source, body.get("redrive_policy"), body))

    findings = []
    for source, policy, holder in pairs:
        target = _redrive_target(policy, holder, parsed)
        if target not in queues or truthy(
            queues[source].get("fifo_queue"), parsed, module_of(queues[source])
        ):
            continue
        kept = _retention_seconds(queues[source], parsed)
        dlq_kept = _retention_seconds(queues[target], parsed)
        if kept is None or dlq_kept is None or dlq_kept >= kept:
            continue
        name, dlq = display_name(source), display_name(target)
        findings.append(
            _finding(
                review_id,
                FindingCategory.RECOVERY,
                f"Dead-letter queue '{dlq}' keeps messages for less time than queue '{name}'",
                f'aws_sqs_queue "{name}" keeps messages {kept} s; its dead-letter queue '
                f'"{dlq}" keeps them {dlq_kept} s',
                "A failed message keeps its original enqueue time, so one that waited in the "
                "source queue can expire from the dead-letter queue almost at once: the failure "
                "is lost before anyone can look at it.",
                (
                    f"Set the dead-letter queue's message_retention_seconds to 1209600 "
                    f"(14 days). A daily inspection window needs at least {kept + 86400} s "
                    f"(source retention {kept} s plus 86400 s for inspection); this is a "
                    "minimum planning allowance, not a guaranteed response time."
                    if kept + 86400 <= 1209600
                    else "The source retention leaves less than one day of inspection "
                    "headroom within SQS's 1209600 s (14 day) maximum. Do not claim a "
                    "longer DLQ setting alone fixes this. Plan a shorter source retention "
                    "only if its processing needs allow it, or preserve failed messages "
                    "outside the queue, and test the failure-handling process."
                ),
                ["AWS Well-Architected: Reliability Pillar", "REL05-BP04"],
            )
        )
    return findings


# --- Narrow declared-configuration checks ------------------------------------


def _declared_route_path(kind: str, body: dict, parsed: dict) -> str | None:
    if kind == "aws_apigatewayv2_route":
        route = resolve(body.get("route_key"), parsed, module_of(body))
        if isinstance(route, str) and "${" not in route:
            return route.split(" ", 1)[-1]
        return None
    # REST methods refer to API resources rather than carrying their path.
    key = _referenced_key(body.get("resource_id"), body, parsed, "aws_api_gateway_resource")
    resource_id = resolve(body.get("resource_id"), parsed, module_of(body))
    if isinstance(resource_id, str) and re.fullmatch(
        r"\$\{aws_api_gateway_rest_api\.[A-Za-z0-9_-]+\.root_resource_id\}", resource_id
    ):
        return "/"
    parts = []
    seen = set()
    resources = dict(_resources(parsed, "aws_api_gateway_resource"))
    while key and key not in seen and len(seen) < 16:
        seen.add(key)
        resource = resources.get(key, {})
        part = resolve(resource.get("path_part"), parsed, module_of(resource))
        if not isinstance(part, str) or "${" in part:
            return None
        parts.append(part)
        parent = resource.get("parent_id")
        key = _referenced_key(parent, resource, parsed, "aws_api_gateway_resource")
        if not key:
            if isinstance(parent, str) and re.fullmatch(
                r"\$\{aws_api_gateway_rest_api\.[A-Za-z0-9_-]+\.root_resource_id\}", parent
            ):
                return "/" + "/".join(reversed(parts))
            return None
    return None


@concern("api_route_no_authorization")
def rule_api_route_no_authorization(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for kind, field in (
        ("aws_apigatewayv2_route", "authorization_type"),
        ("aws_api_gateway_method", "authorization"),
    ):
        for key, body in _resources(parsed, kind):
            if resolve(body.get(field), parsed, module_of(body)) != "NONE":
                continue
            path = _declared_route_path(kind, body, parsed)
            if path is None or path.rstrip("/").lower() in {
                "/health",
                "/healthz",
                "/status",
                "/ready",
                "/readyz",
                "/live",
                "/livez",
            }:
                continue
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.EXPOSURE,
                    f"API route '{display_name(key)}' declares no API Gateway authorization",
                    f'resource "{kind}" "{display_name(key)}" declares {field} = "NONE"',
                    "API Gateway does not require an authorizer on this route. Backend checks, "
                    "API keys and network controls may still restrict access.",
                    "Confirm this route is meant to be public; otherwise configure appropriate "
                    "authorization and test both authorized and unauthorized requests.",
                    ["AWS Well-Architected: Security Pillar"],
                )
            )
    return findings


@concern("messaging_public_publish")
def rule_messaging_public_publish(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for kind, action in (
        ("aws_sqs_queue_policy", "sqs:sendmessage"),
        ("aws_sns_topic_policy", "sns:publish"),
    ):
        for key, body in _resources(parsed, kind):
            statements = policy_statements(body.get("policy"), parsed, module_of(body)) or []
            if not any(
                statement.get("Effect") == "Allow"
                and _is_public_principal(statement.get("Principal"))
                and not statement.get("Condition")
                and any(str(a).lower() in {action, "*"} for a in _as_list(statement.get("Action")))
                for statement in statements
            ):
                continue
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.EXPOSURE,
                    f"Messaging policy '{display_name(key)}' allows public-principal publishing",
                    f'resource "{kind}" "{display_name(key)}" allows {action} or * '
                    'to Principal "*" without a condition',
                    "The shown statement permits anyone to submit messages for matching requests; "
                    "explicit denies and other effective controls can still restrict access.",
                    "Confirm whether public publishing is intended. Restrict publishers to trusted "
                    "identities or service sources and test the resulting access.",
                    ["AWS Well-Architected: Security Pillar"],
                )
            )
    return findings


@concern("iam_administrator_access_attachment")
def rule_iam_administrator_attachment(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for target in ("user", "group", "role"):
        kind = f"aws_iam_{target}_policy_attachment"
        for key, body in _resources(parsed, kind):
            arn = resolve(body.get("policy_arn"), parsed, module_of(body))
            if not isinstance(arn, str) or not re.fullmatch(
                r"arn:aws(?:-us-gov|-cn)?:iam::aws:policy/AdministratorAccess", arn
            ):
                continue
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.IAM,
                    f"IAM {target} attachment '{display_name(key)}' attaches AdministratorAccess",
                    f'resource "{kind}" "{display_name(key)}" attaches the AWS-managed AdministratorAccess policy',
                    "This policy grants broad administrative permissions. Effective access also "
                    "depends on permissions boundaries, organization policies and explicit denies.",
                    "Confirm the administrative need and replace with scoped permissions where "
                    "possible; test required operations before removing access.",
                    ["AWS Well-Architected: Security Pillar"],
                )
            )
    return findings


@concern("cloudfront_plain_http")
def rule_cloudfront_plain_http(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for key, body in _resources(parsed, "aws_cloudfront_distribution"):
        behaviors = _as_list(body.get("default_cache_behavior")) + _as_list(
            body.get("ordered_cache_behavior")
        )
        if not any(
            isinstance(b, dict)
            and resolve(b.get("viewer_protocol_policy"), parsed, module_of(body)) == "allow-all"
            for b in behaviors
        ):
            continue
        findings.append(
            _finding(
                review_id,
                FindingCategory.ENCRYPTION,
                f"CloudFront distribution '{display_name(key)}' allows plain HTTP in a cache behavior",
                f'resource "aws_cloudfront_distribution" "{display_name(key)}" declares viewer_protocol_policy = "allow-all"',
                "The declared behavior accepts unencrypted viewer requests. Actual traffic may use "
                "HTTPS, but this setting does not enforce it.",
                "Confirm client compatibility, then use redirect-to-https or https-only on the "
                "affected behavior and test viewer requests.",
                ["AWS Well-Architected: Security Pillar"],
            )
        )
    return findings


@concern("database_literal_password")
def rule_database_literal_password(parsed: dict, review_id: str) -> list[Finding]:
    findings = []
    for kind in ("aws_db_instance", "aws_rds_cluster"):
        for key, body in _resources(parsed, kind):
            if (
                resolve(body.get("manage_master_user_password"), parsed, module_of(body))
                is not False
                and "manage_master_user_password" in body
            ):
                continue
            # Inspect syntax, not resolved defaults: references are outside this narrow rule.
            if not any(
                isinstance(body.get(field), str)
                and body[field].strip()
                and not re.search(
                    r"\$\{|%\{|^(?:var|local|data|random_password|module)\.", body[field]
                )
                for field in ("password", "master_password")
            ):
                continue
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.IAM,
                    f"Database '{display_name(key)}' declares a literal password in its configuration",
                    f'resource "{kind}" "{display_name(key)}" contains a nonempty literal password field; value withheld',
                    "A credential stored directly in configuration can be exposed through source "
                    "access or copied files. This check does not establish who can read them.",
                    "Use managed credentials or an approved secret source. If this is a real "
                    "credential, rotate it and review source history and state access.",
                    ["AWS Well-Architected: Security Pillar"],
                )
            )
    return findings


ALL_RULES: list[Callable[[dict, str], list[Finding]]] = [
    rule_api_route_no_authorization,
    rule_messaging_public_publish,
    rule_iam_administrator_attachment,
    rule_cloudfront_plain_http,
    rule_database_literal_password,
    rule_s3_public_access_block,
    rule_s3_encryption,
    rule_s3_versioning,
    rule_s3_bucket_policy_public,
    rule_security_group_open_ingress,
    rule_ebs_encryption,
    rule_rds_encryption,
    rule_rds_publicly_accessible,
    rule_rds_multi_az,
    rule_iam_policy_wildcard_action_resource,
    rule_lambda_reserved_concurrency,
    rule_cloudtrail_present,
    rule_cloudtrail_log_validation,
    rule_dynamodb_pitr,
    rule_iam_role_no_mfa_condition_on_assume,
    rule_compute_role_broad_managed_policy,
    rule_ec2_imdsv2_required,
    rule_lambda_no_vpc_for_sensitive_env,
    rule_api_gateway_no_throttling,
    rule_public_subnet_auto_assign_ip,
    rule_rds_force_ssl_off,
    rule_single_nat_gateway,
    rule_sqs_dlq_retention,
]


# --- Trivy results ----------------------------------------------------------

_SAFE_PATH = re.compile(r"[^A-Za-z0-9_./-]")


def _safe_file(path: object) -> str:
    return _SAFE_PATH.sub("", str(path))[:120]


def _subject_key(result: dict, parsed: dict) -> str:
    """The resource a Trivy result is really about. A public access block
    result is reported against its bucket (trap t10)."""
    key = result["resource_key"]
    if result.get("resource_type") != "aws_s3_bucket_public_access_block":
        return key
    body = parsed.get("resources", {}).get("aws_s3_bucket_public_access_block", {}).get(key)
    if isinstance(body, dict):
        return _referenced_key(body.get("bucket"), body, parsed, "aws_s3_bucket") or key
    return key


def scanner_findings(scanner: dict, parsed: dict, review_id: str) -> list[Finding]:
    """One finding per (concern, resource) from Trivy's trusted results."""
    version = f"{RULE_VERSION}+trivy@{scanner.get('version', 'unknown')}"
    grouped: dict[tuple[str, str], list[dict]] = {}
    for result in scanner.get("results", []):
        check = TRUSTED_CHECKS.get(result.get("check_id", ""))
        if check is None:
            continue
        grouped.setdefault(
            (check.concern, result.get("scope", "resource"), _subject_key(result, parsed)), []
        ).append(result)

    findings = []
    for (_, scope, key), results in grouped.items():
        checks = [TRUSTED_CHECKS[r["check_id"]] for r in results]
        first = results[0]
        name = display_name(key)
        ids = sorted({r["check_id"] for r in results})
        lines = sorted({r["start_line"] for r in results if r.get("start_line")})
        location = _safe_file(first.get("file", ""))
        if lines:
            location += f" line {lines[0]}" if len(lines) == 1 else f" lines {lines[0]}-{lines[-1]}"
        details = "; ".join(dict.fromkeys(c.detail for c in checks))
        title = checks[0].title.format(name=name)
        risk = checks[0].risk
        if checks[0].concern == "rds_backup_retention" and scope != "module":
            body = (
                parsed.get("resources", {})
                .get(first.get("resource_type"), {})
                .get(first.get("resource_key"))
            )
            located = isinstance(body, dict)
            body = body if located else {}
            omitted = located and "backup_retention_period" not in body
            retention = resolve(body.get("backup_retention_period"), parsed, module_of(body))
            if omitted:
                title = f"RDS instance '{name}' leaves automated-backup retention unspecified"
                details = "backup_retention_period is not declared (AWS default: 1 day)"
                risk = (
                    "This code does not set automated-backup retention; the AWS default "
                    "is one day. Confirm the intended recovery window and other recovery "
                    "sources; the live database was not inspected."
                )
            elif type(retention) is int and retention == 0:
                title = f"RDS instance '{name}' declares automated backups disabled"
                details = "backup_retention_period = 0 (automated backups disabled)"
                risk = (
                    "RDS automated backups are disabled in this declaration. Recovery "
                    "would depend on other backups or replay sources, which this check "
                    "does not establish."
                )
            elif type(retention) is int and retention > 0:
                title = f"RDS instance '{name}' declares {retention} day(s) of automated backups"
                details = f"backup_retention_period = {retention}"
                risk = (
                    f"The declared automated-backup window is {retention} day(s). "
                    "Whether it meets recovery needs depends on requirements and other "
                    "recovery sources; their absence is not established here."
                )
            else:
                title = f"RDS instance '{name}' has a backup-retention scanner finding"
                details = "backup_retention_period could not be resolved from submitted code"
                risk = "The scanner reported a backup-retention issue; its actual value needs confirmation."
        evidence = (
            f'resource "{first.get("resource_type")}" "{display_name(first["resource_key"])}" '
            f"at {location}: {details} (Trivy {', '.join(ids)})"
        )
        if scope == "module":
            title = f"Module call '{name}' has a scanner finding for {checks[0].concern}"
            evidence = (
                f"Module call '{name}' at {location}: {details} "
                f"(Trivy {', '.join(ids)}); exact resource attribution unavailable"
            )
        findings.append(
            _finding(
                review_id,
                FindingCategory(checks[0].category),
                title,
                evidence,
                risk,
                checks[0].recommendation,
                [*checks[0].framework, *(f"Trivy {i}" for i in ids)],
                rule_version=version,
                concern_name=checks[0].concern,
            )
        )
    return findings


def _scanner_unavailable(review_id: str) -> Finding:
    return _finding(
        review_id,
        FindingCategory.OBSERVABILITY,
        "The Trivy scanner didn't run for this review; only ArchiBrief's own rules were applied",
        "The scan step reported the scanner as unavailable",
        "Issues that only Trivy detects may be missing from this report.",
        "Re-run the review later for a full scan.",
        [],
        finding_type=FindingType.NOT_OBSERVABLE,
    )


def run_rules(
    parsed: dict,
    review_id: str,
    scanner: dict | None = None,
    *,
    unverified: list[dict] | None = None,
) -> list[Finding]:
    """ArchiBrief's rules, plus Trivy's trusted results when the Scan step ran.

    scanner=None means no scan step was involved (unit tests, local runs);
    every ArchiBrief rule runs. A scanner that reported "unavailable" also
    falls back to every rule, and the report says so.
    """
    module_scan_partial = False
    if scanner and scanner.get("status") == "ok" and parsed.get("module_evaluation") == "calls":
        module_scan_partial = any(
            module_of(body)
            for bodies in parsed.get("resources", {}).values()
            for body in bodies.values()
        )
        # Child scanner addresses use source directories, not bound call
        # instances. They cannot establish input values or deployment.
        retained = []
        for result in scanner.get("results", []):
            key = result.get("resource_key", "")
            if result.get("scope") == "module" or result.get("module_origin") or "/" in key:
                module_scan_partial = True
                if unverified is not None:
                    check = TRUSTED_CHECKS.get(result.get("check_id"))
                    unverified.append(
                        unverified_finding(
                            {
                                "finding": "Scan result could not be attributed to a resource instance",
                                "evidence": f"Check {display_name(result.get('check_id', 'unknown'))} for {display_name(str(key))}",
                                "category": check.category if check else "observability",
                                "concern": check.concern if check else None,
                            },
                            "unattributed_scan",
                            checks=[{"name": "attribution", "status": "failed"}],
                        )
                    )
                continue
            body = parsed.get("resources", {}).get(result.get("resource_type"), {}).get(key)
            if not isinstance(body, dict) or not is_created(body, parsed):
                module_scan_partial = True
                if unverified is not None:
                    check = TRUSTED_CHECKS.get(result.get("check_id"))
                    unverified.append(
                        unverified_finding(
                            {
                                "finding": "Scan result could not be attributed to a resource instance",
                                "evidence": f"Check {display_name(result.get('check_id', 'unknown'))} for {display_name(str(key))}",
                                "category": check.category if check else "observability",
                                "concern": check.concern if check else None,
                            },
                            "unattributed_scan",
                            checks=[{"name": "attribution", "status": "failed"}],
                        )
                    )
                continue
            retained.append(result)
        scanner = {**scanner, "results": retained}
    trivy_ran = bool(scanner) and scanner.get("status") == "ok"
    partial_attribution = trivy_ran and any(
        r.get("scope") == "module" for r in scanner.get("results", [])
    )
    complete_scan = (
        trivy_ran
        and not scanner.get("truncated", False)
        and not partial_attribution
        and not module_scan_partial
    )
    working = {**parsed, _TRIVY_RAN: complete_scan}
    findings: list[Finding] = []
    from backend.shared.configuration_checks import configuration_issues

    for issue in configuration_issues(build_resource_summary(parsed)):
        findings.append(
            _finding(
                review_id,
                FindingCategory(issue.category),
                issue.finding,
                issue.evidence,
                issue.risk,
                issue.recommendation,
                [],
                concern_name=issue.concern,
            )
        )
    for rule in ALL_RULES:
        if complete_scan and _RULE_CONCERNS.get(rule) in TRIVY_OWNED_CONCERNS:
            continue
        # The stakeholder view's catalog is keyed by concern.
        name = _RULE_CONCERNS.get(rule)
        findings.extend(f.model_copy(update={"concern": name}) for f in rule(working, review_id))
    if trivy_ran:
        for finding in scanner_findings(scanner, working, review_id):
            names = set(re.findall(r"'([^']+)'", finding.finding))
            if not any(
                own.concern == finding.concern
                and names.intersection(re.findall(r"'([^']+)'", own.finding))
                for own in findings
            ):
                findings.append(finding)
            elif unverified is not None:
                unverified.append(
                    unverified_finding(
                        finding.model_dump(mode="json"),
                        "duplicate_finding",
                        checks=[{"name": "duplicate", "status": "failed"}],
                    )
                )
            else:
                findings.append(finding)
        if scanner.get("truncated", False):
            dropped = scanner.get("results_dropped")
            title = (
                f"{dropped} scanner {'result' if dropped == 1 else 'results'} not shown"
                if type(dropped) is int and dropped > 0
                else "Some scanner results are not shown"
            )
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.OBSERVABILITY,
                    title,
                    "The scanner output reached its size limit. ArchiBrief's own rules also ran.",
                    "Scanner-only issues may be omitted; this is not a complete scan.",
                    "Review a smaller configuration slice to obtain complete scanner coverage.",
                    [],
                    finding_type=FindingType.NOT_OBSERVABLE,
                )
            )
        if partial_attribution:
            findings.append(
                _finding(
                    review_id,
                    FindingCategory.OBSERVABILITY,
                    "Some Trivy findings have only module-level attribution; ArchiBrief's own rules also ran",
                    "Scanner results identify a module call without an exact resource attribution",
                    "The affected resource cannot be identified reliably from these scanner results.",
                    "Inspect the module's resources before acting on its scanner findings.",
                    [],
                    finding_type=FindingType.NOT_OBSERVABLE,
                )
            )
    elif scanner is not None:
        findings.append(_scanner_unavailable(review_id))
    if module_scan_partial:
        findings.append(
            _finding(
                review_id,
                FindingCategory.OBSERVABILITY,
                "Module scanner evidence could not be bound to evaluated resources; own rules also ran",
                "Source-directory scanner results were excluded rather than attributed to module call instances",
                "Module-specific scanner coverage is incomplete; supported local inputs were evaluated by own rules.",
                "Review module resources and their bound inputs before relying on scanner-only coverage.",
                [],
                finding_type=FindingType.NOT_OBSERVABLE,
            )
        )
    if gaps := parsed.get("not_observable", []):
        # Ingest emits identifier-only module notices and fixed coverage
        # descriptions. No source URL or expression is echoed here.
        findings.append(
            _finding(
                review_id,
                FindingCategory.OBSERVABILITY,
                "Terraform module or input coverage is incomplete",
                "; ".join(str(gap) for gap in gaps),
                "Unobserved inputs or modules may change this architecture's findings.",
                "Supply the missing local configuration or inspect the disclosed gap separately.",
                [],
                finding_type=FindingType.NOT_OBSERVABLE,
            )
        )
    unknown_creation = {
        f'resource "{kind}" "{display_name(key)}"'
        for kind, resources in parsed.get("resources", {}).items()
        for key, body in resources.items()
        if isinstance(body, dict) and copies_of(body, parsed, module_of(body)) == "unknown"
    }
    findings = [
        finding.model_copy(
            update={
                "finding": "If created: " + finding.finding,
                "risk_impact": "Resource creation could not be resolved statically. "
                + finding.risk_impact,
            }
        )
        if any(marker in finding.evidence for marker in unknown_creation)
        else finding
        for finding in findings
    ]
    return findings


def load_parsed(event: dict) -> dict:
    """Parsed Terraform comes inline (tests/local) or, in the deployed
    workflow, as an S3 reference written by Ingest."""
    if "parsed_s3_key" in event:
        body = S3Client(bucket=event["report_bucket"]).get_object(event["parsed_s3_key"])
        return json.loads(body)
    return event["parsed"]


def safe_graph(parsed: dict) -> dict | None:
    """The report's architecture graph, or None if it can't be built: a
    diagram is never worth failing a review over."""
    try:
        return build_graph(parsed)
    except Exception as exc:  # noqa: BLE001 - any failure just drops the diagram
        obs.event("architecture_failed", kind=type(exc).__name__)
        return None


def _exit_fields(result: object) -> dict:
    if not isinstance(result, dict):
        return {}
    findings, unverified = result.get("findings"), result.get("unverified_findings")
    return {
        "findings_out": len(findings) if isinstance(findings, list) else None,
        "unverified": len(unverified) if isinstance(unverified, list) else None,
    }


@obs.step("rule_engine", result_fields=_exit_fields)
def handler(event, context):
    parsed = load_parsed(event)
    review_id = event["review_id"]
    unverified = []
    findings = run_rules(parsed, review_id, scanner=event.get("scanner"), unverified=unverified)
    return {
        "status": "complete",
        "rule_version": RULE_VERSION,
        "unverified_findings": unverified,
        "findings": [f.model_dump(mode="json") for f in findings],
        "resource_summary": build_resource_summary(parsed),
        # Resources and references only; Finalize places the findings.
        "architecture": safe_graph(parsed),
        # P0 review scope, beside the summary and never inside it: the
        # model input is unchanged. The worker finalizes the record.
        "review_scope": parsed.get("review_scope"),
        "summary_members": summary_members(parsed),
    }
