import { Button as UiButton, type ButtonProps } from "@ui-sdk/react/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@ui-sdk/react/dialog";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@ui-sdk/react/alert-dialog";
import {
  Progress,
  ProgressIndicator,
  ProgressTrack,
} from "@ui-sdk/react/progress";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import {
  Toast,
  ToastClose,
  ToastDescription,
  ToastRegion,
  ToastTitle,
} from "@ui-sdk/react/toast";
import { X } from "lucide-react";
import type * as React from "react";
import { m } from "../paraglide/messages";

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "xs" | "sm" | "md";

const variantStyles: Record<Variant, string> = {
  primary:
    "bg-zinc-950 text-white border border-zinc-950 hover:bg-zinc-800 active:bg-zinc-900 dark:bg-zinc-50 dark:text-zinc-950 dark:border-zinc-50 dark:hover:bg-zinc-200 dark:active:bg-zinc-300",
  secondary:
    "bg-white text-zinc-900 border border-zinc-300 hover:bg-zinc-50 hover:border-zinc-400 active:bg-zinc-100 dark:bg-zinc-950 dark:text-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900 dark:hover:border-zinc-500 dark:active:bg-zinc-800",
  ghost:
    "bg-transparent text-zinc-600 border border-transparent hover:bg-zinc-100 hover:text-zinc-950 active:bg-zinc-200/70 dark:text-zinc-400 dark:hover:bg-zinc-800/80 dark:hover:text-zinc-50 dark:active:bg-zinc-800",
  danger:
    "bg-white text-zinc-950 border border-zinc-950 hover:bg-zinc-950 hover:text-white active:bg-zinc-800 dark:bg-zinc-950 dark:text-zinc-50 dark:border-zinc-50 dark:hover:bg-zinc-50 dark:hover:text-zinc-950",
};

const sizeStyles: Record<Size, string> = {
  xs: "h-6.5 px-2 text-xs gap-1 rounded-sm",
  sm: "h-8 px-2.5 text-xs font-medium gap-1.5 rounded-sm",
  md: "h-9 px-3.5 text-xs font-medium gap-1.5 rounded-sm",
};

export function AppButton({
  variant = "secondary",
  size = "sm",
  className,
  ...props
}: Omit<ButtonProps, "className"> & {
  variant?: Variant;
  size?: Size;
  className?: string;
}) {
  return (
    <UiButton
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap transition-colors focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-zinc-900 dark:focus-visible:outline-zinc-100 disabled:pointer-events-none disabled:opacity-40 data-[pending]:opacity-60",
        variantStyles[variant],
        sizeStyles[size],
        className,
      )}
      {...props}
    />
  );
}

