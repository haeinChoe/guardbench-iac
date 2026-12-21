locals {
  backend_environment_map = jsondecode(file("${path.module}/../../deploy/backend/environment.json"))

  backend_environment_values = {
    container_port           = tostring(var.api_container_port)
    aws_region               = var.aws_region
    classifier_endpoint_name = aws_sagemaker_endpoint.performance_classifier.name
    datasource_url           = "jdbc:postgresql://${data.terraform_remote_state.performance_base.outputs.performance_rds_endpoint}:${data.terraform_remote_state.performance_base.outputs.db_port}/guardbench_perf?sslmode=require"
    queue_url_resolve        = data.terraform_remote_state.performance_base.outputs.performance_sqs_queue_urls["gb-run-resolve"]
    queue_url_work_items     = data.terraform_remote_state.performance_base.outputs.performance_sqs_queue_urls["gb-workitems"]
    queue_url_run_finalize   = data.terraform_remote_state.performance_base.outputs.performance_sqs_queue_urls["gb-run-finalize"]
    work_items_concurrency   = tostring(var.performance_worker_work_items_concurrency)
    database_secret_arn      = data.terraform_remote_state.performance_base.outputs.performance_rds_master_secret_arn
  }

  backend_roles = ["api", "worker"]

  # Index backend_environment_values directly so plan fails if the map references an unknown key.
  backend_environment = {
    for role in local.backend_roles : role => [
      for entry in local.backend_environment_map.environment : {
        name = entry.name
        value = (
          contains(keys(entry), "value") ? entry.value :
          contains(keys(entry), "from") ? local.backend_environment_values[entry.from] :
          entry.byRole[role]
        )
      }
      if contains(keys(entry), "roles") ? contains(entry.roles, role) : true
    ]
  }

  backend_secrets = {
    for role in local.backend_roles : role => [
      for entry in local.backend_environment_map.secrets : {
        name      = entry.name
        valueFrom = "${local.backend_environment_values[entry.from]}:${entry.jsonKey}::"
      }
      if contains(keys(entry), "roles") ? contains(entry.roles, role) : true
    ]
  }

  performance_spring_application_json = {
    name = "SPRING_APPLICATION_JSON"
    value = jsonencode({
      "guardbench.http-endpoint.allow-private-addresses"   = false
      "guardbench.http-endpoint.allowed-private-hostnames" = [data.terraform_remote_state.performance_base.outputs.performance_api_alb_dns_name]
    })
  }

  backend_container_base = {
    name      = "app"
    image     = "${coalesce(var.app_image_repository_url, data.terraform_remote_state.shared.outputs.ecr_repository_url)}:${var.app_image_tag}"
    essential = true

    portMappings = [{
      containerPort = var.api_container_port
      protocol      = "tcp"
    }]
  }

  performance_api_container = merge(local.backend_container_base, {
    environment = concat(local.backend_environment["api"], [local.performance_spring_application_json])
    secrets     = local.backend_secrets["api"]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.performance_app.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "performance-app"
      }
    }
  })

  performance_worker_container = merge(local.backend_container_base, {
    # Worker tasks poll SQS and do not attach to a target group.
    portMappings = []
    environment  = concat(local.backend_environment["worker"], [local.performance_spring_application_json])
    secrets      = local.backend_secrets["worker"]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.performance_app.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "performance-worker"
      }
    }
  })
}

resource "aws_cloudwatch_log_group" "performance_app" {
  name              = "/ecs/${var.project}-${var.environment}/performance-app"
  retention_in_days = 14

  tags = {
    Name    = "/ecs/${var.project}-${var.environment}/performance-app"
    Purpose = "performance-testing"
  }
}

resource "aws_iam_role" "performance_ecs_task_execution" {
  name                 = "${var.project}-${var.environment}-performance-ecs-exec-role"
  permissions_boundary = data.terraform_remote_state.performance_base.outputs.experiment_permissions_boundary_arn

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })

  tags = {
    Name    = "${var.project}-${var.environment}-performance-ecs-exec-role"
    Purpose = "performance-testing"
  }
}

resource "aws_iam_role_policy_attachment" "performance_ecs_task_execution" {
  role       = aws_iam_role.performance_ecs_task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "performance_ecs_exec_secrets" {
  name = "${var.project}-${var.environment}-performance-ecs-exec-secrets"
  role = aws_iam_role.performance_ecs_task_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = [data.terraform_remote_state.performance_base.outputs.performance_rds_master_secret_arn]
    }]
  })
}

