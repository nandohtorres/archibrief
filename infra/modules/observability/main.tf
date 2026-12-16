# Terraform module: observability (ADR-0068).
#
# Saved CloudWatch Logs Insights queries over the structured step logs
# (schema "archibrief.obs/v1", docs/observability.md), and three optional
# pipeline alarms. The query text lives in queries/*.logsinsights so the
# docs, a person in the console and a future log-reading agent all use the
# same checked-in files. Query definitions are free; the alarms are off
# unless pipeline_alarms_enabled = true.

locals {
  queries = {
    for file in fileset("${path.module}/queries", "*.logsinsights") :
    trimsuffix(file, ".logsinsights") => file("${path.module}/queries/${file}")
  }
}

resource "aws_cloudwatch_query_definition" "saved" {
  for_each        = var.saved_queries_enabled ? local.queries : {}
  name            = "ArchiBrief/${var.name_prefix}/${each.key}"
  log_group_names = sort(var.log_group_names)
  query_string    = each.value
}

# --- Pipeline alarms, off by default (same pattern as chat.tf) -------------

locals {
  pipeline_metrics = var.pipeline_alarms_enabled ? {
    reviews_failed = {
      log_group = var.review_worker_log_group_name
      pattern   = "{ $.event = \"review.finished\" && $.outcome = \"failed\" }"
    }
    reviews_died = {
      log_group = var.mark_review_failed_log_group_name
      pattern   = "{ $.event = \"review.finished\" && $.outcome = \"failed\" }"
    }
    reviews_rules_only = {
      log_group = var.review_worker_log_group_name
      pattern   = "{ $.event = \"review.finished\" && $.outcome = \"rules_only\" }"
    }
  } : {}
  pipeline_alarms = {
    reviews_failed = {
      description = "Two or more reviews failed in an hour. Run the saved query 02-where-reviews-fail."
      period      = 3600
      threshold   = 2
    }
    reviews_died = {
      description = "A review execution died (timeout, crash or abort) in the last hour. Trace it with the saved query 01-trace-one-review."
      period      = 3600
      threshold   = 1
    }
    reviews_rules_only = {
      description = "Three or more reviews published rule findings only in 6 hours: the model path may be unhealthy."
      period      = 21600
      threshold   = 3
    }
  }
}

resource "aws_cloudwatch_log_metric_filter" "pipeline" {
  for_each       = local.pipeline_metrics
  name           = "${var.name_prefix}-pipeline-${each.key}"
  log_group_name = each.value.log_group
  pattern        = each.value.pattern

  metric_transformation {
    name          = each.key
    namespace     = "ArchiBrief/Pipeline"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "pipeline" {
  for_each            = local.pipeline_metrics
  alarm_name          = "${var.name_prefix}-pipeline-${replace(each.key, "_", "-")}"
  alarm_description   = local.pipeline_alarms[each.key].description
  namespace           = "ArchiBrief/Pipeline"
  metric_name         = each.key
  statistic           = "Sum"
  period              = local.pipeline_alarms[each.key].period
  evaluation_periods  = 1
  threshold           = local.pipeline_alarms[each.key].threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_topic_arn == null ? [] : [var.alarm_topic_arn]
  depends_on          = [aws_cloudwatch_log_metric_filter.pipeline]
  tags                = var.tags
}
