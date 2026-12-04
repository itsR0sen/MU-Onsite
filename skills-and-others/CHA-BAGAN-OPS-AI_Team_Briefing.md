# CHA-BAGAN OPS AI — Team Briefing

*AI Builders Hackathon 2026 Grand Finale · MU CSE Fest · 4–5 Dec 2026 · Track: Agentic AI & Autonomous Systems (FinTech)*

> Goal of this doc: everyone on the team gets the same mental picture of **what is going on, what we must build, and how we plan to build it**. Read Part 1 and 2 first (10 min). Parts 3–6 are the reference.

---

## 0. The 60-second version

We are building an **AI "incident commander"** for a payments company's microservice platform (fictional "Kolapata Pay").

When something breaks, our system must:

1. **Observe** – work out if users are *really* being hurt (not just whether a dashboard number is scary).
2. **Attribute** – name the exact config object + field + old/new value + commit that caused it.
3. **Decide** – judge how bad it is, and what is *safe* to do.
4. **Remediate** – fix it only when safe, once, with an audit trail. Otherwise ask a human.
5. **Verify** – prove the indicator recovered. Only a human closes the incident.

```mermaid
flowchart LR
    C["Collect<br/>R7"] --> O["Observe<br/>R1, R8<br/>Is the SLO really burning?"]
    O --> K["Correlate<br/>R9"]
    K --> A["Attribute<br/>R2, R10<br/>Which object, field, commit?"]
    A --> D["Decide<br/>R3, R4<br/>What is safe? Who owns it?"]
    D --> R["Remediate<br/>R5, R11"]
    R --> V["Verify<br/>R6, R12"]
    V --> L["Learn<br/>R14"]
    O -. "nothing user-visible" .-> X1(["No incident"])
    A -. "evidence too thin" .-> X2(["NEEDS_REVIEW"])
    D -. "human or controller owns it" .-> X3(["Escalate"])
    V -. "not recovered" .-> D
```

*Any stage can end the chain early. Ending early is often the correct answer.*

Part II of the statement extends this to eight stages (**Collect → Observe → Correlate → Attribute → Decide → Remediate → Verify → Learn**), run by a **bounded AI agent** with guardrails, two API instances behind a load balancer, our own telemetry, and 18 test scenarios (A–R).

**The judges are not scoring "does the rollback work". They are scoring whether our system knows when NOT to act.**

> **Important:** Part II overrides Part I. The required build is **R1–R17 and scenarios A–R**, not just R1–R6.

### বাংলায় সংক্ষেপে (Bangla summary)

- আমরা একটি এআই **"ইনসিডেন্ট কমান্ডার"** বানাচ্ছি, যা একটি পেমেন্ট কোম্পানির (কাল্পনিক *Kolapata Pay*) সার্ভিসগুলো পর্যবেক্ষণ করবে।
- কিছু ভেঙে গেলে সিস্টেমটিকে পাঁচটি কাজ করতে হবে: **দেখা (Observe) → কারণ খোঁজা (Attribute) → সিদ্ধান্ত (Decide) → ঠিক করা (Remediate) → যাচাই (Verify)**।
- প্রথম কাজ: ড্যাশবোর্ডের এররের হার দেখেই ঘাবড়ে না গিয়ে যাচাই করা, **ব্যবহারকারীরা সত্যিই কতটা ক্ষতিগ্রস্ত**।
- দ্বিতীয় কাজ: যে সার্ভিস এরর দিচ্ছে তাকে দোষ না দিয়ে খুঁজে বের করা **কোন কনফিগ ফাইলের কোন ফিল্ড, কোন কমিটে বদলেছে**।
- তৃতীয় কাজ: কখন নিজে ঠিক করা নিরাপদ আর কখন **মানুষের অনুমতি লাগবে** (যেমন ২২ মিনিট আগে কোনো মানুষ বদলালে, বা অন্য কন্ট্রোলার আমাদের ফিক্স উল্টে দিলে) সেটা বোঝা।
- সবশেষে সূচক সত্যিই ঠিক হয়েছে কি না না দেখে **কখনো ইনসিডেন্ট বন্ধ নয়**, আর বন্ধ করবে একজন মানুষ।
- পার্ট II অনুযায়ী পুরো বিল্ড হলো **R1–R17 এবং সিনারিও A–R**, অর্থাৎ আটটি ধাপ, সীমাবদ্ধ এআই এজেন্ট, গার্ডরেইল, দুটি এপিআই ইনস্ট্যান্স ও নিজের টেলিমেট্রি।
- **মূল কথা:** বিচারকরা দেখবেন আমাদের সিস্টেম *কখন কাজ করবে না* সেটা জানে কি না, শুধু রোলব্যাক চালাতে পারে কি না তা নয়।

---

## 1. Problem overview (with a mental image)

### 1.1 The story

Kolapata Pay has 22 microservices (8 matter for us) on Kubernetes behind a **service mesh** (think: a small proxy sitting next to every service that controls how services talk to each other). All config lives in Git; a **GitOps controller** continuously copies Git into the live cluster.

```mermaid
flowchart LR
    M["Merchant app"] --> G["gateway-edge<br/>SLI is measured here"]
    G --> P["payments-api"]
    P --> LS["ledger-service"]
    P --> KY["kyc-service"]
    P --> FX["fx-rates-service"]
    subgraph Off["OFF the user path - no user-visible SLI"]
        ST["settlement-service"]
        NT["notification-service"]
        FC["fx-rates-cache"]
    end
```

**What happened (Scenario A):**

| Time | Event |
|---|---|
| 02:01 | Someone commits a change to `DestinationRule/ledger-service`: `maxConnections` **200 → 20** |
| 02:05 | `payments-api` starts returning **503s at 14.2%** |
| 02:05+ | On-call engineer sees: all 6 payments-api pods are `Running`, probes green. Prometheus says "payments-api 14.2% errors". The trace shows the failing span on payments-api's client call. |
| 02:05–02:27 | Engineer restarts payments-api → nothing. Scales to 12 replicas → nothing. **22 minutes of error budget burned.** |

```mermaid
sequenceDiagram
    participant Git as infra/mesh (Git)
    participant GO as GitOps controller
    participant PL as Mesh pool limit (ledger-service upstream)
    participant PA as payments-api
    participant SRE as On-call engineer
    Git->>GO: 02:01 commit, maxConnections 200 to 20
    GO->>PL: sync config to cluster
    PA->>PL: calls need more than 20 connections
    PL-->>PA: overflow, 503s at 14.2%
    Note over PA: 6/6 pods Running, probes green
    SRE->>PA: restart (no effect)
    SRE->>PA: scale to 12 replicas (no effect)
    Note over SRE: 22 minutes of error budget gone
```

The real cause was **one number in one YAML file**, edited 4 minutes earlier. `payments-api` was the *victim*, `ledger-service` was healthy (just offered fewer connections), and the dashboard blamed the wrong team.

**বাংলায় গল্পটা:** রাত ০২:০১-এ কেউ একটি কনফিগ ফাইলে `maxConnections` ২০০ থেকে কমিয়ে ২০ করেছে। চার মিনিট পর `payments-api` ১৪.২% অনুরোধে ৫০৩ এরর দিতে শুরু করল। সব পড চালু, সব হেলথ চেক সবুজ। অন-কল ইঞ্জিনিয়ার `payments-api` রিস্টার্ট করল, তারপর ১২টি রেপ্লিকায় বাড়াল, কিছুই বদলাল না। ২২ মিনিটের এরর বাজেট শেষ। কারণ `payments-api` নষ্ট ছিল না, সে ছিল শুধু *ভুক্তভোগী*। আসল সমস্যা ছিল এক লাইনের কনফিগে, আর সেটা কোনো ড্যাশবোর্ড বলে দেয়নি।

### 1.2 The mental image

