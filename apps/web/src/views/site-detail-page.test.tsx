import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  deployment,
  expiredLifecycle,
  SECOND_DEPLOYMENT_ID,
  SITE_ID,
  siteDetail,
} from "../test-fixtures.js";
import {
  useSiteDetail,
  type SiteDetailViewModel,
} from "../view-models/use-site-detail.js";
import { SiteDetailPage } from "./site-detail-page.js";

vi.mock("../view-models/use-site-detail.js", () => ({ useSiteDetail: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function detailViewModel(
  overrides: Partial<SiteDetailViewModel> = {},
): SiteDetailViewModel {
  return {
    site: siteDetail(),
    error: null,
    isLoading: false,
    pendingMutation: null,
    refresh: vi.fn(),
    publish: vi.fn().mockResolvedValue(true),
    rollback: vi.fn().mockResolvedValue(true),
    updateRetention: vi.fn().mockResolvedValue(true),
    restore: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

function renderPage(now = "2026-08-16T08:30:00.000Z"): ReturnType<typeof render> {
  return render(
    <SiteDetailPage
      siteId={SITE_ID}
      deletingSiteId={null}
      now={new Date(now)}
      onDelete={vi.fn().mockResolvedValue(true)}
      onNavigate={vi.fn()}
    />,
  );
}

describe("SiteDetailPage", () => {
  it("shows lifecycle facts, retention settings, and all active-site actions", () => {
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel());
    renderPage();

    expect(screen.getByRole("heading", { name: "Retention" })).not.toBeNull();
    expect(screen.getByText("最後活動")).not.toBeNull();
    expect(screen.getByText("預計到期")).not.toBeNull();
    expect(screen.getByLabelText("保留天數").getAttribute("value")).toBe("14");
    expect(screen.getByRole("heading", { name: "分享網址" })).not.toBeNull();
    expect(screen.getByRole("heading", { name: "發布新版本" })).not.toBeNull();
    expect(screen.getByRole("heading", { name: "版本紀錄" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "刪除內容" })).not.toBeNull();
  });

  it("shows forever as the active expiry and selects its policy", () => {
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({
        retention: { mode: "forever" },
        lifecycle: {
          status: "active",
          lastActivityAt: "2026-08-14T08:30:00.000Z",
          expiresAt: null,
        },
      }),
    }));
    renderPage();

    expect(screen.getByText("永不過期", { selector: "dd" })).not.toBeNull();
    expect((screen.getByRole("radio", { name: /永不過期/u }) as HTMLInputElement).checked).toBe(true);
  });

  it("shows only recovery and delete actions for an expired site before its deadline", () => {
    const restore = vi.fn().mockResolvedValue(true);
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({ lifecycle: expiredLifecycle() }),
      restore,
    }));
    renderPage();

    expect(screen.getByRole("heading", { name: /已因沒有活動而過期/u })).not.toBeNull();
    expect(screen.getByText("永久刪除")).not.toBeNull();
    expect(screen.getByText("尚可恢復 1 天")).not.toBeNull();
    expect(screen.queryByRole("heading", { name: "分享網址" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "發布新版本" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "版本紀錄" })).toBeNull();
    expect(screen.queryByRole("link", { name: /開啟內容/u })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "恢復內容" }));
    expect(restore).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "刪除內容" })).not.toBeNull();
  });

  it.each([
    "2026-08-17T08:30:00.000Z",
    "2026-08-17T08:30:00.001Z",
  ])("does not offer restore at or after the purge deadline %s", (now) => {
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({ lifecycle: expiredLifecycle() }),
    }));
    renderPage(now);

    expect(screen.getByText(/恢復期限已結束/u)).not.toBeNull();
    expect(screen.queryByRole("button", { name: "恢復內容" })).toBeNull();
    expect(screen.getByRole("button", { name: "刪除內容" })).not.toBeNull();
  });

  it("removes recovery at a purge deadline that is not aligned to the countdown interval", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T08:29:30.000Z"));
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({
        lifecycle: expiredLifecycle({
          purgeAfter: "2026-08-17T08:29:37.000Z",
        }),
      }),
    }));
    render(
      <SiteDetailPage
        siteId={SITE_ID}
        deletingSiteId={null}
        onDelete={vi.fn().mockResolvedValue(true)}
        onNavigate={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();

    act(() => vi.advanceTimersByTime(6_999));
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();

    act(() => vi.advanceTimersByTime(1));

    expect(screen.queryByRole("button", { name: "恢復內容" })).toBeNull();
    expect(screen.getByText(/恢復期限已結束/u)).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not schedule lifecycle timers when purge time already passed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T08:30:01.000Z"));
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({ lifecycle: expiredLifecycle() }),
    }));
    render(
      <SiteDetailPage
        siteId={SITE_ID}
        deletingSiteId={null}
        onDelete={vi.fn().mockResolvedValue(true)}
        onNavigate={vi.fn()}
      />,
    );

    expect(vi.getTimerCount()).toBe(0);
    expect(screen.queryByRole("button", { name: "恢復內容" })).toBeNull();
  });

  it("does not schedule live timers when an expired detail receives a fixed time", () => {
    vi.useFakeTimers();
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({ lifecycle: expiredLifecycle() }),
    }));

    renderPage();

    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("runs lifecycle timers only for expired detail and cleans them up after navigation", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T08:29:30.000Z"));
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel());
    const rendered = render(
      <SiteDetailPage
        siteId={SITE_ID}
        deletingSiteId={null}
        onDelete={vi.fn().mockResolvedValue(true)}
        onNavigate={vi.fn()}
      />,
    );
    expect(screen.getByRole("heading", { name: "分享網址" })).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({ lifecycle: expiredLifecycle() }),
    }));
    rendered.rerender(
      <SiteDetailPage
        siteId={SITE_ID}
        deletingSiteId={null}
        onDelete={vi.fn().mockResolvedValue(true)}
        onNavigate={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();

    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel());
    rendered.rerender(
      <SiteDetailPage
        siteId="49c74efc-85fe-4edf-bba7-f96b13f92eab"
        deletingSiteId={null}
        onDelete={vi.fn().mockResolvedValue(true)}
        onNavigate={vi.fn()}
      />,
    );
    expect(screen.getByRole("heading", { name: "分享網址" })).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up lifecycle timers when the detail page unmounts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T08:29:30.000Z"));
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({ lifecycle: expiredLifecycle() }),
    }));
    const rendered = render(
      <SiteDetailPage
        siteId={SITE_ID}
        deletingSiteId={null}
        onDelete={vi.fn().mockResolvedValue(true)}
        onNavigate={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();

    rendered.unmount();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("announces restore progress and disables conflicting delete", () => {
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({ lifecycle: expiredLifecycle() }),
      pendingMutation: { kind: "restore" },
    }));
    renderPage();

    expect(screen.getByRole("button", { name: "恢復中…" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "刪除內容" }).hasAttribute("disabled")).toBe(true);
  });

  it("disables every conflicting active-site mutation while retention is saving", () => {
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({
        deployments: [
          deployment(),
          deployment({
            id: SECOND_DEPLOYMENT_ID,
            versionNumber: 2,
            isActive: false,
          }),
        ],
      }),
      pendingMutation: { kind: "retention" },
    }));
    renderPage();

    expect(screen.getByRole("button", { name: "儲存中…" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByLabelText("選擇新版本", { selector: "input" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "切換至此版本" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "刪除內容" }).hasAttribute("disabled")).toBe(true);
  });

  it("disables every site mutation while deletion is pending", () => {
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({
        deployments: [
          deployment(),
          deployment({
            id: SECOND_DEPLOYMENT_ID,
            versionNumber: 2,
            isActive: false,
          }),
        ],
      }),
    }));
    render(
      <SiteDetailPage
        siteId={SITE_ID}
        deletingSiteId={SITE_ID}
        now={new Date("2026-08-16T08:30:00.000Z")}
        onDelete={vi.fn().mockResolvedValue(true)}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "儲存設定" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByLabelText("選擇新版本", { selector: "input" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("button", { name: "切換至此版本" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("button", { name: "刪除中…" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("surfaces a restore error while leaving recovery available", () => {
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({ lifecycle: expiredLifecycle() }),
      error: {
        message: "內容恢復失敗，請稍後再試。",
        originalError: new Error("restore failed"),
      },
    }));
    renderPage();

    expect(screen.getByRole("alert").textContent).toContain("內容恢復失敗");
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();
  });

  it("renders restored server state with active actions", () => {
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({ lifecycle: expiredLifecycle() }),
    }));
    const rendered = renderPage();
    expect(screen.getByRole("button", { name: "恢復內容" })).not.toBeNull();

    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel());
    rendered.rerender(
      <SiteDetailPage
        siteId={SITE_ID}
        deletingSiteId={null}
        now={new Date("2026-08-16T08:30:00.000Z")}
        onDelete={vi.fn().mockResolvedValue(true)}
        onNavigate={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: "恢復內容" })).toBeNull();
    expect(screen.getByRole("heading", { name: "分享網址" })).not.toBeNull();
  });

  it("protects System Demo from retention and delete controls", () => {
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel({
      site: siteDetail({
        isSystem: true,
        retention: { mode: "forever" },
        lifecycle: {
          status: "active",
          lastActivityAt: "2026-08-14T08:30:00.000Z",
          expiresAt: null,
        },
      }),
    }));
    renderPage();

    expect(screen.queryByRole("heading", { name: "Retention" })).toBeNull();
    expect(screen.queryByRole("button", { name: "刪除內容" })).toBeNull();
  });

  it("deletes only after confirmation and returns to the dashboard", async () => {
    vi.mocked(useSiteDetail).mockReturnValue(detailViewModel());
    const onDelete = vi.fn().mockResolvedValue(true);
    const onNavigate = vi.fn();
    render(
      <SiteDetailPage
        siteId={SITE_ID}
        deletingSiteId={null}
        onDelete={onDelete}
        onNavigate={onNavigate}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "刪除內容" }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByText(/刪除後將返回 Dashboard/u).textContent).toContain("刪除後將返回 Dashboard");

    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "刪除內容" }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(SITE_ID));
    expect(onNavigate).toHaveBeenCalledWith("/");
  });
});
