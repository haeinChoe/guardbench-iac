locals {
  backend_image_repository_parts = split("/", var.backend_image_github_repository)
  # The repository issues immutable subjects: owner and repository names carry
  # their numeric IDs.
  backend_image_oidc_subject = "repo:${local.backend_image_repository_parts[0]}@${var.backend_image_github_owner_id}/${local.backend_image_repository_parts[1]}@${var.backend_image_github_repository_id}:environment:dev"
}

data "aws_iam_policy_document" "backend_image_assume_role" {
  statement {
    sid     = "GitHubActionsBackendImage"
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
    # condition below restricts which branches of the workflow may build.
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.backend_image_oidc_subject]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:repository_id"
      values   = [var.backend_image_github_repository_id]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:job_workflow_ref"
      values = [
        for ref in var.backend_image_allowed_refs :
        "${var.backend_image_github_repository}/${var.backend_image_workflow_path}@${ref}"
      ]
    }
  }
}

resource "aws_iam_role" "backend_image" {
  name               = "${var.project}-${var.environment}-backend-image"
  description        = "Build and push GuardBench backend images from the guardbench-iac workflow via GitHub OIDC"
  assume_role_policy = data.aws_iam_policy_document.backend_image_assume_role.json

  max_session_duration = 3600

  tags = {
    Name = "${var.project}-${var.environment}-backend-image"
  }
}

# The image role only reads and writes the backend app repository. It has no
# ECS, SSM, or IAM permissions and no access to the demo_ai repository.
data "aws_iam_policy_document" "backend_image" {
  # GetAuthorizationToken does not support resource-level permissions.
  statement {
    sid       = "EcrAuthorization"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid = "ReadWriteBackendImage"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = [aws_ecr_repository.app.arn]
  }
}

resource "aws_iam_role_policy" "backend_image" {
  name   = "${var.project}-${var.environment}-backend-image"
  role   = aws_iam_role.backend_image.name
  policy = data.aws_iam_policy_document.backend_image.json
}
