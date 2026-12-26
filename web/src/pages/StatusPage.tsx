import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Input } from "@ui-sdk/react/input";
import { toast } from "@ui-sdk/react/toast";
import {
  ExternalLink,
  Loader2,
  Play,
  QrCode,
  RefreshCw,
  RotateCw,
  Save,
  Square,
} from "lucide-react";
import { useEffect, useState } from "react";
import { API_BASE, api, type RuntimeConfig } from "../lib/api";
import {
  formatDuration,
  formatRelativeTime,
  formatTimestamp,
} from "../lib/format";
import { m } from "../paraglide/messages";
import {
  AppButton,
  AppProgress,
  AppSwitch,
  cn,
  ConfirmDialog,
  Panel,
  Tag,
} from "../components/ui";
import { QrLoginDialog } from "../components/QrLoginDialog";

export function StatusPage() {
  const queryClient = useQueryClient();
  const [qrOpen, setQrOpen] = useState(false);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [draftConfig, setDraftConfig] = useState<RuntimeConfig | null>(null);

  const statusQuery = useQuery({
    queryKey: ["status"],
    queryFn: api.getStatus,
    refetchInterval: 5_000,
  });

  const configQuery = useQuery({
    queryKey: ["config"],
    queryFn: api.getConfig,
  });

  useEffect(() => {
    if (configQuery.data && !draftConfig) {
      setDraftConfig(configQuery.data);
    }
  }, [configQuery.data, draftConfig]);

  const managerMutation = useMutation({
    mutationFn: (action: "start" | "stop" | "restart") =>
      action === "start"
        ? api.managerStart()
        : action === "stop"
          ? api.managerStop()
          : api.managerRestart(),
    onSuccess: (_, action) => {
      toast.success(
        action === "start"
          ? m.status_started()
          : action === "stop"
            ? m.status_stopped()
            : m.status_restarted(),
      );
      setStopConfirmOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["status"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || m.common_op_failed());
    },
  });

  const saveConfigMutation = useMutation({
    mutationFn: api.updateConfig,
    onSuccess: (updated) => {
      setDraftConfig(updated);
      queryClient.setQueryData(["config"], updated);
      toast.success(m.status_saved());
      void queryClient.invalidateQueries({ queryKey: ["status"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || m.status_save_failed());
    },
  });

  const status = statusQuery.data;
  const isDirty =
    draftConfig &&
    configQuery.data &&
    JSON.stringify(draftConfig) !== JSON.stringify(configQuery.data);

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 border-b border-zinc-200 pb-3 dark:border-zinc-800 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="text-base font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
          {m.status_title()}
        </h1>
        <div className="flex items-center gap-2">
          <a
            href={`${API_BASE}/`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-zinc-300 bg-white px-2.5 text-xs font-medium text-zinc-900 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-900"
          >
            <ExternalLink className="h-3 w-3" />
            {m.status_api_docs()}
          </a>
          <AppButton
            variant="secondary"
            onClick={() => {
              void statusQuery.refetch();
              void configQuery.refetch();
            }}
            disabled={statusQuery.isFetching}
          >
            <RefreshCw
              className={cn(
                "h-3 w-3",
                statusQuery.isFetching && "animate-spin",
              )}
            />
            {m.common_refresh()}
          </AppButton>
        </div>
      </div>

      {statusQuery.isPending && !status ? (
        <Panel className="flex h-32 items-center justify-center">
          <Loader2 className="h-4 w-4 animate-spin text-zinc-500 dark:text-zinc-400" />
        </Panel>
      ) : status ? (
        <>
          <div className="grid gap-px border border-zinc-200 bg-zinc-200 dark:border-zinc-800 dark:bg-zinc-800 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-2 bg-white p-4 dark:bg-zinc-950">
              <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                <span>{m.status_health()}</span>
                <Tag tone={status.health === "healthy" ? "muted" : "solid"}>
                  {status.health === "healthy"
                    ? "HEALTHY"
                    : status.health === "degraded"
                      ? "DEGRADED"
                      : "UNHEALTHY"}
                </Tag>
              </div>
              <div className="font-mono text-2xl font-semibold text-zinc-950 tabular-nums dark:text-zinc-50">
                {status.healthScore}
              </div>
              <AppProgress value={status.healthScore} size="xs" label={m.status_health()} />
            </div>

            <div className="space-y-1.5 bg-white p-4 dark:bg-zinc-950">
              <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                <span>{m.status_process()}</span>
                <Tag tone={status.process.alive ? "muted" : "outline"}>
                  CDP {status.process.alive ? "ON" : "OFF"}
                </Tag>
              </div>
              <div className="font-mono text-lg font-semibold text-zinc-950 dark:text-zinc-50">
                {status.process.state.toUpperCase()}
              </div>
              <div className="font-mono text-[11px] text-zinc-400 tabular-nums dark:text-zinc-500">
                {m.status_pid_idle({
                  pid: status.process.pid ?? m.common_none(),
                  idle: formatDuration(status.idleForMs),
                })}
              </div>
            </div>

            <div className="space-y-1.5 bg-white p-4 dark:bg-zinc-950">
              <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                <span>{m.status_session()}</span>
                <AppButton size="xs" onClick={() => setQrOpen(true)}>
                  <QrCode className="h-3 w-3" />
                  {m.status_scan()}
                </AppButton>
              </div>
              <div className="text-lg font-semibold text-zinc-950 dark:text-zinc-50">
                {status.login === "logged_in"
                  ? m.sidebar_logged_in()
                  : status.login === "logged_out"
                    ? m.sidebar_logged_out()
                    : m.common_unknown()}
              </div>
              <div className="font-mono text-[11px] text-zinc-400 tabular-nums dark:text-zinc-500">
                {m.status_active_cloud({
                  count: status.tasks.running ?? m.common_none(),
                })}
              </div>
            </div>

            <div className="space-y-1.5 bg-white p-4 dark:bg-zinc-950">
              <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                <span>{m.status_queue_guard()}</span>
                <Tag tone={status.guard.blocked ? "solid" : "muted"}>
                  {status.guard.blocked ? "BLOCKED" : "OK"}
                </Tag>
              </div>
              <div className="font-mono text-lg font-semibold text-zinc-950 tabular-nums dark:text-zinc-50">
                {status.queue.total}
              </div>
              <div className="truncate font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                {status.queue.current ?? status.guard.reason ?? "IDLE"}
              </div>
            </div>
          </div>

          {status.lastError ? (
            <div className="border-l-2 border-zinc-950 bg-zinc-50 px-3.5 py-2.5 font-mono text-xs text-zinc-900 dark:border-zinc-100 dark:bg-zinc-900 dark:text-zinc-100">
              {status.lastError}
            </div>
          ) : null}

          <Panel className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <h2 className="text-xs font-semibold text-zinc-950 dark:text-zinc-50">
                {m.status_process_control()}
              </h2>
              <p className="font-mono text-[11px] text-zinc-500 tabular-nums dark:text-zinc-400">
                {m.status_process_meta({
                  started: formatTimestamp(status.process.startedAt),
                  activity: formatRelativeTime(status.process.cdpActivityAt),
                  start: status.process.counts.start,
                  stop: status.process.counts.stop,
                })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <AppButton
                variant="primary"
                disabled={
                  managerMutation.isPending || status.process.state === "running"
                }
                onClick={() => managerMutation.mutate("start")}
              >
                <Play className="h-3 w-3" />
                {m.status_start()}
              </AppButton>
              <AppButton
                variant="secondary"
                disabled={managerMutation.isPending}
                onClick={() => managerMutation.mutate("restart")}
              >
                <RotateCw className="h-3 w-3" />
                {m.status_restart()}
              </AppButton>
              <AppButton
                variant="danger"
                disabled={
                  managerMutation.isPending || status.process.state === "stopped"
                }
                onClick={() => setStopConfirmOpen(true)}
              >
                <Square className="h-3 w-3" />
                {m.status_stop()}
              </AppButton>
              <a
                href={`${API_BASE}/vnc`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-zinc-300 bg-white px-2.5 text-xs font-medium text-zinc-900 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-900"
              >
                <ExternalLink className="h-3 w-3" />
                noVNC
              </a>
            </div>
          </Panel>
        </>
      ) : (
        <Panel className="p-6 text-center text-xs text-zinc-600 dark:text-zinc-400">
          {m.status_connect_failed({
            message: statusQuery.error?.message ?? m.common_unknown(),
          })}
        </Panel>
      )}

      <Panel className="p-4">
        <div className="flex items-center justify-between gap-4 border-b border-zinc-200 pb-3 dark:border-zinc-800">
          <div>
            <h2 className="text-xs font-semibold text-zinc-950 dark:text-zinc-50">
              {m.status_idle_title()}
            </h2>
            <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
              {m.status_idle_desc()}
            </p>
          </div>
          {draftConfig ? (
            <AppSwitch
              checked={draftConfig.enabled}
              onCheckedChange={(enabled) =>
                setDraftConfig({ ...draftConfig, enabled })
              }
              aria-label={m.status_idle_enable()}
            />
          ) : null}
        </div>

        {draftConfig ? (
          <div className="mt-4 space-y-4">
            <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1">
                <label className="block text-[11px] text-zinc-600 dark:text-zinc-400">
                  {m.status_stop_after()}
                </label>
                <Input
                  type="number"
                  min={0}
                  value={String(Math.round(draftConfig.stopAfterMs / 1000))}
                  onValueChange={(v) =>
                    setDraftConfig({
                      ...draftConfig,
                      stopAfterMs: Math.max(0, Number(v) || 0) * 1000,
                    })
                  }
                  className="h-8.5 w-full rounded-sm border border-zinc-300 bg-white px-2.5 font-mono text-xs tabular-nums outline-none focus:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:focus:border-zinc-300"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] text-zinc-600 dark:text-zinc-400">
                  {m.status_check_interval()}
                </label>
                <Input
                  type="number"
                  min={1}
                  value={String(Math.round(draftConfig.checkIntervalMs / 1000))}
                  onValueChange={(v) =>
                    setDraftConfig({
                      ...draftConfig,
                      checkIntervalMs: Math.max(1, Number(v) || 1) * 1000,
                    })
                  }
                  className="h-8.5 w-full rounded-sm border border-zinc-300 bg-white px-2.5 font-mono text-xs tabular-nums outline-none focus:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:focus:border-zinc-300"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] text-zinc-600 dark:text-zinc-400">
                  {m.status_probe_interval()}
                </label>
                <Input
                  type="number"
                  min={5}
                  value={String(Math.round(draftConfig.taskProbeIntervalMs / 1000))}
                  onValueChange={(v) =>
                    setDraftConfig({
                      ...draftConfig,
                      taskProbeIntervalMs: Math.max(5, Number(v) || 5) * 1000,
                    })
                  }
                  className="h-8.5 w-full rounded-sm border border-zinc-300 bg-white px-2.5 font-mono text-xs tabular-nums outline-none focus:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:focus:border-zinc-300"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] text-zinc-600 dark:text-zinc-400">
                  {m.status_activity_window()}
                </label>
                <Input
                  type="number"
                  min={1}
                  value={String(Math.round(draftConfig.activityWindowMs / 1000))}
                  onValueChange={(v) =>
                    setDraftConfig({
                      ...draftConfig,
                      activityWindowMs: Math.max(1, Number(v) || 1) * 1000,
                    })
                  }
                  className="h-8.5 w-full rounded-sm border border-zinc-300 bg-white px-2.5 font-mono text-xs tabular-nums outline-none focus:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:focus:border-zinc-300"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-6 text-xs text-zinc-700 dark:text-zinc-300">
              <label className="flex items-center gap-2">
                <AppSwitch
                  checked={draftConfig.stopWhenLoggedOut}
                  onCheckedChange={(stopWhenLoggedOut) =>
                    setDraftConfig({ ...draftConfig, stopWhenLoggedOut })
                  }
                />
                <span>{m.status_stop_logged_out()}</span>
              </label>

              <label className="flex items-center gap-2">
                <AppSwitch
                  checked={draftConfig.stopWhenUnhealthy}
                  onCheckedChange={(stopWhenUnhealthy) =>
                    setDraftConfig({ ...draftConfig, stopWhenUnhealthy })
                  }
                />
                <span>{m.status_stop_unhealthy()}</span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
              {isDirty ? (
                <AppButton
                  variant="ghost"
                  onClick={() => setDraftConfig(configQuery.data ?? null)}
                >
                  {m.common_reset()}
                </AppButton>
              ) : null}
              <AppButton
                variant="primary"
                disabled={!isDirty || saveConfigMutation.isPending}
                onClick={() => saveConfigMutation.mutate(draftConfig)}
              >
                {saveConfigMutation.isPending ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Save className="h-3 w-3" />
                )}
                {m.common_save()}
              </AppButton>
            </div>
          </div>
        ) : (
          <div className="py-6 text-center text-xs text-zinc-400 dark:text-zinc-500">
            {m.common_loading_short()}
          </div>
        )}
      </Panel>

      <QrLoginDialog open={qrOpen} onOpenChange={setQrOpen} />

      <ConfirmDialog
        open={stopConfirmOpen}
        onOpenChange={setStopConfirmOpen}
        title={m.status_stop_title()}
        description={m.status_stop_desc()}
        confirmLabel={m.status_stop()}
        onConfirm={() => managerMutation.mutateAsync("stop")}
      />
    </div>
  );
}
