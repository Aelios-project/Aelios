// npm run eval:recall -- [options]
//
//   --k N                 召回条数 (默认 5)
//   --env KEY=VALUE       覆盖一个设置 (可重复)，如 --env RELATION_EXPANSION=on
//   --ab KEY=VALUE        同一套题跑两遍：不改 vs 改了这一项，并排给出差异 (可重复，合成一组)
//   --case ID             只跑这些题 (可重复，也可写前缀 ms_)
//   --verbose             列出每道题的命中
//   --json PATH           把结果写成 JSON
//   --check               和 baseline.json 比，原本通过的题现在挂了就退出码 1
//   --write-baseline      把这次结果写成新的 baseline.json
//   --base-url URL        远端模式：对已部署的 Aelios 跑 (密钥从环境变量 AELIOS_EVAL_KEY 读)
//   --namespace NAME      远端模式写入的空间 (默认 eval-recall-<时间戳>)
//   --keep                远端模式跑完不删写进去的记忆

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CaseResult, type CategorySummary, loadDataset, runLocal, runRemote, summarize } from "./harness";

const here = dirname(fileURLToPath(import.meta.url));
const BASELINE = join(here, "baseline.json");

interface Args {
  k: number;
  env: Record<string, string>;
  ab: Record<string, string>;
  cases: string[];
  verbose: boolean;
  json?: string;
  check: boolean;
  writeBaseline: boolean;
  baseUrl?: string;
  namespace?: string;
  keep: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { k: 5, env: {}, ab: {}, cases: [], verbose: false, check: false, writeBaseline: false, keep: false };
  const pair = (value: string | undefined, flag: string): [string, string] => {
    const at = value?.indexOf("=") ?? -1;
    if (!value || at <= 0) throw new Error(`${flag} wants KEY=VALUE`);
    return [value.slice(0, at), value.slice(at + 1)];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => argv[++i];
    switch (flag) {
      case "--k":
        args.k = Number(next());
        break;
      case "--env": {
        const [key, value] = pair(next(), flag);
        args.env[key] = value;
        break;
      }
      case "--ab": {
        const [key, value] = pair(next(), flag);
        args.ab[key] = value;
        break;
      }
      case "--case":
        args.cases.push(String(next()));
        break;
      case "--verbose":
        args.verbose = true;
        break;
      case "--json":
        args.json = next();
        break;
      case "--check":
        args.check = true;
        break;
      case "--write-baseline":
        args.writeBaseline = true;
        break;
      case "--base-url":
        args.baseUrl = next();
        break;
      case "--namespace":
        args.namespace = next();
        break;
      case "--keep":
        args.keep = true;
        break;
      default:
        throw new Error(`unknown option ${flag}`);
    }
  }
  if (!Number.isInteger(args.k) || args.k < 1) throw new Error("--k wants a positive integer");
  return args;
}

const fmt = (value: number | null) => (value === null ? "  -  " : value.toFixed(2).padStart(5));

function table(summary: CategorySummary[]): string {
  const lines = ["category          pass    recall@k  MRR    noise/q"];
  let passed = 0;
  let total = 0;
  for (const row of summary) {
    const ran = row.cases - row.skipped;
    passed += row.passed;
    total += ran;
    const skip = row.skipped ? ` (${row.skipped} skipped)` : "";
    lines.push(
      `${row.category.padEnd(17)} ${`${row.passed}/${ran}`.padEnd(7)} ${fmt(row.recall)}     ${fmt(row.mrr)}  ${row.noise.toFixed(2)}${skip}`
    );
  }
  lines.push(`${"overall".padEnd(17)} ${passed}/${total}`);
  return lines.join("\n");
}

function failures(results: CaseResult[], verbose: boolean): string {
  return results
    .filter((r) => verbose || !r.pass)
    .map((r) => `${r.pass ? "ok  " : "FAIL"} ${r.id.padEnd(18)} ${r.query}\n       hits: ${r.hits.join(", ") || "(none)"}${r.reasons.length ? `\n       ${r.reasons.join("; ")}` : ""}`)
    .join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataset = loadDataset();
  const only = args.cases.length
    ? (c: { id: string }) => args.cases.some((wanted) => c.id === wanted || c.id.startsWith(wanted))
    : undefined;

  const run = async (env: Record<string, string>) => {
    if (!args.baseUrl) return runLocal(dataset, { k: args.k, env, only });
    if (Object.keys(env).length) throw new Error("--env/--ab only apply locally; change remote settings in /admin");
    const apiKey = process.env.AELIOS_EVAL_KEY;
    if (!apiKey) throw new Error("set AELIOS_EVAL_KEY to an API key that may choose its namespace (memory:read + memory:write)");
    return runRemote(dataset, {
      k: args.k,
      only,
      baseUrl: args.baseUrl,
      apiKey,
      namespace: args.namespace ?? `eval-recall-${Date.now()}`,
      keep: args.keep,
      log: (line) => console.log(`[remote] ${line}`)
    });
  };

  const mode = args.baseUrl ? `remote ${new URL(args.baseUrl).host}` : "local (stand-in models)";
  const label = Object.entries(args.env).map(([k, v]) => `${k}=${v}`).join(" ");
  console.log(`Aelios recall eval — ${dataset.cases.length} cases, k=${args.k}, ${mode}${label ? `, ${label}` : ""}\n`);

  const results = await run(args.env);
  console.log(table(summarize(results)));
  const detail = failures(results, args.verbose);
  if (detail) console.log(`\n${detail}`);

  if (Object.keys(args.ab).length) {
    const variant = await run({ ...args.env, ...args.ab });
    const changed = Object.entries(args.ab).map(([k, v]) => `${k}=${v}`).join(" ");
    console.log(`\n--- with ${changed} ---\n`);
    console.log(table(summarize(variant)));
    const before = new Map(results.map((r) => [r.id, r]));
    const diffs = variant.flatMap((r) => {
      const was = before.get(r.id);
      if (!was || (was.pass === r.pass && was.hits.join() === r.hits.join())) return [];
      const verdict = was.pass === r.pass ? "same " : r.pass ? "FIXED" : "BROKE";
      return [`${verdict} ${r.id.padEnd(18)} ${was.hits.join(", ") || "(none)"}  →  ${r.hits.join(", ") || "(none)"}`];
    });
    console.log(diffs.length ? `\n${diffs.join("\n")}` : "\nno case changed");
  }

  if (args.json) writeFileSync(args.json, `${JSON.stringify({ k: args.k, env: args.env, results }, null, 2)}\n`);

  if (args.writeBaseline) {
    const baseline = Object.fromEntries(results.map((r) => [r.id, r.pass]));
    writeFileSync(BASELINE, `${JSON.stringify({ k: args.k, cases: baseline }, null, 2)}\n`);
    console.log(`\nwrote ${BASELINE}`);
  }

  if (args.check) {
    const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as { cases: Record<string, boolean> };
    const regressed = results.filter((r) => baseline.cases[r.id] === true && !r.pass && !r.skipped);
    const improved = results.filter((r) => baseline.cases[r.id] === false && r.pass);
    if (improved.length) console.log(`\nnow passing (update the baseline): ${improved.map((r) => r.id).join(", ")}`);
    if (regressed.length) {
      console.log(`\nREGRESSED vs baseline: ${regressed.map((r) => r.id).join(", ")}`);
      process.exitCode = 1;
    } else {
      console.log("\nno regressions vs baseline");
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
