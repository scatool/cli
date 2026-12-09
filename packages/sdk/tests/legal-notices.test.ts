import { expect, test, vi } from "vite-plus/test";
import { createClient, createConfig } from "../src/generated/client/index.ts";
import { fetchLegalNotices } from "../src/index.ts";
import type { LegalNoticesReport, LegalNoticesReportState } from "../src/index.ts";

const PROJECT = "00000000-0000-0000-0000-000000000001";
const REVISION = "00000000-0000-0000-0000-000000000002";
const REPORT = "00000000-0000-0000-0000-000000000003";
const BASE = `https://example.test/v1/projects/${PROJECT}/revisions/${REVISION}/legal-notices`;

function report(state: LegalNoticesReportState): LegalNoticesReport {
  return {
    id: REPORT,
    revisionId: REVISION,
    name: "legal-notices",
    format: "html",
    state,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Routes requests by method and URL; `polls` are the report states returned by successive GETs. */
function fakeApi(polls: LegalNoticesReportState[], options: { create?: Response } = {}) {
  let poll = 0;
  return vi.fn<typeof globalThis.fetch>(async (input) => {
    const request = input as Request;
    if (request.method === "POST" && request.url === BASE) {
      return options.create ?? json(report("queued"), 201);
    }
    if (request.method === "GET" && request.url === `${BASE}/${REPORT}`) {
      return json(report(polls[Math.min(poll++, polls.length - 1)]!));
    }
    if (request.method === "GET" && request.url === `${BASE}/${REPORT}/download`) {
      return new Response("<h1>Notices</h1>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    return json({ title: "Not Found", status: 404 }, 404);
  });
}

function clientFor(fetch: typeof globalThis.fetch) {
  return createClient(createConfig({ baseUrl: "https://example.test", fetch }));
}

const noopSleep = async () => {};

test("creates a report, waits until it is completed and returns the downloaded content", async () => {
  const fetch = fakeApi(["queued", "processing", "completed"]);
  const onStatus = vi.fn();

  const content = await fetchLegalNotices({
    client: clientFor(fetch),
    projectId: PROJECT,
    revisionId: REVISION,
    format: "html",
    sleep: noopSleep,
    onStatus,
  });

  expect(content).toBe("<h1>Notices</h1>");
  expect(onStatus.mock.calls.map((c) => c[0])).toEqual(["queued", "processing", "completed"]);
  const create = fetch.mock.calls[0]![0] as Request;
  expect(await create.json()).toEqual({ format: "html" });
});

test("throws with the API error when the revision is not completed yet", async () => {
  const fetch = fakeApi([], {
    create: json({ title: "Revision not completed", status: 409 }, 409),
  });

  await expect(
    fetchLegalNotices({
      client: clientFor(fetch),
      projectId: PROJECT,
      revisionId: REVISION,
      format: "html",
      sleep: noopSleep,
    }),
  ).rejects.toThrow(
    /Creating the legal notices report failed \(HTTP 409\).*Revision not completed/,
  );
});

test("throws when report generation fails", async () => {
  const fetch = fakeApi(["processing", "failed"]);

  await expect(
    fetchLegalNotices({
      client: clientFor(fetch),
      projectId: PROJECT,
      revisionId: REVISION,
      format: "html",
      sleep: noopSleep,
    }),
  ).rejects.toThrow(`Generating legal notices report ${REPORT} failed.`);
  expect(fetch.mock.calls.some(([input]) => (input as Request).url.endsWith("/download"))).toBe(
    false,
  );
});

test("throws on timeout while the report is still being generated", async () => {
  const fetch = fakeApi(["processing"]);
  let nowMs = 0;

  await expect(
    fetchLegalNotices({
      client: clientFor(fetch),
      projectId: PROJECT,
      revisionId: REVISION,
      format: "html",
      timeoutSeconds: 4,
      intervalSeconds: 2,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    }),
  ).rejects.toThrow(/Timed out after 4s .*last status: processing/);
});

test("reports the cause of network failures instead of an empty object", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw new TypeError("fetch failed", {
      cause: new Error("connect ECONNREFUSED 127.0.0.1:7070"),
    });
  });
  await expect(
    fetchLegalNotices({
      client: clientFor(fetch),
      projectId: PROJECT,
      revisionId: REVISION,
      format: "html",
    }),
  ).rejects.toThrow(
    "Creating the legal notices report failed (no response): fetch failed (connect ECONNREFUSED 127.0.0.1:7070)",
  );
});

test.each([
  { name: "responseStyle: data", config: { responseStyle: "data" } },
  { name: "throwOnError: true", config: { throwOnError: true } },
] as const)("ignores a client configured with $name", async ({ config }) => {
  const client = createClient(
    createConfig({ baseUrl: "https://example.test", fetch: fakeApi(["completed"]), ...config }),
  );
  await expect(
    fetchLegalNotices({ client, projectId: PROJECT, revisionId: REVISION, format: "html" }),
  ).resolves.toBe("<h1>Notices</h1>");

  const failing = createClient(
    createConfig({
      baseUrl: "https://example.test",
      fetch: fakeApi([], { create: json({ title: "Revision not completed", status: 409 }, 409) }),
      ...config,
    }),
  );
  await expect(
    fetchLegalNotices({
      client: failing,
      projectId: PROJECT,
      revisionId: REVISION,
      format: "html",
    }),
  ).rejects.toThrow("Creating the legal notices report failed (HTTP 409)");
});
