import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { siteSummary } from "../test-fixtures.js";
import type { DashboardViewModel } from "../view-models/use-dashboard.js";
import { DashboardPage } from "./dashboard-page.js";

afterEach(cleanup);

function viewModel(overrides: Partial<DashboardViewModel> = {}): DashboardViewModel {
  return {
    sites: [siteSummary()], createdSite: null, error: null, isLoading: false,
    isCreating: false, deletingSiteId: null, refresh: vi.fn(), createSite: vi.fn(),
    deleteSite: vi.fn().mockResolvedValue(true), ...overrides,
  };
}

describe("DashboardPage", () => {
  it("navigates to a site without a full page load", () => {
    const onNavigate = vi.fn();
    render(<DashboardPage viewModel={viewModel()} onNavigate={onNavigate} />);
    fireEvent.click(screen.getByRole("link", { name: /Handbook/u }));
    expect(onNavigate).toHaveBeenCalledWith(expect.stringMatching(/^\/sites\//u));
  });

  it("requires visible confirmation before deleting", async () => {
    const deleteSite = vi.fn().mockResolvedValue(true);
    render(<DashboardPage viewModel={viewModel({ deleteSite })} onNavigate={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "刪除" }));
    expect(screen.getByRole("heading", { name: "確定要刪除嗎？" }).textContent).toBe("確定要刪除嗎？");
    expect(deleteSite).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "刪除內容" }));
    await waitFor(() => expect(deleteSite).toHaveBeenCalledWith(siteSummary().id));
  });

  it("shows a useful empty state", () => {
    render(<DashboardPage viewModel={viewModel({ sites: [] })} onNavigate={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "還沒有發布內容" }).textContent).toBe("還沒有發布內容");
    expect(screen.getByRole("button", { name: "建立第一個內容" }).textContent).toBe("建立第一個內容");
  });

  it("announces loading without showing a false empty state", () => {
    render(<DashboardPage viewModel={viewModel({ sites: [], isLoading: true })} onNavigate={vi.fn()} />);
    expect(screen.getByRole("status").textContent).toContain("正在載入內容");
    expect(screen.queryByRole("heading", { name: "還沒有發布內容" })).toBeNull();
  });

  it("shows the ViewModel error and retries through its intent", () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    render(<DashboardPage viewModel={viewModel({ error: { message: "伺服器回應格式不正確", originalError: new Error("bad response") }, refresh })} onNavigate={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toContain("伺服器回應格式不正確");
    fireEvent.click(screen.getByRole("button", { name: "重試" }));
    expect(refresh).toHaveBeenCalledOnce();
  });
});
