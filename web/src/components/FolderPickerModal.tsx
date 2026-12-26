import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Folder, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { m } from "../paraglide/messages";
import { AppButton, cn, Modal } from "./ui";

interface Crumb {
  fid: string;
  name: string;
}

export function FolderPickerModal({
  open,
  onOpenChange,
  title,
  description,
  excludedFids,
  initialFid = "0",
  confirmLabel,
  submitting = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  description?: string;
  excludedFids: string[];
  initialFid?: string;
  confirmLabel?: string;
  submitting?: boolean;
  onConfirm: (toFid: string) => void;
}) {
  const [currentFid, setCurrentFid] = useState(initialFid);
  const [crumbs, setCrumbs] = useState<Crumb[]>([
    { fid: "0", name: m.files_root() },
  ]);

  useEffect(() => {
    if (open) {
      setCurrentFid("0");
      setCrumbs([{ fid: "0", name: m.files_root() }]);
    }
  }, [open]);

  const foldersQuery = useQuery({
    queryKey: ["files", currentFid],
    queryFn: () => api.listFiles(currentFid),
    enabled: open,
  });

  const excludedSet = new Set(excludedFids);
  const folders = (foldersQuery.data?.items ?? []).filter((item) => item.dir);

  const enterFolder = (fid: string, name: string) => {
    if (excludedSet.has(fid)) return;
    setCurrentFid(fid);
    setCrumbs((prev) => [...prev, { fid, name }]);
  };

  const jumpTo = (index: number) => {
    const target = crumbs[index];
    if (!target) return;
    setCurrentFid(target.fid);
    setCrumbs((prev) => prev.slice(0, index + 1));
  };

  const isBlocked = excludedSet.has(currentFid);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={title ?? m.files_move()}
      description={description}
      size="md"
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-1 border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs dark:border-zinc-800 dark:bg-zinc-900">
          {crumbs.map((crumb, idx) => {
            const isLast = idx === crumbs.length - 1;
            return (
              <div key={crumb.fid} className="flex min-w-0 items-center gap-1">
                {idx > 0 ? (
                  <ChevronRight className="h-3 w-3 shrink-0 text-zinc-300 dark:text-zinc-600" />
                ) : null}
                <button
                  type="button"
                  onClick={() => jumpTo(idx)}
                  className={cn(
                    "max-w-[180px] cursor-pointer truncate",
                    isLast
                      ? "font-medium text-zinc-950 dark:text-zinc-50"
                      : "text-zinc-500 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-zinc-50",
                  )}
                >
                  {crumb.name}
                </button>
              </div>
            );
          })}
        </div>

        <div className="h-60 overflow-y-auto border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950">
          {foldersQuery.isPending ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {m.common_loading()}
            </div>
          ) : foldersQuery.isError ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-xs text-zinc-600 dark:text-zinc-400">
              <span>{foldersQuery.error.message}</span>
              <AppButton size="xs" onClick={() => foldersQuery.refetch()}>
                {m.common_retry()}
              </AppButton>
            </div>
          ) : folders.length === 0 ? (
            <div className="flex h-full items-center justify-center text-xs text-zinc-400 dark:text-zinc-500">
              {m.files_move_no_subfolders()}
            </div>
          ) : (
            <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
              {folders.map((folder) => {
                const disabled = excludedSet.has(folder.fid);
                return (
                  <button
                    key={folder.fid}
                    type="button"
                    disabled={disabled}
                    onClick={() => enterFolder(folder.fid, folder.name)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors",
                      disabled
                        ? "cursor-not-allowed text-zinc-300 dark:text-zinc-600"
                        : "cursor-pointer text-zinc-900 hover:bg-zinc-50 dark:text-zinc-100 dark:hover:bg-zinc-900",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Folder
                        className={cn(
                          "h-3.5 w-3.5 shrink-0",
                          disabled
                            ? "fill-zinc-200 text-zinc-200 dark:fill-zinc-800 dark:text-zinc-800"
                            : "fill-zinc-800 text-zinc-800 dark:fill-zinc-200 dark:text-zinc-200",
                        )}
                        strokeWidth={1.5}
                      />
                      <span className="truncate">{folder.name}</span>
                    </span>
                    {!disabled ? (
                      <ChevronRight className="h-3 w-3 shrink-0 text-zinc-300 dark:text-zinc-600" />
                    ) : (
                      <span className="text-[10px]">{m.files_move_unavailable()}</span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="truncate font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
            {m.files_move_target_fid({ fid: currentFid })}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <AppButton
              variant="secondary"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              {m.common_cancel()}
            </AppButton>
            <AppButton
              variant="primary"
              disabled={submitting || isBlocked}
              onClick={() => onConfirm(currentFid)}
            >
              {submitting ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : null}
              {confirmLabel ?? m.files_move_to_here()}
            </AppButton>
          </div>
        </div>
      </div>
    </Modal>
  );
}