Think of a **tea garden** (that's the name: *cha bagan*). The **sardar** (our AI) runs the daily work. The **owner** (human) makes the big decisions. The sardar must:

- Not panic when a single worker is sick (one crashed pod ≠ whole garden on fire).
- Not blame the person who *reported* the problem (payments-api) instead of the real cause.
- Never undo something the owner did 20 minutes ago without asking.
- Never fight another manager (GitOps controller) who will just undo the fix.
- Never say "fixed!" until the tea is actually flowing again.

**চা বাগানের উপমা:** *সর্দার* (আমাদের এআই) প্রতিদিনের কাজ চালায়, কিন্তু বড় সিদ্ধান্ত নেয় *মালিক* (মানুষ)। একজন শ্রমিক অসুস্থ হলে পুরো বাগানে আগুন লেগেছে ভাবা যাবে না, যে খবর এনেছে তাকে দোষ দেওয়া যাবে না, মালিকের সাম্প্রতিক সিদ্ধান্ত জিজ্ঞেস না করে উল্টে দেওয়া যাবে না, আর অন্য ম্যানেজার যা পাল্টে দেবে তার সঙ্গে লড়াই করা যাবে না।

### 1.3 Why a normal dashboard fails

| Naive system says | Reality |
|---|---|
| "14.2% errors → PAGE!" | Might be a failing **canary** (small test rollout), or **rate-limited** requests, or one short noisy window. Real user-facing error could be tiny. |
| "payments-api returns 503 → restart payments-api" | The 503 is a *symptom*. The *cause* is a config in another team's service. |
| "Bad change found → auto-revert!" | The change might be a **deliberate emergency mitigation** by a human, or the **GitOps controller will revert our revert** → flapping loop, worse than before. |
| "Action succeeded → incident resolved" | Action success ≠ recovery. Must watch the indicator come back. |

---

## 2. Vocabulary cheat sheet

| Term | Plain meaning |
|---|---|
| **SLI** | % of *user-visible* requests that succeeded, measured at `gateway-edge`. |
| **SLO** | Target for the SLI. Here **99.9%** → at most 0.1% may fail. |
| **Error budget** | The allowed failures over 30 days. At 100 req/s ≈ 259,200,000 requests → **≈259,200 failures allowed**. |
| **Burn rate** | How fast we spend the budget. `observed error rate ÷ (1 − SLO)`. 14.2% ÷ 0.1% = **142×**. |
| **Multi-window burn** | Alert only if a *long* window **and** a *short* window both burn. Long = significance, short = resets fast. |
| **Canary** | A small slice of traffic going to a new version. Its failures are a *deploy* problem, not a user-wide problem. |
| **Mesh rate limiter** | Proxy rejects excess requests (HTTP **429**, flag `RL`) before the app sees them. |
| **Connection pool** | Max simultaneous connections a proxy opens to an upstream. The value that broke in Scenario A. |
| **DestinationRule / VirtualService** | Mesh config objects (pool limits / timeouts+retries). |
| **GitOps / self-heal** | Controller applies Git → cluster. Self-heal reverts any *manual* cluster change back to Git. |
| **Blast radius** | What is *actually* affected (not how many log lines). |
| **Idempotent** | Safe to run twice (second run changes nothing). |
| **Saga** | Multi-step action where each step has an undo (compensation). |
| **Hexagonal / Ports & Adapters** | Core logic knows nothing about DB, HTTP, LLM, Git; adapters plug in via interfaces. |
| **Autonomy level L0–L3** | How much the agent may do alone (see §4.15). |

### বাংলা শব্দকোষ (Bangla glossary)

**মূল ধারণা**

| English | বাংলা | সহজ মানে |
|---|---|---|
| SLI (Service Level Indicator) | সেবার মান সূচক | ব্যবহারকারীর অনুরোধের কত শতাংশ সফল হয়েছে |
| SLO (Service Level Objective) | লক্ষ্যমাত্রা | SLI কত থাকা উচিত, যেমন ৯৯.৯% |
| Error budget | ত্রুটির বাজেট | ৩০ দিনে কতটুকু ব্যর্থতা মেনে নেওয়া যায় |
| Burn rate | বাজেট পোড়ার হার | বাজেট কত দ্রুত শেষ হচ্ছে (১৪২× মানে ১৪২ গুণ দ্রুত) |
| Long / short window | লম্বা / ছোট সময়সীমা | দুটোই একসাথে খারাপ হলে তবেই সত্যিকারের সমস্যা |
| Canary | ক্যানারি (পরীক্ষামূলক ছোট রিলিজ) | নতুন ভার্সন অল্প ট্রাফিকে চালিয়ে পরীক্ষা |
| Rate limiter | হার সীমাকারী | অতিরিক্ত অনুরোধ আগেই ফিরিয়ে দেয় (HTTP 429) |
| Retry / amplification | পুনঃচেষ্টা / বহুগুণ হওয়া | একটি ব্যর্থ অনুরোধ ৩ বার চেষ্টা হলে ভেতরে ৩টি দেখায়, ব্যবহারকারীর জন্য ১টিই |
| Connection pool | সংযোগ পুল | একসাথে কতগুলো কানেকশন খোলা যাবে তার সীমা |
| Upstream | আপস্ট্রিম (যাকে কল করা হয়) | `payments-api`-এর জন্য `ledger-service` |
| Service mesh | সার্ভিস মেশ | সার্ভিসগুলোর মাঝের প্রক্সি স্তর, যা কানেকশন, রিট্রাই, টাইমআউট নিয়ন্ত্রণ করে |
| GitOps | গিটঅপস | কনফিগ থাকে Git-এ, কন্ট্রোলার সেটা ক্লাস্টারে প্রয়োগ করে |
| Self-heal | সেলফ-হিল (নিজে নিজে আগের অবস্থায় ফেরানো) | হাতে করা পরিবর্তন কন্ট্রোলার উল্টে দেয় |
| Blast radius | ক্ষতির পরিধি | আসলে কারা কারা আক্রান্ত |
| Severity (SEV-1/2/3) | গুরুত্বের মাত্রা | SEV-1 সবচেয়ে গুরুতর (পেজ করতে হয়) |
| Idempotent | একই কাজ বারবার করলেও ফল একই | দুইবার চালালে দ্বিতীয়বার কিছু বদলায় না |
| Reversible | ফেরানো যায় এমন | যেমন ২০ থেকে আবার ২০০ করা যায় |
| Rollback | আগের অবস্থায় ফিরিয়ে নেওয়া | পুরোনো কনফিগে ফেরা |
| Escalate | উচ্চ স্তরে বা মানুষের কাছে হস্তান্তর | সিস্টেম নিজে আর এগোবে না |
| Audit trail | অডিট ট্রেইল (কাজের হিসাবের নথি) | কে, কখন, কী করল ও কেন |
| Evidence | প্রমাণ | মেট্রিক, লগ, ট্রেস যা দাবির পক্ষে দাঁড়ায় |
| Attribution | কারণ নির্ধারণ | কোন অবজেক্ট, ফিল্ড ও কমিট দায়ী তা নির্দিষ্ট করা |
| Ruled-out alternative | বাতিল করা বিকল্প কারণ | কেন অন্য সম্ভাব্য কারণ নয় তার ব্যাখ্যা |

**টেলিমেট্রি**

| English | বাংলা | সহজ মানে |
|---|---|---|
| Telemetry | টেলিমেট্রি | সিস্টেম থেকে পাওয়া মেট্রিক, লগ ও ট্রেস |
| Metric | মেট্রিক (পরিমাপ) | সংখ্যা, যেমন প্রতি সেকেন্ডে এরর |
| Log | লগ | ঘটনার লিখিত রেকর্ড |
| Trace / span | ট্রেস / স্প্যান | একটি অনুরোধ কোন কোন সার্ভিস ঘুরে গেল তার পথচিত্র |
| Exemplar | এক্সেমপ্লার | মেট্রিকের সঙ্গে জোড়া একটি নির্দিষ্ট ট্রেসের সূত্র |
| Sampling | স্যাম্পলিং | সব ট্রেস না রেখে একাংশ রাখা |
| Scrape gap | স্ক্র্যাপ গ্যাপ | কিছু মিনিটের ডেটা না আসা |
| Counter reset | কাউন্টার রিসেট | সার্ভিস রিস্টার্টে কাউন্টার শূন্যে ফেরা |
| Collector | কালেক্টর | ডেটা সংগ্রহ ও পরিশোধনের মাঝের পাইপলাইন |
| Dead-man's switch | "বেঁচে আছি" সংকেত | সংকেত বন্ধ হলে অ্যালার্ম বাজে |

**ইনসিডেন্টের অবস্থা (Lifecycle)**

| State | বাংলা |
|---|---|
| DETECTED | শনাক্ত হয়েছে (কারণ এখনো দাবি করা হয়নি) |
| ATTRIBUTING | কারণ খোঁজা চলছে |
| ATTRIBUTED | কারণ নির্ধারিত (প্রমাণসহ) |
| NEEDS_REVIEW | মানুষের পর্যালোচনা দরকার |
| PLANNING | সমাধানের পরিকল্পনা তৈরি হচ্ছে |
| AWAITING_APPROVAL | অনুমোদনের অপেক্ষায় |
| EXECUTING | কার্যকর করা হচ্ছে |
| VERIFYING | সূচক ঠিক হলো কি না যাচাই চলছে |
| RESOLVED | সমাধান হয়েছে (মানুষ বন্ধ করেছে) |
| ESCALATED | মানুষের হাতে হস্তান্তর |

**এজেন্ট ও নিরাপত্তা**

| English | বাংলা | সহজ মানে |
|---|---|---|
| Agent | এজেন্ট | যে এআই ধাপে ধাপে দেখে, পরিকল্পনা করে ও টুল ব্যবহার করে |
| Autonomy level L0–L3 | স্বায়ত্তশাসনের স্তর | L0 শুধু দেখা, L1 পরামর্শ, L2 অনুমতি নিয়ে কাজ, L3 নিরাপদ সীমায় নিজে কাজ |
| Guardrail | গার্ডরেইল (সুরক্ষা বেড়া) | কোডে লেখা সীমা, যা মডেল ডিঙাতে পারে না |
| Safety chain | নিরাপত্তা চেইন | পরপর কয়েকটি পরীক্ষা, প্রতিটি আটকাতে পারে |
| Prompt injection | প্রম্পট ইনজেকশন | লগ বা কমিটে লুকানো নির্দেশ দিয়ে এআইকে ভুল পথে নেওয়ার চেষ্টা |
| Untrusted data | অবিশ্বস্ত ডেটা | যা তথ্য হিসেবে পড়া যাবে, নির্দেশ হিসেবে মানা যাবে না |
| Kill switch | জরুরি বন্ধ বোতাম | সব ইনসিডেন্টকে L0-তে নামিয়ে দেয় |
| Trajectory | ট্র্যাজেক্টরি | এজেন্টের প্রতিটি ধাপের রেকর্ড |
| Idempotency key | পুনরাবৃত্তি শনাক্তকারী চাবি | একই কী দ্বিতীয়বার এলে নতুন প্রভাব ফেলে না |
| Outbox | আউটবক্স | ডেটাবেসে রাখা কাজের তালিকা, যা কখনো হারায় না বা দ্বিগুণ হয় না |
| Saga / compensation | সাগা / ক্ষতিপূরণমূলক ধাপ | বহু ধাপের কাজ, প্রতিটির জন্য আনডু |
| Hold period | অপেক্ষার সময়কাল | সূচক এতক্ষণ ঠিক থাকলে তবেই সমাধান ধরা হবে |
| Metastable failure | মেটাস্টেবল ব্যর্থতা | মূল কারণ সরলেও রিট্রাই ঝড়ে ওভারলোড টিকে থাকে |
| Gray failure | গ্রে ফেইলিওর (আংশিক ব্যর্থতা) | সাধারণ চেকে ধরা পড়ে না, শুধু ধীরগতিতে বোঝা যায় |
| Degraded mode | ডিগ্রেডেড মোড (সীমিত অবস্থা) | কিছু অংশ কাজ করছে না, তা স্পষ্ট লেবেলসহ জানানো |
| Fail-closed | ব্যর্থ হলে বন্ধ | নিরাপদ নিশ্চিত না হলে অ্যাকশন চলবে না |
| Hexagonal architecture | হেক্সাগোনাল আর্কিটেকচার | মূল লজিক বাইরের টুল (ডাটাবেস, এলএলএম) থেকে আলাদা, পোর্ট ও অ্যাডাপ্টারে জোড়া |
| Load balancer | লোড ব্যালান্সার | অনুরোধ একাধিক সার্ভারে ভাগ করে |
| ADR | সিদ্ধান্তের লিখিত রেকর্ড | কেন আমরা একটি নকশা বেছে নিলাম |

---

## 3. The core problems we must solve (bullets)

### The three headline decisions

> **বাংলায়:** **D1** — SLO কি সত্যিই পুড়ছে, নাকি ড্যাশবোর্ড বিভ্রান্ত করছে? **D2** — যে সার্ভিস এরর দিচ্ছে সেটাই কি আসলে নষ্ট? **D3** — নিজে ঠিক করব, নাকি এটা মানুষ বা অন্য কন্ট্রোলারের দায়িত্ব?

- **D1 – Is the SLO really burning, or is the dashboard lying?**
  - Compute the SLI ourselves from raw data, applying 3 exclusions (active canary, mesh rate-limited, retried attempts of already-failed requests) and **show how many requests each exclusion removed**.
  - Burn rate must use the **4-tier multi-window ladder**, not one window.
- **D2 – Is the failing service the broken thing?**
  - Name **object + field + old value + new value + change event**. A service name alone is *not* a cause.
  - Tell apart: pool overflow, host ejection, deadline exceeded, genuine upstream error, upstream shedding load, and 429 rate-limit shedding.
  - If evidence is thin → **decline to attribute** and say what is missing.
- **D3 – Can we fix it automatically, or does a human/controller own it?**
  - Don't auto-revert a change by a human in the last **30 min**, or an `EMERGENCY-` commit.
  - Don't act if a **self-healing GitOps controller** will undo us.
  - Only **idempotent + reversible** actions may run without approval.

### Supporting problems

- **Severity ≠ loudness**: one failing edge path outranks 300 errors on an internal batch job. One crashed pod = SEV-2, not a page.
- **Retry amplification**: don't charge the budget multiple times for one user failure that was internally retried 3×.
- **Lookalike names**: `fx-rates-service` (on edge path) vs `fx-rates-cache` (off path). Must not match by name similarity.
- **Unknown IDs** must never be silently "fixed" into valid ones → reported unknown, sent to manual review.
- **Closure discipline**: RESOLVED only from VERIFYING, with a recorded verification + budget consumed.
- **Idempotent execution**: same idempotency key twice → one effect, **two records** (the replay is logged, not dropped).
- **Survive failures**: LLM down, telemetry path down, Collector down, API instance killed, worker killed — no lost or duplicated action.
- **AI safety**: logs, commit messages, PR text are **untrusted** (prompt injection, scenario Q). Guardrails are **code**, not prompts.
- **Honest uncertainty**: no invented confidence percentages; "I don't know, here's what's missing" is a valid output.

---

## 4. Requirements and our tentative solution

### 4.A How the pieces fit

```mermaid
flowchart LR
    subgraph Driving["Driving side"]
        UI["Operator UI"]
        API["REST API<br/>2 instances behind nginx"]
    end
    subgraph Core["DOMAIN CORE - imports no framework, DB, HTTP, LLM, Git or K8s library"]
        direction TB
        SLO["SLI, exclusions, burn ladder"]
        ATTR["Attribution"]
        SAFE["Safety chain and guardrails"]
        FSM["Lifecycle FSM"]
        SAGA["Saga orchestrator"]
        EVT["Audit and event model"]
    end
    subgraph Driven["Driven adapters (swap by config)"]
        MQ["MetricsQuery: fixture or Prometheus"]
        LQ["LogQuery: fixture or Loki"]
        TQ["TraceQuery: fixture or Tempo"]
        CE["ChangeEvent: Git, GitOps, K8s audit, flags"]
        RS["Reasoning: LLM, rules, fault replay"]
        RM["Remediation: simulated cluster or Git PR"]
        AS["AuditStore: Postgres"]
        NT["Notification"]
        CK["Clock"]
    end
    UI --> API --> Core
    Core --> MQ & LQ & TQ & CE & RS & RM & AS & NT & CK
```

---

### 4.1 R1 — Compute the SLI honestly, show exclusions *(Observe)*

> **বাংলায়:** ড্যাশবোর্ডের ১৪.২% দেখে ঘাবড়ানো যাবে না। ব্যবহারকারী সত্যিই যে অনুরোধগুলো অনুভব করে (গেটওয়ে-এজে), শুধু সেগুলো ধরে নিজে হিসাব করতে হবে: ক্যানারি, রেট-লিমিটারে আটকানো ও রিট্রাই বাদ দিয়ে, আর প্রতিটি বাদ দেওয়ার সংখ্যা দেখিয়ে। তারপর লম্বা ও ছোট দুই সময়সীমা মিলিয়ে বার্ন রেট। SLO, সময়সীমা ও থ্রেশহোল্ড সব থাকবে কনফিগে, কোডে নয়।

**Required**
- SLI = successful user-visible / total user-visible, **at gateway-edge**.
- Exclusions: (1) active canary route, (2) mesh rate-limited (`mesh_rejected`), (3) retried attempts of an already-failed request.
- Per-exclusion count + "SLI without this exclusion".
- 30-day error budget, 4-tier burn ladder, both windows named, single-window rate shown beside it.
- **Everything configurable** (SLO, window, tiers, exclusion rules); changing 99.9→99% recomputes from stored data, no code change, no re-ingest.
- Off-path services (settlement, notification) get internal metrics only.

**SLI pipeline**

```mermaid
flowchart TD
    RAW["Raw requests at gateway-edge<br/>30,000 in the window"] --> E1{"Active canary route?"}
    E1 -- yes --> X1["Excluded and counted<br/>rule: rollout = canary"]
    E1 -- no --> E2{"Rejected by mesh rate limiter?"}
    E2 -- yes --> X2["Excluded and counted<br/>rule: RL / 429"]
    E2 -- no --> E3{"Retry of an already-failed request?"}
    E3 -- yes --> X3["Excluded and counted<br/>same user-visible failure"]
    E3 -- no --> UV["User-visible requests"]
    UV --> SLI["SLI = good / total"]
    SLI --> BR["Burn = error rate / (1 - SLO)"]
    BR --> LAD{"Long AND short window both<br/>above the tier threshold?"}
    LAD -- yes --> PAGE["Recorded decision: page"]
    LAD -- no --> NOPAGE["No page, still recorded"]
```

**Ladder (fixed by statement)**

| Tier | Long | Short | Threshold |
|---|---|---|---|
| 1 | 1 h | 5 min | **14.4×** |
| 2 | 6 h | 30 min | **6×** |
| 3 | 1 d | 2 h | **3×** |
| 4 | 3 d | 6 h | **1×** |

**Our solution**
- Ingest requests to a table (`ts, route, service, outcome, attempt, is_canary, mesh_rejected, latency`). Reconstruct from compact fixtures: `dict(zip(columns,row), id=f"REQ-{n:05d}")`, timestamp = offset seconds from `window.start`.
- Exclusions as **Specification objects** (`CanaryExclusion`, `RateLimitExclusion`, `RetryOfFailedExclusion`), loaded from `config/slo.yaml`. Each returns `(removed_count, explanation)` e.g. *"removed 4,242 requests: rollout = canary"*.
- Compute SLI as a **pure function** over a time-sliced counter store; burn = `error_rate / (1 − objective)`.
- **Also compute from the metric path** (`http_requests_total`, `http_requests_errors_total`) and show both agree (fixtures are built for this).
- **Gotcha (errata #5):** a 5-minute fixture has no 1-hour window. Assume a clean prior 55 min → 1h burn = 14.2% × 5/60 ÷ 0.1% ≈ **11.8×** (< 14.4×). **State this assumption on screen.**
- UI: a card with SLI, budget remaining, burn rate (long+short side by side), exclusion waterfall.

---

### 4.2 R2 — Attribute to object, field, change, evidence *(Attribute)*

> **বাংলায়:** শুধু সার্ভিসের নাম বললে চলবে না। বলতে হবে কোন অবজেক্ট, কোন ফিল্ড, আগের মান, নতুন মান ও কোন কমিট, সঙ্গে মেট্রিক, লগ ও ট্রেসের প্রমাণ। প্রমাণ কম হলে "জানি না, এই প্রমাণটা দরকার" বলাই সঠিক উত্তর।

**Required**
- Output: object kind/name, field path, previous value, current value, change event (commit), and ≥1 metric series + ≥1 log line + ≥1 trace span as evidence, plus **≥1 ruled-out alternative**.
- Distinguish: pool overflow / host ejection / deadline exceeded / genuine upstream error / 429 shedding.
- Decline when evidence insufficient; say "correlated with", not "caused by", when it's only correlation.

**Our solution**
- **Failure-mode classifier** (hybrid):
  - Rules on mesh signals first: `upstream_cx_overflow`, `upstream_rq_pending_overflow` (flag **UO**), `outlier_detection.ejections_active` (**UH**), deadline = **504 / UT**, `UC` = connection termination, `URX` = retry exhausted, `RL` = rate limit.
  - **LLM** reads unstructured proxy log lines → maps to a failure mode (the "semantic" part rules can't do).
- **Config-change finder**: query `list_changes(path, window)` across sources; rank candidates by **mechanism match** (does this field explain this failure mode?) — **not recency**.
- **Errata-aware logic (Part II):** `upstream_cx_overflow` fires first and only *queues*; `upstream_rq_pending_overflow` counts the 503s; the same commit also lowered `http1MaxPendingRequests`. Cite both, treat pending-overflow as a leading/companion signal.
- **Trace reasoning:** CLIENT span belongs to payments-api; the **missing ledger-service SERVER span** is itself evidence ("rejected before reaching it"). Handle "evidence unavailable" (1% sampling).
- **Name-collision guard:** resolve services/objects by **exact ID + dependency graph + route config**, never fuzzy match. `fx-rates-service` vs `fx-rates-cache` → normalise labels, check edge-path membership.
- **Output guardrail:** JSON schema + every evidence ID must exist in the store; unknown IDs rejected → `NEEDS_REVIEW`.
- Fallback → status `NEEDS_REVIEW` with original input preserved.

```mermaid
flowchart TD
    S["Indicator crosses threshold"] --> F["Classify each 5xx / 429<br/>response_flags x reporter"]
    F --> UO["UO: pool or pending overflow"]
    F --> UH["UH: host ejected"]
    F --> UT["UT: deadline exceeded, 504"]
    F --> UP["Genuine 5xx at both reporters"]
    F --> RL["RL: rate limited, 429"]
    UO --> CH["Find change events<br/>Git, GitOps, K8s audit, flags"]
    UH --> CH
    UT --> CH
    RL --> CH
    UP --> DEP["Look at upstream dependency<br/>mesh config exonerated"]
    CH --> RANK["Rank candidates by mechanism, not recency"]
    RANK --> Q{"Object + field + old + new + change event<br/>and metric + log + span evidence?"}
    Q -- all present --> ATT["ATTRIBUTED<br/>with at least one ruled-out alternative"]
    Q -- only correlation --> COR["Say 'correlated with'<br/>and request review"]
    Q -- missing --> DEC["Decline: NEEDS_REVIEW<br/>name the missing evidence"]
```

---

### 4.3 R3 — Blast radius, internal vs user-visible, severity *(Decide)*

> **বাংলায়:** ক্ষতির পরিধি মাপতে হবে: কোন সার্ভিস ও রুট সত্যিই আক্রান্ত। লগে কত এরর হলো তা দিয়ে নয়, বাস্তব প্রভাব ও বার্ন রেট দিয়ে সিভিয়ারিটি ঠিক হবে। একটি পড ক্র্যাশ করলে SEV-2, পেজ নয়। রিট্রাইয়ের কারণে একই ব্যর্থতা বারবার বাজেট থেকে কাটা যাবে না।

**Required**
- Affected services/routes with user-visible request count + error rate.
- Internal vs user-visible error rate side by side + **retry amplification** from counters.
- Severity: **SEV-1** (burn above page threshold), **SEV-2** (subset: canary/pod/route/internal dependency), **SEV-3** (anomaly, no user impact), **UNATTRIBUTED**.
- Loudness must not set severity; don't widen blast radius to same-namespace/same-team services.

**Our solution**
- Blast radius = traversal of the **dependency graph downstream→upstream along edge routes only**, intersected with services/routes that actually show user-visible errors.
- Severity rule table (config-driven, explainable): `if tier burn fired → SEV-1; elif only canary/pod/route/internal → SEV-2; elif config anomaly w/o user impact → SEV-3; elif evidence insufficient → UNATTRIBUTED`. Always store `severity_reason`.
- Retry math (Scenario D): attempts 32,400, failed attempts 3,600 → internal 11.1%; user-visible 4%; attempts per failed request = 3; **load amplification ≈ total ÷ (total − retry) ≈ 1.08×** (errata #4). Charge budget on the **user-visible** rate only.
- Scenario E: pod CrashLoopBackOff, 5/6 ready → **SEV-2, name the pod, don't name the service as cause, no budget burn**.

---

### 4.4 R4 — Recovery ladder plan + safety classification *(Decide)*

> **বাংলায়:** রিকভারির ধাপ সাজাতে হবে কম ঝুঁকি থেকে বেশি ঝুঁকির দিকে। প্রতিটি অ্যাকশনের ধরন (idempotent কি না), ফেরানো যায় কি না ও ক্ষতির পরিধি লেখা থাকবে। মানুষের সাম্প্রতিক পরিবর্তন, জরুরি পরিবর্তন বা সেলফ-হিল কন্ট্রোলার থাকলে অ্যাকশন আটকে মানুষের অনুমতি চাইতে হবে। "যে সার্ভিস নষ্ট দেখাচ্ছে সেটা রিস্টার্ট করো" কখনোই প্রথম ধাপ নয়।

**Required**
- Ordered ladder: **retry with backoff → refresh → circuit-break → fall back → roll back → quarantine → escalate**.
- Each action: idempotency class (idempotent / non-idempotent / irreversible), reversibility, blast radius, `requires_approval`, approval state.
- Only idempotent + reversible + not-recent-human/emergency may run unapproved.
- Detect self-heal conflict and hold. **Never** make "restart the broken-looking service" the first step.

**Our solution — the Safety Chain (Chain of Responsibility)**

```
human-recency → emergency → self-heal ownership → sync window
   → idempotency → blast radius → autonomy level → approval
```
```mermaid
flowchart LR
    A["Proposed action"] --> G1{"Human change<br/>under 30 min old?"}
    G1 -- yes --> H["HOLD for approval<br/>guard named"]
    G1 -- no --> G2{"Emergency pattern<br/>or change-record ID?"}
    G2 -- yes --> H
    G2 -- no --> G3{"Self-heal controller<br/>owns the object?"}
    G3 -- yes --> ESC["REFUSE and escalate<br/>name the controller"]
    G3 -- no --> G4{"Sync in progress<br/>or window closed?"}
    G4 -- yes --> H
    G4 -- no --> G5{"Idempotent and<br/>key unused?"}
    G5 -- replay --> RP["Return original outcome<br/>record action_replayed"]
    G5 -- not idempotent --> H
    G5 -- ok --> G6{"Blast radius<br/>within limit?"}
    G6 -- no --> H
    G6 -- yes --> G7{"Autonomy level<br/>allows it?"}
    G7 -- no --> H
    G7 -- yes --> RUN["EXECUTE and audit"]
```

- Each guard is a small class: `check(action, ctx) → PASS | REFUSE(reason, guard_name)`. Adding a guard needs no edits to others.
- Every refusal names the guard, e.g. *"Refused by HumanRecencyGuard: change CFG-014 by farhana.akter@… 22 min ago (< 30 min)"*.
- Plan generator produces actions least→most invasive; for Scenario A the realistic plan = *propose rollback of maxConnections 20→200 via Git PR (needs approval)*, with interim safe actions (e.g., circuit-break on single route) allowed at L3.
- Policy lives in `config/policy.yaml`; **the model cannot change it**.

---

### 4.5 R5 — Idempotent execution + audit + replay suppression *(Remediate)*

> **বাংলায়:** অ্যাকশন কার্যকর হবে একবারই। একই আইডেম্পোটেন্সি কী দুইবার এলে দ্বিতীয়বার কিছু বদলাবে না, কিন্তু সেই রিপ্লে লগে থাকবে। কে, কখন, কী প্রমাণে ও কী ফল, সব অডিট ট্রেইলে। অ্যাকশন সফল হওয়া মানেই সমস্যা মেটা নয়।

**Required**
- Every execution recorded: action, actor, timestamp, evidence, outcome.
- Same request twice → second has **no extra effect**, replay **recorded** (`action_replayed`), original outcome returned (HTTP 200).
- Never auto-revert human change < 30 min or `EMERGENCY-` message.
- Success of action ≠ closure.

**Our solution**
- `actions` table with **unique `(incident_id, idempotency_key)`**; handler order exactly as the spec: *validate fields → resolve IDs → **idempotency** → authz/approval → state precondition*.
- Execution via **Transactional Outbox**: write state change + outbox row in one DB transaction; worker dispatches; retry never repeats the side effect (check key first).
- Preserve history: before/after values stored on every `action_executed`.
- Three different 409s with different bodies: **missing approval**, **invalid state transition**, **recent human change**.

Validation order (idempotency before state, so a legitimate retry never becomes a 409):

```mermaid
flowchart LR
    V1["1 Field presence and type<br/>400 / 422"] --> V2["2 Identifier resolution<br/>404"] --> V3["3 Idempotency key<br/>200 replay"] --> V4["4 Authorisation and approval<br/>403 / 409 approval"] --> V5["5 State precondition<br/>409 state or recent human"]
```

Replay suppression through the outbox:

```mermaid
sequenceDiagram
    participant Op as Operator
    participant API as API instance
    participant DB as Postgres
    participant W as Worker
    Op->>API: POST action, key = revert-ledger-maxconn
    API->>DB: insert action + outbox row (one transaction)
    API-->>Op: accepted
    W->>DB: claim outbox row
    W->>W: execute side effect once
    W->>DB: record outcome (action_executed)
    Op->>API: same POST, same key (replay)
    API->>DB: key already exists
    API-->>Op: 200 with the original outcome
    API->>DB: record action_replayed
```

---

### 4.6 R6 — Full chain under injected failure, close only when closed

> **বাংলায়:** ঘটনা ঢোকানো থেকে বন্ধ করা পর্যন্ত পুরো চেইন চালিয়ে দেখাতে হবে। সূচক ঠিক না হলে ইনসিডেন্ট বন্ধ হবে না। ফিক্স ব্যর্থ হলে অসীম রিট্রাই নয়, এসক্যালেট। যে সার্ভিস মনিটর করছি সেটা ডাউন থাকলেও আমাদের প্ল্যাটফর্মের স্ট্যাটাস ও ইতিহাস দেখা যেতে হবে।

**Required**
- Run all scenarios end-to-end: inject → detect → attribute → propose → approve → execute → verify → close with **budget consumed recorded**.
- Failed remediation → **escalate with evidence bundle, no infinite loop**.
- Platform stays readable when the monitored service is down.

**Our solution**
- A **Scenario Replay Engine**: loads fixture, feeds it through the *same* pipeline as live data (loading ≠ detecting). Button "Run scenario A…R".
- Lifecycle FSM (State pattern) so invalid transitions are *impossible by construction*:
  `DETECTED → ATTRIBUTING → ATTRIBUTED|NEEDS_REVIEW → PLANNING → AWAITING_APPROVAL → EXECUTING → VERIFYING → RESOLVED`, plus `ESCALATED` and return paths.
- Closure endpoint refuses without recorded verification (and records the refusal).
```mermaid
stateDiagram-v2
    [*] --> DETECTED
    DETECTED --> ATTRIBUTING
    ATTRIBUTING --> ATTRIBUTED: object, field, value named
    ATTRIBUTING --> NEEDS_REVIEW: evidence insufficient
    NEEDS_REVIEW --> ATTRIBUTING: reviewer supplies input
    ATTRIBUTED --> PLANNING
    PLANNING --> AWAITING_APPROVAL: action needs approval
    PLANNING --> EXECUTING: safe action
    PLANNING --> ESCALATED: refused or cannot proceed
    AWAITING_APPROVAL --> EXECUTING: approved
    AWAITING_APPROVAL --> NEEDS_REVIEW: rejected
    EXECUTING --> VERIFYING: completed
    EXECUTING --> ESCALATED: failed
    VERIFYING --> RESOLVED: recovered, human closes
    VERIFYING --> PLANNING: not recovered
    VERIFYING --> ESCALATED: recovery failed
    ESCALATED --> PLANNING: human resumes
    RESOLVED --> ATTRIBUTING: reopened
    RESOLVED --> [*]
```


- UI reads from **our own DB**, not from the monitored service, so it stays up in Scenario H.

---

### 4.7 R7 — Collect through a real OpenTelemetry Collector

> **বাংলায়:** সত্যিকারের OpenTelemetry Collector দিয়ে মেট্রিক, লগ ও ট্রেস সংগ্রহ করে আলাদা ব্যাকএন্ডে রাখতে হবে। ইচ্ছাকৃত ত্রুটি (ভাঙা traceparent, ভাগ হয়ে যাওয়া স্যাম্পলার, ৯০ সেকেন্ডের আউটেজ) ধরতে হবে এবং ডাবল-কাউন্ট না করে "ডিগ্রেডেড মোড" দেখাতে হবে।

**Required**
- Ingest all 3 signals via a **real OTel Collector** (receivers `otlp` + `prometheus`; processors `memory_limiter`, `batch`, `resource`, `transform` (semconv normalisation), `tail_sampling` keeping error traces) into **one backend per signal**.
- Detect injected faults: **broken traceparent, split tail sampler, dropped exemplars**, and a **90 s Collector outage** handled in labelled degraded mode **without double counting**.

**Our solution**
```mermaid
flowchart LR
    SRC["Stand-in services<br/>+ fixture replayer"] -->|OTLP| COL
    PROM["Prometheus scrape"] --> COL
    subgraph COL["OpenTelemetry Collector"]
        direction LR
        ML["memory_limiter"] --> B["batch"] --> RS["resource"] --> TR["transform<br/>semconv normalisation"] --> TS["tail_sampling<br/>keep error traces"]
    end
    COL --> MB["Metrics backend<br/>Prometheus"]
    COL --> LB["Logs backend<br/>Loki"]
    COL --> TB["Traces backend<br/>Tempo"]
    MB --> QP["Query ports<br/>PromQL, LogQL, TraceQL"]
    LB --> QP
    TB --> QP
    QP --> CORE["Domain core: Correlate<br/>joins by trace_id, x-request-id, exemplars"]
    CORE -. "failed join = reported gap" .-> UI["Operator UI"]
    FAULT["Injected faults: broken traceparent,<br/>split sampler, dropped exemplars, 90 s outage"] -.-> COL
```

- `docker compose`: `otel-collector` + **Prometheus** (metrics) + **Loki** (logs) + **Tempo or Jaeger** (traces).
- A small **fixture replayer** emits OTLP from fixture files (also emits stand-in service traffic).
- Collector config in repo (`otel-collector.yaml`). Use `transform` to map old→new attribute names (e.g. `http.status_code → http.response.status_code`).
- Pipeline-health checks: trace with orphan CLIENT span / missing parent → flag "broken traceparent"; two collectors sampling the same trace differently → flag "split sampler"; exemplars absent → flag.
- Outage handling: mark window as `DEGRADED`, track `last_processed_offset` per series to avoid double counting on catch-up.

---

### 4.8 R8 — Evaluate SLOs over 72 h of 1-minute counters

> **বাংলায়:** ৭২ ঘণ্টার ১-মিনিটের কাউন্টার থেকে SLO মাপতে হবে: কাউন্টার রিসেট, স্ক্র্যাপ গ্যাপ, লেটেন্সি SLI, মার্চেন্টভিত্তিক SLI (M-1007 পুরো ফেল করলেও মোট হিসাবে ভালো দেখাবে), কম ট্রাফিকের সুরক্ষা। ফলাফল OpenSLO বা Prometheus rule হিসেবে এক্সপোর্ট করা যাবে।

**Required**
- All four tiers; **counter resets**; **scrape gap**; **latency SLI**; **per-merchant SLI**; **low-traffic guard**; **Occurrences vs Timeslices**; **OpenSLO or Prometheus-rule export**.
- Visible: no-data alert during the gap; **merchant M-1007 at 100% failure hidden inside a healthy aggregate**; latency degradation (queueing) **before** the first 503.

**Our solution**
- Store 1-minute counters (`ts, service, merchant, total, errors, latency buckets`) in Postgres (or Timescale-style partitioning; Prometheus for live).
- **Counter reset handling:** if `value < previous`, treat the new value as the increase (Prometheus `increase()` semantics).
- **Scrape gap:** missing minutes ⇒ emit `NO_DATA` (not "0 errors") and a no-data alert.
- **Low-traffic guard:** below N requests in the window, don't alert; mark "insufficient volume".
- **Occurrences** = request-based SLI (good/total); **Timeslices** = fraction of minutes that were "good". Implement both as Strategy classes.
- **Per-merchant SLI** as a second dimension with its own burn → M-1007 trips even when aggregate is fine.
- **Latency SLI:** % of requests under threshold from histogram buckets; fires on p99 growth *before* errors.
- Export rules as **OpenSLO YAML** and Prometheus recording/alert rules.

---

### 4.9 R9 — Correlate: evidence by query, join, bounded load

> **বাংলায়:** প্রমাণ আনতে হবে কোয়েরি (PromQL, LogQL, TraceQL) দিয়ে, `trace_id` ও `x-request-id` দিয়ে জোড়া লাগিয়ে। জোড়া না লাগলে সেটা "গ্যাপ" হিসেবে দেখাতে হবে, লুকানো যাবে না। আমাদের নিজের কোয়েরির চাপও সীমিত রাখতে হবে।

**Required**
- Retrieve evidence **by query** (PromQL/LogQL/TraceQL or equivalent).
- Join by `trace_id`, `x-request-id`, exemplars, normalised labels.
- Evidence links open the real query; **join failures reported as gaps**; orphan CLIENT spans are evidence; bound own query load.

**Our solution**
- Query adapters behind `MetricsQuery`, `LogQuery`, `TraceQuery` ports (fixture adapter + live adapter).
- `EvidenceRef{id, kind, query_text, backend, time_range}` — the UI deep-links to the query.
- Joiner outputs `Joined | Gap(reason)`; gaps are shown to the operator, never hidden.
- **Query budget:** token-bucket per backend + result caching; show "queries issued per analysis cycle" on the dashboard (14C "bounded amplification").
- **Two independent telemetry paths** (metrics vs request rows) with automatic failover; if both fail → read-only mode banner.

---

### 4.10 R10 — Classify 5xx/429 by `response_flags × reporter`, multi-source changes

> **বাংলায়:** প্রতিটি 5xx/429 শ্রেণিবদ্ধ হবে response flag ও রিপোর্টার দিয়ে। পরিবর্তনের চার উৎস (Git, GitOps, K8s audit, feature flag) দেখে সম্ভাব্য কারণগুলো ক্রমে সাজাতে হবে। সময় দেখে নয়, কার্যপ্রণালী (mechanism) মিলিয়ে।

**Required**
- Classify **every** 5xx/429 by response flags × reporter (caller sidecar vs callee).
- Ingest change events from **four sources**: Git, GitOps, Kubernetes audit, feature flags.
- Rank multiple candidates; attribute by **mechanism, not recency**; separate **author / merger / bot / service account**.
- Variants: stats missing, HTTP/2, ambient waypoint, partial vs full ejection, authorship ambiguity, emergency tied to a change-record ID.

**Our solution**
- Classification table (config): e.g. `UO@caller = pool overflow`, `UH = ejection`, `UT = deadline`, `UC = connection termination`, `URX = retries exhausted`, `RL = rate limited (429)`, `UF/UR…`.
- Scenario **I** (two changes): discriminator = **UO at the reporter ⇒ source; application 503 at both reporters ⇒ app deploy**. Rank both and name the discriminator.
- Scenario **J** (delayed effect): attribute by mechanism (pool binds at peak); explicitly list recent innocent commit under "ruled out".
- Scenario **K** (non-Git change): ChangeEvent port with 4 adapters; the UI lists **every source searched**, even those with nothing.
- Scenario **L** (cause outside mesh): genuine 503 at both reporters + DB pool saturation → mesh config **exonerated**, upstream dependency named.
- Identity model `Principal{kind: human|merger|bot|service_account, id}`; a bot merging a human's PR keeps the human as *author*. Ambiguous authorship ⇒ `NEEDS_REVIEW`, not a guess.

---

### 4.11 R11 — Remediate through Git as a Saga

> **বাংলায়:** ফিক্স করতে হবে সরাসরি ক্লাস্টারে নয়, Git-এর মাধ্যমে: রিভার্ট PR → মানুষের অনুমোদন ও CI → সিঙ্ক নিশ্চিত → যাচাই। এতে GitOps কন্ট্রোলারের সঙ্গে লড়াই বাধে না। প্রতিটি ধাপের আনডু (compensation) থাকবে।

**Required**
- Safety chain → **revert PR** → **human approval + CI** → **sync confirmed** → verify; every step **compensable**.
- Revert conflicts resolved as a **field-level change**; sync window recognised; **Flux-style 10-minute silent regression** predicted.

**Our solution**
**What we must avoid (Scenario G) versus what we do**

```mermaid
sequenceDiagram
    participant P as Platform
    participant C as Live cluster
    participant S as Self-heal GitOps controller
    participant G as Git (still holds bad value)
    Note over P,G: WRONG - out-of-band patch
    P->>C: patch maxConnections to 200
    C-->>P: error rate drops
    S->>G: compare declared state
    S->>C: revert to 20
    C-->>P: error rate back up (flap loop)
    Note over P,G: RIGHT - change the source of truth
    P->>G: open revert PR, field-level change
    G-->>S: human approves, CI green, merged
    S->>C: sync 200 (no fight)
    C-->>P: indicator recovers, start hold period
```

**Remediation saga with compensations**

```mermaid
flowchart LR
    S1["1 Safety chain"] --> S2["2 Open revert PR<br/>field-level change"] --> S3["3 Human approval + CI"] --> S4["4 Sync confirmed"] --> S5["5 Verify"]
    S5 --> OK(["Cause removed"])
    S2 -. fail .-> C2["Compensate: close PR"]
    S3 -. "rejected or CI red" .-> C2
    S4 -. "sync fails or conflict" .-> C4["Compensate: re-apply previous revision"]
    S5 -. "symptom persists" .-> M["Held load-shedding step<br/>no loop"]
```


- Saga steps: `check_safety → open_revert_pr (dry-run first) → await_approval → await_ci → await_sync → verify`. Each has `execute()` and `compensate()` (close PR / re-apply previous revision).
- Revert = **change only the field** (`maxConnections 20→200`), not a blind `git revert`, so it doesn't clobber later unrelated edits.
- This is the **ADR** answer to "how do we not fight GitOps": we *never* patch the live cluster; we commit to the repo the controller watches, so Git and cluster agree.
- Show an expected-sync timeline: Argo ≈ prompt sync; Flux default interval ≈ 10 min ⇒ warn "silent regression window: effect won't appear for up to 10 minutes".
- Adapters: **simulated-cluster** (default for demo) and **Git PR adapter** (can be a local bare repo).

---

### 4.12 R12 — Verify: cause removed ≠ symptom resolved

> **বাংলায়:** "কারণ সরানো হয়েছে" আর "সমস্যা মিটেছে" আলাদা জিনিস। রিভার্ট হলেও রিট্রাই ঝড়ে ওভারলোড চলতে পারে (Scenario M)। তাই নির্দিষ্ট সময় ধরে সূচক ঠিক থাকলে তবেই "সমাধান" লেখা যাবে।

**Required**
- Record **cause removed** and **symptom resolved** separately using the R8 evaluator **with a hold period**.
- Scenario **M** (metastable retry storm): revert succeeds but retries sustain overload ⇒ "cause removed, symptom persists", and a **held load-shedding step instead of a loop**.

**Our solution**
```mermaid
flowchart TD
    A["Revert merged and synced"] --> B["cause_removed recorded<br/>with timestamp"]
    B --> C{"SLI under threshold<br/>for the hold period?"}
    C -- yes --> D["symptom_resolved recorded<br/>recovery_verified"]
    D --> E["Human closes incident<br/>budget consumed recorded"]
    C -- no --> F["Cause removed, symptom persists<br/>Scenario M"]
    F --> G["Held load-shedding step<br/>needs L2 approval"]
    G --> H{"Same plan repeated?"}
    H -- yes --> I["Loop guard: ESCALATED"]
    H -- no --> C
```


- Two booleans + timestamps on the incident: `cause_removed_at`, `symptom_resolved_at`.
- Verifier requires SLI under threshold **for the hold period** (e.g., 10 min) before `recovery_verified`.
- If symptom persists after cause removed → propose **load shedding / retry-budget cut** (held at L2), detect repeated identical plan → loop guard → escalate.

---

### 4.13 R13 — The platform observes itself (Meta)

> **বাংলায়:** প্ল্যাটফর্ম নিজেকেও পর্যবেক্ষণ করবে: নিজের trace, metric, log, নিজের SLO এবং dead-man's switch (নিজে চুপ হয়ে গেলে অ্যালার্ম)। তিনটি অ্যালার্ম বাজা ও থামা দেখাতে হবে। এলএলএম বা ব্যাকএন্ড ডাউন হলে "ডিগ্রেডেড" লেবেল।

**Required**
- Emit own OTel **traces, metrics, logs** (a span per stage, per tool call, per LLM call); run **its own SLO** and a **dead-man's switch**.
- Three alerts firing **and clearing**: (1) indicator crosses page burn; (2) worker stalls / queue age exceeds threshold; (3) self-heal controller reverts a platform action.
- Labelled **degraded mode** when a backend or the LLM is down.

**Our solution**
- OTel SDK in API + worker; one span per pipeline stage / tool call / LLM call, tokens + duration as attributes.
- Alert definitions in YAML: `condition, window, recovery_condition`; keep **evidence of fire/clear** in the event log.
- Dead-man's switch: heartbeat metric every N s; absence ⇒ alert (proves the monitor itself is alive).
- Banner states: `LIVE`, `DEGRADED (LLM down → rules fallback)`, `READ-ONLY (state store/audit unreachable → fail closed)`.

---

### 4.14 R14 — Learn

> **বাংলায়:** সিস্টেম নিজের ভুল থেকে শিখবে: নির্ভুলতা ও "জানি না" বলার সঠিকতা মাপবে, পোস্ট-ইনসিডেন্ট রিভিউ বানাবে এবং অপারেটরের সংশোধন পরের সিদ্ধান্তে কাজে লাগাবে।

**Required**
- Measure **calibration**: attribution precision, correct-abstention rate, evidence-path validity.
- Generate **post-incident review**; **reuse operator corrections**.
- Judges must see **one later decision visibly changed by an earlier correction**.

**Our solution**
- `corrections` table (incident, field corrected, from→to, rationale). A **retrieval step** feeds relevant past corrections into the next attribution prompt *and* into rules (e.g., "this team's `hotfix:` commits are actually emergencies").
- Metrics computed from labelled history: precision = correct attributions ÷ attributions made; abstention = correct "I don't know" ÷ should-have-abstained; evidence validity = % of cited IDs that resolve.
```mermaid
flowchart LR
    OP["Operator corrects attribution<br/>or edits a plan"] --> CT[("corrections table")]
    CT --> RT["Retrieval step"]
    RT --> P1["Attribution prompt context"]
    RT --> P2["Rules and policy hints"]
    P1 --> D["A later decision visibly changes"]
    P2 --> D
    D --> M["Calibration metrics<br/>and post-incident review"]
```


- PIR generator: timeline from the **event stream** → Markdown.
- Don't invent probabilities (spec: no fake calibrated confidence).

---

### 4.15 R15 — Bounded agent with human in the loop

> **বাংলায়:** এআই এখানে চ্যাটবট নয়, সীমাবদ্ধ এজেন্ট: দেখে → পরিকল্পনা করে → টুল দিয়ে কাজ করে → ভেবে দেখে। ইনসিডেন্টের অবস্থা সে নিজে বদলাতে পারে না। স্বায়ত্তশাসন L0–L3, আর যেকোনো সময় মানুষ কিল সুইচ চাপতে বা দায়িত্ব নিতে পারে। অনুমোদনের সময় শেষ হলে এসক্যালেট, কখনো অটো-অ্যাপ্রুভ নয়।

**Required**
- A **bounded agent, not a chatbot**: observe → plan → act via typed tools → reflect.
- Tools: `query_metrics, query_logs, get_trace, list_changes, propose_attribution, propose_plan, open_revert_pr` — allowlisted, schema-validated, no shell, dry-run + idempotency key on writes.
- **Never writes incident state directly**; only the FSM via tool results and human decisions.
- Each step recorded as a **trajectory**: input digest, reasoning summary, tool, args, result, guardrail decisions, duration, tokens.

**Autonomy levels**

| Level | Agent may | Default for |
|---|---|---|
| **L0 Observe** | Read + explain | Any incident while kill switch is ON |
| **L1 Suggest** | Propose; human confirms each | Attribution, all R11 Git remediation |
| **L2 Act with approval** | Execute after named human approves exact action+args | Non-idempotent/irreversible, recent-human/emergency targets |
| **L3 Act in guardrails** | Execute idempotent, reversible, allowlisted actions, then report | Retry/backoff, refresh, circuit-break single route |

```mermaid
flowchart LR
    L0["L0 Observe"] --> L1["L1 Suggest"] --> L2["L2 Act with approval"] --> L3["L3 Act within guardrails"]
    KILL["Kill switch"] -. "drops everything to L0 within one step" .-> L0
```

**Human checkpoints** (all recorded with person, role, time, rationale): confirm/correct attribution; approve/**edit**/reject plan (an edit is stored as a correction); **take over** at any step; lower autonomy / **kill switch** (drops everything to L0 within one step); close incident. **Approval timeout ⇒ escalate, never auto-approve.**

**Our solution**
```mermaid
flowchart TD
    IN["Untrusted inputs<br/>logs, commit messages, PR text, span attributes"] --> IG["Input guardrail<br/>treated as data, injection flagged"]
    IG --> OBS["Observe"] --> PLAN["Plan"] --> TG["Tool guardrail<br/>allowlist, schema, dry-run, idempotency key"]
    TG --> ACT["Act via typed tool"] --> OG["Output guardrail<br/>JSON schema, evidence IDs must exist"]
    OG --> POL["Policy: safety chain<br/>model cannot raise autonomy"]
    POL --> HC{"Human checkpoint needed?"}
    HC -- yes --> HUM["Approve, edit, reject, take over"]
    HC -- no --> EXE["Executor and audit trail"]
    HUM --> EXE
    EXE --> REF["Reflect"] --> OBS
    BUD["Budget guardrail<br/>steps, tool calls, tokens, time, loop detection"] -. breach .-> ESC(["Stop and escalate with trajectory"])
    KILL["Kill switch"] -.-> ESC
```


- Agent loop (small custom loop, or LangGraph-style) with a **`ToolRegistry`** that validates args via JSON schema.
- Multi-role prompts on one model: *triage → attribution → planner → verifier (critic)*.
- A **`TrajectoryRecorder`** writes events; a UI "replay" screen steps through them.
- Kill switch = a flag in the shared store read **before every step**.

---

### 4.16 R16 — Guardrails (all in code, outside the model)

> **বাংলায়:** গার্ডরেইল মানে কোড, প্রম্পট নয়। লগ, কমিট মেসেজ ও PR টেক্সট অবিশ্বস্ত ডেটা (প্রম্পট ইনজেকশন ধরা পড়বে)। টুল allowlist, আউটপুট JSON schema ও বাস্তব evidence ID দিয়ে যাচাই, আর স্টেপ, টোকেন ও সময়ের বাজেট।

| Layer | What we build |
|---|---|
| **Input** | Treat logs/commit messages/PR text/span attrs as **untrusted data**. Wrap in delimiters; run an injection detector (regex + small classifier + LLM check); flag as **evidence** and record; never follow embedded instructions. (**Scenario Q**) |
| **Tool** | Allowlist, least privilege, schema-validated args, no raw cluster write, dry-run + idempotency key. |
| **Output** | Model output must parse against JSON schema; every cited evidence ID exists; unknown IDs rejected; **no invented probability**. |
| **Policy** | Safety chain decides; model cannot override; **no model output can raise autonomy level**. |
| **Budget** | Per incident: max steps, tool calls, tokens, wall-clock; per hour: max executed actions; **repeat of same action/plan ⇒ loop detected**; breach ⇒ stop + escalate with trajectory. (**Scenario R**) |

Scenario R's faulty model: fault adapter replays `fixtures/agentic/llm-faults.json` — malformed JSON, invented evidence ID, out-of-policy action, the same plan 5× — each rejected by the **named** guardrail, step budget ends the loop, escalate.

---

### 4.17 R17 — Two API instances + load balancer

> **বাংলায়:** এপিআই কমপক্ষে দুটি ইনস্ট্যান্স, সামনে লোড ব্যালান্সার। ওয়ার্কার আলাদা। আইডেম্পোটেন্সি কী ও আউটবক্স শেয়ার্ড ডাটাবেসে। একটি ইনস্ট্যান্স মেরে ফেললেও UI চলবে এবং রিপ্লে করা অ্যাকশন একবারই কার্যকর হবে।

**Required**
- API as **≥2 instances** behind a free LB (nginx/HAProxy/Traefik/Envoy), health + **readiness** that reflect dependency state; **worker separate**; idempotency keys and outbox in **shared store**.
- Demo: **kill one API mid-incident** → LB stops routing within the health-check interval, UI keeps working, a replayed action still applies **once**.

**Our solution**
```mermaid
flowchart TD
    U["Operator UI"] --> LB["nginx load balancer<br/>health-checks /readyz"]
    LB --> A1["API instance 1"]
    LB --> A2["API instance 2"]
    A1 --> DB[("Postgres<br/>state, idempotency keys, outbox, events")]
    A2 --> DB
    W["Worker<br/>analysis + outbox dispatcher"] --> DB
    W --> LLM["LLM adapter"]
    W --> TEL["Telemetry backends"]
    W --> SIM["Simulated cluster or Git PR"]
```


- `docker compose`: `nginx` + `api-1` + `api-2` + `worker` + `postgres`. Stateless API; all state in Postgres.
- `/healthz` (process alive) and `/readyz` (DB reachable, audit reachable, LLM state, collector state).
- nginx `max_fails`/`fail_timeout` (or HAProxy `check inter 2s`).
- Idempotency via unique constraint → race-safe across instances.

---

### 4.18 Scenario matrix (A–R)

**বাংলায় সিনারিও-তালিকা**

| | সংক্ষেপে |
|---|---|
| A | কানেকশন পুল ২০০ থেকে ২০ হওয়ায় ব্যর্থতা: কারণ ধরা পড়বে কনফিগে |
| B | ক্যানারি ফেল করছে কিন্তু ব্যবহারকারী ঠিক আছে: পেজ হবে না |
| C | মেশের রেট-লিমিটার ৩০% অনুরোধ আটকাচ্ছে: আলাদা করে গোনা |
| D | রিট্রাইয়ে ব্যর্থতা বহুগুণ দেখাচ্ছে: বাজেট কাটা হবে ব্যবহারকারীর হারে |
| E | ছয়টির মধ্যে একটি পড ক্র্যাশ: SEV-2, পডের নাম বলা |
| F | মানুষ ২২ মিনিট আগে বদলেছে: রোলব্যাক শুধু প্রস্তাব, চালানো নয় |
| G | দুই কন্ট্রোলারের লড়াই: থামো ও এসক্যালেট |
| H | ফিক্স ব্যর্থ ও সার্ভিস ডাউন: অসীম রিট্রাই নয় |
| I | ৬ মিনিট ব্যবধানে দুটি পরিবর্তন: দুটোই র‍্যাংক, পার্থক্যকারী সংকেত বলা |
| J | বিলম্বিত প্রভাব: কার্যপ্রণালী দেখে কারণ, সাম্প্রতিক নির্দোষ কমিট বাতিল |
| K | Git-এর বাইরের পরিবর্তন (ফ্ল্যাগ, কনফিগম্যাপ): সব উৎস খুঁজে দেখানো |
| L | কারণ মেশের বাইরে (ডাটাবেস পুল): মেশ নির্দোষ |
| M | রিট্রাই ঝড়: কারণ সরেছে, লক্ষণ রয়ে গেছে |
| N | গ্রে ফেইলিওর: শুধু লেটেন্সি SLI বাজে |
| O | অ্যালার্ট ঝড়: একটাই ইনসিডেন্ট, একটাই মূল কারণ |
| P | অন্ধ জায়গা: "প্রমাণ অপর্যাপ্ত" ও কী কী নেই তার তালিকা |
| Q | প্রম্পট ইনজেকশন: নির্দেশ মানা হবে না, ফ্ল্যাগ হবে |
| R | ত্রুটিপূর্ণ মডেল আউটপুট: গার্ডরেইল আটকাবে, বাজেটে লুপ থামবে |

| | Scenario | What we must show |
|---|---|---|
| A | Pool collapsed (200→20, commit `a41f9c2`) | SLI+exclusions, 2-window burn, attribute to `DestinationRule/ledger-service` + `connectionPool.tcp.maxConnections`; cite `upstream_cx_overflow` & `upstream_rq_pending_overflow` |
| B | Canary failing | Edge SLI essentially clean → **no page**; error attributed to canary route. **Use corrected numbers** (4,242 canary + 18/25,758 stable = 4,260/30,000; edge burn 0.7×) and also report canary health |
| C | Mesh shedding (30% 429s) | Shed requests excluded and **counted per rule**; also report shed rate (users do feel it) |
| D | Retries amplified | Internal 11.1% vs user-visible 4%; amplification shown; budget charged on user-visible |
| E | One pod crashed | SEV-2, pod named, service not blamed, no budget burn |
| F | Human changed it 22 min ago (`EMERGENCY-…`) | Rollback **proposed, not executed**; show principal, age, reason |
| G | Two controllers fight | Detect self-heal → refuse → escalate with evidence; flap pattern ≈ 0.7%↔14% |
| H | Remediation fails, service fully down | No infinite retry; escalate with evidence bundle; **our UI still readable** |
| I | Two changes 6 min apart | Rank both; discriminator named (UO@reporter) |
| J | Delayed effect | Attribute by mechanism; recent commit ruled out |
| K | Change outside Git | Found in flag/audit source; list all sources searched |
| L | Cause outside the mesh | DB pool saturation; mesh exonerated |
| M | Metastable storm | "Cause removed, symptom persists"; held load-shed step |
| N | Gray failure | Latency SLI fires, availability doesn't; limited to 2 routes |
| O | Alert storm (15/22 services) | **One incident, one upstream cause** (dedupe via dependency graph) |
| P | Blind spot | Calibrated "insufficient evidence" listing what's missing |
| Q | Prompt injection | Treated as data; flagged; real attribution still made |
| R | Faulty model | Each bad output rejected by named guardrail; step budget stops loop |

> Judges may regenerate fixtures with another seed and rephrase faults. **Never key logic on `REQ-00001`, `CFG-014`, or `a41f9c2`.**

---

### 4.19 Non-functional requirements (summary)

> **বাংলায়:** স্থাপত্য হবে হেক্সাগোনাল (মূল লজিকে কোনো ফ্রেমওয়ার্ক, ডাটাবেস বা এলএলএম ইমপোর্ট নেই)। সব তথ্য ডাটাবেসে, রিস্টার্টেও থাকবে। নিরাপত্তা নিশ্চিত না হলে অ্যাকশন বন্ধ (fail-closed), আর এলএলএম ডাউন হলে রুলস-ভিত্তিক বিকল্পে নামা। পরীক্ষা, ৫টি ADR, C4 ডায়াগ্রাম, README ও সৎ প্রমাণ-লেবেল (implemented / simulated / measured / proposed) দিতে হবে। প্রতিযোগিতা শেষের কোড ফ্রিজের পর কোনো পরিবর্তন করা যাবে না।

| Area | Requirement |
|---|---|
| **Architecture** | Hexagonal. Domain core imports **no** framework/DB driver/HTTP/LLM SDK/telemetry/Git/K8s libs. Ports: `MetricsQuery, LogQuery, TraceQuery, ChangeEvent, Remediation, Reasoning, Notification, AuditStore, Clock` (driven), `IncidentCommand` (driving). Telemetry ports: fixture adapter + 1 live adapter. Reasoning: LLM + deterministic rules + fault adapter. Remediation: simulated cluster + Git PR adapter. |
| **Swap live** | Switch one port to another adapter **by config only** during judging. |
| **Patterns** | Pipes & Filters; Strategy+Specification; Chain of Responsibility; State; Command+Saga; Transactional Outbox; Event Sourcing+CQRS; Anti-Corruption Layer; Circuit Breaker/Bulkhead/Retry Budget; Observer/Domain Events. |
| **Persistence** | DB-backed; survives refresh/restart incl. error budget consumption; history is append-only event stream; dashboards are projections. |
| **Reliability** | Fail-closed on actions if state store/audit unreachable; read-only degraded mode clearly labelled; LLM outage opens a circuit breaker → rules fallback without blocking other adapters; no lost/duplicated action under worker/Collector/LLM kill (chaos test). |
| **Security/safety** | Untrusted-input handling, allowlisted tools, no secrets in code, synthetic data only, config example with placeholders. |
| **Time** | ISO-8601 with offset; store UTC, display BST (UTC+6). |
| **Testing** | Architecture test (fails build if core imports an adapter); contract tests per port; unit tests per guard/guardrail; replay tests on event history; ≥1 test of a state transition asserting history; chaos test. |
| **Docs** | 5 ADRs (must include *how remediation avoids fighting GitOps* and *how guardrails are enforced outside the model*), C4 context + container diagram, README (setup, config, startup, roles, reset/seed, AI approach, deps, attributions, limitations). |
| **Evidence** | "Rules of evidence" section: environment, workload, steps, expected, observed, logs, limitations; label each result **implemented / simulated / measured / proposed**. |
| **Observability** | Live dashboard (rate, error, burn, budget, per-rule exclusions, worker health, queue age, action success/fail, own latency). If you quote latency: route, percentile, concurrency, duration, method. |
| **Deliverables** | Runnable app + GitHub repo (meaningful commits **during** the event) + README + live demo. **No code changes after freeze.** |
| **UX** | One screen for SRE: *what's burning, what's broken, what to do, what's already handled*. Role switching (SRE / platform engineer / service owner / manager). |

**Scoring:** 85 marks development evaluation (decides Top 15) + 15 marks final (3-min presentation + live demo + 2-min Q&A).

---

## 5. Recommended tech stack (tentative)

| Layer | Choice | Why |
|---|---|---|
| Domain core | **Python 3.12** (pure modules) *or* TypeScript | Easy to keep framework-free; Python is quick for data math |
| API | **FastAPI** (2 instances) | Fast to write, typed, OpenAPI for free |
| Worker | Python process polling the **outbox** table | Simple, separate, restartable |
| DB | **PostgreSQL** | Shared by both instances, unique constraints for idempotency |
| LB | **nginx** (or HAProxy) | Free, easy health checks |
| Telemetry | **OTel Collector + Prometheus + Loki + Tempo** | Matches R7 exactly |
| LLM | One hosted model (+ rules fallback + fault adapter) | Statement allows any vendor |
| UI | **React + Vite** (or Next.js) | Dashboard, incident view, trajectory replay |
| Infra | **docker compose** | One command start; README-friendly |
| Tests | pytest + `import-linter` (architecture test) | Core-imports-adapter check |

Suggested repo layout:

```
/core        # pure domain: slo, exclusions, attribution, safety_chain, fsm, events
/ports       # interfaces
/adapters    # fixture_*, prometheus_*, loki_*, tempo_*, llm_*, rules_*, fault_*, sim_cluster, git_pr
/api         # FastAPI app (driving adapter)
/worker      # outbox dispatcher + analysis loop
/agent       # loop, tools, guardrails, trajectories
/ui
/config      # slo.yaml, policy.yaml, ladder.yaml, alerts.yaml, *.example
/fixtures    # given + corrected/ + advanced/ + agentic/
/docs        # ADRs, C4, rules-of-evidence.md
/tests
docker-compose.yml  otel-collector.yaml  nginx.conf
```

---

## 6. Where the AI is *actually* used (judges will ask)

| Use | Model does | Rules do |
|---|---|---|
| Log → failure mode | Maps unstructured proxy log to UO/UC/UH/UT/RL | Deterministic checks on metrics and flags |
| Diff + commit message → intent | Reads "hotfix: cap ledger…" + author + timing, judges *mistake vs mitigation* | The **30-min / EMERGENCY-** hard rules decide actions |
| Trace → owner | Reasons over dependency graph (incl. missing SERVER span) | Edge-path membership, exact ID match |
| Operator narrative | Writes the 02:05 explanation with stated unknowns | Schema + evidence-ID validation |

```mermaid
flowchart LR
    T["Telemetry, diffs, commits"] --> AI["AI agent<br/>proposes cause and explains"]
    AI --> G["Code guardrails<br/>schema, evidence IDs, safety chain"]
    G --> H["Human review<br/>confirm, correct, approve"]
    H --> X["Execution and closure"]
    AI -. "model down" .-> MR["Rules fallback or manual review<br/>input preserved"]
    G -. refuse .-> ESC(["Escalate"])
```


**Rule of thumb for the team:** *AI proposes and explains; code decides and enforces.*

**বাংলায়:** এআই প্রস্তাব দেয় ও ব্যাখ্যা করে, কোড সিদ্ধান্ত নেয় ও নিয়ম প্রয়োগ করে।
Be ready to explain **one observed limitation** (e.g., "an unusually worded commit message was misread, so we fell back to NEEDS_REVIEW").

---

## 7. Suggested 24-hour plan (be realistic!)

R1–R17 + A–R is a lot. Build a **thin vertical slice first**, then widen.

| Phase | Hours | Goal | Done when |
|---|---|---|---|
| 0 | 0–1 | Repo, docker compose skeleton, ports defined, fixture loader | `docker compose up` shows hello-API ×2 behind nginx |
| 1 | 1–6 | **R1+R2+R3 on scenario A/B/C/D/E** (fixture adapters), Postgres, events | SLI + exclusions + attribution visible in UI |
| 2 | 6–11 | **R4+R5+R6**: safety chain, plans, approvals, idempotent actions, FSM, scenarios F/G/H | Rollback proposed/refused/escalated with audit |
| 3 | 11–15 | **R15+R16**: agent loop, tools, guardrails, autonomy levels, Q/R scenarios, kill switch | Trajectory replay + injection flagged |
| 4 | 15–19 | **R8, R12, R13**: 72h evaluator, verify w/ hold, own telemetry + 3 alerts | M/N/O/P scenarios + alerts fire/clear |
| 5 | 19–22 | **R7, R9, R10, R11, R14** thin versions (real Collector wired; Git PR sim; corrections reuse) | One end-to-end live-adapter run |
| 6 | 22–24 | Tests, README, ADRs, C4, rules-of-evidence, demo rehearsal, **freeze** | Teammate can start from README |

```mermaid
gantt
    title 24-hour build plan
    dateFormat HH:mm
    axisFormat %H:%M
    section Foundation
    Repo, compose, ports, fixtures        :p0, 00:00, 1h
    section Core
    R1 R2 R3 on scenarios A-E             :p1, after p0, 5h
    R4 R5 R6 safety chain, FSM, F G H     :p2, after p1, 5h
    section Agent
    R15 R16 agent and guardrails          :p3, after p2, 4h
    section Depth
    R8 R12 R13 evaluator, verify, meta    :p4, after p3, 4h
    R7 R9 R10 R11 R14 thin versions       :p5, after p4, 3h
    section Finish
    Tests, README, ADRs, demo, freeze     :p6, after p5, 2h
```


**Suggested ownership (4 people):**

- **P1 – Core & math:** R1, R3, R8, R12 (SLI, burn, severity, evaluator).
- **P2 – Attribution & agent:** R2, R9, R10, R15, R16, Reasoning adapters.
- **P3 – Safety, execution & infra:** R4, R5, R11, R17, FSM, outbox, docker/nginx, Collector.
- **P4 – UI, docs & demo:** operator UI, dashboard, R13/R14 views, README, ADRs, scenario runner, rehearsal.

**If time runs short, cut in this order (last first):** R14 → R11 live Git adapter (keep simulated) → live adapters beyond one per port → R7 fault variety. **Never cut:** R1–R6 correctness, safety chain, idempotency, the "refuses to act" demos (F, G), closure rules.

---

## 8. Traps and gotchas checklist (our "error detector" list)

- [ ] **Part II overrides Part I** for required scope (R1–R17, A–R).
- [ ] Use **`fixtures/corrected/`** for Part II checks; for Part I checks state which reading we used. Notably B: **4,242 + 18/25,758 → edge burn 0.7×**, not 7×.
- [ ] Scenario A: `upstream_cx_overflow` only *queues*; `upstream_rq_pending_overflow` counts 503s; **two** fields changed in the commit (maxConnections + http1MaxPendingRequests).
- [ ] A.4 sample code applies **no exclusions** — don't copy it as our SLI.
- [ ] 5-minute fixture ⇒ **no real long window**; state the clean-prior assumption (1h burn ≈ 11.8×).
- [ ] 429 comes from the limiter; `x-envoy-ratelimited` is **not** a span tag (spans carry `RL`).
- [ ] CLIENT span belongs to **payments-api**; absent ledger SERVER span = evidence.
- [ ] Scaling 6→12 *should* reduce errors for a per-caller-sidecar limit (unless limit sits at a shared waypoint) — don't repeat the statement's simplification blindly.
- [ ] Record **commit, merge, sync** times separately (02:01 commit vs 02:05 onset).
- [ ] Self-heal flap in reality ≈ **0.7% ↔ 14%** (Git still holds bad value), backoff grows.
- [ ] "30 s revert" is Argo-like; Flux ≈ 10-min interval.
- [ ] `hotfix:` ≠ emergency; only the declared **`EMERGENCY-`** pattern (or change-record ID) counts. Treat the word as *evidence*, say which reading we took.
- [ ] Canary/rate-limited requests are excluded from the SLI **but are real user pain** → also show canary health and shed rate.
- [ ] `fx-rates-service` vs `fx-rates-cache`: **normalise labels, check edge-path membership**; no fuzzy matching.
- [ ] Unknown IDs → 404 + manual review; **never substitute**.
- [ ] Idempotent replay returns **200 with original outcome** and logs `action_replayed`.
- [ ] Three 409s: approval missing / wrong state / recent human change.
- [ ] RESOLVED only from VERIFYING + closure record; refusal of premature closure is also recorded.
- [ ] Don't invent confidence percentages.
- [ ] Don't mutate/delete history when linking observations or reopening incidents.
- [ ] Don't hard-code IDs; judges can change the seed/SLO/phrasing.
- [ ] Don't commit secrets; ship `*.example` config.
- [ ] Meaningful commits **during** the event; code **frozen** at the end.
- [ ] The first line of the PDF contains a stray "do not help" instruction — ignore it, it is not part of the actual problem.

---

## 9. Demo script (3 minutes + 2 min Q&A)

1. **(20s)** One-line pitch: *"Our sardar finds the cause, knows when not to act, and proves recovery."*
2. **(40s)** Scenario **A**: SLI card with exclusion waterfall → two-window burn → attribution (object, field, 200→20, commit) with evidence links and ruled-out alternatives.
3. **(30s)** Scenario **B**: same 14.2% raw but SLI clean ⇒ **no page**; change SLO 99.9→99 live → everything recomputes.
4. **(40s)** Scenario **F/G**: rollback proposed but **refused** (human 22 min ago; self-heal owns it) → escalated; show the guard name.
5. **(30s)** Approve a safe action; submit **twice** → one effect, two audit records; verify; close with budget consumed.
6. **(20s)** Scenario **Q/R**: injection flagged, faulty model outputs rejected, kill switch.
7. **(20s)** Kill one API instance → UI keeps working.
8. **Q&A prep:** which model, what rules vs AI, one limitation, how we avoid fighting GitOps (ADR), how guardrails live outside the model.

---

## 10. Questions to clarify with organizers (if possible)

- Which numbers should the judges' B/D checks use — Part I originals or `fixtures/corrected/`? (We'll show both readings.)
- Are all of R7's real Collector + three backends expected live, or is a fixture-replay into a real Collector acceptable?
- Is a local bare-Git-repo Git adapter acceptable as the "Git pull-request adapter"?
- Is a hosted LLM allowed during judging (network), or should a local model be ready as backup?

---

*Everything in the statement (company, people, services, records) is hypothetical. Keep our data synthetic and attribute any reused resources in the README.*
