import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEMO_SITE_IDENTITY } from "@static-html-publishing/contracts";

import { expiredLifecycle, SITE_ID, siteSummary } from "../test-fixtures.js";
import type { DashboardViewModel } from "../view-models/use-dashboard.js";
import { DashboardPage } from "./dashboard-page.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function viewModel(overrides: Partial<DashboardViewModel> = {}): DashboardViewModel {
  return {
    sites: [siteSummary()], createdSite: null, error: null, isLoading: false,
    pendingMutation: null, refresh: vi.fn(), createSite: vi.fn(),
    deleteSite: vi.fn().mockResolvedValue(true),
    restore: vi.fn().mockResolvedValue(true), ...overrides,
  };
}

describe("DashboardPage", () => {
  it("navigates to a site without a full page load", () => {
    const onNavigate = vi.fn();
    render(<DashboardPage viewModel={viewModel()} onNavigate={onNavigate} />);
    fireEvent.click(screen.getByRole("link", { name: /Handbook/u }));
    expect(onNavigate).toHaveBeenCalledWith(`/sites/${SITE_ID}`);
  });

  it("shows finite retention, activity, expiry, and the artifact action for an active site", () => {
    render(
      <DashboardPage
        now={new Date("2026-08-16T08:30:00.000Z")}
        viewModel={viewModel()}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.getByText("保留 14 天")).not.toBeNull();
    expect(screen.getByText(/最後活動/u)).not.toBeNull();
    expect(screen.getByText(/預計到期/u)).not.toBeNull();
    expect(screen.getByText("使用中")).not.toBeNull();
    expect(screen.getByRole("link", { name: /開啟內容/u })).not.toBeNull();
  });

  it("shows forever without an expiry countdown", () => {
    render(
      <DashboardPage
        viewModel={viewModel({
          sites: [siteSummary({
            retention: { mode: "forever" },
            lifecycle: {
              status: "active",
              lastActivityAt: "2026-08-14T08:30:00.000Z",
              expiresAt: null,
            },
          })],
        })}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.getByText("永不過期")).not.toBeNull();
    expect(screen.queryByText(/預計到期/u)).toBeNull();
  });

  it("offers restore before the purge deadline and never offers the artifact URL", () => {
    const restore = vi.fn().mockResolvedValue(true);
    render(
      <DashboardPage
        now={new Date("2026-08-16T08:30:00.000Z")}
        viewModel={viewModel({
          sites: [siteSummary({ lifecycle: expiredLifecycle() })],
          restore,
        })}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.getByText("已過期")).not.toBeNull();
    expect(screen.getByText(/永久刪除於/u)).not.toBeNull();
    expect(screen.getByText("尚可恢復 1 天")).not.toBeNull();
    expect(screen.queryByRole("link", { name: /開啟內容/u })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "恢復內容" }));
    expect(restore).toHaveBeenCalledWith(SITE_ID);
    expect(screen.getByRole("button", { name: "刪除" })).not.toBeNull();
  });

  it.each([
    "2026-08-17T08:30:00.000Z",
    "2026-08-17T08:30:00.001Z",
  ])("waits for permanent deletion without restore at or after %s", (now) => {
    render(
      <DashboardPage
        now={new Date(now)}
        viewModel={viewModel({
          sites: [siteSummary({ lifecycle: expiredLifecycle() })],
        })}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.getByText("等待永久刪除")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "恢復內容" })).toBeNull();
    expect(screen.getByRole("button", { name: "刪除" })).not.toBeNull();
  });

  it("stops offering restore at a purge deadline that is not aligned to the countdown interval", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T08:29:30.000Z"));
    const lifecycle = expiredLifecycle({
      purgeAfter: "2026-08-17T08:29:37.000Z",
    });
    render(
      <DashboardPage
        viewModel={viewModel({
          sites: [siteSummary({ lifecycle })],
        })}
        onNavigate={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();

    act(() => vi.advanceTimersByTime(6_999));
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();

    act(() => vi.advanceTimersByTime(1));

    expect(screen.queryByRole("button", { name: "恢復內容" })).toBeNull();
    expect(screen.getByText("等待永久刪除")).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the nearest future purge deadline when several expired sites are visible", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T08:29:30.000Z"));
    render(
      <DashboardPage
        viewModel={viewModel({
          sites: [
            siteSummary({
              id: "site-a",
              lifecycle: expiredLifecycle({
                purgeAfter: "2026-08-17T08:29:50.000Z",
              }),
            }),
            siteSummary({
              id: "site-b",
              lifecycle: expiredLifecycle({
                purgeAfter: "2026-08-17T08:29:37.000Z",
              }),
            }),
          ],
        })}
        onNavigate={vi.fn()}
      />,
    );
    expect(screen.getAllByRole("button", { name: "恢復內容" })).toHaveLength(2);

    act(() => vi.advanceTimersByTime(7_000));

    expect(screen.getAllByRole("button", { name: "恢復內容" })).toHaveLength(1);

    act(() => vi.advanceTimersByTime(13_000));

    expect(screen.queryByRole("button", { name: "恢復內容" })).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not keep a clock running for active sites and cleans it up when lifecycle changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T08:29:30.000Z"));
    const rendered = render(
      <DashboardPage viewModel={viewModel()} onNavigate={vi.fn()} />,
    );
    expect(screen.getByRole("link", { name: /開啟內容/u })).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    rendered.rerender(
      <DashboardPage
        viewModel={viewModel({
          sites: [siteSummary({ lifecycle: expiredLifecycle() })],
        })}
        onNavigate={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();

    rendered.rerender(
      <DashboardPage viewModel={viewModel()} onNavigate={vi.fn()} />,
    );
    expect(screen.getByRole("link", { name: /開啟內容/u })).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not schedule live timers when an expired dashboard receives a fixed time", () => {
    vi.useFakeTimers();
    render(
      <DashboardPage
        now={new Date("2026-08-16T08:30:00.000Z")}
        viewModel={viewModel({
          sites: [siteSummary({ lifecycle: expiredLifecycle() })],
        })}
        onNavigate={vi.fn()}
      />,
    );

    expect(vi.getTimerCount()).toBe(0);
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();
  });

  it("does not schedule timers after purge time has already passed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T08:30:01.000Z"));
    render(
      <DashboardPage
        viewModel={viewModel({
          sites: [siteSummary({ lifecycle: expiredLifecycle() })],
        })}
        onNavigate={vi.fn()}
      />,
    );

    expect(vi.getTimerCount()).toBe(0);
    expect(screen.queryByRole("button", { name: "恢復內容" })).toBeNull();
  });

  it("cleans up countdown and deadline timers when leaving the dashboard", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T08:29:30.000Z"));
    const rendered = render(
      <DashboardPage
        viewModel={viewModel({
          sites: [siteSummary({ lifecycle: expiredLifecycle() })],
        })}
        onNavigate={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();

    rendered.unmount();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("disables conflicting actions and announces restore progress", () => {
    render(
      <DashboardPage
        now={new Date("2026-08-16T08:30:00.000Z")}
        viewModel={viewModel({
          sites: [siteSummary({ lifecycle: expiredLifecycle() })],
          pendingMutation: { kind: "restore", siteId: SITE_ID },
        })}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "恢復中…" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "刪除" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: /建立內容/u })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("disables site actions while creation is pending", () => {
    render(
      <DashboardPage
        viewModel={viewModel({ pendingMutation: { kind: "create" } })}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: /建立內容/u })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("button", { name: "刪除" })).toHaveProperty(
      "disabled",
      true,
    );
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

  it("presents the reserved demo as a compact external entry without management actions", () => {
    const demo = siteSummary({
      id: "demo-site-id",
      isSystem: true,
      name: DEMO_SITE_IDENTITY.name,
      slug: "demo",
      artifactUrl: "http://127.0.0.1:3001/s/demo/",
    });
    render(<DashboardPage viewModel={viewModel({ sites: [demo, siteSummary()] })} onNavigate={vi.fn()} />);

    const demoLink = screen.getByRole("link", { name: /功能 Demo/u });
    expect(demoLink.getAttribute("href")).toBe(demo.artifactUrl);
    expect(demoLink.getAttribute("target")).toBe("_blank");
    expect(screen.getByText("1 個項目").textContent).toBe("1 個項目");
    expect(screen.getAllByRole("button", { name: "刪除" })).toHaveLength(1);
    expect(screen.queryByRole("link", { name: new RegExp(DEMO_SITE_IDENTITY.name, "u") })).toBeNull();
  });

  it("keeps an unmarked canonical Demo identity manageable", () => {
    const userDemo = siteSummary({
      id: "user-demo-id",
      isSystem: false,
      name: DEMO_SITE_IDENTITY.name,
      slug: "demo",
      artifactUrl: "http://127.0.0.1:3001/s/demo/",
    });
    render(<DashboardPage viewModel={viewModel({ sites: [userDemo] })} onNavigate={vi.fn()} />);

    expect(screen.queryByRole("link", { name: /功能 Demo/u })).toBeNull();
    expect(
      screen.getByRole("link", {
        name: new RegExp(DEMO_SITE_IDENTITY.name, "u"),
      }),
    ).not.toBeNull();
    expect(screen.getByText("1 個項目").textContent).toBe("1 個項目");
    expect(screen.getByRole("button", { name: "刪除" })).not.toBeNull();
  });

  it("keeps demo-prefixed user sites in the ordinary site list", () => {
    render(<DashboardPage viewModel={viewModel({ sites: [siteSummary({ name: "Demo notes", slug: "demo-notes" })] })} onNavigate={vi.fn()} />);

    expect(screen.getByRole("link", { name: /Demo notes/u })).not.toBeNull();
    expect(screen.getByText("1 個項目").textContent).toBe("1 個項目");
    expect(screen.queryByRole("link", { name: /功能 Demo/u })).toBeNull();
  });

  it("shows the ordinary-content empty state when the demo is the only site", () => {
    const demo = siteSummary({
      name: DEMO_SITE_IDENTITY.name,
      slug: "demo",
      isSystem: true,
      artifactUrl: "http://127.0.0.1:3001/s/demo/",
    });
    render(<DashboardPage viewModel={viewModel({ sites: [demo] })} onNavigate={vi.fn()} />);

    expect(screen.getByRole("link", { name: /功能 Demo/u })).not.toBeNull();
    expect(screen.getByText("0 個項目").textContent).toBe("0 個項目");
    expect(screen.getByRole("heading", { name: "還沒有發布內容" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "刪除" })).toBeNull();
  });

  it("keeps the owned demo visible while refreshing an already-loaded site list", () => {
    const demo = siteSummary({
      ...DEMO_SITE_IDENTITY,
      isSystem: true,
      artifactUrl: "http://127.0.0.1:3001/s/demo/",
    });
    const { rerender } = render(
      <DashboardPage viewModel={viewModel({ sites: [demo] })} onNavigate={vi.fn()} />,
    );

    rerender(
      <DashboardPage
        viewModel={viewModel({ sites: [demo], isLoading: true })}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.getByRole("link", { name: /功能 Demo/u })).not.toBeNull();
    expect(screen.getByRole("status").textContent).toContain("正在載入內容");
  });
});
