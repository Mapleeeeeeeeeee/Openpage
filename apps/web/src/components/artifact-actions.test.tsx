import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ArtifactActions } from "./artifact-actions.js";

const ARTIFACT_URL = "http://127.0.0.1:3001/s/handbook/";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ArtifactActions", () => {
  it("copies the exact fixed URL and announces success", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    render(<ArtifactActions artifactUrl={ARTIFACT_URL} />);

    fireEvent.click(screen.getByRole("button", { name: "複製網址" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(ARTIFACT_URL));
    expect(screen.getByText("固定網址已複製").getAttribute("aria-live")).toBe("polite");
    expect(screen.getByRole("button", { name: "已複製" }).textContent).toBe("已複製");
  });

  it("announces a copy failure so the URL can be copied manually", async () => {
    setClipboard(vi.fn().mockRejectedValue(new Error("clipboard denied")));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<ArtifactActions artifactUrl={ARTIFACT_URL} />);

    fireEvent.click(screen.getByRole("button", { name: "複製網址" }));

    await waitFor(() => expect(screen.getByText("無法複製固定網址，請手動複製").textContent).toBe("無法複製固定網址，請手動複製"));
    expect(screen.getByText(ARTIFACT_URL).textContent).toBe(ARTIFACT_URL);
  });

  it("opens the artifact in a separate tab without an opener reference", () => {
    render(<ArtifactActions artifactUrl={ARTIFACT_URL} />);
    const link = screen.getByRole("link", { name: /開啟內容/u });
    expect(link.getAttribute("href")).toBe(ARTIFACT_URL);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
  });
});

function setClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
}
