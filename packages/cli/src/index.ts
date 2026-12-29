// @caisson-sh/cli — the create-caisson generator. The registry catalog gate, the templated engine,
// the path-safe writer, and the `caisson` companion commands.
export {
  type Selection,
  type GeneratedFile,
  type GeneratedFileSet,
  type GeneratorEngine,
  type RawSelection,
  DEPLOY_TARGETS,
  Selection as SelectionSchema,
  validateSelection,
  generate,
} from "./generate.ts";

export { templatesEngine } from "./engine-templates.ts";

export { parseArgs, runCli } from "./cli.ts";

// The second `caisson` bin's free describe command — same data layer as the MCP tools.
export { describeCommand } from "./describe.ts";
// The `caisson doctor` thin client of the local MCP check_usage tool.
export {
  collectFiles,
  runDoctorClient,
  runDoctorCli,
  type DoctorClientInput,
} from "./doctor.ts";

export {
  type WriterOptions,
  type FileSetWriter,
  WriterOptionsSchema,
  createFileSetWriter,
} from "./writer.ts";

// `caisson run start|approve|deny|status` — direct DB service (approve/deny/status) + the thin MCP
// client (start) the second bin's `run` subcommand calls into.
export {
  RUN_HELP,
  approveRun,
  denyRun,
  readRunStatus,
  runRunCli,
  runStartClient,
  type DecisionOutcome,
  type RunServiceDeps,
  type RunStartClientInput,
  type RunStatusView,
  type TrajectoryProjectionView,
} from "./run.ts";

// The migration assembler + runner are owned by the base @caisson-sh/migrate; the cli imports them,
// never copies them. Re-exported here so the cli's existing public API is unchanged.
export {
  type SelectedPackage,
  type AppliedMigration,
  type MigrationApplier,
  type MigrationRunResult,
  readPackageMigrations,
  assembleSelected,
  emitMigrationFileSet,
  runMigrations,
} from "@caisson-sh/migrate";
