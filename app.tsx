// bb-plugin-artifacts-by-project — frontend: a sidebar page that lists the
// Claude artifacts created in bb threads, grouped by bb project.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ArtifactRow, ListOutput, ProjectGroup, rpcContract } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

function useArtifacts() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<ListOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const report = useCallback((cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);
  const refetch = useCallback(() => {
    rpc.call("artifacts_list", null).then((result) => {
      setData(result);
      setError(null);
    }, report);
  }, [rpc, report]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime("artifacts-changed", refetch);
  const sync = useCallback(
    (full: boolean) => {
      setSyncing(true);
      rpc
        .call("artifacts_sync", { full })
        .then(refetch, report)
        .finally(() => setSyncing(false));
    },
    [rpc, refetch, report],
  );
  return { data, error, syncing: syncing || data?.syncing === true, sync };
}

function formatDate(value: string | null): string {
  if (value === null) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString();
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

function ArtifactItem({ artifact }: { artifact: ArtifactRow }) {
  return (
    <li className="flex items-center gap-3 py-2.5 text-sm">
      <Icon name="FileText" className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <a
          href={artifact.url}
          target="_blank"
          rel="noreferrer"
          className="block truncate font-medium hover:underline"
        >
          {artifact.title}
        </a>
        {artifact.threadTitle === null ? null : (
          <span className="block truncate text-xs text-muted-foreground">
            {artifact.threadTitle}
          </span>
        )}
      </div>
      <span className="shrink-0 text-xs text-muted-foreground">
        {formatDate(artifact.updatedAt)}
      </span>
    </li>
  );
}

function ProjectSection({
  group,
  forceOpen,
}: {
  group: ProjectGroup;
  forceOpen: boolean;
}) {
  const [open, setOpen] = useState(true);
  const expanded = open || forceOpen;
  return (
    <section className="rounded-lg border border-border bg-card">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-4 py-3 text-left"
      >
        <Icon
          name="ChevronRight"
          className={cn("size-4 shrink-0 transition-transform", expanded && "rotate-90")}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{group.name}</span>
          {group.path === null ? null : (
            <span className="block truncate text-xs text-muted-foreground">{group.path}</span>
          )}
        </span>
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
          {group.artifacts.length}
        </span>
      </button>
      {expanded ? (
        <ul className="divide-y divide-border border-t border-border px-4">
          {group.artifacts.map((artifact) => (
            <ArtifactItem key={artifact.url} artifact={artifact} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function ArtifactsPage() {
  const { data, error, syncing, sync } = useArtifacts();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();

  const groups = useMemo(() => {
    if (data === null) return [];
    if (needle === "") return data.projects;
    return data.projects
      .map((project) => {
        const projectMatch = project.name.toLowerCase().includes(needle);
        const artifacts = projectMatch
          ? project.artifacts
          : project.artifacts.filter(
              (a) =>
                a.title.toLowerCase().includes(needle) ||
                (a.threadTitle ?? "").toLowerCase().includes(needle),
            );
        return { ...project, artifacts };
      })
      .filter((project) => project.artifacts.length > 0);
  }, [data, needle]);

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl px-4 pb-4 pt-3 md:px-5 md:pt-4">
        <div className="flex items-center gap-2">
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search by title, thread, or project"
            aria-label="Search artifacts"
          />
          <Button variant="outline" disabled={syncing} onClick={() => sync(false)}>
            <Icon name="RefreshCw" className={cn("size-4", syncing && "animate-spin")} />
            Sync
          </Button>
          <Button variant="ghost" disabled={syncing} onClick={() => sync(true)}>
            Rescan all
          </Button>
        </div>
        {error === null ? null : (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="mt-4 space-y-3">
          {data === null ? (
            <EmptyState>Loading artifacts…</EmptyState>
          ) : groups.length === 0 ? (
            <EmptyState>
              {needle === ""
                ? "No artifacts found in your Claude Code threads yet."
                : "No artifacts match your search."}
            </EmptyState>
          ) : (
            groups.map((group) => (
              <ProjectSection key={group.id} group={group} forceOpen={needle !== ""} />
            ))
          )}
        </div>
        {data === null ? null : (
          <p className="mt-3 text-xs text-muted-foreground">
            {data.total} artifacts
            {data.lastSyncAt === null
              ? ""
              : ` · synced ${new Date(data.lastSyncAt).toLocaleTimeString()}`}
          </p>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "artifacts",
    title: "Artifacts",
    icon: "LayoutGrid",
    path: "artifacts",
    component: ArtifactsPage,
  });
});
