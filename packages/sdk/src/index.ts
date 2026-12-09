export * from "./generated/index.ts";
export { type Client, type Config, createClient, createConfig } from "./generated/client/index.ts";
export {
  waitForLegalNoticesReport,
  waitForRevision,
  type WaitForLegalNoticesReportOptions,
  type WaitForRevisionOptions,
  type WaitOptions,
} from "./wait.ts";
export { fetchLegalNotices, type FetchLegalNoticesOptions } from "./legal-notices.ts";
