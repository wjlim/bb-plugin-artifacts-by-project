// bb-plugin-artifacts-by-project — backend.
//
// Claude Code reports every artifact a session publishes in a
// `session_metadata` system message (metadata.artifacts[]: url, title, kind,
// updated_at). bb stores that message as a `provider/unhandled` thread event.
// This plugin scans those events per thread, files each artifact under the
// thread's bb project, and keeps the index in its own SQLite database.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const artifactSchema = z.object({
  url: z.string(),
  title: z.string(),
  kind: z.string().nullable(),
  updatedAt: z.string().nullable(),
  threadId: z.string(),
  threadTitle: z.string().nullable(),
  firstSeenAt: z.number(),
});
export type ArtifactRow = z.infer<typeof artifactSchema>;

const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string().nullable(),
  artifacts: z.array(artifactSchema),
});
export type ProjectGroup = z.infer<typeof projectSchema>;

const listOutput = z.object({
  projects: z.array(projectSchema),
  total: z.number(),
  lastSyncAt: z.number().nullable(),
  syncing: z.boolean(),
});
export type ListOutput = z.infer<typeof listOutput>;

export const rpcContract = defineRpcContract({
  artifacts_list: { input: z.null(), output: listOutput },
  artifacts_sync: {
    input: z.object({ full: z.boolean().optional() }),
    output: z.object({ threadsScanned: z.number(), added: z.number() }),
  },
});

/** Realtime channel app.tsx listens on. */
const CHANGED = "artifacts-changed";
const SYNC_CRON = "*/5 * * * *";
const THREAD_PAGE = 200;
const EVENT_PAGE = 100;

