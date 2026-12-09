import type { Client } from "./generated/client/index.ts";
import {
  createLegalNoticesReport,
  downloadLegalNoticesReport,
  getLegalNoticesReport,
  type LegalNoticesFormat,
  type LegalNoticesReportState,
} from "./generated/index.ts";
import { waitForLegalNoticesReport } from "./wait.ts";

export interface FetchLegalNoticesOptions {
  client: Client;
  projectId: string;
  /** The revision must have status `completed`; otherwise the API rejects the request with 409. */
  revisionId: string;
  format: LegalNoticesFormat;
  /** Report name, also used as the download file name. Defaults to `legal-notices` on the server. */
  name?: string;
  /** How long to wait for the report to be generated. Defaults to 300 seconds. */
  timeoutSeconds?: number;
  /** Polling interval while the report is generated. Defaults to 2 seconds. */
  intervalSeconds?: number;
  onStatus?: (state: LegalNoticesReportState) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The helper inspects `{ data, error, response }` itself, so it must not inherit a caller's client
 * configured with `responseStyle: "data"` or `throwOnError: true`.
 */
const RESULT_STYLE = { responseStyle: "fields", throwOnError: false } as const;

/**
 * Requests a legal notices report for a completed revision, waits until it is generated and
 * returns its content.
 */
export async function fetchLegalNotices(options: FetchLegalNoticesOptions): Promise<string> {
  const { client, projectId, revisionId } = options;

  const created = await createLegalNoticesReport({
    client,
    path: { projectId, revisionId },
    body: { format: options.format, name: options.name },
    ...RESULT_STYLE,
  });
  if (created.error || !created.data) {
    throw requestError("Creating the legal notices report", created.response, created.error);
  }
  const reportId = created.data.id;
  const path = { projectId, revisionId, reportId };

  const report = await waitForLegalNoticesReport(
    async () => {
      const { data, error, response } = await getLegalNoticesReport({
        client,
        path,
        ...RESULT_STYLE,
      });
      if (error || !data) throw requestError("Fetching the legal notices report", response, error);
      return data;
    },
    {
      timeoutSeconds: options.timeoutSeconds ?? 300,
      intervalSeconds: options.intervalSeconds ?? 2,
      label: `legal notices report ${reportId}`,
      onStatus: options.onStatus,
      now: options.now,
      sleep: options.sleep,
    },
  );
  if (report.state === "failed") {
    throw new Error(`Generating legal notices report ${reportId} failed.`);
  }

  const download = await downloadLegalNoticesReport({
    client,
    path,
    parseAs: "blob",
    ...RESULT_STYLE,
  });
  if (download.error || !download.data) {
    throw requestError("Downloading the legal notices report", download.response, download.error);
  }
  return download.data.text();
}

function requestError(action: string, response: Response | undefined, error: unknown): Error {
  const status = response ? `HTTP ${response.status}` : "no response";
  const body = error === undefined ? "" : `: ${describeError(error)}`;
  return new Error(`${action} failed (${status})${body}`);
}

/** Network failures surface as `Error`s (e.g. `fetch failed` caused by ECONNREFUSED), which serialize to `{}`. */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause as (Error & { code?: string }) | undefined;
    const detail = cause instanceof Error ? cause.message || cause.code : undefined;
    return detail ? `${error.message} (${detail})` : error.message;
  }
  return typeof error === "string" ? error : JSON.stringify(error);
}
