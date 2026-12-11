# Frontend 배포 실행 안내

> Status: DRAFT
> Owner: Infrastructure
> Origin: GitHub Issue #25
> 근거: [ADR 0002](decisions/0002-component-deploy-model.md), [ADR 0003](decisions/0003-frontend-infra-root.md)

[`Deploy Frontend`](../.github/workflows/deploy-frontend.yml) workflow가 Frontend commit 하나를 dev에 배포합니다.

## 실행 전 준비

1. 다음 순서로 두 Terraform root를 apply합니다. Backend root는 필요하지 않습니다. 절차는 [Terraform runbook](../terraform/README.md)을 따릅니다.
   1. `terraform/github-oidc`: GitHub Actions OIDC provider를 만듭니다. 계정에 이미 있으면 `github_oidc_provider_arn` 변수로 ARN을 지정합니다.
   2. `terraform/frontend-dev`: 배포 role, 두 버킷, CloudFront, SSM Parameter를 만듭니다.
2. 이 저장소에 GitHub environment `dev`를 만들어 deployment branch를 `dev`로 제한하고, 다음 변수를 설정합니다.

| 종류 | 이름 | 값 |
| --- | --- | --- |
| variable | `AWS_REGION` | 자원을 만든 region |
| variable | `FRONTEND_DEPLOY_ROLE_ARN` | `terraform/frontend-dev`가 만든 `guardbench-dev-frontend-deploy` role의 ARN (output `frontend_deploy_role_arn`) |

버킷 이름, distribution ID, 사이트 주소는 설정하지 않습니다. workflow가 SSM Parameter에서 읽습니다.

| Parameter | 값 |
| --- | --- |
| `/guardbench/dev/frontend/serving-bucket` | 제공 버킷 이름 |
| `/guardbench/dev/frontend/artifact-bucket` | 보관 버킷 이름 |
| `/guardbench/dev/frontend/distribution-id` | CloudFront distribution ID |
| `/guardbench/dev/frontend/url` | 사이트 주소 |

## Backend 연결

`terraform/frontend-dev`의 `api_origin_domain` 변수가 CloudFront의 `/api/*` 연결을 정합니다.

| `api_origin_domain` | CloudFront |
| --- | --- |
| 없음 (기본값) | S3 origin만 있습니다. `/api/*` behavior가 없으므로 `api` 모드를 고르면 API 오류가 표시됩니다 |
| Backend 도메인 | `/api/*` 요청을 그 도메인으로 HTTP(80) 전달합니다. 캐시하지 않습니다 |

Backend를 연결할 때는 다음 순서로 합니다.

