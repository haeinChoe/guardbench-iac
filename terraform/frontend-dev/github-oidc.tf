locals {
  frontend_deploy_repository_parts = split("/", var.frontend_deploy_github_repository)
  # The repository issues immutable subjects: owner and repository names carry
  # their numeric IDs.
  frontend_deploy_oidc_subject = "repo:${local.frontend_deploy_repository_parts[0]}@${var.frontend_deploy_github_owner_id}/${local.frontend_deploy_repository_parts[1]}@${var.frontend_deploy_github_repository_id}:environment:dev"
}

data "aws_iam_policy_document" "frontend_deploy_assume_role" {
  statement {
    sid     = "GitHubActionsFrontendDeploy"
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
      values   = [local.frontend_deploy_oidc_subject]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:repository_id"
      values   = [var.frontend_deploy_github_repository_id]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:job_workflow_ref"
      values = [
        for ref in var.frontend_deploy_allowed_refs :
        "${var.frontend_deploy_github_repository}/${var.frontend_deploy_workflow_path}@${ref}"
      ]
    }
  }
}

resource "aws_iam_role" "frontend_deploy" {
  name               = "${var.project}-${var.environment}-frontend-deploy"
  description        = "Deploy GuardBench frontend from the guardbench-iac workflow via GitHub OIDC"
  assume_role_policy = data.aws_iam_policy_document.frontend_deploy_assume_role.json

  max_session_duration = 3600

  tags = {
    Name = "${var.project}-${var.environment}-frontend-deploy"
  }
}

data "aws_iam_policy_document" "frontend_deploy" {
  statement {
    sid     = "ListFrontendBuckets"
    actions = ["s3:ListBucket"]
    resources = [
      aws_s3_bucket.frontend.arn,
      aws_s3_bucket.frontend_artifacts.arn,
    ]
  }

  statement {
    sid = "ReadWriteFrontendObjects"
    actions = [
      "s3:DeleteObject",
      "s3:GetObject",
      "s3:PutObject",
    ]
    resources = [
      "${aws_s3_bucket.frontend.arn}/*",
      "${aws_s3_bucket.frontend_artifacts.arn}/*",
    ]
  }

  statement {
    sid = "InvalidateFrontendDistribution"
    actions = [
      "cloudfront:CreateInvalidation",
      "cloudfront:GetInvalidation",
    ]
    resources = [aws_cloudfront_distribution.frontend.arn]
  }

  statement {
    sid = "ReadFrontendDeployParameters"
    actions = [
      "ssm:GetParameter",
      "ssm:GetParameters",
    ]
    resources = ["arn:${data.aws_partition.current.partition}:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter${local.frontend_parameter_prefix}/*"]
  }
}

resource "aws_iam_role_policy" "frontend_deploy" {
  name   = "${var.project}-${var.environment}-frontend-deploy"
  role   = aws_iam_role.frontend_deploy.name
  policy = data.aws_iam_policy_document.frontend_deploy.json
}
