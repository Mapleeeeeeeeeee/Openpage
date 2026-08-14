import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfirmationDialog } from "./confirmation-dialog.js";

afterEach(cleanup);

describe("ConfirmationDialog", () => {
  it("focuses the safe action, traps Tab in both directions, and restores the opener", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { unmount } = render(
      <ConfirmationDialog
        title="確定切換？"
        description="內容將切換。"
        confirmLabel="確認"
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog");
    const cancel = within(dialog).getByRole("button", { name: "取消" });
    const confirm = within(dialog).getByRole("button", { name: "確認" });

    expect(document.activeElement).toBe(cancel);
    cancel.focus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirm);
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(cancel);

    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("closes with Escape and restores focus to the opening control", () => {
    const onCancel = vi.fn();
    function Harness(): React.JSX.Element {
      const [isOpen, setIsOpen] = useState(false);
      return <><button type="button" onClick={() => setIsOpen(true)}>開啟</button>{isOpen ? <ConfirmationDialog title="確認" description="說明" confirmLabel="繼續" onCancel={() => { onCancel(); setIsOpen(false); }} onConfirm={vi.fn()} /> : null}</>;
    }
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "開啟" });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(opener);
  });

  it("cannot be dismissed or confirmed while busy", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(<ConfirmationDialog title="確認" description="說明" confirmLabel="繼續" isBusy onCancel={onCancel} onConfirm={onConfirm} />);
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "處理中…" }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBe(dialog);
  });
});
