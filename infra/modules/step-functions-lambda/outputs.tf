output "state_machine_arn" {
  value = aws_sfn_state_machine.review.arn
}

output "lambda_function_arns" {
  value = { for k, fn in aws_lambda_function.this : k => fn.arn }
}

output "state_machine_name" {
  value = aws_sfn_state_machine.review.name
}

# Every log group this module owns, for saved Logs Insights queries and
# pipeline alarms (ADR-0068).
output "log_group_names" {
  value = concat(
    [for group in aws_cloudwatch_log_group.lambda : group.name],
    [aws_cloudwatch_log_group.review_worker.name, aws_cloudwatch_log_group.state_machine.name],
  )
}

output "review_worker_log_group_name" {
  value = aws_cloudwatch_log_group.review_worker.name
}

output "mark_review_failed_log_group_name" {
  value = aws_cloudwatch_log_group.lambda["mark_review_failed"].name
}
