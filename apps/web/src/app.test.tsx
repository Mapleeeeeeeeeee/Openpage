import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./app.js";
import { useDashboard } from "./view-models/use-dashboard.js";

vi.mock("./view-models/use-dashboard.js", () => ({ useDashboard: vi.fn() }));
vi.mock("./views/dashboard-page.js", () => ({
  DashboardPage: ({ onNavigate }: { onNavigate(path: string): void }) => (
    <main><h1>dashboard route</h1><button type="button" onClick={() => onNavigate("/sites/pushed-site")}>開啟測試內容</button></main>
  ),
}));
vi.mock("./views/site-detail-page.js", () => ({
  SiteDetailPage: ({ siteId, onNavigate }: { siteId: string; onNavigate(path: string): void }) => (
    <main><h1>site {siteId}</h1><button type="button" onClick={() => onNavigate("/")}>返回測試列表</button></main>
  ),
}));

beforeEach(() => {
  vi.mocked(useDashboard).mockReturnValue({
    sites: [], createdSite: null, error: null, isLoading: false, isCreating: false,
    deletingSiteId: null, refresh: vi.fn(), createSite: vi.fn(), deleteSite: vi.fn(),
  });
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("App routing", () => {
  it("renders a site detail directly from the initial pathname", () => {
    window.history.replaceState(null, "", "/sites/direct-site");
    render(<App />);
    expect(screen.getByRole("heading", { name: "site direct-site" }).textContent).toBe("site direct-site");
  });

  it("pushes history when a View emits a navigation intent", () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "開啟測試內容" }));
    expect(window.location.pathname).toBe("/sites/pushed-site");
    expect(screen.getByRole("heading", { name: "site pushed-site" }).textContent).toBe("site pushed-site");
  });

  it("updates the rendered route after browser popstate navigation", () => {
    render(<App />);
    window.history.pushState(null, "", "/sites/history-site");
    fireEvent.popState(window);
    expect(screen.getByRole("heading", { name: "site history-site" }).textContent).toBe("site history-site");

    window.history.pushState(null, "", "/");
    fireEvent.popState(window);
    expect(screen.getByRole("heading", { name: "dashboard route" }).textContent).toBe("dashboard route");
  });
});
