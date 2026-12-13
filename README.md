# Serverless Order Workflow on AWS

[![CI/CD](https://github.com/oludevops/serverless-order-workflow/actions/workflows/deploy.yml/badge.svg)](https://github.com/oludevops/serverless-order-workflow/actions/workflows/deploy.yml)

An event-driven order-processing system built entirely on AWS serverless services, defined as code with **AWS CDK (TypeScript)**, written in **Python**, tested at three levels, and deployed by **GitHub Actions with no stored AWS keys**.

A customer places an order through a secure API. The order is saved, announced as an event, processed by a workflow (reserve stock, take payment), queued for fulfillment and marked fulfilled — with retries, error handling, a dead-letter queue, tracing, dashboards and email alerts at every step.

> **At a glance:** API Gateway · Lambda · DynamoDB · EventBridge · Step Functions · SQS · Cognito · X-Ray · CloudWatch · SNS · AWS CDK · Python · TypeScript · pytest · Jest · GitHub Actions (OIDC)

---

## Contents

- [Architecture](#architecture)
- [How an order flows](#how-an-order-flows)
- [Screenshots](#screenshots)
- [Key design decisions](#key-design-decisions)
- [Security](#security)
- [Observability](#observability)
- [Testing](#testing)
- [CI/CD pipeline](#cicd-pipeline)
- [Repository layout](#repository-layout)
- [Deploy it yourself](#deploy-it-yourself)
- [Try it: built-in test scenarios](#try-it-built-in-test-scenarios)
- [Cost](#cost)
- [Tear it down](#tear-it-down)
- [What I would add for production](#what-i-would-add-for-production)

---

## Architecture

```mermaid
flowchart LR
    User(["Client"]) -->|sign in| Cognito["Cognito<br/>User Pool"]
    User -->|HTTPS + token| API["API Gateway<br/>(Cognito authorizer)"]
    API --> Create["Lambda<br/>create-order"]
    API --> Get["Lambda<br/>get-order"]
    Create -->|PENDING| DDB[("DynamoDB<br/>orders")]
    Get --> DDB
    Create -->|OrderPlaced| Bus["EventBridge<br/>orders-bus"]
    Bus -->|rule| SFN["Step Functions<br/>order workflow"]
    SFN -->|PAID / FAILED| DDB
    SFN -->|paid order| Queue["SQS<br/>fulfillment queue"]
    Queue --> Fulfill["Lambda<br/>fulfill-order"]
    Fulfill -->|FULFILLED| DDB
    Queue -.->|after 3 failures| DLQ["SQS<br/>dead-letter queue"]
    DLQ -.->|alarm| SNS["SNS → email"]
```

A more detailed diagram, including the steps inside the workflow, is in **[docs/architecture.md](docs/architecture.md)**.

**Order status lifecycle:** `PENDING` → `PAID` → `FULFILLED` (or `FAILED`, with the reason recorded on the order).

---

## How an order flows

1. **Sign in.** The client signs in to the **Cognito** user pool and receives a token (valid for 1 hour).
2. **Place the order.** `POST /orders` goes to **API Gateway**, which rejects any request without a valid token before any code runs.
3. **Save and announce.** The **create-order** Lambda function validates the request, saves the order to **DynamoDB** as `PENDING`, publishes an `OrderPlaced` event to **EventBridge**, and returns `201 Created` immediately.
4. **Run the workflow.** An EventBridge rule starts the **Step Functions** workflow:
   - **Reserve Inventory** (Lambda)
   - **Process Payment** (Lambda) — temporary errors are retried with exponential backoff
   - **Mark Order PAID** — Step Functions updates DynamoDB directly, with no Lambda function
   - **Send to Fulfillment** — Step Functions puts the order on an **SQS** queue directly
   - If any step still fails, a **Catch** marks the order `FAILED` with the error name, instead of leaving it stuck
5. **Fulfill.** The **fulfill-order** Lambda function reads the queue in batches and marks each order `FULFILLED`. Messages that fail 3 times move to a **dead-letter queue**, which raises an alarm.
6. **Check status.** `GET /orders/{id}` returns the caller's own order and its current status.

Measured end to end: an order goes from `PENDING` to `PAID` in about **2 seconds** and to `FULFILLED` in about **5–7 seconds**.

---

## Screenshots

| | |
|---|---|
| **Workflow: success path**<br/>![Step Functions success](docs/screenshots/04-stepfunctions-success.png) | **Workflow: retries, then Catch → FAILED**<br/>![Step Functions retries and failure](docs/screenshots/05-stepfunctions-failure.png) |
| **API: auth and validation (401 → 400 → 201 → 200 → 404)**<br/>![API tests](docs/screenshots/03-api-auth.png) | **Dead-letter queue holding a poison message**<br/>![SQS dead-letter queue](docs/screenshots/05c-sqs-dead-letter-queue.png) |
| **X-Ray trace map (built from real traffic)**<br/>![X-Ray trace map](docs/screenshots/06-xray-trace-map.png) | **CloudWatch dashboard (defined as code)**<br/>![CloudWatch dashboard](docs/screenshots/07-cloudwatch-dashboard.png) |
| **All tests passing (unit, infrastructure, end to end)**<br/>![Tests passing](docs/screenshots/08-tests-passing.png) | **CI/CD: test → deploy → end-to-end tests**<br/>![GitHub Actions run](docs/screenshots/09-github-actions.png) |
| **Stack deployed with CloudFormation**<br/>![Stack deployed](docs/screenshots/02-stack-deployed.png) | **$5 budget guardrail, set up before anything was built**<br/>![Budget](docs/screenshots/01-budget-guardrail.png) |

---

## Key design decisions

| Decision | Why |
|---|---|
| **EventBridge between the API and the workflow** | Decoupling. The API responds in milliseconds and doesn't know who reacts to an order. New consumers (emails, analytics) can be added as new rules without changing `create-order`. |
| **Step Functions for orchestration** instead of one large Lambda function | Each step stays small. Retries, error paths and progress tracking are declared, not hand-coded, and every run has a visual history for debugging and audit. |
| **Direct service integrations** (Step Functions → DynamoDB and SQS) | Less code, lower cost and fewer things to break: no Lambda function is needed just to update a record or send a message. |
| **Retry temporary errors, never business errors** | A payment-gateway timeout is retried (2s, 4s, 8s); a declined card or out-of-stock item goes straight to Catch, because retrying won't help. |
| **SQS in front of fulfillment** | Buffering and failure isolation: orders wait safely if fulfillment is slow, and a poison message goes to the dead-letter queue without blocking the others. |
| **Partial batch responses** on the queue consumer | If 1 message in a batch of 10 fails, only that one is retried — the other 9 are not reprocessed. |
| **Idempotent fulfillment** | SQS delivers at least once. The update only succeeds if the order is still `PAID`, so a duplicate message is skipped instead of processed twice. |
| **DynamoDB key = `orderId`, on-demand capacity** | The key matches the only access pattern ("get order by ID"); on-demand billing fits low, unpredictable traffic and costs nothing when idle. |
| **arm64 (Graviton) Lambda functions** | About 20% cheaper per millisecond than x86, with no code changes. |
| **Customer ID taken from the token**, never from the request body | A caller can't place or read orders as someone else. Another customer's order returns `404`, so its existence isn't revealed. |

---

## Security

- **Authentication:** every API route requires a Cognito token; self sign-up is disabled; passwords need 12+ characters with mixed character types.
- **Least privilege:** each Lambda function has its own IAM role with only what it needs — for example, `fulfill-order` can only `UpdateItem` on the orders table and read from its own queue. A test fails the build if any policy ever uses a wildcard action such as `"*"` or `"dynamodb:*"`.
- **Encryption:** DynamoDB is encrypted with KMS; both queues use SSE-SQS; the queues and the SNS topic **deny any request that isn't HTTPS**.
- **Throttling:** the API is limited to 10 requests per second (burst 20) to protect against runaway cost.
- **No secrets in the repository:** the AWS account ID is read from credentials at deploy time, and the alarm email is passed at deploy time (`-c alarmEmail=…`) — neither is stored in the code.
- **CI/CD without stored keys:** GitHub Actions signs in with **OIDC**; the deploy role trusts only this repository's `main` branch (see [CI/CD pipeline](#cicd-pipeline)).
- **Infrastructure tests as guardrails:** encryption, the authorizer, tracing and DLQ settings are all asserted in tests, so removing one fails the build *before* deployment.

---

## Observability

- **Structured JSON logs** from every function via [Powertools for AWS Lambda](https://docs.powertools.aws.dev/lambda/python/), each line carrying the request ID and X-Ray trace ID for log-to-trace correlation. Logs are kept for 1 week.
- **X-Ray tracing** on API Gateway, every Lambda function and the state machine. Each function annotates traces with the `orderId`, so one order can be followed across the asynchronous hops (EventBridge, SQS), where the trace itself starts anew.
- **CloudWatch dashboard (as code)** with the golden signals for each layer: API requests, 4xx/5xx errors and p50/p95 latency; Lambda invocations, errors, p95 duration and throttles; workflow executions; queue depth, oldest-message age and DLQ depth.
- **Alarms → SNS → email**, each notifying when it fires *and* when it recovers:

| Alarm | Fires when | Why that threshold |
|---|---|---|
| `order-workflow-dlq-not-empty` | 1+ message in the DLQ | Any order that can't be fulfilled needs a human. |
| `order-workflow-executions-failing` | 3+ failed workflow runs in 5 minutes | A single failure (e.g. a declined card) is a normal business outcome, not an incident. |
| `order-workflow-api-5xx` | 1+ server error in 5 minutes | Any 5xx means a customer was failed. |

---

## Testing

60 automated tests at three levels of the testing pyramid:

| Level | Tool | Tests | What it covers | AWS needed? |
|---|---|---|---|---|
| **Unit** | pytest + [moto](https://github.com/getmoto/moto) | 32 | Validation rules, ownership checks, business errors, idempotent fulfillment, partial batch failures | No (AWS is mocked in memory) |
| **Infrastructure** | Jest + CDK assertions | 22 | Encryption, authorizer on every route, arm64 + tracing on every function, DLQ after 3 receives, no wildcard IAM actions, OIDC trust locked to repository + branch | No (tests the synthesized template) |
| **End to end** | pytest | 6 | The deployed system: 401 without a token, 400 for bad input, an order reaching `FULFILLED`, out-of-stock and declined orders ending `FAILED` with the right reason | Yes (live stack) |

The tests were also checked to make sure they **catch bugs**: deliberately removing table encryption, loosening the DLQ setting, allowing `true` as a quantity, or letting customers read others' orders each made a test fail.

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt

pytest -v                          # unit tests (seconds, no AWS)
(cd infra && npm test)             # infrastructure tests
pytest tests/integration -v        # end-to-end tests against the deployed stack
```

---

## CI/CD pipeline

[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) runs on every push to `main` (pull requests run the tests only, with no AWS access):

```
Unit + infrastructure tests  ──►  Deploy to AWS (cdk diff, cdk deploy)  ──►  End-to-end tests (live AWS)
```

**No AWS keys are stored in GitHub.** The pipeline uses **OpenID Connect (OIDC)**:

- AWS trusts GitHub's token issuer, but the deploy role accepts tokens **only** from this repository's `main` branch.
- Each run gets short-lived credentials (1 hour maximum). There is nothing long-lived to leak.
- The deploy role has almost no permissions of its own: it can assume the CDK bootstrap roles (which do the deploying), read the stack's outputs, and reset the test user's password for the end-to-end tests.
- The role lives in a separate stack (`GithubOidcStack`) deployed once by hand. The pipeline deploys only `OrderWorkflowStack`, so it can never widen its own permissions.

**Lesson learned:** the first pipeline run was denied by STS (`Not authorized to perform sts:AssumeRoleWithWebIdentity`). Instead of loosening the trust policy, I pulled the rejected `AssumeRoleWithWebIdentity` events from **CloudTrail** and found GitHub was sending its *immutable* subject format, which includes numeric owner and repository IDs (`repo:owner@id/repo@id:ref:refs/heads/main`). Pinning the trust policy to that exact value fixed it — and made it stricter, because numeric IDs survive renames and can't be claimed by a look-alike repository.

---

## Repository layout

```
.
├── .github/workflows/deploy.yml   CI/CD pipeline (test → deploy → end-to-end tests)
├── docs/
│   ├── architecture.md            detailed architecture diagram (Mermaid)
│   └── screenshots/               evidence from the running system
├── infra/                         AWS CDK app (TypeScript)
│   ├── bin/infra.ts               app entry point: both stacks, region, tags
│   ├── lib/order-workflow-stack.ts   the application: API, functions, table, bus, workflow, queues, alarms, dashboard
│   ├── lib/github-oidc-stack.ts      the pipeline's identity: OIDC trust + deploy role
│   └── test/                      infrastructure tests (Jest + CDK assertions)
├── services/                      Lambda functions (Python 3.12), one folder each
│   ├── create_order/  get_order/  reserve_inventory/  process_payment/  fulfill_order/
├── tests/
│   ├── unit/                      unit tests (pytest + moto)
│   └── integration/               end-to-end tests against the live stack
├── scripts/generate-traffic.sh    sends a realistic mix of requests (for dashboards and demos)
├── setup/budget.json              $5 monthly budget definition
├── requirements-dev.txt           Python test tools
└── pytest.ini                     "pytest" runs unit tests only by default
```

---

## Deploy it yourself

**Prerequisites:** an AWS account, AWS CLI v2 signed in, Node.js 20+, Python 3.12, and the [GitHub CLI](https://cli.github.com/) for the pipeline setup.

```bash
git clone https://github.com/oludevops/serverless-order-workflow.git
cd serverless-order-workflow/infra
npm ci

npx cdk bootstrap                                       # once per account/region
npx cdk deploy OrderWorkflowStack -c alarmEmail=you@example.com
# confirm the "AWS Notification - Subscription Confirmation" email to receive alarms
```

The stack deploys to `us-east-2`. To use another region, change `region` in [`infra/bin/infra.ts`](infra/bin/infra.ts).

**Optional: the CI/CD pipeline in your own fork**

```bash
# 1. Find the OIDC subject GitHub uses for your repository
gh api repos/<you>/<repo>/actions/oidc/customization/sub
#    If it shows "use_immutable_subject": true, put its "sub_claim_prefix" in subjectPrefix in infra/bin/infra.ts.
#    Also update repository: '<you>/<repo>'.

# 2. Deploy the pipeline's identity (once)
npx cdk deploy GithubOidcStack

# 3. Give the pipeline its two secrets
gh secret set AWS_DEPLOY_ROLE_ARN --body "<DeployRoleArn output from step 2>"
gh secret set ALARM_EMAIL --body "you@example.com"
```

After that, every push to `main` tests and deploys automatically.

---

## Try it: built-in test scenarios

The simulated workflow steps have deliberate triggers, so every path can be demonstrated:

| Order | What happens | Final status |
|---|---|---|
| any normal item, quantity 1–97 or 100 | full happy path | `FULFILLED` |
| item `out-of-stock` | Reserve Inventory fails (business error, not retried) | `FAILED` / `OutOfStockError` |
| quantity `99` | payment declined (business error, not retried) | `FAILED` / `PaymentDeclinedError` |
| quantity `98` | payment gateway timeout, retried 3 times with backoff, then caught | `FAILED` / `PaymentGatewayTimeout` |
| item `poison` | paid, but fulfillment fails 3 times → message moves to the DLQ → alarm email | stays `PAID` |

To fill the dashboard with realistic traffic (good orders, reads, 404s, 400s, 401s and declined payments):

```bash
./scripts/generate-traffic.sh 20      # 20 rounds of 8 requests
```

---

## Cost

Everything is pay-per-use, and **nothing is billed by the hour** (no EC2, NAT gateways, load balancers or databases with fixed capacity). Idle, the stack costs effectively **$0**; testing traffic stays within the AWS free tier. A **$5 monthly budget with email alerts** was set up before anything was built ([`setup/budget.json`](setup/budget.json)).

---

## Tear it down

```bash
cd infra
npx cdk destroy OrderWorkflowStack     # removes the application (the table, queues and logs are set to delete with it — lab setting)
npx cdk destroy GithubOidcStack        # removes the pipeline's AWS identity
```

Everything is code, so `npx cdk deploy` brings it back in a few minutes.

---

## What I would add for production

- **Transactional outbox** (or DynamoDB Streams) so saving the order and publishing `OrderPlaced` can never drift apart.
- **Idempotency keys** on `POST /orders`, so a client retrying after a network error can't create duplicate orders.
- **Separate accounts** for dev, staging and production, with a manual approval gate before production deploys.
- **Retain** the table and enable deletion protection (this lab deletes everything on destroy, by design).
- **AWS WAF** in front of the API, plus per-client usage plans and API keys.
- **A custom log policy** scoped to each function's own log group, instead of the AWS-managed basic execution policy.
- **A redrive runbook** for the dead-letter queue, and SLOs with burn-rate alerts built on the existing metrics.

---

**Author:** Olu Lawrence — Senior Site Reliability and Cloud Engineer · [oludevops.github.io](https://oludevops.github.io/)
