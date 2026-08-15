import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./app.js";
import { useDashboard } from "./view-models/use-dashboard.js";

const DIRECT_SITE_ID = "5f4dcc3b-5aa7-4e7b-9f5d-6f3b4d2c1a10";
const HISTORY_SITE_ID = "49c74efc-85fe-4edf-bba7-f96b13f92eab";

vi.mock("./view-models/use-dashboard.js", () => ({ useDashboard: vi.fn() }));
vi.mock("./views/dashboard-page.js", () => ({
  DashboardPage: ({ onNavigate }: { onNavigate(path: string): void }) => (
    <main>
      <h1>dashboard route</h1>
      <button
        type="button"
        onClick={() => onNavigate(`/sites/${DIRECT_SITE_ID}`)}
      >
        開啟測試內容
      </button>
    </main>
  ),
}));
vi.mock("./views/site-detail-page.js", () => ({
  SiteDetailPage: ({
    siteId,
    onNavigate,
  }: {
    siteId: string;
    onNavigate(path: string): void;
  }) => (
    <main>
      <h1>site {siteId}</h1>
      <button type="button" onClick={() => onNavigate("/")}>
        返回測試列表
      </button>
    </main>
  ),
}));

beforeEach(() => {
  vi.mocked(useDashboard).mockReturnValue({
    sites: [],
    createdSite: null,
    error: null,
    isLoading: false,
    isCreating: false,
    deletingSiteId: null,
    restoringSiteId: null,
    refresh: vi.fn(),
    createSite: vi.fn(),
    deleteSite: vi.fn(),
    restore: vi.fn(),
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
    window.history.replaceState(null, "", `/sites/${DIRECT_SITE_ID}`);
    render(<App />);
    expect(
      screen.getByRole("heading", { name: `site ${DIRECT_SITE_ID}` })
        .textContent,
    ).toBe(`site ${DIRECT_SITE_ID}`);
  });

  it("pushes history when a View emits a navigation intent", () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "開啟測試內容" }));
    expect(window.location.pathname).toBe(`/sites/${DIRECT_SITE_ID}`);
    expect(
      screen.getByRole("heading", { name: `site ${DIRECT_SITE_ID}` })
        .textContent,
    ).toBe(`site ${DIRECT_SITE_ID}`);
  });

  it("updates the rendered route after browser popstate navigation", () => {
    render(<App />);
    window.history.pushState(null, "", `/sites/${HISTORY_SITE_ID}`);
    fireEvent.popState(window);
    expect(
      screen.getByRole("heading", { name: `site ${HISTORY_SITE_ID}` })
        .textContent,
    ).toBe(`site ${HISTORY_SITE_ID}`);

    window.history.pushState(null, "", "/");
    fireEvent.popState(window);
    expect(
      screen.getByRole("heading", { name: "dashboard route" }).textContent,
    ).toBe("dashboard route");
  });

  it.each(["/sites/%", "/sites/not-a-uuid"])(
    "renders the dashboard for an invalid initial site route %s",
    (pathname) => {
      window.history.replaceState(null, "", pathname);
      render(<App />);

      expect(
        screen.getByRole("heading", { name: "dashboard route" }).textContent,
      ).toBe("dashboard route");
    },
  );

  it.each(["/sites/%", "/sites/not-a-uuid"])(
    "renders the dashboard after popstate to invalid site route %s",
    (pathname) => {
      window.history.replaceState(null, "", `/sites/${DIRECT_SITE_ID}`);
      render(<App />);

      window.history.pushState(null, "", pathname);
      fireEvent.popState(window);

      expect(
        screen.getByRole("heading", { name: "dashboard route" }).textContent,
      ).toBe("dashboard route");
    },
  );
});