1. `terraform/frontend-dev/terraform.tfvars`에 `api_origin_domain`을 scheme과 경로 없이 설정합니다. dev Backend의 도메인은 `terraform/dev`의 output `alb_dns_name`입니다.
2. `terraform/frontend-dev`를 다시 apply합니다.
3. [실행 설정](#실행-설정-변경)의 `dataMode`를 `api`로 바꾸고 배포합니다.

## 실행

트리거는 `workflow_dispatch` 하나이고 입력은 `sha`입니다. 이 저장소의 `dev` 브랜치에서만 실행하며, 다른 ref로 실행하면 첫 단계에서 실패합니다.

자동 배포는 Frontend가 `dev` 병합 후 다음 API를 호출해 시작합니다.

```text
POST /repos/haeinChoe/guardbench-iac/actions/workflows/deploy-frontend.yml/dispatches
{"ref": "dev", "inputs": {"sha": "<Frontend commit SHA 40자>"}}
```

호출에는 Frontend 저장소의 secret `IAC_DISPATCH_TOKEN`을 씁니다. `haeinChoe/guardbench-iac`의 Actions: write 권한만 가진 fine-grained PAT입니다.

수동 실행은 Actions 화면의 `Deploy Frontend` → `Run workflow`에서 브랜치 `dev`를 고르거나 다음 명령으로 합니다.

```bash
gh workflow run deploy-frontend.yml -R haeinChoe/guardbench-iac --ref dev -f sha=<Frontend commit SHA 40자>
```

`sha`는 `haeinChoe/guardbench-frontend`의 `dev` 이력에 있는 commit이어야 합니다. 같은 환경의 배포는 한 번에 하나만 실행하고, 대기 중인 실행은 더 새로운 실행으로 대체됩니다.

## 롤백

이전에 배포한 commit SHA로 수동 실행합니다. 보관 버킷에 그 commit의 빌드가 있으면 다시 빌드하지 않고 그대로 올립니다. 보관 기간이 지난 commit만 다시 빌드합니다.

- 배포 이력: 이 저장소의 Deployments, environment `dev`, task `deploy:frontend`. commit SHA는 deployment payload의 `sha`입니다.
- 지금 떠 있는 버전: 사이트의 `/version.json`.

```bash
gh api "repos/haeinChoe/guardbench-iac/deployments?environment=dev&task=deploy:frontend" \
  --jq '.[] | "\(.created_at) \(.payload.sha) deployment=\(.id)"'
```

## 단계

| 단계 | 내용 | 실패하면 |
| --- | --- | --- |
| 검증 | sha가 Frontend `dev` 이력에 있는지 확인 | AWS에 접근하지 않고 끝납니다 |
| 빌드 | 보관본 재사용, 없으면 `.node-version`의 Node로 `npm ci && npm run build` 후 보관 | 아무것도 올리지 않습니다 |
| 업로드 | 자산 업로드와 확인 → `index.html`, `config.json`, `version.json` 교체 → 세 경로 invalidation | 이전 버전으로 복구합니다 |
| smoke check | ADR 0002의 6항목 | 이전 버전으로 복구합니다 |
| 자산 정리 | 현재 버전과 최근 성공 5개 버전이 쓰지 않는 `assets/**` 삭제 | 배포는 유지되고 실행만 실패로 표시됩니다 |

- 복구는 이전 버전의 보관된 빌드와, 그 버전이 쓰던 `config.json`을 다시 올립니다. 첫 배포이거나 이전 빌드가 보관 버킷에 없으면 복구하지 못하고 실패만 보고합니다.
- 남겨 둘 버전 중 하나라도 빌드가 보관 버킷에 없으면 자산 정리를 건너뛰고 경고를 남깁니다.
- `assets/**`는 `public, max-age=31536000, immutable`로, 그 밖의 파일은 `no-cache`로 올립니다.
- 실행 결과(sha, build hash, 보관본 재사용 여부, smoke check, 복구)는 실행의 Summary에 남습니다.

## 실행 설정 변경

사이트가 읽는 `/config.json`의 원본은 [`deploy/frontend/dev.config.json`](../deploy/frontend/dev.config.json)입니다. 브라우저에 공개되므로 비밀값을 넣지 않습니다. 값을 바꾼 뒤 같은 commit SHA로 다시 배포하면 빌드는 그대로이고 설정만 바뀝니다.

| 키 | 값 |
| --- | --- |
| `dataMode` | 기본 모드. `api` 또는 `demo` |
| `allowedModes` | 사용자가 브라우저에서 고를 수 있는 모드 목록. `api`·`demo`로 이루어진 비어 있지 않은 배열이며, 중복이 없고 `dataMode`를 포함합니다 |
| `apiBaseUrl` | API 기준 경로. `allowedModes`에 `api`가 있으면 비어 있으면 안 됩니다 |
| `environment` | 환경 이름 |

네 키가 모두 있어야 하고 다른 키는 둘 수 없습니다. 형식이 틀리면 업로드 전에 배포가 실패합니다. dev는 `dataMode`가 `demo`, `allowedModes`가 `["api", "demo"]`입니다. [Backend를 연결](#backend-연결)하기 전까지 `demo`가 기본입니다.

## 검증

```bash
npm ci
npm run typecheck
npm test                     # 단위 테스트와 workflow 조건 테스트
npm run test:floci:frontend  # Floci S3에서 빌드 → 업로드 → 정리 (Docker 필요)
```

Floci 테스트의 CloudFront와 GitHub API는 fake입니다. IAM 권한, OIDC 신뢰 조건, CloudFront 동작은 실제 배포에서 확인합니다.
