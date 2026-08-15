import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RetentionSettings } from "./retention-settings.js";

afterEach(cleanup);

describe("RetentionSettings", () => {
  it.each([1, 365])("emits the finite boundary %d as a strict policy", (days) => {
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
    fireEvent.submit(screen.getByRole("button", { name: "儲存設定" }).closest("form")!);

    expect(onSubmit).toHaveBeenCalledWith({ mode: "finite", days });
  });

  it.each(["0", "366", "1.5", "not-a-number"])(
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

      expect(screen.getByRole("alert").textContent).toBe("請輸入 1 到 365 的整數天數。");
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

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
