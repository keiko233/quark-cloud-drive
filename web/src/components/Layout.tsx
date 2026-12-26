import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { Separator } from "@ui-sdk/react/separator";
import {
  Activity,
  Cloud,
  Download,
  Folder,
  Menu,
  Monitor,
  Moon,
  QrCode,
  Share2,
  Sun,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { API_BASE, api, type ClientEvent } from "../lib/api";
import { formatBytes } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { type ThemeMode, useTheme } from "../lib/theme";
import { m } from "../paraglide/messages";
import type { Locale } from "../paraglide/runtime";
import { AppButton, AppProgress, cn, Tag } from "./ui";
import { QrLoginDialog } from "./QrLoginDialog";

export function AppLayout({ children }: { children: React.ReactNode }) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [theme, setTheme] = useTheme();
  const { locale, changeLocale } = useI18n();
  const queryClient = useQueryClient();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  const navItems = [
    { to: "/", label: m.nav_files(), icon: Folder, exact: true },
    { to: "/downloads", label: m.nav_downloads(), icon: Download, exact: false },
    { to: "/cloud-tasks", label: m.nav_cloud_tasks(), icon: Cloud, exact: false },
    { to: "/shares", label: m.nav_shares(), icon: Share2, exact: false },
    { to: "/status", label: m.nav_status(), icon: Activity, exact: false },
  ] as const;

  const statusQuery = useQuery({
    queryKey: ["status"],
    queryFn: api.getStatus,
    refetchInterval: 15_000,
    retry: 1,
  });

  const accountQuery = useQuery({
    queryKey: ["account"],
    queryFn: api.getAccount,
    staleTime: 60_000,
    retry: 1,
    enabled: statusQuery.data?.login !== "logged_out",
  });

  const downloadsQuery = useQuery({
    queryKey: ["downloads"],
    queryFn: () => api.listDownloads(),
    refetchInterval: (q) => {
      const running = q.state.data?.counts.running ?? 0;
      return running > 0 ? 2_000 : 10_000;
    },
    retry: 1,
  });

  useEffect(() => {
    const source = new EventSource(`${API_BASE}/events`);
    source.onopen = () => setSseConnected(true);
    source.onerror = () => setSseConnected(false);
    source.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data) as ClientEvent;
        if (data.type === "status") {
          queryClient.setQueryData(["status"], data.status);
        } else if (data.type === "process" || data.type === "monitor") {
          void queryClient.invalidateQueries({ queryKey: ["status"] });
        }
      } catch {
        // ignore malformed event payloads
      }
    };
    return () => {
      source.close();
      setSseConnected(false);
    };
  }, [queryClient]);

  const runningDownloads = downloadsQuery.data?.counts.running ?? 0;
  const runningCloud = statusQuery.data?.tasks.running ?? 0;
  const loginState = statusQuery.data?.login;
  const processState = statusQuery.data?.process.state;

  const usedBytes = accountQuery.data?.useCapacity ?? 0;
  const totalBytes = accountQuery.data?.totalCapacity ?? 0;
  const storagePct = totalBytes > 0 ? Math.min(100, (usedBytes / totalBytes) * 100) : 0;

  const loginLabel =
    loginState === "logged_in"
      ? m.sidebar_logged_in()
      : loginState === "logged_out"
        ? m.sidebar_logged_out()
        : m.sidebar_checking();

  const sidebarContent = (
    <div className="flex h-full flex-col bg-zinc-50/60 dark:bg-zinc-900/40">
      <div className="flex h-12 shrink-0 items-center justify-between px-4">
        <Link
          to="/"
          onClick={() => setMobileOpen(false)}
          className="flex items-center gap-2"
        >
          <span className="flex h-5 w-5 items-center justify-center bg-zinc-950 font-mono text-[10px] font-bold text-white dark:bg-zinc-50 dark:text-zinc-950">
            Q
          </span>
          <span className="text-[13px] font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
            {m.app_name()}
          </span>
        </Link>
        <button
          type="button"
          onClick={() => setMobileOpen(false)}
          className="inline-flex h-6 w-6 items-center justify-center text-zinc-500 hover:text-zinc-950 dark:hover:text-zinc-50 lg:hidden"
          aria-label={m.sidebar_close_menu()}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <Separator className="h-px bg-zinc-200 dark:bg-zinc-800" />

      <nav className="flex-1 py-2" aria-label={m.nav_label()}>
        {navItems.map((item) => {
          const active = item.exact
            ? pathname === item.to
            : pathname.startsWith(item.to);
          const Icon = item.icon;
          const badgeCount =
            item.to === "/downloads"
              ? runningDownloads
              : item.to === "/cloud-tasks"
                ? runningCloud
                : 0;

          return (
            <Link
              key={item.to}
              to={item.to}
              onClick={() => setMobileOpen(false)}
              className={cn(
                "relative flex h-9 items-center justify-between px-4 text-[13px] transition-colors",
                active
                  ? "bg-zinc-200/60 font-medium text-zinc-950 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-zinc-950 dark:bg-zinc-800/80 dark:text-zinc-50 dark:before:bg-zinc-50"
                  : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-zinc-800/40 dark:hover:text-zinc-50",
              )}
            >
              <span className="flex items-center gap-2.5">
                <Icon
                  className={cn(
                    "h-3.5 w-3.5",
                    active
                      ? "text-zinc-950 dark:text-zinc-50"
                      : "text-zinc-400 dark:text-zinc-500",
                  )}
                  strokeWidth={1.75}
                />
                {item.label}
              </span>
              {badgeCount > 0 ? (
                <span className="font-mono text-[11px] font-semibold text-zinc-950 tabular-nums dark:text-zinc-50">
                  {badgeCount}
                </span>
              ) : null}
            </Link>
          );
        })}
      </nav>

      <div className="space-y-3 border-t border-zinc-200 p-4 dark:border-zinc-800">
        {accountQuery.data ? (
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between text-[11px]">
              <span className="text-zinc-500 dark:text-zinc-400">
                {m.sidebar_storage()}
              </span>
              <span className="font-mono font-medium text-zinc-900 tabular-nums dark:text-zinc-100">
                {accountQuery.data.capacity}
              </span>
            </div>
            <AppProgress value={storagePct} size="xs" label={m.sidebar_storage()} />
            {usedBytes > 0 && totalBytes > 0 ? (
              <div className="font-mono text-[10px] text-zinc-400 tabular-nums dark:text-zinc-500">
                {formatBytes(usedBytes)} / {formatBytes(totalBytes)} · {storagePct.toFixed(1)}%
              </div>
            ) : null}
          </div>
        ) : (
          <div className="text-[11px] text-zinc-400 dark:text-zinc-500">
            {accountQuery.isError
              ? m.sidebar_storage_unavailable()
              : m.sidebar_storage_loading()}
          </div>
        )}

        <div className="space-y-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
              {m.sidebar_appearance()}
            </span>
            <SegmentedControl
              value={theme}
              onValueChange={(v) => setTheme(v as ThemeMode)}
              aria-label={m.sidebar_appearance()}
              className="inline-flex items-center rounded-sm border border-zinc-300 bg-white p-0.5 dark:border-zinc-700 dark:bg-zinc-950"
            >
              {(
                [
                  { value: "light", icon: Sun, label: m.theme_light() },
                  { value: "dark", icon: Moon, label: m.theme_dark() },
                  { value: "system", icon: Monitor, label: m.theme_system() },
                ] as const
              ).map(({ value, icon: Icon, label }) => (
                <SegmentedControlItem
                  key={value}
                  value={value}
                  aria-label={label}
                  title={label}
                  className="inline-flex h-5.5 w-6.5 cursor-pointer items-center justify-center rounded-[2px] text-zinc-500 transition-colors hover:text-zinc-950 data-[checked]:bg-zinc-950 data-[checked]:text-white dark:text-zinc-400 dark:hover:text-zinc-50 dark:data-[checked]:bg-zinc-50 dark:data-[checked]:text-zinc-950"
                >
                  <Icon className="h-3 w-3" />
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
              {m.sidebar_language()}
            </span>
            <SegmentedControl
              value={locale}
              onValueChange={(v) => changeLocale(v as Locale)}
              aria-label={m.sidebar_language()}
              className="inline-flex items-center rounded-sm border border-zinc-300 bg-white p-0.5 dark:border-zinc-700 dark:bg-zinc-950"
            >
              {(
                [
                  { value: "zh-CN", label: "中" },
                  { value: "en", label: "EN" },
                ] as const
              ).map((opt) => (
                <SegmentedControlItem
                  key={opt.value}
                  value={opt.value}
                  className="inline-flex h-5.5 min-w-8 cursor-pointer items-center justify-center rounded-[2px] px-1.5 font-mono text-[10px] font-medium text-zinc-500 transition-colors hover:text-zinc-950 data-[checked]:bg-zinc-950 data-[checked]:text-white dark:text-zinc-400 dark:hover:text-zinc-50 dark:data-[checked]:bg-zinc-50 dark:data-[checked]:text-zinc-950"
                >
                  {opt.label}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-1.5">
              <span
                className={cn(
                  "h-1.5 w-1.5 shrink-0 rounded-full",
                  loginState === "logged_in"
                    ? "bg-zinc-950 dark:bg-zinc-50"
                    : "border border-zinc-500 bg-transparent",
                )}
              />
              <span className="truncate text-[11px] font-medium text-zinc-900 dark:text-zinc-100">
                {loginLabel}
              </span>
            </div>
            <div className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
              {sseConnected ? "SSE" : "POLL"} ·{" "}
              {processState === "running"
                ? "RUNNING"
                : processState === "starting"
                  ? "STARTING"
                  : processState === "stopped"
                    ? "STOPPED"
                    : "-"}
            </div>
          </div>
          <AppButton
            size="xs"
            variant="secondary"
            onClick={() => setQrOpen(true)}
            title={m.sidebar_qr_login()}
          >
            <QrCode className="h-3 w-3" />
          </AppButton>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex h-full min-h-screen bg-white dark:bg-zinc-950">
      <aside className="hidden w-52 shrink-0 border-r border-zinc-200 dark:border-zinc-800 lg:block">
        {sidebarContent}
      </aside>

      {mobileOpen ? (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-zinc-950/35 dark:bg-black/65"
            onClick={() => setMobileOpen(false)}
          />
          <aside className="relative z-50 w-56 max-w-[80vw] border-r border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950">
            {sidebarContent}
          </aside>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-200 bg-white px-3 dark:border-zinc-800 dark:bg-zinc-950 lg:hidden">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="inline-flex h-8 w-8 items-center justify-center text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
              aria-label={m.sidebar_open_menu()}
            >
              <Menu className="h-4 w-4" />
            </button>
            <span className="text-[13px] font-semibold text-zinc-950 dark:text-zinc-50">
              {m.app_name()}
            </span>
          </div>
          <Tag tone={loginState === "logged_in" ? "solid" : "outline"}>
            {loginLabel}
          </Tag>
        </header>

        <main className="min-w-0 flex-1 overflow-y-auto bg-white dark:bg-zinc-950">
          <div className="mx-auto max-w-[1200px] px-4 py-5 sm:px-7 sm:py-6">
            {children}
          </div>
        </main>
      </div>

      <QrLoginDialog open={qrOpen} onOpenChange={setQrOpen} />
    </div>
  );
}
