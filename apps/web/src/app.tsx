import { useCallback, useEffect, useState } from "react";

import { useDashboard } from "./view-models/use-dashboard.js";
import { DashboardPage } from "./views/dashboard-page.js";
import { SiteDetailPage } from "./views/site-detail-page.js";

type Route = { page: "dashboard" } | { page: "site"; siteId: string };

function routeFromPathname(pathname: string): Route {
  const match = /^\/sites\/([^/]+)\/?$/u.exec(pathname);
  if (match?.[1] !== undefined) {
    return { page: "site", siteId: decodeURIComponent(match[1]) };
  }
  return { page: "dashboard" };
}

export function App(): React.JSX.Element {
  const [route, setRoute] = useState<Route>(() =>
    routeFromPathname(window.location.pathname),
  );
  const dashboard = useDashboard();

  useEffect(() => {
    const handlePopState = (): void => {
      setRoute(routeFromPathname(window.location.pathname));
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const navigate = useCallback((path: string): void => {
    window.history.pushState(null, "", path);
    setRoute(routeFromPathname(path));
    window.scrollTo({ top: 0, behavior: "instant" });
  }, []);

  if (route.page === "site") {
    return (
      <SiteDetailPage
        siteId={route.siteId}
        deletingSiteId={dashboard.deletingSiteId}
        onDelete={dashboard.deleteSite}
        onNavigate={navigate}
      />
    );
  }

  return <DashboardPage viewModel={dashboard} onNavigate={navigate} />;
}
