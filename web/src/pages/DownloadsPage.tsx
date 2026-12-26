import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { toast } from "@ui-sdk/react/toast";
import { Loader2, Pause, Play, RefreshCw, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import {
  api,
  type QuarkDownloadOperation,
  type QuarkDownloadStatus,
  type QuarkDownloadTask,
} from "../lib/api";
import {
  formatBytes,
  formatEta,
  formatRelativeTime,
  formatSpeed,
} from "../lib/format";
import { m } from "../paraglide/messages";
import {
  AppButton,
  AppProgress,
  cn,
  ConfirmDialog,
  Panel,
  Tag,
} from "../components/ui";

function getStatusMeta(status: QuarkDownloadStatus): {
  label: string;
  tone: "solid" | "muted" | "outline";
} {
  switch (status) {
    case "new":
      return { label: m.downloads_status_new(), tone: "outline" };
    case "init":
      return { label: m.downloads_status_init(), tone: "muted" };
    case "ready":
      return { label: m.downloads_status_ready(), tone: "muted" };
    case "running":
      return { label: m.downloads_status_running(), tone: "solid" };
    case "pause":
      return { label: m.downloads_status_pause(), tone: "outline" };
    case "finish":
      return { label: m.downloads_status_finish(), tone: "muted" };
    case "cancel":
      return { label: m.downloads_status_cancel(), tone: "outline" };
    case "error":
      return { label: m.downloads_status_error(), tone: "solid" };
    default:
      return { label: m.common_unknown(), tone: "outline" };
  }
}

type Filter = "all" | "running" | "pause" | "finish" | "error";

export function DownloadsPage() {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<Filter>("all");
  const [cancelTarget, setCancelTarget] = useState<QuarkDownloadTask | null>(null);

  const downloadsQuery = useQuery({
    queryKey: ["downloads"],
    queryFn: () => api.listDownloads(),
    refetchInterval: (q) => {
      const hasActive = q.state.data?.tasks.some((t) =>
        ["new", "init", "ready", "running"].includes(t.status),
      );
      return hasActive ? 2_000 : 8_000;
    },
  });

  const controlMutation = useMutation({
    mutationFn: ({
      taskIds,
      operation,
    }: {
      taskIds: string[];
      operation: QuarkDownloadOperation;
    }) => api.controlDownloads(taskIds, operation),
    onSuccess: (_, vars) => {
      toast.success(
        vars.operation === "pause"
          ? m.downloads_paused()
          : vars.operation === "resume"
            ? m.downloads_resumed()
            : m.downloads_removed(),
      );
      void queryClient.invalidateQueries({ queryKey: ["downloads"] });
      setCancelTarget(null);
    },
    onError: (err: Error) => {
      toast.error(err.message || m.common_op_failed());
    },
  });

  const tasks = downloadsQuery.data?.tasks ?? [];
  const counts = downloadsQuery.data?.counts ?? {
    total: 0,
    running: 0,
    paused: 0,
    finished: 0,
    failed: 0,
  };

  const totalSpeed = useMemo(
    () =>
      tasks
        .filter((t) => t.status === "running")
        .reduce((acc, t) => acc + (t.speedBytesPerSec || 0), 0),
    [tasks],
  );

  const filtered = useMemo(() => {
    if (filter === "all") return tasks;
    if (filter === "running") {
      return tasks.filter((t) =>
        ["new", "init", "ready", "running"].includes(t.status),
      );
    }
    return tasks.filter((t) => t.status === filter);
  }, [tasks, filter]);

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 border-b border-zinc-200 pb-3 dark:border-zinc-800 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-baseline gap-3">
          <h1 className="text-base font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
            {m.downloads_title()}
          </h1>
          <span className="font-mono text-xs text-zinc-500 tabular-nums dark:text-zinc-400">
            {formatSpeed(totalSpeed)}
          </span>
        </div>
        <AppButton
          variant="secondary"
          onClick={() => downloadsQuery.refetch()}
          disabled={downloadsQuery.isFetching}
        >
          <RefreshCw
            className={cn(
              "h-3 w-3",
              downloadsQuery.isFetching && "animate-spin",
            )}
          />
          {m.common_refresh()}
        </AppButton>
      </div>

      <div className="grid grid-cols-2 gap-px border border-zinc-200 bg-zinc-200 dark:border-zinc-800 dark:bg-zinc-800 lg:grid-cols-5">
        {[
          { label: m.downloads_metric_speed(), value: formatSpeed(totalSpeed) },
          { label: m.downloads_metric_running(), value: String(counts.running) },
          { label: m.downloads_metric_paused(), value: String(counts.paused) },
          { label: m.downloads_metric_finished(), value: String(counts.finished) },
          { label: m.downloads_metric_failed(), value: String(counts.failed) },
        ].map((metric, i) => (
          <div
            key={metric.label}
            className={cn(
              "bg-white px-3.5 py-2.5 dark:bg-zinc-950",
              i === 4 && "col-span-2 lg:col-span-1",
            )}
          >
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
              {metric.label}
            </div>
            <div className="mt-0.5 font-mono text-base font-semibold text-zinc-950 tabular-nums dark:text-zinc-50">
              {metric.value}
            </div>
          </div>
        ))}
      </div>

      <SegmentedControl
        value={filter}
        onValueChange={(v) => setFilter(v as Filter)}
        aria-label={m.downloads_filter_label()}
        className="inline-flex flex-wrap items-center gap-0.5 rounded-sm border border-zinc-200 bg-zinc-50 p-0.5 dark:border-zinc-800 dark:bg-zinc-900"
      >
        {(
          [
            { value: "all", label: m.downloads_filter_all({ count: counts.total }) },
            { value: "running", label: m.downloads_filter_running({ count: counts.running }) },
            { value: "pause", label: m.downloads_filter_paused({ count: counts.paused }) },
            { value: "finish", label: m.downloads_filter_finished({ count: counts.finished }) },
            { value: "error", label: m.downloads_filter_failed({ count: counts.failed }) },
          ] as const
        ).map((item) => (
          <SegmentedControlItem
            key={item.value}
            value={item.value}
            className="cursor-pointer rounded-[2px] px-2.5 py-1 font-mono text-[11px] text-zinc-600 transition-colors data-[checked]:bg-zinc-950 data-[checked]:text-white dark:text-zinc-400 dark:data-[checked]:bg-zinc-50 dark:data-[checked]:text-zinc-950"
          >
            {item.label}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>

      {downloadsQuery.isPending ? (
        <Panel className="flex h-48 items-center justify-center">
          <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {m.common_loading()}
          </div>
        </Panel>
      ) : downloadsQuery.isError ? (
        <Panel className="flex h-48 flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
            {m.downloads_load_failed()}
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {downloadsQuery.error.message}
          </p>
          <AppButton onClick={() => downloadsQuery.refetch()}>{m.common_retry()}</AppButton>
        </Panel>
      ) : filtered.length === 0 ? (
        <Panel className="flex h-48 items-center justify-center text-xs text-zinc-400 dark:text-zinc-500">
          {m.downloads_empty()}
        </Panel>
      ) : (
        <Panel className="divide-y divide-zinc-200 dark:divide-zinc-800">
          {filtered.map((task) => {
            const meta = getStatusMeta(task.status);
            const isActive = task.status === "running";
            const isPaused = task.status === "pause";
            const isError = task.status === "error";
            const canPause = ["new", "init", "ready", "running"].includes(task.status);
            const canResume = isPaused || isError;

            return (
              <div key={task.taskId} className="p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="truncate text-[13px] font-medium text-zinc-950 dark:text-zinc-50"
                        title={task.name}
                      >
                        {task.name}
                      </span>
                      <Tag tone={meta.tone}>{meta.label}</Tag>
                    </div>

                    <div className="flex items-center gap-3">
                      <AppProgress
                        value={task.progressPercent}
                        muted={isPaused}
                        size="sm"
                        label={task.name}
                      />
                      <span className="w-12 shrink-0 text-right font-mono text-xs font-medium text-zinc-900 tabular-nums dark:text-zinc-100">
                        {task.progressPercent.toFixed(1)}%
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-zinc-500 tabular-nums dark:text-zinc-400">
                      <span>
                        {formatBytes(task.transferredBytes)} /{" "}
                        {formatBytes(task.sizeBytes)}
                      </span>
                      {isActive ? (
                        <span className="font-medium text-zinc-950 dark:text-zinc-50">
                          {formatSpeed(task.speedBytesPerSec)}
                        </span>
                      ) : null}
                      {isActive ? (
                        <span>
                          ETA{" "}
                          {formatEta(
                            task.sizeBytes,
                            task.transferredBytes,
                            task.speedBytesPerSec,
                          )}
                        </span>
                      ) : null}
                      {task.updatedAt ? (
                        <span className="text-zinc-400 dark:text-zinc-500">
                          {formatRelativeTime(task.updatedAt)}
                        </span>
                      ) : null}
                    </div>

                    {task.path ? (
                      <div
                        className="truncate font-mono text-[11px] text-zinc-400 dark:text-zinc-500"
                        title={task.path}
                      >
                        {task.path}
                      </div>
                    ) : null}

                    {task.error ? (
                      <div className="border-l-2 border-zinc-950 bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-900 dark:border-zinc-100 dark:bg-zinc-900 dark:text-zinc-100">
                        {task.error}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {canPause ? (
                      <AppButton
                        size="xs"
                        variant="secondary"
                        disabled={controlMutation.isPending}
                        onClick={() =>
                          controlMutation.mutate({
                            taskIds: [task.taskId],
                            operation: "pause",
                          })
                        }
                      >
                        <Pause className="h-3 w-3" />
                        {m.common_pause()}
                      </AppButton>
                    ) : null}
                    {canResume ? (
                      <AppButton
                        size="xs"
                        variant="primary"
                        disabled={controlMutation.isPending}
                        onClick={() =>
                          controlMutation.mutate({
                            taskIds: [task.taskId],
                            operation: "resume",
                          })
                        }
                      >
                        <Play className="h-3 w-3" />
                        {isError ? m.common_retry() : m.common_resume()}
                      </AppButton>
                    ) : null}
                    <AppButton
                      size="xs"
                      variant="ghost"
                      onClick={() => setCancelTarget(task)}
                    >
                      <Trash2 className="h-3 w-3" />
                      {m.common_remove()}
                    </AppButton>
                  </div>
                </div>
              </div>
            );
          })}
        </Panel>
      )}

      <ConfirmDialog
        open={Boolean(cancelTarget)}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null);
        }}
        title={m.downloads_remove_title()}
        description={
          cancelTarget
            ? m.downloads_remove_desc({ name: cancelTarget.name })
            : ""
        }
        confirmLabel={m.common_remove()}
        onConfirm={() => {
          if (!cancelTarget) return;
          return controlMutation.mutateAsync({
            taskIds: [cancelTarget.taskId],
            operation: "cancel",
          });
        }}
      />
    </div>
  );
}
