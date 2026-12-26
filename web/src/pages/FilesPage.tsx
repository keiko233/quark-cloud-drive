import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ColumnDef,
  createColumnHelper,
  createSortedRowModel,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_basic,
  sortFn_text,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { Input, InputClear, InputGroup } from "@ui-sdk/react/input";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { toast } from "@ui-sdk/react/toast";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  File,
  FileArchive,
  FileAudio,
  FileImage,
  FileText,
  Film,
  Folder,
  FolderInput,
  FolderPlus,
  Grid2x2,
  Info,
  Link2,
  List,
  Loader2,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  type QuarkDownloadLink,
  type QuarkFileListItem,
} from "../lib/api";
import { copyText, formatBytes, formatTimestamp } from "../lib/format";
import { m } from "../paraglide/messages";
import { FolderPickerModal } from "../components/FolderPickerModal";
import {
  AppButton,
  AppSwitch,
  cn,
  ConfirmDialog,
  Modal,
  Panel,
} from "../components/ui";

interface Breadcrumb {
  fid: string;
  name: string;
}

const fileTableFeatures = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: {
    alphanumeric: sortFn_alphanumeric,
    basic: sortFn_basic,
    text: sortFn_text,
  },
});

const columnHelper = createColumnHelper<typeof fileTableFeatures, QuarkFileListItem>();

function FileIcon({ item, size = "md" }: { item: QuarkFileListItem; size?: "md" | "lg" }) {
  const cls = size === "lg" ? "h-7 w-7" : "h-3.5 w-3.5";
  if (item.dir) {
    return (
      <Folder
        className={cn(
          cls,
          "shrink-0 fill-zinc-800 text-zinc-800 dark:fill-zinc-200 dark:text-zinc-200",
        )}
        strokeWidth={1.5}
      />
    );
  }
  const t = `${item.type} ${item.formatType ?? ""} ${item.name}`.toLowerCase();
  if (item.type.includes("视频") || /\.(mp4|mkv|avi|mov|wmv|flv|ts|m2ts|iso|webm)$/.test(t)) {
    return <Film className={cn(cls, "shrink-0 text-zinc-500 dark:text-zinc-400")} strokeWidth={1.5} />;
  }
  if (item.type.includes("图片") || /\.(jpg|jpeg|png|gif|webp|bmp|svg|heic)$/.test(t)) {
    return <FileImage className={cn(cls, "shrink-0 text-zinc-500 dark:text-zinc-400")} strokeWidth={1.5} />;
  }
  if (item.type.includes("音频") || item.type.includes("音乐") || /\.(mp3|flac|wav|aac|ogg|m4a)$/.test(t)) {
    return <FileAudio className={cn(cls, "shrink-0 text-zinc-500 dark:text-zinc-400")} strokeWidth={1.5} />;
  }
  if (item.type.includes("压缩") || /\.(zip|rar|7z|tar|gz|bz2|xz)$/.test(t)) {
    return <FileArchive className={cn(cls, "shrink-0 text-zinc-500 dark:text-zinc-400")} strokeWidth={1.5} />;
  }
  if (item.type.includes("文档") || /\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md|srt|ass|nfo)$/.test(t)) {
    return <FileText className={cn(cls, "shrink-0 text-zinc-500 dark:text-zinc-400")} strokeWidth={1.5} />;
  }
  return <File className={cn(cls, "shrink-0 text-zinc-400 dark:text-zinc-500")} strokeWidth={1.5} />;
}

function MonoCheckbox({
  checked,
  indeterminate,
  onCheckedChange,
  "aria-label": ariaLabel,
}: {
  checked: boolean;
  indeterminate?: boolean;
  onCheckedChange: (checked: boolean) => void;
  "aria-label": string;
}) {
  return (
    <Checkbox
      checked={indeterminate ? "indeterminate" : checked}
      onCheckedChange={(v) => onCheckedChange(v === true)}
      aria-label={ariaLabel}
      className="inline-flex h-3.5 w-3.5 shrink-0 cursor-pointer items-center justify-center rounded-[2px] border border-zinc-300 bg-white transition-colors hover:border-zinc-500 focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-zinc-900 data-[checked]:border-zinc-950 data-[checked]:bg-zinc-950 data-[checked]:text-white data-[indeterminate]:border-zinc-950 data-[indeterminate]:bg-zinc-950 data-[indeterminate]:text-white dark:border-zinc-700 dark:bg-zinc-950 dark:hover:border-zinc-500 dark:focus-visible:outline-zinc-100 dark:data-[checked]:border-zinc-50 dark:data-[checked]:bg-zinc-50 dark:data-[checked]:text-zinc-950 dark:data-[indeterminate]:border-zinc-50 dark:data-[indeterminate]:bg-zinc-50 dark:data-[indeterminate]:text-zinc-950"
    >
      <CheckboxIndicator>
        {indeterminate ? (
          <span className="block h-0.5 w-2 bg-current" />
        ) : (
          <Check className="h-2.5 w-2.5" strokeWidth={3} />
        )}
      </CheckboxIndicator>
    </Checkbox>
  );
}

