import { useEffect, useRef } from "react";

type ConfirmationDialogProps = {
  title: string;
  description: string;
  confirmLabel: string;
  isBusy?: boolean;
  tone?: "danger" | "primary";
  onCancel(): void;
  onConfirm(): void;
};

export function ConfirmationDialog({
  title,
  description,
  confirmLabel,
  isBusy = false,
  tone = "primary",
  onCancel,
  onConfirm,
}: ConfirmationDialogProps): React.JSX.Element {
  const dialog = useRef<HTMLElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const opener = document.activeElement;
    cancelButton.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape") {
      if (!isBusy) onCancel();
      return;
    }
    if (event.key !== "Tab") return;

    const focusableElements = getFocusableElements(dialog.current);
    if (focusableElements.length === 0) {
      event.preventDefault();
      return;
    }

    const firstElement = focusableElements[0];
    const lastElement = focusableElements.at(-1);
    if (firstElement === undefined || lastElement === undefined) return;

    if (event.shiftKey && document.activeElement === firstElement) {
      event.preventDefault();
      lastElement.focus();
    } else if (!event.shiftKey && document.activeElement === lastElement) {
      event.preventDefault();
      firstElement.focus();
    } else if (!dialog.current?.contains(document.activeElement)) {
      event.preventDefault();
      firstElement.focus();
    }
  };

  return (
    <div className="dialog-backdrop" role="presentation">
      <section
        ref={dialog}
        aria-labelledby="confirmation-title"
        aria-describedby="confirmation-description"
        aria-modal="true"
        className="dialog"
        role="dialog"
        onKeyDown={handleKeyDown}
      >
        <div className={`dialog-icon dialog-icon--${tone}`} aria-hidden="true">
          {tone === "danger" ? "!" : "↩"}
        </div>
        <h2 id="confirmation-title">{title}</h2>
        <p id="confirmation-description">{description}</p>
        <div className="dialog-actions">
          <button
            ref={cancelButton}
            className="button button--secondary"
            disabled={isBusy}
            type="button"
            onClick={onCancel}
          >
            取消
          </button>
          <button
            className={`button button--${tone}`}
            disabled={isBusy}
            type="button"
            onClick={onConfirm}
          >
            {isBusy ? "處理中…" : confirmLabel}
          </button>
        </div>
      </section>
    </div>
  );
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (container === null) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  );
}
