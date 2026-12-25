// Checks the Backend image role (terraform/shared) and deploy role (terraform/dev) from their
// Terraform source: trust conditions, workflow paths and permission boundaries.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

interface Statement {
  sid: string;
  actions: string[];
  resources: string[];
  body: string;
}

function read(path: string): string {
  return readFileSync(resolve(REPO_ROOT, path), "utf-8");
}

function extractBlock(source: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(source);
  assert.ok(match, `Missing block matching ${headerPattern}`);
  const open = source.indexOf("{", match.index + match[0].length - 1);
  let depth = 0;
  let inString = false;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === "\"") inString = false;
    } else if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  assert.fail(`Unclosed block matching ${headerPattern}`);
}

function listOf(body: string, name: string): string[] {
  const match = new RegExp(`\\b${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(body);
  assert.ok(match, `Missing ${name}`);
  return [...match[1].matchAll(/"([^"]+)"|([A-Za-z_][\w.\[\]]*)/g)].map((m) => m[1] ?? m[2]);
}

function statements(policySource: string, documentName: string): Statement[] {
  const doc = extractBlock(policySource, new RegExp(`data\\s+"aws_iam_policy_document"\\s+"${documentName}"\\s*\\{`));
  const result: Statement[] = [];
  const pattern = /^\s*statement\s*\{/gm;
  for (let m = pattern.exec(doc); m; m = pattern.exec(doc)) {
    const body = extractBlock(doc.slice(m.index), /statement\s*\{/);
    result.push({
      sid: /\bsid\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? "",
      actions: listOf(body, "actions"),
      resources: listOf(body, "resources"),
      body,
    });
  }
  assert.ok(result.length > 0, `${documentName} has no statements`);
  return result;
}

function variableDefault(variablesSource: string, name: string): string {
  const body = extractBlock(variablesSource, new RegExp(`variable\\s+"${name}"\\s*\\{`));
  const match = /\bdefault\s*=\s*(\[[^\]]*\]|"[^"]*")/.exec(body);
  assert.ok(match, `${name} needs a default`);
  return match[1];
}

function allActions(list: Statement[]): string[] {
  return list.flatMap((s) => s.actions);
}

const ROLES = [
  {
    label: "image role",
    dir: "terraform/shared",
    prefix: "backend_image",
    assumeDocument: "backend_image_assume_role",
    policyDocument: "backend_image",
    roleName: "backend-image",
    workflow: ".github/workflows/build-backend-image.yml",
  },
  {
    label: "deploy role",
    dir: "terraform/dev",
    prefix: "backend_deploy",
    assumeDocument: "backend_deploy_assume_role",
    policyDocument: "backend_deploy",
    roleName: "backend-deploy",
    workflow: ".github/workflows/deploy-backend.yml",
  },
];

for (const role of ROLES) {
  describe(`Backend ${role.label}`, () => {
    const oidcTf = read(`${role.dir}/github-oidc.tf`);
    const variablesTf = read(`${role.dir}/variables.tf`);
    const assume = extractBlock(oidcTf, new RegExp(`data\\s+"aws_iam_policy_document"\\s+"${role.assumeDocument}"\\s*\\{`));

    function condition(variable: string): string {
      const bodies: string[] = [];
      const pattern = /^\s*condition\s*\{/gm;
      for (let m = pattern.exec(assume); m; m = pattern.exec(assume)) {
        bodies.push(extractBlock(assume.slice(m.index), /condition\s*\{/));
      }
      const matches = bodies.filter((body) => body.includes(`"token.actions.githubusercontent.com:${variable}"`));
      assert.equal(matches.length, 1, `Expected one ${variable} condition`);
      assert.match(matches[0], /test\s*=\s*"StringEquals"/, `${variable} must use StringEquals`);
      return matches[0];
    }

    it("trusts only the GitHub OIDC provider through AssumeRoleWithWebIdentity", () => {
      assert.match(assume, /actions\s*=\s*\["sts:AssumeRoleWithWebIdentity"\]/);
      assert.match(assume, /identifiers\s*=\s*\[data\.terraform_remote_state\.github_oidc\.outputs\.github_oidc_provider_arn\]/);
    });

    it("requires aud, sub, repository_id and job_workflow_ref with exact values", () => {
      assert.match(condition("aud"), /values\s*=\s*\["sts\.amazonaws\.com"\]/);
      assert.match(condition("sub"), /values\s*=\s*\[local\.\w+_oidc_subject\]/);
      assert.match(condition("repository_id"), new RegExp(`values\\s*=\\s*\\[var\\.${role.prefix}_github_repository_id\\]`));
      const ref = condition("job_workflow_ref");
      assert.match(ref, new RegExp(`var\\.${role.prefix}_github_repository\\}/\\$\\{var\\.${role.prefix}_workflow_path\\}@\\$\\{ref\\}`));
      assert.doesNotMatch(assume, /StringLike|ForAnyValue/);
    });

    it("builds the sub claim from numeric IDs and the dev environment", () => {
      const subject = new RegExp(`${role.prefix}_oidc_subject\\s*=\\s*"([^"]+)"`).exec(oidcTf)?.[1];
      assert.ok(subject);
      assert.equal(
        subject,
        `repo:\${local.${role.prefix}_repository_parts[0]}@\${var.${role.prefix}_github_owner_id}/\${local.${role.prefix}_repository_parts[1]}@\${var.${role.prefix}_github_repository_id}:environment:dev`,
      );
    });

    it("defaults to this repository, its numeric IDs, the dev branch and its workflow file", () => {
      assert.equal(variableDefault(variablesTf, `${role.prefix}_github_repository`), "\"haeinChoe/guardbench-iac\"");
      assert.equal(variableDefault(variablesTf, `${role.prefix}_github_owner_id`), "\"280029171\"");
      assert.equal(variableDefault(variablesTf, `${role.prefix}_github_repository_id`), "\"1387017401\"");
      assert.equal(variableDefault(variablesTf, `${role.prefix}_workflow_path`), `"${role.workflow}"`);
      assert.deepEqual(JSON.parse(variableDefault(variablesTf, `${role.prefix}_allowed_refs`)), ["refs/heads/dev"]);
    });

    it("rejects wildcard refs and workflow paths in validation", () => {
      const refs = extractBlock(variablesTf, new RegExp(`variable\\s+"${role.prefix}_allowed_refs"\\s*\\{`));
      assert.match(refs, /\^refs\/heads\/\[\^\*\?\\\\s\]\+\$/);
      const path = extractBlock(variablesTf, new RegExp(`variable\\s+"${role.prefix}_workflow_path"\\s*\\{`));
      assert.match(path, /\[\^\/\*\?\\\\s\]\+/);
    });

    it("names the role <project>-<environment>-" + role.roleName, () => {
      assert.match(oidcTf, new RegExp(`name\\s*=\\s*"\\$\\{var\\.project\\}-\\$\\{var\\.environment\\}-${role.roleName}"`));
    });
  });
}