export function FilesPage({
  fid,
  onNavigateFolder,
}: {
  fid: string;
  onNavigateFolder: (fid: string) => void;
}) {
  const queryClient = useQueryClient();
  const [breadcrumbs, setBreadcrumbs] = useState<Breadcrumb[]>([
    { fid: "0", name: m.files_root() },
  ]);
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [search, setSearch] = useState("");
  const [selectedFids, setSelectedFids] = useState<Set<string>>(new Set());

  const [downloadTarget, setDownloadTarget] = useState<QuarkFileListItem | null>(null);
  const [targetDir, setTargetDir] = useState("");
  const [linkTarget, setLinkTarget] = useState<QuarkFileListItem | null>(null);
  const [linkInline, setLinkInline] = useState(false);
  const [linkTtl, setLinkTtl] = useState(3600);
  const [generatedLink, setGeneratedLink] = useState<QuarkDownloadLink | null>(null);
  const [infoTarget, setInfoTarget] = useState<QuarkFileListItem | null>(null);
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [renameTarget, setRenameTarget] = useState<QuarkFileListItem | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [moveTargets, setMoveTargets] = useState<QuarkFileListItem[]>([]);
  const [deleteTargets, setDeleteTargets] = useState<QuarkFileListItem[]>([]);

  useEffect(() => {
    setSelectedFids(new Set());
  }, [fid]);

  const filesQuery = useQuery({
    queryKey: ["files", fid],
    queryFn: () => api.listFiles(fid),
  });

  const infoQuery = useQuery({
    queryKey: ["file-info", infoTarget?.fid],
    queryFn: () => api.getFile(infoTarget!.fid),
    enabled: Boolean(infoTarget),
  });

  const currentCrumbs = useMemo(() => {
    if (fid === "0") return [{ fid: "0", name: m.files_root() }];
    const idx = breadcrumbs.findIndex((b) => b.fid === fid);
    if (idx >= 0) return breadcrumbs.slice(0, idx + 1);
    return breadcrumbs;
  }, [fid, breadcrumbs]);

  const enterFolder = (item: QuarkFileListItem) => {
    setSearch("");
    setBreadcrumbs((prev) => {
      const idx = prev.findIndex((b) => b.fid === fid);
      const base =
        idx >= 0 ? prev.slice(0, idx + 1) : [{ fid: "0", name: m.files_root() }];
      if (base[base.length - 1]?.fid === item.fid) return base;
      return [...base, { fid: item.fid, name: item.name }];
    });
    onNavigateFolder(item.fid);
  };

  const jumpToCrumb = (crumb: Breadcrumb, index: number) => {
    setSearch("");
    setBreadcrumbs((prev) => prev.slice(0, index + 1));
    onNavigateFolder(crumb.fid);
  };

  const invalidateCurrentDir = () => {
    void queryClient.invalidateQueries({ queryKey: ["files", fid] });
  };

  const downloadMutation = useMutation({
    mutationFn: api.startDownload,
    onSuccess: (res) => {
      toast.success(m.files_download_queued({ name: res.name }));
      void queryClient.invalidateQueries({ queryKey: ["downloads"] });
      setDownloadTarget(null);
      setTargetDir("");
    },
    onError: (err: Error) => {
      toast.error(err.message || m.files_download_failed());
    },
  });

  const linkMutation = useMutation({
    mutationFn: api.createDownloadLink,
    onSuccess: (res) => {
      setGeneratedLink(res);
      toast.success(m.files_link_generated());
    },
    onError: (err: Error) => {
      toast.error(err.message || m.files_link_failed());
    },
  });

  const mkdirMutation = useMutation({
    mutationFn: ({ name, parentFid }: { name: string; parentFid: string }) =>
      api.createFolder(name, parentFid),
    onSuccess: (res) => {
      toast.success(m.files_mkdir_success({ name: res.name }));
      setMkdirOpen(false);
      setNewFolderName("");
      invalidateCurrentDir();
    },
    onError: (err: Error) => {
      toast.error(err.message || m.files_mkdir_failed());
    },
  });

  const renameMutation = useMutation({
    mutationFn: ({ targetFid, name }: { targetFid: string; name: string }) =>
      api.renameFile(targetFid, name),
    onSuccess: (res) => {
      toast.success(m.files_rename_success({ name: res.name }));
      setRenameTarget(null);
      setRenameValue("");
      invalidateCurrentDir();
    },
    onError: (err: Error) => {
      toast.error(err.message || m.files_rename_failed());
    },
  });

  const moveMutation = useMutation({
    mutationFn: ({ fids, toFid }: { fids: string[]; toFid: string }) =>
      api.moveFiles(fids, toFid),
    onSuccess: (res, vars) => {
      toast.success(
        res.finished
          ? m.files_move_done({ count: vars.fids.length })
          : m.files_move_queued({ count: vars.fids.length }),
      );
      setMoveTargets([]);
      setSelectedFids(new Set());
      void queryClient.invalidateQueries({ queryKey: ["files"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || m.files_move_failed());
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (fids: string[]) => api.deleteFiles(fids),
    onSuccess: (res, fids) => {
      toast.success(
        res.finished
          ? m.files_delete_done({ count: fids.length })
          : m.files_delete_queued({ count: fids.length }),
      );
      setDeleteTargets([]);
      setSelectedFids(new Set());
      invalidateCurrentDir();
    },
    onError: (err: Error) => {
      toast.error(err.message || m.files_delete_failed());
    },
  });

  const openLinkDialog = (item: QuarkFileListItem) => {
    setLinkTarget(item);
    setGeneratedLink(null);
    const isMedia =
      item.type.includes("视频") ||
      item.type.includes("音频") ||
      item.type.includes("图片");
    setLinkInline(isMedia);
    linkMutation.mutate({
      fid: item.fid,
      ttlSeconds: linkTtl,
      inline: isMedia,
    });
  };

  const openRenameDialog = (item: QuarkFileListItem) => {
    setRenameTarget(item);
    setRenameValue(item.name);
  };

  const items = useMemo(() => {
    const raw = filesQuery.data?.items ?? [];
    if (!search.trim()) return raw;
    const kw = search.trim().toLowerCase();
    return raw.filter((item) => item.name.toLowerCase().includes(kw));
  }, [filesQuery.data?.items, search]);

  const selectedItems = useMemo(
    () => items.filter((item) => selectedFids.has(item.fid)),
    [items, selectedFids],
  );

  const allSelected =
    items.length > 0 && items.every((item) => selectedFids.has(item.fid));
  const someSelected = selectedItems.length > 0 && !allSelected;

  const toggleOne = (itemFid: string, checked: boolean) => {
    setSelectedFids((prev) => {
      const next = new Set(prev);
      if (checked) next.add(itemFid);
      else next.delete(itemFid);
      return next;
    });
  };

  const toggleAll = (checked: boolean) => {
    if (checked) setSelectedFids(new Set(items.map((item) => item.fid)));
    else setSelectedFids(new Set());
  };

  const renderRowMenu = (item: QuarkFileListItem) => (
    <Menu>
      <MenuTrigger
        aria-label={m.common_more_actions()}
        className="inline-flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-sm text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-950 focus-visible:outline-1 focus-visible:outline-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-50 dark:focus-visible:outline-zinc-100"
      >
        <MoreHorizontal className="h-3.5 w-3.5" />
      </MenuTrigger>
      <MenuContent
        align="end"
        sideOffset={4}
        className="z-50 min-w-[140px] border border-zinc-300 bg-white py-1 text-xs shadow-md outline-none dark:border-zinc-700 dark:bg-zinc-950"
      >
        <MenuItem
          onSelect={() => openRenameDialog(item)}
          className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-zinc-800 outline-none data-[highlighted]:bg-zinc-100 dark:text-zinc-200 dark:data-[highlighted]:bg-zinc-800"
        >
          <Pencil className="h-3 w-3 text-zinc-500 dark:text-zinc-400" />
          {m.files_rename()}
        </MenuItem>
        <MenuItem
          onSelect={() => setMoveTargets([item])}
          className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-zinc-800 outline-none data-[highlighted]:bg-zinc-100 dark:text-zinc-200 dark:data-[highlighted]:bg-zinc-800"
        >
          <FolderInput className="h-3 w-3 text-zinc-500 dark:text-zinc-400" />
          {m.files_move_ellipsis()}
        </MenuItem>
        <MenuItem
          onSelect={() => setInfoTarget(item)}
          className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-zinc-800 outline-none data-[highlighted]:bg-zinc-100 dark:text-zinc-200 dark:data-[highlighted]:bg-zinc-800"
        >
          <Info className="h-3 w-3 text-zinc-500 dark:text-zinc-400" />
          {m.files_details()}
        </MenuItem>
        <MenuSeparator className="my-1 h-px bg-zinc-200 dark:bg-zinc-800" />
        <MenuItem
          destructive
          onSelect={() => setDeleteTargets([item])}
          className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-zinc-950 outline-none data-[highlighted]:bg-zinc-950 data-[highlighted]:text-white dark:text-zinc-50 dark:data-[highlighted]:bg-zinc-50 dark:data-[highlighted]:text-zinc-950"
        >
          <Trash2 className="h-3 w-3" />
          {m.common_delete()}
        </MenuItem>
      </MenuContent>
    </Menu>
  );

  const columns = useMemo(
    () =>
      [
        columnHelper.display({
          id: "select",
          header: () => (
            <div className="flex items-center">
              <MonoCheckbox
                checked={allSelected}
                indeterminate={someSelected}
                onCheckedChange={toggleAll}
                aria-label={m.files_select_all()}
              />
            </div>
          ),
          cell: ({ row }) => (
            <div className="flex items-center">
              <MonoCheckbox
                checked={selectedFids.has(row.original.fid)}
                onCheckedChange={(checked) => toggleOne(row.original.fid, checked)}
                aria-label={m.files_select_item({ name: row.original.name })}
              />
            </div>
          ),
        }),
        columnHelper.accessor("name", {
          header: m.files_col_name(),
          sortFn: (a, b) => {
            if (a.original.dir !== b.original.dir) {
              return a.original.dir ? -1 : 1;
            }
            return a.original.name.localeCompare(b.original.name, "zh-CN");
          },
          cell: ({ row }) => {
            const item = row.original;
            return (
              <div className="flex min-w-0 items-center gap-2.5">
                <FileIcon item={item} />
                {item.dir ? (
                  <button
                    type="button"
                    onClick={() => enterFolder(item)}
                    className="cursor-pointer truncate text-left text-[13px] font-medium text-zinc-950 hover:underline dark:text-zinc-100"
                    title={item.name}
                  >
                    {item.name}
                  </button>
                ) : (
                  <span
                    className="truncate text-[13px] text-zinc-800 dark:text-zinc-200"
                    title={item.name}
                  >
                    {item.name}
                  </span>
                )}
              </div>
            );
          },
        }),
        columnHelper.accessor((row) => row.sizeBytes ?? -1, {
          id: "sizeBytes",
          header: m.files_col_size(),
          sortFn: "basic",
          cell: ({ row }) => (
            <span className="font-mono text-xs text-zinc-500 tabular-nums whitespace-nowrap dark:text-zinc-400">
              {row.original.dir ? m.common_none() : row.original.size || formatBytes(row.original.sizeBytes)}
            </span>
          ),
        }),
        columnHelper.accessor("type", {
          header: m.files_col_type(),
          sortFn: "text",
          cell: ({ row }) => (
            <span className="text-xs text-zinc-500 whitespace-nowrap dark:text-zinc-400">
              {row.original.dir ? m.files_type_folder() : row.original.type || m.files_type_file()}
            </span>
          ),
        }),
        columnHelper.accessor((row) => row.updatedAtSeconds ?? 0, {
          id: "updatedAtSeconds",
          header: m.files_col_updated(),
          sortFn: "basic",
          cell: ({ row }) => (
            <span className="font-mono text-xs text-zinc-500 tabular-nums whitespace-nowrap dark:text-zinc-400">
              {row.original.updatedAt || formatTimestamp(row.original.updatedAtSeconds)}
            </span>
          ),
        }),
        columnHelper.display({
          id: "actions",
          header: () => <span className="sr-only">{m.files_col_actions()}</span>,
          cell: ({ row }) => {
            const item = row.original;
            return (
              <div className="flex items-center justify-end gap-0.5">
                {!item.dir ? (
                  <AppButton
                    size="xs"
                    variant="ghost"
                    title={m.files_link()}
                    onClick={() => openLinkDialog(item)}
                  >
                    <Link2 className="h-3 w-3" />
                    <span className="hidden xl:inline">{m.files_link()}</span>
                  </AppButton>
                ) : null}
                <AppButton
                  size="xs"
                  variant="ghost"
                  title={m.files_download()}
                  onClick={() => {
                    setDownloadTarget(item);
                    setTargetDir("");
                  }}
                >
                  <Download className="h-3 w-3" />
                  <span className="hidden xl:inline">{m.files_download()}</span>
                </AppButton>
                {renderRowMenu(item)}
              </div>
            );
          },
        }),
      ] as ColumnDef<typeof fileTableFeatures, QuarkFileListItem, any>[],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fid, items, selectedFids, allSelected, someSelected],
  );

  const table = useTable({
    features: fileTableFeatures,
    data: items,
    columns,
    initialState: {
      sorting: [{ id: "name", desc: false }],
    },
  });

  const handleCopy = async (text: string, label: string) => {
    const ok = await copyText(text);
    if (ok) toast.success(m.common_copied({ label }));
    else toast.error(m.common_copy_failed());
  };

  const rows = table.getRowModel().rows;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 border-b border-zinc-200 pb-3 dark:border-zinc-800 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-baseline gap-3">
          <h1 className="text-base font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
            {m.files_title()}
          </h1>
          <span className="font-mono text-xs text-zinc-400 tabular-nums dark:text-zinc-500">
            {m.files_count({ count: items.length })}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <InputGroup className="relative flex h-8 w-full items-center rounded-sm border border-zinc-300 bg-white px-2.5 focus-within:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:focus-within:border-zinc-300 sm:w-48">
            <Search className="mr-1.5 h-3 w-3 shrink-0 text-zinc-400 dark:text-zinc-500" />
            <Input
              value={search}
              onValueChange={setSearch}
              placeholder={m.files_filter_placeholder()}
              className="w-full bg-transparent text-xs text-zinc-950 placeholder:text-zinc-400 outline-none dark:text-zinc-100 dark:placeholder:text-zinc-500"
            />
            {search ? (
              <InputClear
                aria-label={m.common_clear()}
                onClick={() => setSearch("")}
                className="ml-1 inline-flex h-4 w-4 cursor-pointer items-center justify-center text-zinc-400 hover:text-zinc-950 dark:hover:text-zinc-50"
              >
                <X className="h-3 w-3" />
              </InputClear>
            ) : null}
          </InputGroup>

          <AppButton
            variant="primary"
            onClick={() => {
              setNewFolderName("");
              setMkdirOpen(true);
            }}
          >
            <FolderPlus className="h-3 w-3" />
            {m.files_new_folder()}
          </AppButton>

          <SegmentedControl
            value={viewMode}
            onValueChange={(v) => setViewMode(v as "list" | "grid")}
            aria-label={m.files_view_mode()}
            className="inline-flex h-8 shrink-0 items-center rounded-sm border border-zinc-300 bg-white p-0.5 dark:border-zinc-700 dark:bg-zinc-950"
          >
            <SegmentedControlItem
              value="list"
              aria-label={m.files_view_list()}
              className="inline-flex h-6.5 w-7 cursor-pointer items-center justify-center rounded-[2px] text-zinc-500 transition-colors data-[checked]:bg-zinc-950 data-[checked]:text-white dark:text-zinc-400 dark:data-[checked]:bg-zinc-50 dark:data-[checked]:text-zinc-950"
            >
              <List className="h-3.5 w-3.5" />
            </SegmentedControlItem>
            <SegmentedControlItem
              value="grid"
              aria-label={m.files_view_grid()}
              className="inline-flex h-6.5 w-7 cursor-pointer items-center justify-center rounded-[2px] text-zinc-500 transition-colors data-[checked]:bg-zinc-950 data-[checked]:text-white dark:text-zinc-400 dark:data-[checked]:bg-zinc-50 dark:data-[checked]:text-zinc-950"
            >
              <Grid2x2 className="h-3.5 w-3.5" />
            </SegmentedControlItem>
          </SegmentedControl>

          <AppButton
            variant="secondary"
            onClick={() => filesQuery.refetch()}
            disabled={filesQuery.isFetching}
          >
            <RefreshCw
              className={cn("h-3 w-3", filesQuery.isFetching && "animate-spin")}
            />
            {m.common_refresh()}
          </AppButton>
        </div>
      </div>

      {selectedItems.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border border-zinc-950 bg-zinc-950 px-3 py-1.5 text-xs text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950">
          <span className="font-mono tabular-nums">
            {m.files_selected({ count: selectedItems.length })}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setMoveTargets(selectedItems)}
              className="inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-sm border border-white/25 px-2 text-xs text-white hover:bg-white/10 dark:border-zinc-950/20 dark:text-zinc-950 dark:hover:bg-zinc-950/10"
            >
              <FolderInput className="h-3 w-3" />
              {m.files_move()}
            </button>
            <button
              type="button"
              onClick={() => setDeleteTargets(selectedItems)}
              className="inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-sm border border-white/25 px-2 text-xs text-white hover:bg-white hover:text-zinc-950 dark:border-zinc-950/20 dark:text-zinc-950 dark:hover:bg-zinc-950 dark:hover:text-white"
            >
              <Trash2 className="h-3 w-3" />
              {m.common_delete()}
            </button>
            <button
              type="button"
              onClick={() => setSelectedFids(new Set())}
              className="inline-flex h-6.5 cursor-pointer items-center px-2 text-xs text-zinc-400 hover:text-white dark:text-zinc-600 dark:hover:text-zinc-950"
            >
              {m.common_cancel()}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1 text-xs">
          {currentCrumbs.map((crumb, idx) => {
            const isLast = idx === currentCrumbs.length - 1;
            return (
              <div key={crumb.fid} className="flex min-w-0 items-center gap-1">
                {idx > 0 ? (
                  <ChevronRight className="h-3 w-3 shrink-0 text-zinc-300 dark:text-zinc-700" />
                ) : null}
                <button
                  type="button"
                  onClick={() => jumpToCrumb(crumb, idx)}
                  className={cn(
                    "max-w-[260px] cursor-pointer truncate px-1 py-0.5 transition-colors",
                    isLast
                      ? "font-medium text-zinc-950 dark:text-zinc-50"
                      : "text-zinc-500 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-zinc-50",
                  )}
                  title={crumb.name}
                >
                  {crumb.name}
                </button>
              </div>
            );
          })}
          {fid !== "0" && currentCrumbs.length === 1 ? (
            <>
              <ChevronRight className="h-3 w-3 text-zinc-300 dark:text-zinc-700" />
              <span className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                {fid}
              </span>
            </>
          ) : null}
        </div>
      )}

      {filesQuery.isPending ? (
        <Panel className="flex h-56 items-center justify-center">
          <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {m.common_loading()}
          </div>
        </Panel>
      ) : filesQuery.isError ? (
        <Panel className="flex h-56 flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
            {m.files_load_failed()}
          </div>
          <p className="max-w-md text-xs text-zinc-500 dark:text-zinc-400">
            {filesQuery.error.message}
          </p>
          <AppButton onClick={() => filesQuery.refetch()}>{m.common_retry()}</AppButton>
        </Panel>
      ) : rows.length === 0 ? (
        <Panel className="flex h-56 flex-col items-center justify-center gap-2 text-center">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">
            {search ? m.files_no_match() : m.files_empty()}
          </div>
          {search ? (
            <AppButton size="xs" onClick={() => setSearch("")}>
              {m.common_clear_filter()}
            </AppButton>
          ) : null}
        </Panel>
      ) : viewMode === "list" ? (
        <Panel className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] border-collapse text-left">
              <thead>
                {table.getHeaderGroups().map((hg) => (
                  <tr
                    key={hg.id}
                    className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-medium text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/60 dark:text-zinc-400"
                  >
                    {hg.headers.map((header) => {
                      const canSort = header.column.getCanSort();
                      const sorted = header.column.getIsSorted();
                      return (
                        <th
                          key={header.id}
                          className={cn(
                            "px-3.5 py-2",
                            header.id === "select" && "w-10 pr-0",
                            header.id === "actions" && "w-[152px] text-right",
                            header.id === "sizeBytes" && "w-24",
                            header.id === "type" && "w-24",
                            header.id === "updatedAtSeconds" && "w-36",
                          )}
                        >
                          {canSort ? (
                            <button
                              type="button"
                              onClick={header.column.getToggleSortingHandler()}
                              className="inline-flex cursor-pointer items-center gap-1 hover:text-zinc-950 dark:hover:text-zinc-50"
                            >
                              <table.FlexRender header={header} />
                              {sorted === "asc" ? (
                                <ArrowUp className="h-3 w-3 text-zinc-950 dark:text-zinc-50" />
                              ) : sorted === "desc" ? (
                                <ArrowDown className="h-3 w-3 text-zinc-950 dark:text-zinc-50" />
                              ) : (
                                <ArrowUpDown className="h-3 w-3 text-zinc-300 dark:text-zinc-600" />
                              )}
                            </button>
                          ) : (
                            <table.FlexRender header={header} />
                          )}
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
                {rows.map((row) => {
                  const isSelected = selectedFids.has(row.original.fid);
                  return (
                    <tr
                      key={row.original.fid}
                      className={cn(
                        "transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-900/60",
                        isSelected && "bg-zinc-50 dark:bg-zinc-900/80",
                      )}
                      onDoubleClick={() => {
                        if (row.original.dir) enterFolder(row.original);
                      }}
                    >
                      {row.getAllCells().map((cell) => (
                        <td
                          key={cell.id}
                          className={cn(
                            "px-3.5 py-2",
                            cell.column.id === "select" && "w-10 pr-0",
                            cell.column.id === "name" && "max-w-[400px]",
                          )}
                        >
                          <table.FlexRender cell={cell} />
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : (
        <div className="grid grid-cols-2 gap-px border border-zinc-200 bg-zinc-200 dark:border-zinc-800 dark:bg-zinc-800 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5">
          {rows.map((row) => {
            const item = row.original;
            const isSelected = selectedFids.has(item.fid);
            return (
              <div
                key={item.fid}
                className={cn(
                  "flex flex-col justify-between bg-white p-3.5 transition-colors hover:bg-zinc-50 dark:bg-zinc-950 dark:hover:bg-zinc-900/70",
                  isSelected && "bg-zinc-50 dark:bg-zinc-900",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div
                    className={cn(
                      "flex min-w-0 flex-1 flex-col items-start gap-2.5",
                      item.dir && "cursor-pointer",
                    )}
                    onClick={() => {
                      if (item.dir) enterFolder(item);
                    }}
                  >
                    <FileIcon item={item} size="lg" />
                    <div
                      className="line-clamp-2 w-full break-words text-xs font-medium text-zinc-900 dark:text-zinc-100"
                      title={item.name}
                    >
                      {item.name}
                    </div>
                    <div className="font-mono text-[11px] text-zinc-400 tabular-nums dark:text-zinc-500">
                      {item.dir ? "DIR" : item.size || formatBytes(item.sizeBytes)}
                    </div>
                  </div>
                  <MonoCheckbox
                    checked={isSelected}
                    onCheckedChange={(checked) => toggleOne(item.fid, checked)}
                    aria-label={m.files_select_item({ name: item.name })}
                  />
                </div>
                <div className="mt-3 flex items-center justify-between border-t border-zinc-100 pt-2 dark:border-zinc-800/80">
                  <div className="flex items-center gap-0.5">
                    {!item.dir ? (
                      <AppButton
                        size="xs"
                        variant="ghost"
                        title={m.files_link()}
                        onClick={() => openLinkDialog(item)}
                      >
                        <Link2 className="h-3 w-3" />
                      </AppButton>
                    ) : null}
                    <AppButton
                      size="xs"
                      variant="ghost"
                      title={m.files_download()}
                      onClick={() => {
                        setDownloadTarget(item);
                        setTargetDir("");
                      }}
                    >
                      <Download className="h-3 w-3" />
                    </AppButton>
                  </div>
                  {renderRowMenu(item)}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create Folder Modal */}
      <Modal
        open={mkdirOpen}
        onOpenChange={setMkdirOpen}
        title={m.files_mkdir_title()}
        description={m.files_mkdir_location({
          path: currentCrumbs.map((c) => c.name).join(" / "),
        })}
        size="sm"
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = newFolderName.trim();
            if (!trimmed) {
              toast.error(m.files_mkdir_required());
              return;
            }
            mkdirMutation.mutate({ name: trimmed, parentFid: fid });
          }}
        >
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              {m.files_mkdir_label()}
            </label>
            <Input
              autoFocus
              value={newFolderName}
              onValueChange={setNewFolderName}
              placeholder={m.files_mkdir_placeholder()}
              className="h-8.5 w-full rounded-sm border border-zinc-300 bg-white px-2.5 text-xs text-zinc-950 placeholder:text-zinc-400 outline-none focus:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-zinc-300"
            />
          </div>
          <div className="flex items-center justify-end gap-2">
            <AppButton
              type="button"
              variant="secondary"
              onClick={() => setMkdirOpen(false)}
            >
              {m.common_cancel()}
            </AppButton>
            <AppButton
              type="submit"
              variant="primary"
              disabled={mkdirMutation.isPending || !newFolderName.trim()}
            >
              {mkdirMutation.isPending ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : null}
              {m.common_create()}
            </AppButton>
          </div>
        </form>
      </Modal>

      {/* Rename Modal */}
      <Modal
        open={Boolean(renameTarget)}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null);
        }}
        title={m.files_rename_title()}
        size="sm"
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!renameTarget) return;
            const trimmed = renameValue.trim();
            if (!trimmed) {
              toast.error(m.files_rename_required());
              return;
            }
            renameMutation.mutate({
              targetFid: renameTarget.fid,
              name: trimmed,
            });
          }}
        >
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              {m.files_rename_label()}
            </label>
            <Input
              autoFocus
              value={renameValue}
              onValueChange={setRenameValue}
              className="h-8.5 w-full rounded-sm border border-zinc-300 bg-white px-2.5 text-xs text-zinc-950 outline-none focus:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:focus:border-zinc-300"
            />
          </div>
          <div className="flex items-center justify-end gap-2">
            <AppButton
              type="button"
              variant="secondary"
              onClick={() => setRenameTarget(null)}
            >
              {m.common_cancel()}
            </AppButton>
            <AppButton
              type="submit"
              variant="primary"
              disabled={
                renameMutation.isPending ||
                !renameValue.trim() ||
                renameValue.trim() === renameTarget?.name
              }
            >
              {renameMutation.isPending ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : null}
              {m.common_confirm()}
            </AppButton>
          </div>
        </form>
      </Modal>

      {/* Move Modal */}
      <FolderPickerModal
        open={moveTargets.length > 0}
        onOpenChange={(open) => {
          if (!open) setMoveTargets([]);
        }}
        title={
          moveTargets.length === 1
            ? m.files_move_single_title({ name: moveTargets[0].name })
            : m.files_move_multi_title({ count: moveTargets.length })
        }
        excludedFids={moveTargets.filter((t) => t.dir).map((t) => t.fid)}
        submitting={moveMutation.isPending}
        onConfirm={(toFid) =>
          moveMutation.mutate({
            fids: moveTargets.map((t) => t.fid),
            toFid,
          })
        }
      />

      {/* Delete Confirm */}
      <ConfirmDialog
        open={deleteTargets.length > 0}
        onOpenChange={(open) => {
          if (!open) setDeleteTargets([]);
        }}
        title={
          deleteTargets.length === 1
            ? m.files_delete_single_title({ name: deleteTargets[0].name })
            : m.files_delete_multi_title({ count: deleteTargets.length })
        }
        description={m.files_delete_desc()}
        confirmLabel={m.common_delete()}
        onConfirm={() =>
          deleteMutation.mutateAsync(deleteTargets.map((t) => t.fid))
        }
      />

      {/* Download Modal */}
      <Modal
        open={Boolean(downloadTarget)}
        onOpenChange={(open) => {
          if (!open) setDownloadTarget(null);
        }}
        title={m.files_download_title()}
        description={
          downloadTarget
            ? `${downloadTarget.name}${downloadTarget.dir ? m.files_download_folder_suffix() : ""}`
            : undefined
        }
        size="sm"
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!downloadTarget) return;
            downloadMutation.mutate({
              fid: downloadTarget.fid,
              targetDir: targetDir.trim() || undefined,
            });
          }}
        >
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              {m.files_download_dir_label()}
            </label>
            <Input
              value={targetDir}
              onValueChange={setTargetDir}
              placeholder={m.files_download_dir_placeholder()}
              className="h-8.5 w-full rounded-sm border border-zinc-300 bg-white px-2.5 font-mono text-xs text-zinc-950 placeholder:font-sans placeholder:text-zinc-400 outline-none focus:border-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-zinc-300"
            />
          </div>
          <div className="flex items-center justify-end gap-2">
            <AppButton
              type="button"
              variant="secondary"
              onClick={() => setDownloadTarget(null)}
            >
              {m.common_cancel()}
            </AppButton>
            <AppButton
              type="submit"
              variant="primary"
              disabled={downloadMutation.isPending}
            >
              {downloadMutation.isPending ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : null}
              {m.common_submit()}
            </AppButton>
          </div>
        </form>
      </Modal>

      {/* Streaming Link Modal */}
      <Modal
        open={Boolean(linkTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setLinkTarget(null);
            setGeneratedLink(null);
          }
        }}
        title={m.files_link_title()}
        description={linkTarget?.name}
        size="lg"
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-center gap-2">
              <AppSwitch
                checked={linkInline}
                onCheckedChange={(checked) => {
                  setLinkInline(checked);
                  if (linkTarget) {
                    linkMutation.mutate({
                      fid: linkTarget.fid,
                      ttlSeconds: linkTtl,
                      inline: checked,
                    });
                  }
                }}
                aria-label={m.files_link_inline()}
              />
              <span className="text-zinc-800 dark:text-zinc-200">
                {m.files_link_inline()} <code className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">inline</code>
              </span>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-zinc-500 dark:text-zinc-400">TTL</span>
              <SegmentedControl
                value={String(linkTtl)}
                onValueChange={(v) => {
                  const sec = Number(v);
                  setLinkTtl(sec);
                  if (linkTarget) {
                    linkMutation.mutate({
                      fid: linkTarget.fid,
                      ttlSeconds: sec,
                      inline: linkInline,
                    });
                  }
                }}
                className="inline-flex items-center rounded-sm border border-zinc-300 bg-white p-0.5 dark:border-zinc-700 dark:bg-zinc-950"
              >
                {[
                  { label: "1h", value: "3600" },
                  { label: "24h", value: "86400" },
                  { label: "7d", value: "604800" },
                ].map((opt) => (
                  <SegmentedControlItem
                    key={opt.value}
                    value={opt.value}
                    className="cursor-pointer rounded-[2px] px-2 py-0.5 font-mono text-[11px] text-zinc-600 data-[checked]:bg-zinc-950 data-[checked]:text-white dark:text-zinc-400 dark:data-[checked]:bg-zinc-50 dark:data-[checked]:text-zinc-950"
                  >
                    {opt.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
          </div>

          {linkMutation.isPending ? (
            <div className="flex h-24 items-center justify-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {m.files_link_generating()}
            </div>
          ) : generatedLink ? (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                  <span>URL</span>
                  <span className="font-mono tabular-nums">
                    {m.files_link_expires({
                      time: formatTimestamp(generatedLink.expiresAt),
                    })}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    readOnly
                    value={generatedLink.url}
                    className="h-8.5 min-w-0 flex-1 rounded-sm border border-zinc-300 bg-zinc-50 px-2.5 font-mono text-xs text-zinc-900 outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <AppButton
                    variant="primary"
                    onClick={() =>
                      handleCopy(generatedLink.url, m.files_link_label_url())
                    }
                  >
                    <Copy className="h-3 w-3" />
                    {m.common_copy()}
                  </AppButton>
                  <a
                    href={generatedLink.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-8 items-center gap-1 rounded-sm border border-zinc-300 bg-white px-2.5 text-xs font-medium text-zinc-900 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-900"
                  >
                    <ExternalLink className="h-3 w-3" />
                    {m.common_open()}
                  </a>
                </div>
              </div>

              <div className="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() =>
                    handleCopy(
                      `aria2c -x 16 -s 16 -k 4M "${generatedLink.url}"`,
                      m.files_link_label_aria2(),
                    )
                  }
                  className="flex cursor-pointer items-center justify-between border border-zinc-200 bg-white px-3 py-2 text-left text-xs text-zinc-700 hover:border-zinc-400 hover:text-zinc-950 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:border-zinc-600 dark:hover:text-zinc-50"
                >
                  <span className="font-mono">aria2c -x 16</span>
                  <Copy className="h-3 w-3 text-zinc-400" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    handleCopy(
                      `curl -fLC - -OJ "${generatedLink.url}"`,
                      m.files_link_label_curl(),
                    )
                  }
                  className="flex cursor-pointer items-center justify-between border border-zinc-200 bg-white px-3 py-2 text-left text-xs text-zinc-700 hover:border-zinc-400 hover:text-zinc-950 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300 dark:hover:border-zinc-600 dark:hover:text-zinc-50"
                >
                  <span className="font-mono">curl -fLC - -OJ</span>
                  <Copy className="h-3 w-3 text-zinc-400" />
                </button>
              </div>

              {generatedLink.md5 ? (
                <div className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                  MD5: {generatedLink.md5}
                </div>
              ) : null}
            </div>
          ) : linkMutation.isError ? (
            <div className="border border-zinc-950 bg-zinc-50 p-3 text-xs text-zinc-900 dark:border-zinc-100 dark:bg-zinc-900 dark:text-zinc-100">
              {linkMutation.error.message}
            </div>
          ) : null}
        </div>
      </Modal>

      {/* Info Modal */}
      <Modal
        open={Boolean(infoTarget)}
        onOpenChange={(open) => {
          if (!open) setInfoTarget(null);
        }}
        title={m.files_info_title()}
        size="sm"
      >
        {infoTarget ? (
          <dl className="divide-y divide-zinc-100 text-xs dark:divide-zinc-800">
            {[
              { label: m.files_info_name(), value: infoQuery.data?.name ?? infoTarget.name },
              { label: "FID", value: infoTarget.fid, mono: true },
              {
                label: m.files_info_parent(),
                value: infoQuery.data?.dirFid ?? m.common_none(),
                mono: true,
              },
              {
                label: m.files_info_type(),
                value: infoTarget.dir
                  ? m.files_type_folder()
                  : infoTarget.type || m.files_type_file(),
              },
              {
                label: m.files_info_size(),
                value: infoTarget.dir
                  ? m.common_none()
                  : `${infoTarget.size} (${formatBytes(infoQuery.data?.sizeBytes ?? infoTarget.sizeBytes)})`,
                mono: true,
              },
              {
                label: m.files_info_format(),
                value:
                  infoQuery.data?.formatType ||
                  infoTarget.formatType ||
                  m.common_none(),
                mono: true,
              },
              {
                label: m.files_info_updated(),
                value: formatTimestamp(
                  infoQuery.data?.updatedAtSeconds ?? infoTarget.updatedAtSeconds,
                ),
                mono: true,
              },
            ].map((row) => (
              <div
                key={row.label}
                className="flex items-start justify-between gap-4 py-2"
              >
                <dt className="shrink-0 text-zinc-400 dark:text-zinc-500">
                  {row.label}
                </dt>
                <dd
                  className={cn(
                    "min-w-0 break-all text-right text-zinc-900 dark:text-zinc-100",
                    row.mono && "font-mono text-[11px]",
                  )}
                >
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
      </Modal>
    </div>
  );
}
