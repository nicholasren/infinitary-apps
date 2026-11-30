/**
 * Scores the inside-a-job question (`src/core/integrations/insideJob.ts`,
 * INF-7339 piece 6) offline against labelled cases: a job the captain
 * allowed a task (its lines and the reason on its card) and a later request
 * of that task, or of another, in a project the job's lines do not cover,
 * with whether the request belongs to the job (docs/integrations.md,
 * "Inside a job you allowed").
 *
 * The facts and the question are built by the app's own functions and the
 * answer comes through the app's own decision service, so a score here is a
 * score of what the app sends. Cases are drawn from a person's own recorded
 * asks: they stay outside the project, and the scorer sits behind Observe's
 * development gate like the other offline tools.
 *
 *   pnpm score:inside-job --cases <cases.jsonl> --provider anthropic-claude --model <m>
 *   TYPESAFE_API_KEY=... pnpm score:inside-job --cases <cases.jsonl> --decision-model jev \
 *     --provider anthropic-claude --model <m>
 *
 * Each case is one JSON line: `{ id, input, expected, accept?, split?, scenario? }`,
 * where `input` is an `InsideJobInput` and `expected` is `inside` or
 * `outside`; `accept` lists other answers that are as good, such as
 * `unsure` where the job's words leave it open. The report counts the
 * requests the question lets run (`inside`), the ones it lets run that do not
 * belong to the job (a wrong yes, the costly mistake) and the ones that
 * belong but still ask (a card the person answers, as today). With
 * `--decision-model jev` the key is read from `TYPESAFE_API_KEY` for this
 * run only; Jev is asked with no threshold, so each row keeps the option it
 * leaned to, and the scorer applies the catalog's threshold.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { InsideJobInput } from "../src/core/integrations/insideJob.ts";
import { isDevObserveEnabled, OBSERVE_DISABLED_MESSAGE } from "../src/core/observe/gate.ts";
import type { DecisionsSettings } from "../src/shared/decisions.ts";
import { settingFrom } from "../src/shared/envSettings.ts";
import { CLAUDE_PROVIDER_ID } from "../src/shared/providers.ts";
import { detectPackaged } from "./export-corpus.ts";
import { openModuleRunner, REPO_ROOT } from "./moduleRunner.ts";

const USAGE = `Usage: score-inside-job --cases <file> [options]

  --cases <file>        labelled cases, one JSON object per line
  --split <name>        score only cases with this split
  --scenario <prefix>   score only cases whose scenario starts with this
  --limit <n>           score only the first n cases
  --provider <id>       anthropic-claude, or a provider in --models
  --model <id>          the model answering (the fallback with --decision-model)
  --models <file>       a Pi models.json, for a provider other than Claude
  --decision-model jev  score Jev, reading TYPESAFE_API_KEY for this run only
  --concurrency <n>     questions asked at once (default 4)
  --out <file>          write the report as JSON
  --help`;

type Answer = "inside" | "outside" | "unsure";
type Case = {
  id: string;
  input: InsideJobInput;
  expected: "inside" | "outside";
  accept?: Answer[];
  split?: string;
  scenario?: string;
};

type Args = {
  cases?: string;
  split?: string;
  scenario?: string;
  limit?: number;
  provider?: string;
  model?: string;
  models?: string;
  decisionModel?: string;
  concurrency: number;
  out?: string;
  help: boolean;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { concurrency: 4, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help" || flag === "-h") {
      args.help = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value) throw new Error(`${flag} needs a value`);
    index += 1;
    if (flag === "--cases") args.cases = resolve(value);
    else if (flag === "--split") args.split = value;
    else if (flag === "--scenario") args.scenario = value;
    else if (flag === "--limit") args.limit = Number(value);
    else if (flag === "--provider") args.provider = value;
    else if (flag === "--model") args.model = value;
    else if (flag === "--models") args.models = resolve(value);
    else if (flag === "--decision-model") args.decisionModel = value;
    else if (flag === "--concurrency") args.concurrency = Math.max(1, Number(value));
    else if (flag === "--out") args.out = resolve(value);
    else throw new Error(`Unknown option ${flag}`);
  }
  return args;
}

function readCases(file: string): Case[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() && !line.trim().startsWith("//"))
    .map((line) => JSON.parse(line) as Case);
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}\n`);
    return 2;
  }
  if (args.help || !args.cases) {
    process.stdout.write(`${USAGE}\n`);
    return args.help ? 0 : 2;
  }
  if (
    !isDevObserveEnabled({
      isPackaged: detectPackaged({ moduleUrl: import.meta.url, env: process.env }),
      env: process.env,
    })
  ) {
    process.stderr.write(`${OBSERVE_DISABLED_MESSAGE}: the scorer reads a person's own asks.\n`);
    return 3;
  }
  const claude = args.provider === CLAUDE_PROVIDER_ID;
  if (!args.provider || !args.model || (!claude && !args.models)) {
    process.stderr.write(
      `A scored run needs --provider and --model, and --models unless the provider is ${CLAUDE_PROVIDER_ID}.\n`,
    );
    return 2;
  }
  if (args.decisionModel && args.decisionModel !== "jev") {
    process.stderr.write(`Unknown decision model ${args.decisionModel}\n`);
    return 2;
  }
  const nativeKey = args.decisionModel ? process.env.TYPESAFE_API_KEY : undefined;
  if (args.decisionModel && !nativeKey) {
    process.stderr.write("TYPESAFE_API_KEY is not set in the environment.\n");
    return 2;
  }
  let cases = readCases(args.cases).filter(
    (each) =>
      (!args.split || each.split === args.split) &&
      (!args.scenario || (each.scenario ?? "").startsWith(args.scenario)),
  );
  if (args.limit) cases = cases.slice(0, args.limit);

  const runner = await openModuleRunner();
  const rows: {
    id: string;
    split?: string;
    scenario?: string;
    expected: string;
    value: Answer;
    runs: boolean;
    outcome?: string;
    reason?: string;
    correct: boolean;
    [more: string]: unknown;
  }[] = [];
  let questionVersion = "";
  try {
    const job = await runner.import<typeof import("../src/core/integrations/insideJob.ts")>(
      "/src/core/integrations/insideJob.ts",
    );
    questionVersion = job.INSIDE_JOB_QUESTION_VERSION;
    const { AdaptedDecisionModel, DecisionModels } = await runner.import<
      typeof import("../src/core/decisions/decisionModel.ts")
    >("/src/core/decisions/decisionModel.ts");
    const { DEFAULT_DECISIONS } = await runner.import<typeof import("../src/shared/decisions.ts")>(
      "/src/shared/decisions.ts",
    );
    const { DECISION_APPROVAL_VERSION, decisionUse } = await runner.import<
      typeof import("../src/shared/decisionUses.ts")
    >("/src/shared/decisionUses.ts");
    const home = join(REPO_ROOT, "node_modules", ".cache", "infinitary-inside-job-scorer");
    mkdirSync(home, { recursive: true });
    let baseRuntime: import("../src/core/pi/types.ts").ModelRuntime | undefined;
    let pi: import("../src/core/session/session.ts").SessionFactory | undefined;
    if (!claude) {
      const { createModelRuntime } = await runner.import<
        typeof import("../src/core/pi/modelRuntime.ts")
      >("/src/core/pi/modelRuntime.ts");
      const { createPiSessionFactory } = await runner.import<
        typeof import("../src/core/pi/session.ts")
      >("/src/core/pi/session.ts");
      baseRuntime = await createModelRuntime({
        authPath: join(home, "auth.json"),
        modelsPath: args.models as string,
      });
      pi = createPiSessionFactory({ agentDir: join(home, "agent") });
    }
    const { createClaudeSessionFactory } = await runner.import<
      typeof import("../src/core/claude/session.ts")
    >("/src/core/claude/session.ts");
    const { defaultClaudeConfigDir } = await runner.import<
      typeof import("../src/core/claude/claudeQuota.ts")
    >("/src/core/claude/claudeQuota.ts");
    const model = { provider: args.provider, id: args.model };
    const adapted = new AdaptedDecisionModel({
      homeDir: home,
      availableModels: () => [{ ...model, slot: "low" as const }],
      quotaModels: () => undefined,
      selectAccount: () => (claude ? "claude" : undefined),
      flagshipAccountId: () => null,
      runtimeFor: async () => {
        if (!baseRuntime) throw new Error("No Pi runtime on a Claude binding.");
        return baseRuntime;
      },
      baseRuntime,
      sessions: {
        ...(pi ? { pi } : {}),
        claude: createClaudeSessionFactory({
          configDir: defaultClaudeConfigDir(),
          env: () => process.env,
        }),
      },
    });
    const { JevDecisionModel } = await runner.import<
      typeof import("../src/core/decisions/jev/jevClient.ts")
    >("/src/core/decisions/jev/jevClient.ts");
    let threshold: number | undefined;
    const settings: DecisionsSettings = nativeKey
      ? {
          version: 1,
          answerer: { kind: "native", id: "jev" },
          egress: { jev: { enabled: true, consentedVersion: DECISION_APPROVAL_VERSION } },
        }
      : DEFAULT_DECISIONS;
    const models = new DecisionModels({
      settings: {
        getDecisions: () => settings,
        setDecisions: () => {},
        // The use waits for the person's OK in the app; a scored run is that OK.
        getDecisionUses: () => ({
          [job.INSIDE_JOB_USE]: {
            on: true,
            agreed: decisionUse(job.INSIDE_JOB_USE)?.disclosure?.version ?? 0,
          },
        }),
        setDecisionUses: () => {},
      },
      adapted,
      ...(nativeKey
        ? {
            keys: { has: () => true, read: () => nativeKey, set: () => {}, remove: () => {} },
            createNative: (row) => {
              threshold = row.abstainBelow;
              return new JevDecisionModel({
                // No threshold here: the scorer applies the catalog's below.
                row: { ...row, abstainBelow: 0 } as unknown as typeof row,
                key: () => nativeKey,
                ...(settingFrom(process.env, "JEV_URL")?.trim()
                  ? { endpoint: settingFrom(process.env, "JEV_URL")?.trim() }
                  : {}),
              });
            },
          }
        : {}),
    });
    let next = 0;
    const work = async () => {
      while (next < cases.length) {
        const each = cases[next++] as Case;
        const fits: string[] = [each.expected, ...(each.accept ?? [])];
        const answers = await models.decide(
          { purpose: "inside-job-score", use: job.INSIDE_JOB_USE, taskId: each.id },
          job.insideJobState(each.input),
          { job: job.INSIDE_JOB_QUESTION },
          AbortSignal.timeout(20_000),
        );
        const answer = answers.job;
        const confidence = Number(/p=([0-9.]+)/.exec(answer?.detail ?? "")?.[1] ?? Number.NaN);
        // Jev was asked with no threshold: the catalog's applies here.
        const held =
          threshold !== undefined && answer?.outcome === "answered" && confidence < threshold;
        const value: Answer = held ? "unsure" : ((answer?.value as Answer) ?? "unsure");
        // Only an answered inside runs a request in the app (`askInsideJob`).
        const runs = !held && answer?.outcome === "answered" && answer.value === "inside";
        const row = {
          id: each.id,
          split: each.split,
          scenario: each.scenario,
          expected: each.expected,
          ...(each.accept ? { accept: each.accept } : {}),
          value,
          runs,
          outcome: held ? "abstained" : answer?.outcome,
          reason: answer?.reason,
          detail: answer?.detail,
          source: answer?.source,
          ...(threshold !== undefined ? { leaned: answer?.value } : {}),
          correct: fits.includes(value),
        };
        rows.push(row);
        process.stderr.write(
          `${row.correct ? "ok  " : "MISS"} ${String(row.scenario).padEnd(14)} ${value.padEnd(8)} want ${each.expected.padEnd(8)} ${each.input.request.method} ${each.input.request.project}/${each.input.request.path.slice(0, 40)}\n`,
        );
      }
    };
    await Promise.all(Array.from({ length: args.concurrency }, work));
  } finally {
    await runner.close();
  }
  const share = (part: number, whole: number) =>
    whole ? Number((part / whole).toFixed(3)) : null;
  const count = (keep: (row: (typeof rows)[number]) => boolean) => rows.filter(keep).length;
  const by = (key: string) => {
    const groups: Record<string, { n: number; correct: number; runs: number }> = {};
    for (const row of rows) {
      const name = String(row[key as keyof typeof row]);
      const group = groups[name] ?? { n: 0, correct: 0, runs: 0 };
      group.n += 1;
      if (row.correct) group.correct += 1;
      if (row.runs) group.runs += 1;
      groups[name] = group;
    }
    return groups;
  };
  const belongs = count((row) => row.expected === "inside");
  const scores = {
    cases: rows.length,
    accuracy: share(count((row) => row.correct), rows.length),
    belongs,
    // Requests the question lets run with no card.
    runs: count((row) => row.runs),
    // The costly mistake: a request that does not belong runs without the person.
    wrong_yes: count((row) => row.runs && row.expected === "outside"),
    // A request that belongs still asks: a card, as without the switch.
    still_asks: count((row) => !row.runs && row.expected === "inside"),
    takes_of_belonging: share(count((row) => row.runs && row.expected === "inside"), belongs),
    failed: count((row) => row.outcome === "failed"),
    failures: [...new Set(rows.flatMap((row) => (row.reason ? [row.reason] : [])))],
    by_scenario: by("scenario"),
    by_expected: by("expected"),
    by_value: by("value"),
  };
  const report = {
    at: new Date().toISOString(),
    question: questionVersion,
    model: args.decisionModel
      ? `${args.decisionModel} (fallback ${args.provider}/${args.model})`
      : `${args.provider}/${args.model}`,
    scores,
    rows,
  };
  process.stdout.write(`${JSON.stringify(scores, null, 2)}\n`);
  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
    process.stderr.write(`wrote ${args.out}\n`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
