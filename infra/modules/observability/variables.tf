variable "name_prefix" {
  type        = string
  description = "Resource name prefix, e.g. archibrief-dev."
}

variable "log_group_names" {
  type        = list(string)
  description = "Every ArchiBrief log group the saved queries search (Lambda and Step Functions)."
}

variable "review_worker_log_group_name" {
  type        = string
  description = "The review worker's log group: review.finished lines for published, rules-only and failed reviews."
}

variable "mark_review_failed_log_group_name" {
  type        = string
  description = "mark-review-failed's log group: review.finished lines for executions that died (timeout, crash, abort)."
}

variable "saved_queries_enabled" {
  type        = bool
  default     = false
  description = "Create the saved Logs Insights queries (free). Needs logs:PutQueryDefinition, logs:DeleteQueryDefinition and logs:DescribeQueryDefinitions on the deploy role first (infra/environments/dev/deploy-role-policy.example.json)."
}

variable "pipeline_alarms_enabled" {
  type        = bool
  default     = false
  description = "Create the three pipeline metric filters and alarms (ADR-0068). Needs the deploy-role statement in infra/environments/dev/proposed-chat-iam.md (logs:PutMetricFilter, cloudwatch:PutMetricAlarm) first."
}

variable "alarm_topic_arn" {
  type        = string
  default     = null
  description = "SNS topic for pipeline alarms (the budget alerts topic)."
}

variable "tags" {
  type    = map(string)
  default = {}
}
