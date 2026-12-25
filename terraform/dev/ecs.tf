locals {
  # The :bootstrap image tag does not exist in ECR; desired_count is 0 so ECS never pulls or runs it.
  backend_bootstrap_image = "${data.terraform_remote_state.shared.outputs.ecr_repository_url}:bootstrap"

  backend_api_bootstrap_container = {
    name      = "app"
    image     = local.backend_bootstrap_image
    essential = true

    portMappings = [{
      containerPort = var.api_container_port
      protocol      = "tcp"
    }]
  }

  backend_worker_bootstrap_container = {
    name      = "app"
    image     = local.backend_bootstrap_image
    essential = true
  }
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/ecs/${var.project}-${var.environment}/app"
  retention_in_days = 14
}

resource "aws_iam_role" "ecs_task_execution" {
  name = "${var.project}-${var.environment}-ecs-exec-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ecs_task_execution" {
  role       = aws_iam_role.ecs_task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "ecs_exec_secrets" {
  name = "${var.project}-${var.environment}-ecs-exec-secrets"
  role = aws_iam_role.ecs_task_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = [aws_db_instance.app.master_user_secret[0].secret_arn]
    }]
  })
}

# API and Worker run the same image but call different AWS APIs, so each service gets its own task role.
# Both publish the transactional outbox, which sends any pending row, so both may send to every source queue.
# Only the Worker polls the queues and calls the classifier endpoint.
locals {
  backend_task_assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })

  source_queue_arns = [for queue in values(aws_sqs_queue.source) : queue.arn]

  backend_task_shared_statements = [
    {
      Sid      = "SendToSourceQueues"
      Effect   = "Allow"
      Action   = ["sqs:SendMessage"]
      Resource = local.source_queue_arns
    },
    {
      Sid    = "EcsExec"
      Effect = "Allow"
      Action = [
        "ssmmessages:CreateControlChannel",
        "ssmmessages:CreateDataChannel",
        "ssmmessages:OpenControlChannel",
        "ssmmessages:OpenDataChannel",
      ]
      Resource = "*"
    },
  ]
}

resource "aws_iam_role" "api_task" {
  name               = "${var.project}-${var.environment}-api-task-role"
  assume_role_policy = local.backend_task_assume_role_policy
}

resource "aws_iam_role_policy" "api_task" {
  name = "${var.project}-${var.environment}-api-task-policy"
  role = aws_iam_role.api_task.id

  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = local.backend_task_shared_statements
  })
}

resource "aws_iam_role" "worker_task" {
  name               = "${var.project}-${var.environment}-worker-task-role"
  assume_role_policy = local.backend_task_assume_role_policy
}

resource "aws_iam_role_policy" "worker_task" {
  name = "${var.project}-${var.environment}-worker-task-policy"
  role = aws_iam_role.worker_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.backend_task_shared_statements, [
      {
        Sid      = "ReceiveFromSourceQueues"
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage"]
        Resource = local.source_queue_arns
      },
      {
        Sid      = "InvokeClassifierEndpointOnly"
        Effect   = "Allow"
        Action   = ["sagemaker:InvokeEndpoint"]
        Resource = local.sagemaker_classifier_endpoint_arn
      },
    ])
  })
}

resource "aws_ecs_task_definition" "app" {
  family                   = "${var.project}-${var.environment}-app"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "256"
  memory                   = "512"

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }

  execution_role_arn = aws_iam_role.ecs_task_execution.arn
  task_role_arn      = aws_iam_role.api_task.arn

  container_definitions = jsonencode([local.backend_api_bootstrap_container])
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${var.project}-${var.environment}-worker"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "256"
  memory                   = "512"

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }

  execution_role_arn = aws_iam_role.ecs_task_execution.arn
  task_role_arn      = aws_iam_role.worker_task.arn

  container_definitions = jsonencode([local.backend_worker_bootstrap_container])

  tags = {
    Name = "${var.project}-${var.environment}-worker"
    Role = "worker"
  }
}

resource "aws_ecs_service" "app" {
  name                              = "${var.project}-${var.environment}-app"
  cluster                           = data.terraform_remote_state.shared.outputs.ecs_cluster_id
  task_definition                   = aws_ecs_task_definition.app.arn
  desired_count                     = 0
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 120
  enable_execute_command            = true

  # The deploy workflow owns the task-definition revision and task count after creation.
  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }

  network_configuration {
    subnets          = data.terraform_remote_state.shared.outputs.private_subnet_ids
    security_groups  = [aws_security_group.api.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "app"
    container_port   = var.api_container_port
  }

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  depends_on = [aws_lb_listener.http]
}

resource "aws_ecs_service" "worker" {
  name                   = "${var.project}-${var.environment}-worker"
  cluster                = data.terraform_remote_state.shared.outputs.ecs_cluster_id
  task_definition        = aws_ecs_task_definition.worker.arn
  desired_count          = 0
  launch_type            = "FARGATE"
  enable_execute_command = true

  # The deploy workflow owns the task-definition revision and task count after creation;
  # Application Auto Scaling adjusts the Worker count between its min and max bounds.
  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }

  network_configuration {
    subnets          = data.terraform_remote_state.shared.outputs.private_subnet_ids
    security_groups  = [aws_security_group.worker.id]
    assign_public_ip = false
  }

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
}
