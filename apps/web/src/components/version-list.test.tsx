import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  deployment,
  FIRST_DEPLOYMENT_ID,
  SECOND_DEPLOYMENT_ID,
} from "../test-fixtures.js";
import { VersionList } from "./version-list.js";

afterEach(cleanup);

describe("VersionList", () => {
  it("uses API-provided active state and confirms rollback in the UI", async () => {
    const onRollback = vi.fn().mockResolvedValue(true);
    render(
      <VersionList
        deployments={[
          deployment({
            id: SECOND_DEPLOYMENT_ID,
            versionNumber: 2,
            isActive: true,
          }),
          deployment({ isActive: false }),
        ]}
        rollingBackDeploymentId={null}
        onRollback={onRollback}
      />,
    );

    expect(screen.getByRole("button", { name: "使用中" })).toHaveProperty(
      "disabled",
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: "切換至此版本" }));
    expect(screen.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
    expect(
      screen.getByRole("heading", { name: "要切換至 v1 嗎？" }).textContent,
    ).toBe("要切換至 v1 嗎？");

    fireEvent.click(screen.getByRole("button", { name: "切換至 v1" }));
    await waitFor(() =>
      expect(onRollback).toHaveBeenCalledWith(FIRST_DEPLOYMENT_ID),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("allows cancelling rollback without issuing an intent", () => {
    const onRollback = vi.fn();
    render(
      <VersionList
        deployments={[deployment({ isActive: false })]}
        rollingBackDeploymentId={null}
        onRollback={onRollback}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "切換至此版本" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onRollback).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders the server timestamp and server-provided current marker", () => {
    render(
      <VersionList
        deployments={[deployment({ label: "Mobile fix" })]}
        rollingBackDeploymentId={null}
        onRollback={vi.fn()}
      />,
    );
    const timestamp = screen.getByText(/2026年8月14日/u);
    expect(timestamp.getAttribute("datetime")).toBe("2026-08-14T08:30:00.000Z");
    expect(screen.getByText("目前版本").textContent).toBe("目前版本");
    expect(screen.getByText("Mobile fix").textContent).toBe("Mobile fix");
    expect(screen.getByText(/index\.html/u).textContent).toContain(
      "index.html",
    );
  });

  it("disables all rollback actions while one is in progress", () => {
    render(
      <VersionList
        deployments={[deployment({ isActive: false })]}
        rollingBackDeploymentId={deployment().id}
        onRollback={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "切換至此版本" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("does not offer rollback while another site mutation is pending", () => {
    render(
      <VersionList
        deployments={[deployment({ isActive: false })]}
        isDisabled
        rollingBackDeploymentId={null}
        onRollback={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "切換至此版本" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("locks an open rollback confirmation when another mutation starts", () => {
    const onRollback = vi.fn().mockResolvedValue(true);
    const inactiveDeployment = deployment({ isActive: false });
    const rendered = render(
      <VersionList
        deployments={[inactiveDeployment]}
        rollingBackDeploymentId={null}
        onRollback={onRollback}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "切換至此版本" }));

    rendered.rerender(
      <VersionList
        deployments={[inactiveDeployment]}
        isDisabled
        rollingBackDeploymentId={null}
        onRollback={onRollback}
      />,
    );
    const confirm = screen.getByRole("button", { name: "處理中…" });
    expect(confirm).toHaveProperty("disabled", true);
    fireEvent.click(confirm);

    expect(onRollback).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).not.toBeNull();
  });
});