export function Tag({
  tone = "outline",
  className,
  children,
}: {
  tone?: "solid" | "muted" | "outline";
  className?: string;
  children: React.ReactNode;
}) {
  const tones = {
    solid:
      "bg-zinc-950 text-white border-zinc-950 dark:bg-zinc-50 dark:text-zinc-950 dark:border-zinc-50",
    muted:
      "bg-zinc-100 text-zinc-700 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700",
    outline:
      "bg-white text-zinc-600 border-zinc-200 dark:bg-transparent dark:text-zinc-400 dark:border-zinc-700",
  };
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-sm border px-1.5 py-0.5 text-[11px] font-medium leading-none whitespace-nowrap",
        tones[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Panel({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function AppProgress({
  value,
  max = 100,
  muted = false,
  size = "sm",
  label,
}: {
  value: number;
  max?: number;
  muted?: boolean;
  size?: "xs" | "sm" | "md";
  label?: string;
}) {
  const clamped = Math.max(0, Math.min(max, value));
  const pct = max > 0 ? (clamped / max) * 100 : 0;
  const heights = {
    xs: "h-1",
    sm: "h-1.5",
    md: "h-2",
  };

  return (
    <Progress
      value={clamped}
      min={0}
      max={max}
      aria-label={label ?? m.common_progress()}
      className="w-full"
    >
      <ProgressTrack
        className={cn(
          "w-full overflow-hidden bg-zinc-100 dark:bg-zinc-800",
          heights[size],
        )}
      >
        <ProgressIndicator
          className={cn(
            "h-full transition-[width] duration-300 ease-out",
            muted
              ? "bg-zinc-400 dark:bg-zinc-500"
              : "bg-zinc-950 dark:bg-zinc-100",
          )}
          style={{ width: `${pct}%` }}
        />
      </ProgressTrack>
    </Progress>
  );
}

export function AppSwitch({
  checked,
  onCheckedChange,
  disabled,
  "aria-label": ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  return (
    <Switch
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
      className="inline-flex h-4.5 w-8 shrink-0 cursor-pointer items-center rounded-sm border border-zinc-300 bg-zinc-100 p-0.5 transition-colors focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-zinc-900 disabled:cursor-not-allowed disabled:opacity-40 data-[checked]:border-zinc-950 data-[checked]:bg-zinc-950 dark:border-zinc-700 dark:bg-zinc-900 dark:focus-visible:outline-zinc-100 dark:data-[checked]:border-zinc-100 dark:data-[checked]:bg-zinc-100"
    >
      <SwitchThumb className="pointer-events-none block h-3 w-3 rounded-[1px] bg-zinc-400 transition-transform duration-150 translate-x-0 data-[checked]:translate-x-3.5 data-[checked]:bg-white dark:bg-zinc-500 dark:data-[checked]:bg-zinc-950" />
    </Switch>
  );
}

export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  trigger,
  size = "md",
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  trigger?: React.ReactNode;
  size?: "sm" | "md" | "lg";
}) {
  const widths = {
    sm: "max-w-sm",
    md: "max-w-lg",
    lg: "max-w-2xl",
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {trigger ? <DialogTrigger render={trigger as React.ReactElement} /> : null}
      <DialogBackdrop className="fixed inset-0 z-50 bg-zinc-950/35 dark:bg-black/65" />
      <DialogContent
        className={cn(
          "fixed top-1/2 left-1/2 z-50 w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 border border-zinc-300 bg-white p-5 shadow-lg outline-none dark:border-zinc-700 dark:bg-zinc-950",
          widths[size],
        )}
      >
        <div className="flex items-start justify-between gap-4 border-b border-zinc-200 pb-3 dark:border-zinc-800">
          <div className="min-w-0">
            <DialogTitle className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">
              {title}
            </DialogTitle>
            {description ? (
              <DialogDescription className="mt-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                {description}
              </DialogDescription>
            ) : null}
          </div>
          <DialogClose
            aria-label={m.common_close()}
            className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-50"
          >
            <X className="h-3.5 w-3.5" />
          </DialogClose>
        </div>
        <div className="mt-4">{children}</div>
      </DialogContent>
    </Dialog>
  );
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = m.common_confirm(),
  cancelLabel = m.common_cancel(),
  onConfirm,
  trigger,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void | Promise<unknown>;
  trigger?: React.ReactNode;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {trigger ? (
        <AlertDialogTrigger render={trigger as React.ReactElement} />
      ) : null}
      <AlertDialogBackdrop className="fixed inset-0 z-50 bg-zinc-950/35 dark:bg-black/65" />
      <AlertDialogContent className="fixed top-1/2 left-1/2 z-50 w-[calc(100vw-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 border border-zinc-300 bg-white p-5 shadow-lg outline-none dark:border-zinc-700 dark:bg-zinc-950">
        <AlertDialogTitle className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">
          {title}
        </AlertDialogTitle>
        <AlertDialogDescription className="mt-1.5 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
          {description}
        </AlertDialogDescription>
        <div className="mt-5 flex items-center justify-end gap-2">
          <AlertDialogClose className="inline-flex h-8 cursor-pointer items-center justify-center rounded-sm border border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-800 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200 dark:hover:bg-zinc-900">
            {cancelLabel}
          </AlertDialogClose>
          <AlertDialogClose
            action={onConfirm}
            className="inline-flex h-8 cursor-pointer items-center justify-center rounded-sm border border-zinc-950 bg-zinc-950 px-3 text-xs font-medium text-white transition-colors hover:bg-zinc-800 dark:border-zinc-50 dark:bg-zinc-50 dark:text-zinc-950 dark:hover:bg-zinc-200"
          >
            {confirmLabel}
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function AppToastRegion() {
  return (
    <ToastRegion
      side="bottom"
      align="end"
      maxVisible={4}
      aria-label={m.common_toast_region()}
      className="fixed right-4 bottom-4 z-[100] flex w-[320px] max-w-[calc(100vw-2rem)] flex-col gap-1.5 outline-none"
    >
      {(item) => (
        <Toast
          key={item.id}
          className={cn(
            "pointer-events-auto flex items-start gap-3 border px-3 py-2.5 text-xs shadow-sm",
            item.type === "error"
              ? "border-zinc-950 bg-zinc-950 text-white dark:border-zinc-50 dark:bg-zinc-50 dark:text-zinc-950"
              : "border-zinc-300 bg-white text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100",
          )}
        >
          <div className="min-w-0 flex-1">
            <ToastTitle className="font-medium" />
            <ToastDescription
              className={cn(
                "mt-0.5 text-[11px]",
                item.type === "error"
                  ? "text-zinc-300 dark:text-zinc-600"
                  : "text-zinc-500 dark:text-zinc-400",
              )}
            />
          </div>
          <ToastClose
            aria-label={m.common_close_toast()}
            className={cn(
              "inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-sm",
              item.type === "error"
                ? "text-zinc-400 hover:bg-white/10 hover:text-white dark:text-zinc-600 dark:hover:bg-black/10 dark:hover:text-zinc-950"
                : "text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-50",
            )}
          >
            <X className="h-3 w-3" />
          </ToastClose>
        </Toast>
      )}
    </ToastRegion>
  );
}
