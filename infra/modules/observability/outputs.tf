output "saved_query_names" {
  value = [for query in aws_cloudwatch_query_definition.saved : query.name]
}

output "pipeline_alarm_names" {
  value = [for alarm in aws_cloudwatch_metric_alarm.pipeline : alarm.alarm_name]
}