describe("Backend image role permissions", () => {
  const list = statements(read("terraform/shared/github-oidc.tf"), "backend_image");

  it("has no ECS, SSM, IAM, Secrets Manager or log permissions", () => {
    for (const action of allActions(list)) {
      assert.match(action, /^ecr:/, `${action} is not an ECR action`);
    }
  });

  it("can only read and write the Backend app repository", () => {
    const repository = list.filter((s) => !s.actions.includes("ecr:GetAuthorizationToken"));
    assert.equal(repository.length, 1);
    assert.deepEqual(repository[0].resources, ["aws_ecr_repository.app.arn"]);
    assert.deepEqual([...repository[0].actions].sort(), [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]);
    assert.ok(!list.some((s) => s.resources.some((r) => r.includes("demo_ai"))));
  });

  it("uses a wildcard resource only for ecr:GetAuthorizationToken", () => {
    const wildcard = list.filter((s) => s.resources.includes("*"));
    assert.deepEqual(wildcard.map((s) => s.actions), [["ecr:GetAuthorizationToken"]]);
  });
});

describe("Backend deploy role permissions", () => {
  const source = read("terraform/dev/github-oidc.tf");
  const list = statements(source, "backend_deploy");
  const byAction = (action: string) => list.filter((s) => s.actions.includes(action));

  it("allows only SSM read, ECR DescribeImages, ECS, one auto scaling action and iam:PassRole", () => {
    assert.deepEqual([...new Set(allActions(list))].sort(), [
      "application-autoscaling:RegisterScalableTarget",
      "ecr:DescribeImages",
      "ecs:DescribeServices",
      "ecs:DescribeTaskDefinition",
      "ecs:DescribeTasks",
      "ecs:ListTasks",
      "ecs:RegisterTaskDefinition",
      "ecs:UpdateService",
      "iam:PassRole",
      "ssm:GetParameter",
      "ssm:GetParameters",
      "ssm:GetParametersByPath",
    ]);
  });

  it("cannot upload images or read secrets or logs", () => {
    const actions = allActions(list);
    for (const forbidden of ["ecr:PutImage", "ecr:UploadLayerPart", "ecr:InitiateLayerUpload", "ecr:CompleteLayerUpload", "ecr:GetAuthorizationToken"]) {
      assert.ok(!actions.includes(forbidden), forbidden);
    }
    assert.ok(!actions.some((a) => /^(secretsmanager|logs|kms):/.test(a)));
  });

  it("allows only RegisterScalableTarget of auto scaling, on the Worker target with both conditions", () => {
    const scaling = list.filter((s) => s.actions.some((a) => a.startsWith("application-autoscaling:")));
    assert.equal(scaling.length, 1);
    assert.equal(scaling[0].sid, "SetWorkerMinimumCount");
    assert.deepEqual(scaling[0].actions, ["application-autoscaling:RegisterScalableTarget"]);
    assert.deepEqual(scaling[0].resources, ["aws_appautoscaling_target.dev_worker.arn"]);
    assert.match(scaling[0].body, /test\s*=\s*"StringEquals"[^}]*variable\s*=\s*"application-autoscaling:service-namespace"[^}]*values\s*=\s*\["ecs"\]/);
    assert.match(scaling[0].body, /test\s*=\s*"StringEquals"[^}]*variable\s*=\s*"application-autoscaling:scalable-dimension"[^}]*values\s*=\s*\["ecs:service:DesiredCount"\]/);
    assert.ok(!allActions(list).some((a) => a.includes("*")));
  });

  it("limits SSM and ECR to the Backend parameter path and app repository", () => {
    assert.deepEqual(byAction("ssm:GetParameter")[0].resources.length, 1);
    assert.match(byAction("ssm:GetParameter")[0].resources[0], /parameter\$\{local\.backend_parameter_prefix\}\/\*"?$/);
    assert.deepEqual(byAction("ecr:DescribeImages")[0].resources, ["data.terraform_remote_state.shared.outputs.ecr_repository_arn"]);
  });

  it("limits PassRole to the execution role, the two task roles and ecs-tasks.amazonaws.com", () => {
    const pass = byAction("iam:PassRole");
    assert.equal(pass.length, 1);
    assert.deepEqual(pass[0].resources, ["aws_iam_role.ecs_task_execution.arn", "aws_iam_role.api_task.arn", "aws_iam_role.worker_task.arn"]);
    assert.match(pass[0].body, /variable\s*=\s*"iam:PassedToService"[^}]*values\s*=\s*\["ecs-tasks\.amazonaws\.com"\]/);
  });

  it("keeps the ecs:task-definition condition on each UpdateService statement", () => {
    const updates = byAction("ecs:UpdateService");
    assert.equal(updates.length, 2);
    for (const update of updates) {
      assert.match(update.body, /test\s*=\s*"ArnLike"[^}]*variable\s*=\s*"ecs:task-definition"/);
    }
  });

  it("limits ListTasks and DescribeTasks to the dev cluster by condition", () => {
    for (const action of ["ecs:ListTasks", "ecs:DescribeTasks"]) {
      const [statement] = byAction(action);
      assert.match(statement.body, /test\s*=\s*"ArnEquals"[^}]*variable\s*=\s*"ecs:cluster"[^}]*ecs_cluster_arn/);
    }
  });

  it("uses a wildcard resource only for DescribeTaskDefinition and ListTasks", () => {
    const wildcard = allActions(list.filter((s) => s.resources.includes("*"))).sort();
    assert.deepEqual(wildcard, ["ecs:DescribeTaskDefinition", "ecs:ListTasks"]);
  });
});

describe("Removed Backend role", () => {
  // The names are assembled so that this file does not contain them.
  const removed = [["backend_github", "actions"].join("_"), ["backend", "github", "deploy"].join("-"), ["Guard", "Bench@"].join("")];

  it("is not referenced anywhere in the repository", () => {
    const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: REPO_ROOT, encoding: "utf-8" })
      .split("\n")
      .filter((file) => file && !file.endsWith("package-lock.json"));
    const hits: string[] = [];
    for (const file of files) {
      let text: string;
      try {
        text = read(file);
      } catch {
        continue;
      }
      for (const name of removed) {
        if (text.includes(name)) hits.push(`${file}: ${name}`);
      }
    }
    assert.deepEqual(hits, []);
  });
});
