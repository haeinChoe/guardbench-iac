# api_origin_domain 유무에 따른 CloudFront origin과 /api/* behavior를 확인한다.
# AWS provider와 github-oidc remote state를 mock으로 대체하므로 AWS에 접근하지 않는다.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

override_data {
  target = data.terraform_remote_state.github_oidc
  values = {
    outputs = {
      github_oidc_provider_arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    }
  }
}

run "without_api_origin" {
  command = plan

  variables {
    api_origin_domain = null
  }

  assert {
    condition     = [for o in aws_cloudfront_distribution.frontend.origin : o.origin_id] == ["s3-frontend"]
    error_message = "only the S3 origin must exist"
  }

  assert {
    condition     = length(aws_cloudfront_distribution.frontend.ordered_cache_behavior) == 0
    error_message = "no ordered cache behavior must exist"
  }
}

run "with_api_origin" {
  command = plan

  variables {
    api_origin_domain = "api.example.com"
  }

  assert {
    condition     = toset([for o in aws_cloudfront_distribution.frontend.origin : o.origin_id]) == toset(["s3-frontend", "api-backend"])
    error_message = "S3 and API origins must exist"
  }

  assert {
    condition     = one([for o in aws_cloudfront_distribution.frontend.origin : o.domain_name if o.origin_id == "api-backend"]) == "api.example.com"
    error_message = "API origin must use api_origin_domain"
  }

  assert {
    condition     = length(aws_cloudfront_distribution.frontend.ordered_cache_behavior) == 1
    error_message = "exactly one ordered cache behavior must exist"
  }

  assert {
    condition     = aws_cloudfront_distribution.frontend.ordered_cache_behavior[0].path_pattern == "/api/*" && aws_cloudfront_distribution.frontend.ordered_cache_behavior[0].target_origin_id == "api-backend"
    error_message = "/api/* must go to the API origin"
  }
}

run "rejects_url_as_api_origin" {
  command = plan

  variables {
    api_origin_domain = "http://api.example.com"
  }

  expect_failures = [var.api_origin_domain]
}
