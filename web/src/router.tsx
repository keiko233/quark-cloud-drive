import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  useNavigate,
} from "@tanstack/react-router";
import { AppLayout } from "./components/Layout";
import { CloudTasksPage } from "./pages/CloudTasksPage";
import { DownloadsPage } from "./pages/DownloadsPage";
import { FilesPage } from "./pages/FilesPage";
import { SharesPage } from "./pages/SharesPage";
import { StatusPage } from "./pages/StatusPage";

const rootRoute = createRootRoute({
  component: () => (
    <AppLayout>
      <Outlet />
    </AppLayout>
  ),
});

const filesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: (search: Record<string, unknown>): { fid?: string } => ({
    fid: typeof search.fid === "string" && search.fid.trim() ? search.fid : undefined,
  }),
  component: function FilesRoute() {
    const search = filesRoute.useSearch();
    const navigate = useNavigate();
    return (
      <FilesPage
        fid={search.fid ?? "0"}
        onNavigateFolder={(fid) =>
          void navigate({
            to: "/",
            search: fid === "0" ? {} : { fid },
          })
        }
      />
    );
  },
});

const downloadsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/downloads",
  component: DownloadsPage,
});

const cloudTasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/cloud-tasks",
  component: CloudTasksPage,
});

const sharesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/shares",
  component: function SharesRoute() {
    const navigate = useNavigate();
    return (
      <SharesPage
        onOpenFolder={(fid) =>
          void navigate({
            to: "/",
            search: fid === "0" ? {} : { fid },
          })
        }
      />
    );
  },
});

const statusRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/status",
  component: StatusPage,
});

const routeTree = rootRoute.addChildren([
  filesRoute,
  downloadsRoute,
  cloudTasksRoute,
  sharesRoute,
  statusRoute,
]);

export const router = createRouter({
  routeTree,
  basepath: "/webui",
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
