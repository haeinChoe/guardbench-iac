data "aws_iam_policy_document" "backend_github_actions_assume_role" {
  statement {
    sid     = "GitHubActionsDevEnvironment"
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

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      # Environment subjects do not contain a branch. Restrict the GitHub
      # dev environment's deployment branches/tags in repository settings.
      values = [
        "repo:GuardBench@316853045/guardbench-backend@1333885107:environment:dev",
      ]
    }
  }
}

# Inline permission policy lives in terraform/dev so dev ECS services and roles
# stay inside the dev root.
resource "aws_iam_role" "backend_github_actions_deploy" {
  name               = "${var.project}-${var.environment}-backend-github-deploy"
  description        = "Deploy GuardBench dev backend from GitHub Actions via OIDC"
  assume_role_policy = data.aws_iam_policy_document.backend_github_actions_assume_role.json

  max_session_duration = 3600

  tags = {
    Name = "${var.project}-${var.environment}-backend-github-deploy"
  }
}
