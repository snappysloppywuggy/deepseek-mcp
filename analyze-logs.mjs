import { inspectLogs } from "./logger.mjs";

const args = process.argv.slice(2);
const opts = {
  days: 1,
  date: null,
  limitRuns: 15,
  workspaceFilter: null,
  includeFailures: true,
  includeGemini: true,
};

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--days" && args[i + 1]) {
    opts.days = Number.parseInt(args[++i], 10);
  } else if (a === "--date" && args[i + 1]) {
    opts.date = args[++i];
  } else if (a === "--limit" && args[i + 1]) {
    opts.limitRuns = Number.parseInt(args[++i], 10);
  } else if (a === "--workspace" && args[i + 1]) {
    opts.workspaceFilter = args[++i];
  } else if (a === "--no-failures") {
    opts.includeFailures = false;
  } else if (a === "--no-gemini") {
    opts.includeGemini = false;
  }
}

process.stdout.write(inspectLogs(opts) + "\n");
