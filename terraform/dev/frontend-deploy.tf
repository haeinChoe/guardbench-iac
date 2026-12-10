# ============================================
# Frontend 배포 - 빌드 보관 버킷, 배포 대상 값
# ============================================

# sha별 빌드를 frontend/<sha>/ 아래에 보관한다. 배포 role만 접근한다.
resource "aws_s3_bucket" "frontend_artifacts" {
  bucket = "${var.project}-${var.environment}-frontend-artifacts"

  tags = {
    Name = "${var.project}-${var.environment}-frontend-artifacts"
  }
}

resource "aws_s3_bucket_public_access_block" "frontend_artifacts" {
  bucket = aws_s3_bucket.frontend_artifacts.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "frontend_artifacts" {
  bucket = aws_s3_bucket.frontend_artifacts.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "frontend_artifacts" {
  bucket = aws_s3_bucket.frontend_artifacts.id

  rule {
    id     = "expire-frontend-builds"
    status = "Enabled"

    filter {
      prefix = "frontend/"
    }

    expiration {
      days = var.frontend_artifact_retention_days
    }
  }
}

data "aws_iam_policy_document" "frontend_artifacts" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.frontend_artifacts.arn,
      "${aws_s3_bucket.frontend_artifacts.arn}/*",
    ]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "frontend_artifacts" {
  bucket = aws_s3_bucket.frontend_artifacts.id
  policy = data.aws_iam_policy_document.frontend_artifacts.json

  depends_on = [aws_s3_bucket_public_access_block.frontend_artifacts]
}

# 배포 workflow는 이 경로에서 배포 대상 값을 읽는다.
locals {
  frontend_parameter_prefix = "/${var.project}/${var.environment}/frontend"
}

resource "aws_ssm_parameter" "frontend_deploy_target" {
  for_each = {
    "serving-bucket"  = aws_s3_bucket.frontend.id
    "artifact-bucket" = aws_s3_bucket.frontend_artifacts.id
    "distribution-id" = aws_cloudfront_distribution.frontend.id
    "url"             = "https://${aws_cloudfront_distribution.frontend.domain_name}"
  }

  name  = "${local.frontend_parameter_prefix}/${each.key}"
  type  = "String"
  value = each.value
}
