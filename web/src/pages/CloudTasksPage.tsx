import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Tabs, TabsList, TabsTab } from "@ui-sdk/react/tabs";
import { toast } from "@ui-sdk/react/toast";
import { Loader2, Play, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
  api,
  type QuarkTask,
  type QuarkTaskStatus,
  type QuarkTaskStatusFilter,
} from "../lib/api";
import {
  formatBytes,
  formatRelativeTime,
  getCloudTaskTypeLabel,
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

function getStatusMeta(status: QuarkTaskStatus): {
  label: string;
  tone: "solid" | "muted" | "outline";
} {
  switch (status) {
    case "todo":
      return { label: m.cloud_status_todo(), tone: "outline" };
    case "running":
      return { label: m.cloud_status_running(), tone: "solid" };
    case "finish":
      return { label: m.cloud_status_finish(), tone: "muted" };
    case "pause":
      return { label: m.cloud_status_pause(), tone: "outline" };
    case "fail":
      return { label: m.cloud_status_fail(), tone: "solid" };
  }
}

export function CloudTasksPage() {
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<QuarkTaskStatusFilter>("all");
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [loadedTasks, setLoadedTasks] = useState<QuarkTask[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<QuarkTask | null>(null);

  const tasksQuery = useQuery({
    queryKey: ["cloud-tasks", statusFilter, cursor],
    queryFn: () =>
      api.listCloudTasks({
        status: statusFilter,
        size: 30,
        cursor,
      }),
    refetchInterval: (q) => {
      if (cursor) return false;
      const running = q.state.data?.counts.running ?? 0;
      return running > 0 ? 4_000 : 15_000;
    },
  });

  useEffect(() => {
    if (!tasksQuery.data) return;
    if (!cursor) {
      setLoadedTasks(tasksQuery.data.tasks);
    } else {
      setLoadedTasks((prev) => {
        const seen = new Set(prev.map((t) => t.taskId));
        const next = [...prev];
        for (const t of tasksQuery.data.tasks) {
          if (!seen.has(t.taskId)) next.push(t);
        }
        return next;
      });
    }
  }, [tasksQuery.data, cursor]);

  const handleTabChange = (val: string | null) => {
    if (!val) return;
    setStatusFilter(val as QuarkTaskStatusFilter);
    setCursor(undefined);
    setLoadedTasks([]);
  };

  const tabs: Array<{ value: QuarkTaskStatusFilter; label: string }> = [
    { value: "all", label: m.cloud_tab_all() },
    { value: "running", label: m.cloud_tab_running() },
    { value: "todo", label: m.cloud_tab_todo() },
    { value: "pause", label: m.cloud_tab_pause() },
    { value: "fail", label: m.cloud_tab_fail() },
    { value: "finish", label: m.cloud_tab_finish() },
  ];

  const controlMutation = useMutation({
    mutationFn: ({
      taskIds,
      operation,
    }: {
      taskIds: string[];
      operation: "resume" | "delete";
    }) => api.controlCloudTasks(taskIds, operation),
    onSuccess: (_, vars) => {
      toast.success(
        vars.operation === "resume" ? m.cloud_resumed() : m.cloud_deleted(),
      );
      setCursor(undefined);
      void queryClient.invalidateQueries({ queryKey: ["cloud-tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["status"] });
      setDeleteTarget(null);
    },
    onError: (err: Error) => {
      toast.error(err.message || m.common_op_failed());
    },
  });

  const counts = tasksQuery.data?.counts;
  const nextCursor = tasksQuery.data?.cursor ?? null;

  const getCount = (val: QuarkTaskStatusFilter) => {
    if (!counts) return undefined;
    return val === "all" ? counts.total : counts[val];
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 border-b border-zinc-200 pb-3 dark:border-zinc-800 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-baseline gap-3">
          <h1 className="text-base font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
            {m.cloud_title()}
          </h1>
          {counts ? (
            <span className="font-mono text-xs text-zinc-400 tabular-nums dark:text-zinc-500">
              {m.cloud_total({ count: counts.total })}
            </span>
          ) : null}
        </div>
        <AppButton
          variant="secondary"
          onClick={() => {
            setCursor(undefined);
            void tasksQuery.refetch();
          }}
          disabled={tasksQuery.isFetching}
        >
          <RefreshCw
            className={cn(
              "h-3 w-3",
              tasksQuery.isFetching && "animate-spin",
            )}
          />
          {m.common_refresh()}
        </AppButton>
      </div>

      <Tabs value={statusFilter} onValueChange={handleTabChange}>
        <TabsList className="flex flex-wrap items-center gap-0 border-b border-zinc-200 dark:border-zinc-800">
          {tabs.map((tab) => {
            const count = getCount(tab.value);
            return (
              <TabsTab
                key={tab.value}
                value={tab.value}
                className="relative -mb-px inline-flex cursor-pointer items-center gap-1.5 border-b-2 border-transparent px-3 py-2 text-xs text-zinc-500 transition-colors hover:text-zinc-950 data-[selected]:border-zinc-950 data-[selected]:font-medium data-[selected]:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-50 dark:data-[selected]:border-zinc-50 dark:data-[selected]:text-zinc-50"
              >
                <span>{tab.label}</span>
                {typeof count === "number" ? (
                  <span className="font-mono text-[11px] text-zinc-400 tabular-nums dark:text-zinc-500">
                    {count}
                  </span>
                ) : null}
              </TabsTab>
            );
          })}
        </TabsList>
      </Tabs>

      {tasksQuery.isPending && loadedTasks.length === 0 ? (
        <Panel className="flex h-48 items-center justify-center">
          <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {m.common_loading()}
          </div>
        </Panel>
      ) : tasksQuery.isError && loadedTasks.length === 0 ? (
        <Panel className="flex h-48 flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
            {m.cloud_load_failed()}
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {tasksQuery.error.message}
          </p>
          <AppButton onClick={() => tasksQuery.refetch()}>{m.common_retry()}</AppButton>
        </Panel>
      ) : loadedTasks.length === 0 ? (
        <Panel className="flex h-48 flex-col items-center justify-center gap-2.5 p-6 text-center">
          <div className="text-xs text-zinc-600 dark:text-zinc-400">
            {statusFilter === "all" && counts && counts.total > 0
              ? m.cloud_empty_all_hint()
              : m.cloud_empty()}
          </div>
          {statusFilter === "all" && counts && counts.total > 0 ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              {counts.running > 0 ? (
                <AppButton size="xs" onClick={() => handleTabChange("running")}>
                  {m.cloud_view_running({ count: counts.running })}
                </AppButton>
              ) : null}
              {counts.todo > 0 ? (
                <AppButton size="xs" onClick={() => handleTabChange("todo")}>
                  {m.cloud_view_todo({ count: counts.todo })}
                </AppButton>
              ) : null}
              {counts.pause > 0 ? (
                <AppButton
                  size="xs"
                  variant="primary"
                  onClick={() => handleTabChange("pause")}
                >
                  {m.cloud_view_pause({ count: counts.pause })}
                </AppButton>
              ) : null}
              {counts.fail > 0 ? (
                <AppButton size="xs" onClick={() => handleTabChange("fail")}>
                  {m.cloud_view_fail({ count: counts.fail })}
                </AppButton>
              ) : null}
            </div>
          ) : null}
        </Panel>
      ) : (
        <div className="space-y-3">
          <Panel className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {loadedTasks.map((task) => {
              const meta = getStatusMeta(task.status);
              const typeLabel = getCloudTaskTypeLabel(task.taskTypeName);
              const canResume = task.status === "pause" || task.status === "fail";

              return (
                <div key={task.taskId} className="p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="truncate text-[13px] font-medium text-zinc-950 dark:text-zinc-50"
                          title={task.title}
                        >
                          {task.title}
                        </span>
                        <Tag tone={meta.tone}>{meta.label}</Tag>
                        <Tag tone="outline">{typeLabel}</Tag>
                        {task.downloadType ? (
                          <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
                            {task.downloadType}
                          </span>
                        ) : null}
                      </div>

                      {task.status !== "finish" ? (
                        <div className="flex items-center gap-3">
                          <AppProgress
                            value={task.progressPercent}
                            muted={task.status === "pause"}
                            size="xs"
                            label={task.title}
                          />
                          <span className="w-10 shrink-0 text-right font-mono text-xs text-zinc-700 tabular-nums dark:text-zinc-300">
                            {task.progressPercent.toFixed(0)}%
                          </span>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-zinc-500 tabular-nums dark:text-zinc-400">
                        {task.sizeBytes !== null ? (
                          <span>
                            {task.transferredBytes !== null &&
                            task.status !== "finish"
                              ? `${formatBytes(task.transferredBytes)} / ${formatBytes(task.sizeBytes)}`
                              : formatBytes(task.sizeBytes)}
                          </span>
                        ) : null}
                        {task.fileNum !== null ? (
                          <span>
                            {m.cloud_files_count({
                              done: task.completedNum ?? 0,
                              total: task.fileNum,
                            })}
                          </span>
                        ) : null}
                        <span className="text-zinc-400 dark:text-zinc-500">
                          {formatRelativeTime(task.updatedAt ?? task.createdAt)}
                        </span>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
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
                          {task.status === "fail"
                            ? m.common_retry()
                            : m.common_resume()}
                        </AppButton>
                      ) : null}
                      <AppButton
                        size="xs"
                        variant="ghost"
                        onClick={() => setDeleteTarget(task)}
                      >
                        <Trash2 className="h-3 w-3" />
                        {m.common_delete()}
                      </AppButton>
                    </div>
                  </div>
                </div>
              );
            })}
          </Panel>

          {nextCursor ? (
            <div className="flex justify-center">
              <AppButton
                variant="secondary"
                disabled={tasksQuery.isFetching}
                onClick={() => setCursor(nextCursor)}
              >
                {tasksQuery.isFetching ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : null}
                {m.common_load_more()}
              </AppButton>
            </div>
          ) : null}
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={m.cloud_delete_title()}
        description={
          deleteTarget
            ? m.cloud_delete_desc({ title: deleteTarget.title })
            : ""
        }
        confirmLabel={m.common_delete()}
        onConfirm={() => {
          if (!deleteTarget) return;
          return controlMutation.mutateAsync({
            taskIds: [deleteTarget.taskId],
            operation: "delete",
          });
        }}
      />
    </div>
  );
}
