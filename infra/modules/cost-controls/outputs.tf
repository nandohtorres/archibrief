output "budget_alerts_topic_arn" {
  value = aws_sns_topic.budget_alerts.arn
}

output "spend_stop_log_group_name" {
  value = aws_cloudwatch_log_group.spend_stop.name
}
