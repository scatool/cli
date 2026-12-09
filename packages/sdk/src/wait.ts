import type {
  LegalNoticesReport,
  LegalNoticesReportState,
  Revision,
  RevisionStatus,
} from "./generated/index.ts";

export interface WaitOptions<S extends string> {
  timeoutSeconds: number;
  intervalSeconds: number;
  /** Included in the timeout error message, e.g. the id of the resource being polled. */
  label?: string;
  /** Called whenever the observed status changes, including for the first observation. */
  onStatus?: (status: S) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type WaitForRevisionOptions = WaitOptions<RevisionStatus>;
export type WaitForLegalNoticesReportOptions = WaitOptions<LegalNoticesReportState>;

const REVISION_TERMINAL: ReadonlySet<RevisionStatus> = new Set(["completed", "failed"]);
const REPORT_TERMINAL: ReadonlySet<LegalNoticesReportState> = new Set(["completed", "failed"]);

/** Polls a revision until its status is `completed` or `failed`. Throws on timeout. */
export function waitForRevision(
  fetcher: () => Promise<Revision>,
  options: WaitForRevisionOptions,
): Promise<Revision> {
  return pollUntil(fetcher, (revision) => revision.status, REVISION_TERMINAL, options);
}

/** Polls a legal notices report until its state is `completed` or `failed`. Throws on timeout. */
export function waitForLegalNoticesReport(
  fetcher: () => Promise<LegalNoticesReport>,
  options: WaitForLegalNoticesReportOptions,
): Promise<LegalNoticesReport> {
  return pollUntil(fetcher, (report) => report.state, REPORT_TERMINAL, options);
}

async function pollUntil<T, S extends string>(
  fetcher: () => Promise<T>,
  statusOf: (value: T) => S,
  terminal: ReadonlySet<S>,
  options: WaitOptions<S>,
): Promise<T> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + options.timeoutSeconds * 1000;
  let lastStatus: S | undefined;
  while (true) {
    const value = await fetcher();
    const status = statusOf(value);
    if (status !== lastStatus) {
      options.onStatus?.(status);
      lastStatus = status;
    }
    if (terminal.has(status)) return value;
    if (now() >= deadline) {
      const tail = options.label ? ` for ${options.label}` : "";
      throw new Error(
        `Timed out after ${options.timeoutSeconds}s waiting${tail} (last status: ${status}).`,
      );
    }
    await sleep(options.intervalSeconds * 1000);
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
