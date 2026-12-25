locals {
  backend_task_definition_family_arn        = "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:task-definition/${aws_ecs_task_definition.app.family}:*"
  backend_worker_task_definition_family_arn = "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:task-definition/${aws_ecs_task_definition.worker.family}:*"
  backend_ecs_service_arn                   = "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:service/${data.terraform_remote_state.shared.outputs.ecs_cluster_name}/${aws_ecs_service.app.name}"
  backend_worker_ecs_service_arn            = "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:service/${data.terraform_remote_state.shared.outputs.ecs_cluster_name}/${aws_ecs_service.worker.name}"
  backend_ecs_task_arn_pattern              = "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:task/${data.terraform_remote_state.shared.outputs.ecs_cluster_name}/*"

  backend_deploy_repository_parts = split("/", var.backend_deploy_github_repository)
  # The repository issues immutable subjects: owner and repository names carry
  # their numeric IDs.
  backend_deploy_oidc_subject = "repo:${local.backend_deploy_repository_parts[0]}@${var.backend_deploy_github_owner_id}/${local.backend_deploy_repository_parts[1]}@${var.backend_deploy_github_repository_id}:environment:dev"
}

data "aws_iam_policy_document" "backend_deploy_assume_role" {
  statement {
    sid     = "GitHubActionsBackendDeploy"
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [data.terraform_remote_state.github_oidc.outputs.github_oidc_provider_arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    # Environment subjects do not contain a branch. The job_workflow_ref
    # condition below restricts which branches of the workflow may deploy.
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.backend_deploy_oidc_subject]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:repository_id"
      values   = [var.backend_deploy_github_repository_id]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:job_workflow_ref"
      values = [
        for ref in var.backend_deploy_allowed_refs :
        "${var.backend_deploy_github_repository}/${var.backend_deploy_workflow_path}@${ref}"
      ]
    }
  }
}

resource "aws_iam_role" "backend_deploy" {
  name               = "${var.project}-${var.environment}-backend-deploy"
  description        = "Deploy GuardBench dev backend from the guardbench-iac workflow via GitHub OIDC"
  assume_role_policy = data.aws_iam_policy_document.backend_deploy_assume_role.json

  max_session_duration = 3600

  tags = {
    Name = "${var.project}-${var.environment}-backend-deploy"
  }
}

# The deploy role cannot push images. The image role in terraform/shared owns
# that permission.
data "aws_iam_policy_document" "backend_deploy" {
  statement {
    sid = "ReadBackendDeployParameters"
    actions = [
      "ssm:GetParameter",
      "ssm:GetParameters",
      "ssm:GetParametersByPath",
    ]
    resources = ["arn:${data.aws_partition.current.partition}:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter${local.backend_parameter_prefix}/*"]
  }

  statement {
    sid       = "CheckBackendImage"
    actions   = ["ecr:DescribeImages"]
    resources = [data.terraform_remote_state.shared.outputs.ecr_repository_arn]
  }

  # DescribeTaskDefinition does not support resource-level permissions.
  statement {
    sid       = "DescribeTaskDefinition"
    actions   = ["ecs:DescribeTaskDefinition"]
    resources = ["*"]
  }

  statement {
    sid     = "RegisterBackendTaskDefinitions"
    actions = ["ecs:RegisterTaskDefinition"]
    resources = [
      local.backend_task_definition_family_arn,
      local.backend_worker_task_definition_family_arn,
    ]
  }

  statement {
    sid     = "DescribeBackendServices"
    actions = ["ecs:DescribeServices"]
    resources = [
      local.backend_ecs_service_arn,
      local.backend_worker_ecs_service_arn,
    ]
  }

  statement {
    sid       = "UpdateAppService"
    actions   = ["ecs:UpdateService"]
    resources = [local.backend_ecs_service_arn]

    condition {
      test     = "ArnLike"
      variable = "ecs:task-definition"
      values   = [local.backend_task_definition_family_arn]
    }
  }

  statement {
    sid       = "UpdateWorkerService"
    actions   = ["ecs:UpdateService"]
    resources = [local.backend_worker_ecs_service_arn]

    condition {
      test     = "ArnLike"
      variable = "ecs:task-definition"
      values   = [local.backend_worker_task_definition_family_arn]
    }
  }

  # The deploy sets the Worker's auto scaling minimum. MaxCapacity is never sent.
  statement {
    sid       = "SetWorkerMinimumCount"
    actions   = ["application-autoscaling:RegisterScalableTarget"]
    resources = [aws_appautoscaling_target.dev_worker.arn]

    condition {
      test     = "StringEquals"
      variable = "application-autoscaling:service-namespace"
      values   = ["ecs"]
    }

    condition {
      test     = "StringEquals"
      variable = "application-autoscaling:scalable-dimension"
      values   = ["ecs:service:DesiredCount"]
    }
  }

  # To find why a deployment failed. Limited to this cluster by condition.
  # ListTasks is not documented with a cluster resource type, so it uses "*".
  statement {
    sid       = "ListClusterTasks"
    actions   = ["ecs:ListTasks"]
    resources = ["*"]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [data.terraform_remote_state.shared.outputs.ecs_cluster_arn]
    }
  }

  statement {
    sid       = "DescribeClusterTasks"
    actions   = ["ecs:DescribeTasks"]
    resources = [local.backend_ecs_task_arn_pattern]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [data.terraform_remote_state.shared.outputs.ecs_cluster_arn]
    }
  }

  statement {
    sid       = "PassEcsTaskRoles"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.ecs_task_execution.arn, aws_iam_role.api_task.arn, aws_iam_role.worker_task.arn]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "backend_deploy" {
  name   = "${var.project}-${var.environment}-backend-deploy"
  role   = aws_iam_role.backend_deploy.name
  policy = data.aws_iam_policy_document.backend_deploy.json
}