interface FoundArtifact {
  url: string;
  title: string;
  kind: string | null;
  updatedAt: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** Pulls metadata.artifacts[] out of a provider/unhandled event payload. */
function extractArtifacts(payload: unknown): FoundArtifact[] {
  if (!isRecord(payload)) return [];
  const params = isRecord(payload.rawEvent) ? payload.rawEvent.params : null;
  const message = isRecord(params) ? params.message : null;
  if (!isRecord(message) || message.subtype !== "session_metadata") return [];
  const metadata = message.metadata;
  const list = isRecord(metadata) ? metadata.artifacts : null;
  if (!Array.isArray(list)) return [];
  const found: FoundArtifact[] = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const url = str(entry.url);
    if (url === null || !/^https:\/\/claude\.ai\//u.test(url)) continue;
    found.push({
      url,
      title: str(entry.title) ?? url,
      kind: str(entry.kind),
      updatedAt: str(entry.updated_at),
    });
  }
  return found;
}

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS artifacts (
       url TEXT PRIMARY KEY,
       title TEXT NOT NULL,
       kind TEXT,
       updated_at TEXT,
       project_id TEXT NOT NULL,
       thread_id TEXT NOT NULL,
       first_seen_at INTEGER NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS artifacts_project ON artifacts (project_id)`,
    `CREATE TABLE IF NOT EXISTS scan_state (
       thread_id TEXT PRIMARY KEY,
       last_seq INTEGER NOT NULL,
       thread_updated_at INTEGER NOT NULL
     )`,
  ]);

  const upsert = db.prepare(
    `INSERT INTO artifacts (url, title, kind, updated_at, project_id, thread_id, first_seen_at)
     VALUES (@url, @title, @kind, @updatedAt, @projectId, @threadId, @now)
     ON CONFLICT(url) DO UPDATE SET
       title = excluded.title,
       kind = excluded.kind,
       updated_at = COALESCE(excluded.updated_at, artifacts.updated_at),
       project_id = excluded.project_id,
       thread_id = excluded.thread_id`,
  );
  const existing = db.prepare(`SELECT 1 FROM artifacts WHERE url = ?`);
  const getState = db.prepare(
    `SELECT last_seq AS lastSeq, thread_updated_at AS updatedAt FROM scan_state WHERE thread_id = ?`,
  );
  const putState = db.prepare(
    `INSERT INTO scan_state (thread_id, last_seq, thread_updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET
       last_seq = excluded.last_seq,
       thread_updated_at = excluded.thread_updated_at`,
  );

  let syncing = false;
  let lastSyncAt: number | null =
    (await bb.storage.kv.get<number>("lastSyncAt")) ?? null;

  /** Scans one thread's new events. Returns how many artifacts were new. */
  async function scanThread(
    threadId: string,
    projectId: string,
    updatedAt: number,
    full: boolean,
  ): Promise<number> {
    const state = getState.get(threadId) as
      | { lastSeq: number; updatedAt: number }
      | undefined;
    if (!full && state !== undefined && state.updatedAt >= updatedAt) return 0;
    let afterSeq = full || state === undefined ? 0 : state.lastSeq;
    let added = 0;
    for (;;) {
      const rows = (await bb.sdk.threads.events.list({
        threadId,
        afterSeq,
        limit: EVENT_PAGE,
        types: ["provider/unhandled"],
      })) as unknown as Array<{ seq: number | string; data?: unknown; payload?: unknown }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        for (const artifact of extractArtifacts(row.data ?? row.payload)) {
          if (existing.get(artifact.url) === undefined) added += 1;
          upsert.run({
            ...artifact,
            projectId,
            threadId,
            now: Date.now(),
          });
        }
        afterSeq = Math.max(afterSeq, Number(row.seq));
      }
      if (rows.length < EVENT_PAGE) break;
    }
    // Events of other types may follow; the thread's updatedAt marks the scan.
    putState.run(threadId, afterSeq, updatedAt);
    return added;
  }

  async function sync(full = false): Promise<{ threadsScanned: number; added: number }> {
    if (syncing) return { threadsScanned: 0, added: 0 };
    syncing = true;
    bb.realtime.publish(CHANGED, { syncing: true });
    let threadsScanned = 0;
    let added = 0;
    try {
      for (let offset = 0; ; offset += THREAD_PAGE) {
        const page = (await bb.sdk.threads.list({
          limit: THREAD_PAGE,
          offset,
          archived: undefined,
          includeHidden: true,
        } as never)) as unknown as Array<{
          id: string;
          projectId: string;
          updatedAt: number;
          providerId?: string;
        }>;
        for (const thread of page) {
          if (thread.providerId !== undefined && thread.providerId !== "claude-code") continue;
          try {
            added += await scanThread(thread.id, thread.projectId, thread.updatedAt, full);
            threadsScanned += 1;
          } catch (cause) {
            bb.log.warn(`scan failed for ${thread.id}: ${String(cause)}`);
          }
        }
        if (page.length < THREAD_PAGE) break;
      }
      lastSyncAt = Date.now();
      await bb.storage.kv.set("lastSyncAt", lastSyncAt);
    } finally {
      syncing = false;
      bb.realtime.publish(CHANGED, { syncing: false, added });
    }
    return { threadsScanned, added };
  }

  async function projectNames(): Promise<
    Map<string, { name: string; path: string | null }>
  > {
    const list = (await bb.sdk.projects.list({ includePersonal: true })) as unknown as Array<{
      id: string;
      name?: string;
      path?: string | null;
    }>;
    return new Map(
      list.map((project) => [
        project.id,
        { name: project.name ?? project.id, path: project.path ?? null },
      ]),
    );
  }

  async function threadTitles(ids: string[]): Promise<Map<string, string | null>> {
    const titles = new Map<string, string | null>();
    for (let index = 0; index < ids.length; index += 200) {
      const chunk = ids.slice(index, index + 200);
      const threads = (await bb.sdk.threads.list({
        threadIds: chunk,
        limit: 200,
        includeHidden: true,
      } as never)) as unknown as Array<{ id: string; title: string | null }>;
      for (const thread of threads) titles.set(thread.id, thread.title);
    }
    return titles;
  }

  async function list(): Promise<ListOutput> {
    const rows = db
      .prepare(
        `SELECT url, title, kind, updated_at AS updatedAt, project_id AS projectId,
                thread_id AS threadId, first_seen_at AS firstSeenAt
         FROM artifacts
         ORDER BY COALESCE(updated_at, '') DESC, first_seen_at DESC`,
      )
      .all() as Array<Omit<ArtifactRow, "threadTitle"> & { projectId: string }>;
    const [names, titles] = await Promise.all([
      projectNames(),
      threadTitles([...new Set(rows.map((row) => row.threadId))]),
    ]);
    const groups = new Map<string, ProjectGroup>();
    for (const { projectId, ...row } of rows) {
      let group = groups.get(projectId);
      if (group === undefined) {
        const meta = names.get(projectId);
        group = {
          id: projectId,
          name: meta?.name ?? projectId,
          path: meta?.path ?? null,
          artifacts: [],
        };
        groups.set(projectId, group);
      }
      group.artifacts.push({ ...row, threadTitle: titles.get(row.threadId) ?? null });
    }
    const projects = [...groups.values()].sort((a, b) => {
      const recent = (g: ProjectGroup) => g.artifacts[0]?.updatedAt ?? "";
      return recent(b).localeCompare(recent(a));
    });
    return { projects, total: rows.length, lastSyncAt, syncing };
  }

  bb.rpc.register(rpcContract, {
    artifacts_list: () => list(),
    artifacts_sync: ({ full }) => sync(full === true),
  });

  // Keep the index fresh: once at startup, then every five minutes.
  void sync().catch((cause) => bb.log.warn(`initial sync failed: ${String(cause)}`));
  bb.background.schedule("sync", SYNC_CRON, async () => {
    await sync();
  });

  const usage = [
    "Usage:",
    "  bb artifacts-by-project list [--project <id>] [--json]",
    "  bb artifacts-by-project sync [--full] [--json]",
  ].join("\n");
  bb.cli.register({
    name: "artifacts-by-project",
    summary: "List the Claude artifacts created in bb threads, grouped by bb project",
    commands: [
      {
        name: "list",
        summary: "List artifacts grouped by project",
        usage: "bb artifacts-by-project list [--project <id>] [--json]",
      },
      {
        name: "sync",
        summary: "Rescan thread events for new artifacts",
        usage: "bb artifacts-by-project sync [--full] [--json]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const full = argv.includes("--full");
      const projectFlag = argv.indexOf("--project");
      const projectId = projectFlag >= 0 ? argv[projectFlag + 1] : undefined;
      const [command] = argv.filter(
        (arg, index) =>
          !arg.startsWith("--") && (projectFlag < 0 || index !== projectFlag + 1),
      );
      if (command === "sync") {
        const result = await sync(full);
        return {
          exitCode: 0,
          stdout: json
            ? JSON.stringify(result)
            : `Scanned ${result.threadsScanned} threads, ${result.added} new artifacts.`,
        };
      }
      if (command === "list") {
        const result = await list();
        const projects =
          projectId === undefined
            ? result.projects
            : result.projects.filter((project) => project.id === projectId);
        if (json) return { exitCode: 0, stdout: JSON.stringify({ ...result, projects }) };
        if (projects.length === 0) return { exitCode: 0, stdout: "No artifacts yet." };
        const text = projects
          .map(
            (project) =>
              `${project.name} (${project.id}) — ${project.artifacts.length}\n` +
              project.artifacts
                .map((a) => `  ${(a.updatedAt ?? "").slice(0, 10)}  ${a.title}\n    ${a.url}`)
                .join("\n"),
          )
          .join("\n\n");
        return { exitCode: 0, stdout: text };
      }
      return { exitCode: command === undefined ? 0 : 1, stdout: usage };
    },
  });

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}
