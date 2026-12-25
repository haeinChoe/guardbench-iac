# The backend deploy workflow reads these SSM parameters to assemble task definitions and deploy.
locals {
  backend_parameter_prefix = "/${var.project}/${var.environment}/backend"
}

resource "aws_ssm_parameter" "backend_deploy_environment" {
  for_each = {
    "container_port"           = tostring(var.api_container_port)
    "aws_region"               = var.aws_region
    "classifier_endpoint_name" = local.sagemaker_classifier_endpoint_name
    "datasource_url"           = "jdbc:postgresql://${aws_db_instance.app.address}:${var.db_port}/guardbench?sslmode=require"
    "queue_url_resolve"        = aws_sqs_queue.source["gb-run-resolve"].url
    "queue_url_work_items"     = aws_sqs_queue.source["gb-workitems"].url
    "queue_url_run_finalize"   = aws_sqs_queue.source["gb-run-finalize"].url
    "database_secret_arn"      = aws_db_instance.app.master_user_secret[0].secret_arn
  }

  name  = "${local.backend_parameter_prefix}/environment/${each.key}"
  type  = "String"
  value = each.value
}

resource "aws_ssm_parameter" "backend_deploy_target" {
  for_each = {
    "cluster-name"         = data.terraform_remote_state.shared.outputs.ecs_cluster_name
    "api-service-name"     = aws_ecs_service.app.name
    "worker-service-name"  = aws_ecs_service.worker.name
    "api-task-family"      = aws_ecs_task_definition.app.family
    "worker-task-family"   = aws_ecs_task_definition.worker.family
    "execution-role-arn"   = aws_iam_role.ecs_task_execution.arn
    "api-task-role-arn"    = aws_iam_role.api_task.arn
    "worker-task-role-arn" = aws_iam_role.worker_task.arn
    "log-group-name"       = aws_cloudwatch_log_group.app.name
    "ecr-repository-url"   = data.terraform_remote_state.shared.outputs.ecr_repository_url
    "worker-min-capacity"  = tostring(var.dev_worker_min_capacity)
  }

  name  = "${local.backend_parameter_prefix}/target/${each.key}"
  type  = "String"
  value = each.value
}
