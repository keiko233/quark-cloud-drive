import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Input } from "@ui-sdk/react/input";
import { toast } from "@ui-sdk/react/toast";
import { FolderOpen, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type QuarkShareImport } from "../lib/api";
import { formatRelativeTime } from "../lib/format";
import { m } from "../paraglide/messages";
import { AppButton, Panel, Tag } from "../components/ui";

interface ShareHistoryEntry {
  taskId: string;
  url: string;
  toDirFid: string;
  createdAt: number;
  status: QuarkShareImport["status"];
  savedFids: string[];
  nextRetryIndex: number | null;
  error: string | null;
}

const STORAGE_KEY = "quark-web-share-history";

function loadHistory(): ShareHistoryEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveHistory(entries: ShareHistoryEntry[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, 20)));
  } catch {
    // ignore storage errors
  }
}

export function SharesPage({
  onOpenFolder,
}: {
  onOpenFolder: (fid: string) => void;
}) {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState("");
  const [passcode, setPasscode] = useState("");
  const [toFid, setToFid] = useState("");
  const [history, setHistory] = useState<ShareHistoryEntry[]>(loadHistory);

  useEffect(() => {
    saveHistory(history);
  }, [history]);

  const pollOne = async (entry: ShareHistoryEntry) => {
    try {
      const res = await api.getShareImport(
        entry.taskId,
        entry.nextRetryIndex ?? undefined,
      );
      setHistory((prev) =>
        prev.map((item) =>
          item.taskId === entry.taskId
            ? {
                ...item,
                status: res.status,
                savedFids: res.savedFids,
                nextRetryIndex: res.nextRetryIndex,
                error: res.error,
              }
            : item,
        ),
      );
      if (res.status === "completed") {
        toast.success(m.shares_completed());
        void queryClient.invalidateQueries({ queryKey: ["files"] });
      } else if (res.status === "failed") {
        toast.error(res.error || m.shares_failed());
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : m.shares_poll_failed());
    }
  };

  useEffect(() => {
    const pending = history.filter((h) => h.status === "pending");
    if (pending.length === 0) return;
    const timer = window.setInterval(() => {
      for (const entry of pending) {
        void pollOne(entry);
      }
    }, 2500);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history]);

  const saveMutation = useMutation({
    mutationFn: api.saveShare,
    onSuccess: (res, vars) => {
      const entry: ShareHistoryEntry = {
        taskId: res.taskId,
        url: vars.url,
        toDirFid: res.toDirFid,
        createdAt: Date.now(),
        status: "pending",
        savedFids: [],
        nextRetryIndex: null,
        error: null,
      };
      setHistory((prev) => [entry, ...prev]);
      setUrl("");
      setPasscode("");
      toast.success(m.shares_submitted());
      window.setTimeout(() => void pollOne(entry), 1200);
    },
    onError: (err: Error) => {
      toast.error(err.message || m.shares_submit_failed());
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim()) {
      toast.error(m.shares_url_required());
      return;
    }
    saveMutation.mutate({
      url: url.trim(),
      passcode: passcode.trim() || undefined,
      toFid: toFid.trim() || undefined,
    });
  };

  return (
    <div className="space-y-5">
      <div className="border-b border-zinc-200 pb-3 dark:border-zinc-800">
        <h1 className="text-base font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
          {m.shares_title()}
        </h1>
      </div>

      <Panel className="p-4">
        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              {m.shares_url_label()}
            </label>
            <Input
              value={url}
              onValueChange={setUrl}
              placeholder="https://pan.quark.cn/s/..."
              className="h-9 w-full rounded-sm border border-zinc-300 bg-white px-2.5 font-mono text-xs text-zinc-950 placeholder:text-zinc-400 outline-none focus:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-zinc-300"
            />
          </div>

          <div className="grid gap-3.5 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                {m.shares_passcode_label()}
              </label>
              <Input
                value={passcode}
                onValueChange={setPasscode}
                placeholder={m.shares_passcode_placeholder()}
                className="h-8.5 w-full rounded-sm border border-zinc-300 bg-white px-2.5 font-mono text-xs text-zinc-950 placeholder:font-sans placeholder:text-zinc-400 outline-none focus:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-zinc-300"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                {m.shares_target_label()}
              </label>
              <Input
                value={toFid}
                onValueChange={setToFid}
                placeholder={m.shares_target_placeholder()}
                className="h-8.5 w-full rounded-sm border border-zinc-300 bg-white px-2.5 font-mono text-xs text-zinc-950 placeholder:font-sans placeholder:text-zinc-400 outline-none focus:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-zinc-300"
              />
            </div>
          </div>

          <div className="flex justify-end pt-1">
            <AppButton
              type="submit"
              variant="primary"
              size="md"
              disabled={saveMutation.isPending}
            >
              {saveMutation.isPending ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : null}
              {m.shares_submit()}
            </AppButton>
          </div>
        </form>
      </Panel>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
            {m.shares_history()}
          </h2>
          {history.length > 0 ? (
            <AppButton
              size="xs"
              variant="ghost"
              onClick={() => setHistory([])}
            >
              <Trash2 className="h-3 w-3" />
              {m.shares_clear_history()}
            </AppButton>
          ) : null}
        </div>

        {history.length === 0 ? (
          <Panel className="flex h-32 items-center justify-center text-xs text-zinc-400 dark:text-zinc-500">
            {m.shares_empty()}
          </Panel>
        ) : (
          <Panel className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {history.map((entry) => (
              <div
                key={entry.taskId}
                className="flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="truncate font-mono text-xs text-zinc-900 dark:text-zinc-100"
                      title={entry.url}
                    >
                      {entry.url}
                    </span>
                    <Tag
                      tone={
                        entry.status === "completed"
                          ? "muted"
                          : entry.status === "failed"
                            ? "solid"
                            : "outline"
                      }
                    >
                      {entry.status === "completed"
                        ? m.shares_status_completed()
                        : entry.status === "failed"
                          ? m.shares_status_failed()
                          : entry.status === "paused"
                            ? m.shares_status_paused()
                            : m.shares_status_pending()}
                    </Tag>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                    <span>{entry.taskId}</span>
                    <span>{formatRelativeTime(entry.createdAt)}</span>
                    {entry.savedFids.length > 0 ? (
                      <span>{m.shares_saved_count({ count: entry.savedFids.length })}</span>
                    ) : null}
                  </div>
                  {entry.error ? (
                    <div className="border-l-2 border-zinc-950 bg-zinc-50 px-2.5 py-1 text-xs text-zinc-900 dark:border-zinc-100 dark:bg-zinc-900 dark:text-zinc-100">
                      {entry.error}
                    </div>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {entry.status !== "completed" ? (
                    <AppButton
                      size="xs"
                      variant="secondary"
                      onClick={() => void pollOne(entry)}
                    >
                      <RefreshCw className="h-3 w-3" />
                      {m.shares_check()}
                    </AppButton>
                  ) : null}
                  <AppButton
                    size="xs"
                    variant="ghost"
                    onClick={() => onOpenFolder(entry.toDirFid || "0")}
                  >
                    <FolderOpen className="h-3 w-3" />
                    {m.shares_open_dir()}
                  </AppButton>
                </div>
              </div>
            ))}
          </Panel>
        )}
      </div>
    </div>
  );
}
