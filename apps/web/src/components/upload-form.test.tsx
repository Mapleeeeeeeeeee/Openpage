import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UploadForm } from "./upload-form.js";

afterEach(cleanup);

describe("UploadForm", () => {
  it("collects a new site's name, generated slug, and HTML file", async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    const { container } = render(<UploadForm mode="create" isBusy={false} onSubmit={onSubmit} />);

    fireEvent.change(screen.getByLabelText("名稱"), { target: { value: "Team Handbook" } });
    expect(screen.getByLabelText("網址識別字")).toHaveProperty("value", "team-handbook");

    const artifact = new File(["<h1>Hello</h1>"], "index.html", { type: "text/html" });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput!, { target: { files: [artifact] } });
    const form = container.querySelector("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form!);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
      name: "Team Handbook",
      slug: "team-handbook",
      artifact,
    }));
  });

  it("disables publishing until an artifact is selected", () => {
    render(<UploadForm mode="update" isBusy={false} onSubmit={vi.fn()} />);
    expect(screen.getByRole("button", { name: "發布新版本" })).toHaveProperty("disabled", true);
    expect(screen.getByText(/根目錄含 index\.html/u).textContent).toBe(
      "上傳單一 HTML，或根目錄含 index.html 與相關資源的 ZIP。",
    );
  });

  it("emits the selected ZIP as an update intent and clears it after success", async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    const { container } = render(<UploadForm mode="update" isBusy={false} onSubmit={onSubmit} />);
    const artifact = new File(["zip bytes"], "website.zip", { type: "application/zip" });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput!, { target: { files: [artifact] } });
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(artifact));
    await waitFor(() => expect(screen.getByText("尚未選擇檔案").textContent).toBe("尚未選擇檔案"));
  });

  it("disables the action and reports progress while publishing", () => {
    render(<UploadForm mode="update" isBusy onSubmit={vi.fn()} />);
    const button = screen.getByRole("button", { name: "發布中…" });
    expect(button).toHaveProperty("disabled", true);
    expect(button.textContent).toBe("發布中…");
  });

  it("does not emit an update intent while another mutation disables the form", () => {
    const onSubmit = vi.fn();
    const rendered = render(
      <UploadForm
        mode="update"
        isBusy={false}
        onSubmit={onSubmit}
      />,
    );
    const artifact = new File(["<h1>New</h1>"], "index.html", {
      type: "text/html",
    });
    const fileInput = rendered.container.querySelector<HTMLInputElement>(
      'input[type="file"]',
    );

    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput!, { target: { files: [artifact] } });
    expect(screen.getByRole("button", { name: "發布新版本" })).toHaveProperty(
      "disabled",
      false,
    );

    rendered.rerender(
      <UploadForm
        mode="update"
        isBusy={false}
        isDisabled
        onSubmit={onSubmit}
      />,
    );
    expect(fileInput).toHaveProperty("disabled", true);
    fireEvent.submit(rendered.container.querySelector("form")!);

    expect(onSubmit).not.toHaveBeenCalled();
  });
});
