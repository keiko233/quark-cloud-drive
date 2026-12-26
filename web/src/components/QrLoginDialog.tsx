import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "@ui-sdk/react/toast";
import { Check, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { m } from "../paraglide/messages";
import { AppButton, Modal } from "./ui";

export function QrLoginDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [bust, setBust] = useState(() => Date.now());
  const [imgError, setImgError] = useState(false);
  const queryClient = useQueryClient();

  const statusQuery = useQuery({
    queryKey: ["login-status-poll"],
    queryFn: api.getLoginStatus,
    enabled: open,
    refetchInterval: open ? 2500 : false,
    retry: 0,
  });

  useEffect(() => {
    if (open) {
      setBust(Date.now());
      setImgError(false);
    }
  }, [open]);

  useEffect(() => {
    if (open && statusQuery.data?.loggedIn) {
      void queryClient.invalidateQueries({ queryKey: ["status"] });
      void queryClient.invalidateQueries({ queryKey: ["account"] });
    }
  }, [open, statusQuery.data?.loggedIn, queryClient]);

  const handleRefresh = () => {
    setImgError(false);
    setBust(Date.now());
    toast(m.qr_refreshed());
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={m.qr_title()}
      description={m.qr_description()}
      size="sm"
    >
      <div className="flex flex-col items-center gap-4 py-1">
        {statusQuery.data?.loggedIn ? (
          <div className="flex w-full items-center gap-2 border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100">
            <Check className="h-3.5 w-3.5 shrink-0" />
            <span>{m.qr_logged_in_hint()}</span>
          </div>
        ) : null}

        <div className="flex h-48 w-48 items-center justify-center border border-zinc-200 bg-white p-2 dark:border-zinc-700">
          {imgError ? (
            <div className="px-3 text-center text-xs text-zinc-500">
              {m.qr_load_failed()}
            </div>
          ) : (
            <img
              key={bust}
              src={api.getLoginQrCodeUrl(bust)}
              alt={m.qr_alt()}
              className="h-full w-full object-contain"
              onError={() => setImgError(true)}
            />
          )}
        </div>

        <div className="flex w-full items-center justify-end gap-2">
          <AppButton variant="secondary" onClick={handleRefresh}>
            <RefreshCw className="h-3 w-3" />
            {m.common_refresh()}
          </AppButton>
          <AppButton variant="primary" onClick={() => onOpenChange(false)}>
            {m.common_close()}
          </AppButton>
        </div>
      </div>
    </Modal>
  );
}
