import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  MAX_SITE_RETENTION_DAYS,
  MIN_SITE_RETENTION_DAYS,
  RETENTION_GRACE_DAYS,
  SUGGESTED_SITE_RETENTION_DAYS,
} from "@static-html-publishing/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RetentionSettings } from "./retention-settings.js";

afterEach(cleanup);

describe("RetentionSettings", () => {
  it.each([MIN_SITE_RETENTION_DAYS, MAX_SITE_RETENTION_DAYS])(
    "emits the finite boundary %d as a strict policy",
    (days) => {
      const onSubmit = vi.fn().mockResolvedValue(true);
      render(
        <RetentionSettings
          retention={{ mode: "finite", days: 14 }}
          isBusy={false}
          onSubmit={onSubmit}
        />,
      );

      fireEvent.change(screen.getByLabelText("保留天數"), {
        target: { value: String(days) },
      });
      fireEvent.submit(
        screen.getByRole("button", { name: "儲存設定" }).closest("form")!,
      );

      expect(onSubmit).toHaveBeenCalledWith({ mode: "finite", days });
    },
  );

  it.each([
    String(MIN_SITE_RETENTION_DAYS - 1),
    String(MAX_SITE_RETENTION_DAYS + 1),
    "1.5",
    "not-a-number",
  ])(
    "rejects invalid finite days %s without emitting an intent",
    (days) => {
      const onSubmit = vi.fn().mockResolvedValue(true);
      render(
        <RetentionSettings
          retention={{ mode: "finite", days: 14 }}
          isBusy={false}
          onSubmit={onSubmit}
        />,
      );

      fireEvent.change(screen.getByLabelText("保留天數"), {
        target: { value: days },
      });
      fireEvent.submit(screen.getByRole("button", { name: "儲存設定" }).closest("form")!);

      expect(screen.getByRole("alert").textContent).toBe(
        `請輸入 ${MIN_SITE_RETENTION_DAYS} 到 ${MAX_SITE_RETENTION_DAYS} 的整數天數。`,
      );
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  it("uses the shared defaults, boundaries, and grace period in the form", () => {
    render(
      <RetentionSettings
        retention={{ mode: "forever" }}
        isBusy={false}
        onSubmit={vi.fn()}
      />,
    );

    const daysInput = screen.getByLabelText("保留天數");
    expect(daysInput.getAttribute("value")).toBe(
      String(SUGGESTED_SITE_RETENTION_DAYS),
    );
    expect(daysInput.getAttribute("min")).toBe(String(MIN_SITE_RETENTION_DAYS));
    expect(daysInput.getAttribute("max")).toBe(String(MAX_SITE_RETENTION_DAYS));
    expect(
      screen.getByText(`過期後仍有 ${RETENTION_GRACE_DAYS} 天可以恢復。`),
    ).not.toBeNull();
  });

  it("emits forever without retaining an unrelated days field", () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    render(
      <RetentionSettings
        retention={{ mode: "finite", days: 30 }}
        isBusy={false}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(screen.getByRole("radio", { name: /永不過期/u }));
    fireEvent.submit(screen.getByRole("button", { name: "儲存設定" }).closest("form")!);

    expect(onSubmit).toHaveBeenCalledWith({ mode: "forever" });
  });

  it("disables the form and exposes busy state while retention is saving", () => {
    render(
      <RetentionSettings
        retention={{ mode: "finite", days: 14 }}
        isBusy
        onSubmit={vi.fn()}
      />,
    );

    const form = screen.getByRole("button", { name: "儲存中…" }).closest("form")!;
    expect(form.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("button", { name: "儲存中…" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByLabelText("保留天數").hasAttribute("disabled")).toBe(true);
  });

  it("blocks submission without announcing a retention save when another mutation is pending", () => {
    const onSubmit = vi.fn();
    const rendered = render(
      <RetentionSettings
        retention={{ mode: "finite", days: 14 }}
        isBusy={false}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.change(screen.getByLabelText("保留天數"), {
      target: { value: "30" },
    });

    rendered.rerender(
      <RetentionSettings
        retention={{ mode: "finite", days: 14 }}
        isBusy={false}
        isDisabled
        onSubmit={onSubmit}
      />,
    );
    const submit = screen.getByRole("button", { name: "儲存設定" });
    expect(submit).toHaveProperty("disabled", true);
    expect(submit.closest("form")?.getAttribute("aria-busy")).toBe("false");
    fireEvent.submit(submit.closest("form")!);

    expect(onSubmit).not.toHaveBeenCalled();
  });
});