resource "aws_iam_role" "performance_app_task" {
  name                 = "${var.project}-${var.environment}-performance-app-task-role"
  permissions_boundary = data.terraform_remote_state.performance_base.outputs.experiment_permissions_boundary_arn

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })

  tags = {
    Name    = "${var.project}-${var.environment}-performance-app-task-role"
    Purpose = "performance-testing"
  }
}

data "aws_iam_policy_document" "performance_app_task" {
  statement {
    sid       = "InvokeClassifierEndpointOnly"
    effect    = "Allow"
    actions   = ["sagemaker:InvokeEndpoint"]
    resources = [aws_sagemaker_endpoint.performance_classifier.arn]
  }

  statement {
    effect = "Allow"
    actions = [
      "sqs:SendMessage",
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
    ]
    resources = values(data.terraform_remote_state.performance_base.outputs.performance_sqs_queue_arns)
  }

  statement {
    effect = "Allow"
    actions = [
      "ssmmessages:CreateControlChannel",
      "ssmmessages:CreateDataChannel",
      "ssmmessages:OpenControlChannel",
      "ssmmessages:OpenDataChannel",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "performance_app_task" {
  name   = "${var.project}-${var.environment}-performance-app-task-policy"
  role   = aws_iam_role.performance_app_task.id
  policy = data.aws_iam_policy_document.performance_app_task.json
}

resource "aws_ecs_task_definition" "performance_app" {
  family                   = "${var.project}-${var.environment}-performance-app"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = var.performance_api_cpu
  memory                   = var.performance_api_memory

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }

  execution_role_arn = aws_iam_role.performance_ecs_task_execution.arn
  task_role_arn      = aws_iam_role.performance_app_task.arn

  container_definitions = jsonencode([local.performance_api_container])

  tags = {
    Name    = "${var.project}-${var.environment}-performance-app"
    Purpose = "performance-testing"
    Role    = "api"
  }
}

resource "aws_ecs_task_definition" "performance_worker" {
  family                   = "${var.project}-${var.environment}-performance-worker"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = var.performance_worker_cpu
  memory                   = var.performance_worker_memory

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }

  execution_role_arn = aws_iam_role.performance_ecs_task_execution.arn
  task_role_arn      = aws_iam_role.performance_app_task.arn

  container_definitions = jsonencode([local.performance_worker_container])

  tags = {
    Name    = "${var.project}-${var.environment}-performance-worker"
    Purpose = "performance-testing"
    Role    = "worker"
  }
}

resource "aws_ecs_service" "performance_app" {
  name                              = "${var.project}-${var.environment}-performance-app"
  cluster                           = data.terraform_remote_state.shared.outputs.ecs_cluster_id
  task_definition                   = aws_ecs_task_definition.performance_app.arn
  desired_count                     = var.performance_api_desired_count
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 120
  enable_execute_command            = true
  wait_for_steady_state             = true

  network_configuration {
    subnets          = data.terraform_remote_state.shared.outputs.private_subnet_ids
    security_groups  = [aws_security_group.performance_api.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = data.terraform_remote_state.performance_base.outputs.performance_api_target_group_arn
    container_name   = "app"
    container_port   = var.api_container_port
  }

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  depends_on = [
    aws_iam_role_policy_attachment.performance_ecs_task_execution,
    aws_iam_role_policy.performance_ecs_exec_secrets,
    aws_iam_role_policy.performance_app_task,
  ]
}

resource "aws_ecs_service" "performance_worker" {
  name                   = "${var.project}-${var.environment}-performance-worker"
  cluster                = data.terraform_remote_state.shared.outputs.ecs_cluster_id
  task_definition        = aws_ecs_task_definition.performance_worker.arn
  desired_count          = var.performance_worker_desired_count
  launch_type            = "FARGATE"
  enable_execute_command = true
  wait_for_steady_state  = true

  network_configuration {
    subnets          = data.terraform_remote_state.shared.outputs.private_subnet_ids
    security_groups  = [aws_security_group.performance_worker.id]
    assign_public_ip = false
  }

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  depends_on = [
    aws_iam_role_policy_attachment.performance_ecs_task_execution,
    aws_iam_role_policy.performance_ecs_exec_secrets,
    aws_iam_role_policy.performance_app_task,
  ]
}
