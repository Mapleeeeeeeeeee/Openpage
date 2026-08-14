import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SITE_ID, siteDetail } from "../test-fixtures.js";
import { useSiteDetail } from "../view-models/use-site-detail.js";
import { SiteDetailPage } from "./site-detail-page.js";

vi.mock("../view-models/use-site-detail.js", () => ({ useSiteDetail: vi.fn() }));

afterEach(cleanup);

describe("SiteDetailPage", () => {
  it("deletes only after confirmation and returns to the dashboard", async () => {
    vi.mocked(useSiteDetail).mockReturnValue({
      site: siteDetail(), error: null, isLoading: false, isPublishing: false,
      rollingBackDeploymentId: null, refresh: vi.fn(), publish: vi.fn(), rollback: vi.fn(),
    });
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
