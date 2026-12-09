import { boolean, command, number, positional, string } from "@drizzle-team/brocli";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRevision,
  fetchLegalNotices,
  getRevision,
  type LegalNoticesFormat,
  listRevisions,
  type Revision,
  waitForRevision as pollRevision,
  type WaitForRevisionOptions,
} from "@scatool/sdk";
import { apiError, requireProjectId } from "../api.ts";
import { requireClient } from "../context.ts";
import { extractSbom } from "../exscalibur.ts";
import { emit } from "../output.ts";
import { uploadFromPath } from "./uploads.ts";

const REVISION_COLUMNS = [
  ["id", "ID"],
  ["type", "TYPE"],
  ["status", "STATUS"],
  ["createdAt", "CREATED"],
] as const;

const LEGAL_NOTICES_FORMATS = [
  "plain_text",
  "html",
  "markdown",
] as const satisfies readonly LegalNoticesFormat[];

const list = command({
  name: "list",
  desc: "List revisions for a project.",
  options: {
    project: string("project").desc("Project id. Falls back to SCATOOL_PROJECT_ID."),
    limit: number("limit").desc("Maximum results per page."),
    cursor: string("cursor").desc("Cursor returned by a previous page."),
  },
  handler: async (opts) => {
    const projectId = requireProjectId(opts.project);
    const { data, error, response } = await listRevisions({
      client: requireClient(),
      path: { projectId },
      query: { limit: opts.limit, cursor: opts.cursor },
    });
    if (error) throw apiError(response, error);
    emit(data?.items ?? [], REVISION_COLUMNS);
    if (data?.nextCursor) {
      process.stderr.write(`\nnext: --cursor ${data.nextCursor}\n`);
    }
  },
});

const get = command({
  name: "get",
  desc: "Show a revision by id.",
  options: {
    revisionId: positional("revisionId").required().desc("Revision id."),
    project: string("project").desc("Project id. Falls back to SCATOOL_PROJECT_ID."),
  },
  handler: async (opts) => {
    const projectId = requireProjectId(opts.project);
    const revision = await fetchRevision(projectId, opts.revisionId);
    emit(revision, REVISION_COLUMNS);
  },
});

const notices = command({
  name: "notices",
  desc: "Generate and download the legal notices of a completed revision.",
  options: {
    revisionId: positional("revisionId").required().desc("Revision id."),
    project: string("project").desc("Project id. Falls back to SCATOOL_PROJECT_ID."),
    format: string("format")
      .enum(...LEGAL_NOTICES_FORMATS)
      .default("plain_text")
      .desc("Output format."),
    out: string("out").desc("File to write the notices to. Defaults to stdout."),
    name: string("name").desc("Report name, also used as the download file name on the server."),
    timeout: number("timeout").default(300).desc("Report generation timeout in seconds."),
    interval: number("interval").default(2).desc("Polling interval in seconds."),
  },
  handler: async (opts) => {
    const projectId = requireProjectId(opts.project);
    const content = await fetchLegalNotices({
      client: requireClient(),
      projectId,
      revisionId: opts.revisionId,
      format: opts.format,
      name: opts.name,
      timeoutSeconds: opts.timeout,
      intervalSeconds: opts.interval,
      onStatus: (state) => process.stderr.write(`report: ${state}\n`),
    });
    if (opts.out === undefined) {
      process.stdout.write(content);
    } else {
      await writeFile(opts.out, content, "utf8");
      process.stderr.write(`wrote ${opts.out}\n`);
    }
  },
});

const createArchive = command({
  name: "create-archive",
  desc: "Upload an archive (zip/tar) and create a revision from it.",
  options: createOptions(),
  handler: (opts) => createRevisionHandler("archive", opts),
});

const createSbom = command({
  name: "create-sbom",
  desc: "Upload or generate an SBOM and create a revision from it.",
  options: createOptions({ codebase: true }),
  handler: (opts) => createRevisionHandler("sbom", opts),
});

const wait = command({
  name: "wait",
  desc: "Poll a revision until it reaches a terminal status.",
  options: {
    revisionId: positional("revisionId").required().desc("Revision id."),
    project: string("project").desc("Project id. Falls back to SCATOOL_PROJECT_ID."),
    timeout: number("timeout").default(600).desc("Timeout in seconds."),
    interval: number("interval").default(5).desc("Polling interval in seconds."),
  },
  handler: async (opts) => {
    const projectId = requireProjectId(opts.project);
    const revision = await waitForRevision(() => fetchRevision(projectId, opts.revisionId), {
      timeoutSeconds: opts.timeout,
      intervalSeconds: opts.interval,
      label: opts.revisionId,
    });
    emit(revision, REVISION_COLUMNS);
    if (revision.status === "failed") process.exit(1);
  },
});

