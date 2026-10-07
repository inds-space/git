import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCiConfig, shouldRun } from "../src/ci/config.ts";

test("the documented minimal config parses", () => {
  const result = parseCiConfig(`
runner: sandbox

on:
  - push
  - pull_request

jobs:
  test:
    run:
      - npm ci
      - npm test
`);
  assert.ok(result.ok);
  assert.equal(result.config.runner, "sandbox");
  assert.deepEqual(result.config.on, { push: { branches: [] }, pull_request: { branches: [] } });
  assert.deepEqual(result.config.jobs, [{
    name: "test",
    run: ["npm ci", "npm test"],
    env: {},
    secrets: [],
    artifacts: [],
    timeoutMinutes: 20,
  }]);
});

test("`on` is a plain key (YAML 1.2), branch filters and job options", () => {
  const result = parseCiConfig(`
on:
  push:
    branches: [main, "release/*"]
  pull_request:
env: { NODE_ENV: test, RETRIES: 3 }
jobs:
  build:
    run: npm run build
    secrets: [NPM_TOKEN]
    artifacts: [dist/]
    timeout: 30
    env:
      FLAG: true
`);
  assert.ok(result.ok);
  const { config } = result;
  assert.equal(config.runner, null);
  assert.deepEqual(config.env, { NODE_ENV: "test", RETRIES: "3" });
  assert.deepEqual(config.jobs[0], {
    name: "build",
    run: ["npm run build"],
    env: { FLAG: "true" },
    secrets: ["NPM_TOKEN"],
    artifacts: ["dist/"],
    timeoutMinutes: 30,
  });
  assert.ok(shouldRun(config, "push", "main"));
  assert.ok(shouldRun(config, "push", "release/1.0"));
  assert.ok(!shouldRun(config, "push", "release/1.0/hotfix"));
  assert.ok(!shouldRun(config, "push", "feature"));
  assert.ok(shouldRun(config, "pull_request", "anything"));
  assert.ok(shouldRun(config, "manual", "anything"));
});

test("omitting `on` runs on push and pull_request; listing one event excludes the other", () => {
  const all = parseCiConfig("jobs:\n  a:\n    run: [echo ok]\n");
  assert.ok(all.ok && shouldRun(all.config, "push", "x") && shouldRun(all.config, "pull_request", "x"));
  const pushOnly = parseCiConfig("on: push\njobs:\n  a:\n    run: [echo ok]\n");
  assert.ok(pushOnly.ok && shouldRun(pushOnly.config, "push", "x") && !shouldRun(pushOnly.config, "pull_request", "x"));
});

test("GitHub Actions syntax is rejected with a useful message", () => {
  const result = parseCiConfig(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`);
  assert.deepEqual(result, { ok: false, error: "jobs.test: unknown key 'runs-on' (allowed: run, env, secrets, artifacts, timeout)" });
});

test("validation errors", () => {
  const cases: Array<[string, RegExp]> = [
    ["jobs: {}", /at least one job/],
    ["runner: vm\njobs:\n  a:\n    run: [x]", /runner must be sandbox or container/],
    ["on: [deploy]\njobs:\n  a:\n    run: [x]", /unknown event 'deploy'/],
    ["jobs:\n  a:\n    run: []", /at least one command/],
    ["jobs:\n  a:\n    run: [x]\n    timeout: 600", /timeout/],
    ["jobs:\n  a:\n    run: [x]\n    secrets: [lower]", /invalid value 'lower'/],
    ["jobs:\n  a:\n    run: [x]\n    artifacts: [../etc]", /invalid value/],
    ["env: { PATH: /x }\njobs:\n  a:\n    run: [x]", /set by the runner/],
    ["jobs:\n  'bad name':\n    run: [x]", /job names/],
    ["jobs: [", /./],
  ];
  for (const [source, error] of cases) {
    const result = parseCiConfig(source);
    assert.equal(result.ok, false, source);
    if (!result.ok) assert.match(result.error, error, source);
  }
});
