# Backend 배포 실행 안내

> Status: DRAFT
> Owner: Infrastructure
> Origin: GitHub Issue #52
> 근거: [ADR 0004](decisions/0004-backend-deploy.md)

[`Build Backend Image`](../.github/workflows/build-backend-image.yml) workflow가 Backend commit 하나에 대해 ECR 이미지를 한 번만 만들고 재사용합니다.

## 실행 전 준비

1. `terraform/github-oidc` → `terraform/shared` 순서로 apply합니다. 절차는 [Terraform runbook](../terraform/README.md)을 따릅니다.
2. 이 저장소에 GitHub environment `dev`를 만들어 deployment branch를 `dev`로 제한하고, 다음 변수를 설정합니다.

| 종류 | 이름 | 값 |
| --- | --- | --- |
| variable | `AWS_REGION` | 자원을 만든 region |
| variable | `BACKEND_IMAGE_ROLE_ARN` | `terraform/shared`가 만든 `guardbench-dev-backend-image` role의 ARN (output `backend_image_role_arn`) |

ECR 저장소 이름은 workflow에 `guardbench-dev`로 지정되어 있으며, 계정 ID와 region으로 전체 저장소 주소를 만듭니다.

## 실행

트리거는 `workflow_dispatch`와 `workflow_call`이고 입력은 `sha` 하나입니다. 이 저장소의 `dev` 브랜치에서만 실행하며, 다른 ref로 실행하면 첫 단계에서 실패합니다.

수동 실행은 Actions 화면의 `Build Backend Image` → `Run workflow`에서 브랜치 `dev`를 고르거나 다음 명령으로 합니다.

```bash
gh workflow run build-backend-image.yml -R haeinChoe/guardbench-iac --ref dev -f sha=<Backend commit SHA 40자>
```

다른 workflow에서 `workflow_call`로 호출하면 `image`(`<registry>/guardbench-dev:<sha>`)와 `digest`(`sha256:...`) output을 돌려줍니다.

`sha`는 `haeinChoe/guardbench-backend`의 `dev` 이력에 있는 commit이어야 합니다. 같은 `sha`에 대한 실행은 하나씩 순서대로 진행하며, 실행 중인 빌드는 취소하지 않습니다.

## 단계

| 단계 | 내용 | 실패하면 |
| --- | --- | --- |
| ref·이력 검증 | `refs/heads/dev`인지 확인하고 `sha`가 Backend `dev` 이력에 있는지 조회 | AWS에 접근하지 않고 끝납니다 |
| 이미지 확인 | ECR `DescribeImages`로 `sha` 태그 조회 | 조회 오류면 빌드로 넘어가지 않고 실패합니다 |
| 빌드 | 이미지가 없을 때만 ECR 로그인, Backend checkout, Java 21 설정, `./gradlew bootBuildImage` 실행 | 이미지를 올리지 않습니다 |
| 푸시 | `docker push` 후 `DescribeImages`로 digest 확인 | 같은 `sha`가 동시에 올라가 태그가 이미 있으면 ECR digest를 확인해 성공으로 처리합니다 |
| 요약 | sha, 이미지 주소, 재사용 여부, digest, 푸시 결과를 Summary에 기록 | - |

이미지가 ECR에 이미 있으면 로그인, checkout, 빌드, 푸시 단계를 모두 건너뛰고 기존 digest를 반환합니다.

## 실행 설정

배포할 때마다 API와 Worker의 task definition을 새로 조립합니다([ADR 0004](decisions/0004-backend-deploy.md)). 조립 코드는 [`scripts/backend-deploy/task-definitions.ts`](../scripts/backend-deploy/task-definitions.ts)이고, 등록과 서비스 배포는 이후 workflow가 맡습니다.

| 바꿀 것 | 고칠 곳 |
| --- | --- |
| CPU, 메모리, API 개수, Worker 동시성 | [`deploy/backend/dev.json`](../deploy/backend/dev.json) |
| 환경변수 이름, 값의 출처 | [`deploy/backend/environment.json`](../deploy/backend/environment.json) (성능 실험도 같은 파일을 읽습니다) |
| DB 주소, 큐 URL, role ARN, 로그 그룹 | `terraform/dev/backend-deploy.tf`의 SSM Parameter |
| Worker 처음 개수 | Terraform 변수 `dev_worker_min_capacity` (SSM `worker-min-capacity`) |
| 이미지 | 입력 sha |

- `WORKER_ENABLED`는 역할로 정해집니다(API `false`, Worker `true`). 다르면 멈춥니다.
- 값이 하나라도 빠지거나 비어 있으면 빠진 이름을 모두 알리고 결과 파일을 만들지 않습니다.
- Worker 헬스체크와 `THC_*` 변수는 조립 코드가 넣습니다.

```bash
node scripts/backend-deploy/task-definitions.ts --sha <40자> --parameter-prefix /guardbench/dev/backend --output deploy-input.json
```

## 검증

```bash
npm ci
npm run typecheck
npm test
```

AWS IAM 권한, OIDC 신뢰 조건, 실제 ECR 업로드는 `terraform/shared` apply 뒤 첫 실행에서 확인합니다.