function createOptions(options: { codebase?: boolean } = {}) {
  const opts = {
    label: positional("label").required().desc("Version label, e.g. 'v1.4.2'."),
    project: string("project").desc("Project id. Falls back to SCATOOL_PROJECT_ID."),
    file: string("file").desc("Path to a file to upload. Mutually exclusive with --upload-id."),
    uploadId: string("upload-id").desc(
      "Reuse an existing upload id. Mutually exclusive with --file and --codebase.",
    ),
    wait: boolean("wait")
      .default(false)
      .desc("Block until the revision reaches a terminal status."),
    timeout: number("timeout").default(600).desc("Wait timeout in seconds."),
    interval: number("interval").default(5).desc("Wait polling interval in seconds."),
  };
  return options.codebase
    ? {
        ...opts,
        codebase: string("codebase").desc(
          "Path to analyze with Exscalibur before uploading. Mutually exclusive with --file and --upload-id.",
        ),
        ignore: string("ignore").desc(
          "Comma-separated glob patterns to ignore for all Exscalibur extractors.",
        ),
        extractorOptionsJson: string("extractor-options-json").desc(
          "JSON object with Exscalibur options keyed by extractor name.",
        ),
      }
    : opts;
}

interface CreateOpts {
  label: string;
  project: string | undefined;
  file: string | undefined;
  codebase?: string | undefined;
  ignore?: string | undefined;
  extractorOptionsJson?: string | undefined;
  uploadId: string | undefined;
  wait: boolean;
  timeout: number;
  interval: number;
}

async function createRevisionHandler(type: "archive" | "sbom", opts: CreateOpts): Promise<void> {
  const inputs = [opts.file, opts.uploadId, opts.codebase].filter((value) => value !== undefined);
  if (inputs.length !== 1) {
    throw new Error("Pass exactly one of --file, --upload-id, or --codebase.");
  }
  if (type === "archive" && opts.codebase !== undefined) {
    throw new Error("--codebase is only supported for create-sbom.");
  }
  const projectId = requireProjectId(opts.project);
  const uploadId = opts.uploadId ?? (await createUpload(type, opts)).id;

  const { data, error, response } = await createRevision({
    client: requireClient(),
    path: { projectId },
    body: { type, uploadId, version: opts.label },
  });
  if (error) throw apiError(response, error);
  if (!data) throw new Error("createRevision returned no body.");

  const final = opts.wait
    ? await waitForRevision(() => fetchRevision(projectId, data.id), {
        timeoutSeconds: opts.timeout,
        intervalSeconds: opts.interval,
        label: data.id,
      })
    : data;
  emit(final, REVISION_COLUMNS);
  if (opts.wait && final.status === "failed") process.exit(1);
}

async function createUpload(type: "archive" | "sbom", opts: CreateOpts) {
  if (opts.file !== undefined) return uploadFromPath(opts.file);
  if (type !== "sbom" || opts.codebase === undefined) {
    throw new Error("No upload input was provided.");
  }

  const dir = await mkdtemp(join(tmpdir(), "scatool-sbom-"));
  const file = join(dir, "exscalibur-result.json");
  try {
    const result = await extractSbom(opts.codebase, {
      ignore: parseIgnore(opts.ignore),
      extractorOptions: parseExtractorOptionsJson(opts.extractorOptionsJson),
    });
    await writeFile(file, `${JSON.stringify(result, null, 2)}\n`, "utf8");
    return await uploadFromPath(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function parseIgnore(value: string | undefined): string[] | undefined {
  return value
    ?.split(",")
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0);
}

function parseExtractorOptionsJson(
  value: string | undefined,
): Record<string, Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("--extractor-options-json must be a JSON object.");
  }
  return parsed as Record<string, Record<string, unknown>>;
}

async function fetchRevision(projectId: string, revisionId: string): Promise<Revision> {
  const { data, error, response } = await getRevision({
    client: requireClient(),
    path: { projectId, revisionId },
  });
  if (error) throw apiError(response, error);
  if (!data) throw new Error("getRevision returned no body.");
  return data;
}

/** Polls a revision until it is `completed` or `failed`, reporting status changes on stderr. */
function waitForRevision(
  fetcher: () => Promise<Revision>,
  options: WaitForRevisionOptions,
): Promise<Revision> {
  return pollRevision(fetcher, {
    onStatus: (status) => process.stderr.write(`status: ${status}\n`),
    ...options,
  });
}

export const revisions = command({
  name: "revisions",
  desc: "Manage project revisions.",
  subcommands: [list, get, createArchive, createSbom, wait, notices],
});
