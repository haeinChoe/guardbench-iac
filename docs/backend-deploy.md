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

## 배포와 되돌리기

[`scripts/backend-deploy/deploy.ts`](../scripts/backend-deploy/deploy.ts)에 명령이 둘 있습니다. workflow는 다음 Issue에서 연결합니다.

```bash
node scripts/backend-deploy/deploy.ts deploy --input deploy-input.json --state state.json --output result.json
node scripts/backend-deploy/deploy.ts restore --state state.json --output restore.json
```

- `deploy`는 서비스 두 개를 확인하고 task definition 두 개를 모두 등록한 뒤, 첫 변경 전에 상태 파일을 씁니다. 그다음 Worker → API 순서로 배포합니다.
- 성공은 "이번에 등록한 revision이 PRIMARY이고, 배포가 끝났고, 실행 중인 개수가 원하는 개수와 같을 때"뿐입니다. ECS가 이전 revision으로 복구한 서비스는 안정 상태로 보이므로 revision을 비교합니다. 서비스당 15분이 지나면 실패입니다.
- 실패하면 멈춘 task를 최대 5개 조회해 이번 revision의 이유(`stoppedReason`, 컨테이너 `reason`, `exitCode`, `healthStatus`)를 결과 파일과 로그에 남깁니다. 환경변수와 비밀값은 읽지 않습니다.
- `restore`는 상태 파일의 시작 목록을 거꾸로(API → Worker) 돌려 배포 전 revision으로 되돌립니다. 한 서비스가 실패해도 나머지를 시도하고, 하나라도 실패하면 종료 코드 1입니다. 서비스당 10분을 기다립니다.
- 되돌리기에 성공해도 `deploy`의 결과는 실패로 남습니다.
- 개수는 배포 전이 0이면 0으로, API는 배포 전 개수로 되돌립니다. 실행 중이던 Worker는 개수를 보내지 않아 자동 확장이 정한 값을 유지합니다. 그래서 첫 배포 실패는 따로 다루지 않고 같은 규칙으로 0개가 됩니다.

| 실패한 곳 | `deploy` 결과 | `restore` 결과 |
| --- | --- | --- |
| 서비스 확인(없거나 ACTIVE가 아님) | 아무것도 바꾸지 않음. 상태 파일 없음 | 바뀐 것 없음(종료 코드 0) |
| task definition 등록 | 서비스를 바꾸지 않음. 상태 파일 없음 | 바뀐 것 없음(종료 코드 0) |
| Worker | API를 배포하지 않음 | Worker를 배포 전 revision으로 |
| API | Worker는 새 revision으로 남음 | API, Worker 순서로 배포 전 revision으로 |
| 첫 배포(배포 전 개수 0) 중 어느 쪽 | 위와 같음 | 시작한 서비스가 0개가 됨 |
| 15분 시간 초과 | 그 서비스가 실패 | 위와 같음 |
| 실행 중 취소 | 상태 파일의 시작 목록에 있는 서비스만 변경됨 | 시작 목록의 서비스만 되돌림 |

**주의:** 서비스를 0개로 내린 뒤 work-items 큐에 메시지가 남아 있으면 자동 확장이 Worker를 다시 올릴 수 있습니다. [`dev-worker-autoscaling.tf`](../terraform/dev/dev-worker-autoscaling.tf)의 확장 경보는 큐 `gb-workitems`의 보이는 메시지가 64개 이상이거나 가장 오래된 메시지가 20초 이상이면 Worker를 한 개 늘립니다. Worker 범위는 `dev_worker_min_capacity`(기본 2)부터 `dev_worker_max_capacity`(기본 4)입니다. 되돌린 뒤 0개를 유지해야 하면 큐를 비웠는지 확인하세요.

## 검증

```bash
npm ci
npm run typecheck
npm test
npm run test:floci:backend   # Docker 필요. 기본 npm test에서는 실행하지 않습니다
```

Floci의 ECS는 서비스 배포와 되돌리기, 멈춘 task 조회까지만 흉내 냅니다. circuit breaker와 `rolloutState` `FAILED`, 컨테이너 헬스체크는 흉내 내지 않아서 Worker와 API 실패는 가짜 ECS 시험(`tests/backend-deploy/deploy.test.ts`)으로 확인합니다.

AWS IAM 권한, OIDC 신뢰 조건, 실제 ECR 업로드는 `terraform/shared` apply 뒤 첫 실행에서 확인합니다.
