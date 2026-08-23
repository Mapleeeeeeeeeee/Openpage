import { useId, useState } from "react";
import {
  MAX_SITE_RETENTION_DAYS,
  MIN_SITE_RETENTION_DAYS,
  RETENTION_GRACE_DAYS,
  SUGGESTED_SITE_RETENTION_DAYS,
  type RetentionPolicy,
} from "@static-html-publishing/contracts";

type RetentionSettingsProps = {
  retention: RetentionPolicy;
  isBusy: boolean;
  isDisabled?: boolean;
  onSubmit(policy: RetentionPolicy): Promise<boolean>;
};

export function RetentionSettings({
  retention,
  isBusy,
  isDisabled = false,
  onSubmit,
}: RetentionSettingsProps): React.JSX.Element {
  const finiteId = useId();
  const foreverId = useId();
  const daysId = useId();
  const errorId = useId();
  const [mode, setMode] = useState<RetentionPolicy["mode"]>(retention.mode);
  const [days, setDays] = useState(
    retention.mode === "finite"
      ? String(retention.days)
      : String(SUGGESTED_SITE_RETENTION_DAYS),
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleSubmit = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (isBusy || isDisabled) return;

    if (mode === "forever") {
      setValidationError(null);
      await onSubmit({ mode: "forever" });
      return;
    }

    const parsedDays = Number(days);
    if (
      !Number.isInteger(parsedDays) ||
      parsedDays < MIN_SITE_RETENTION_DAYS ||
      parsedDays > MAX_SITE_RETENTION_DAYS
    ) {
      setValidationError(
        `請輸入 ${MIN_SITE_RETENTION_DAYS} 到 ${MAX_SITE_RETENTION_DAYS} 的整數天數。`,
      );
      return;
    }

    setValidationError(null);
    await onSubmit({ mode: "finite", days: parsedDays });
  };

  return (
    <form
      className="retention-settings"
      aria-busy={isBusy}
      onSubmit={(event) => void handleSubmit(event)}
    >
      <fieldset disabled={isBusy || isDisabled}>
        <legend>自動清除設定</legend>
        <label className="retention-option" htmlFor={finiteId}>
          <input
            id={finiteId}
            checked={mode === "finite"}
            name="retention-mode"
            type="radio"
            value="finite"
            onChange={() => setMode("finite")}
          />
          <span>
            <strong>無活動後自動清除</strong>
            <small>過期後仍有 {RETENTION_GRACE_DAYS} 天可以恢復。</small>
          </span>
        </label>
        <div className="retention-days">
          <label htmlFor={daysId}>保留天數</label>
          <input
            id={daysId}
            aria-describedby={validationError === null ? undefined : errorId}
            aria-invalid={validationError !== null}
            disabled={isBusy || isDisabled || mode !== "finite"}
            inputMode="numeric"
            max={MAX_SITE_RETENTION_DAYS}
            min={MIN_SITE_RETENTION_DAYS}
            name="retention-days"
            required={mode === "finite"}
            step="1"
            type="number"
            value={days}
            onChange={(event) => {
              setDays(event.currentTarget.value);
              setValidationError(null);
            }}
          />
          <span>天</span>
        </div>
        <label className="retention-option" htmlFor={foreverId}>
          <input
            id={foreverId}
            checked={mode === "forever"}
            name="retention-mode"
            type="radio"
            value="forever"
            onChange={() => {
              setMode("forever");
              setValidationError(null);
            }}
          />
          <span>
            <strong>永不過期</strong>
            <small>內容只會在手動刪除時移除。</small>
          </span>
        </label>
      </fieldset>
      {validationError !== null ? (
        <p className="field-error" id={errorId} role="alert">
          {validationError}
        </p>
      ) : null}
      <div className="form-actions">
        <button
          className="button button--secondary"
          disabled={isBusy || isDisabled}
          type="submit"
        >
          {isBusy ? "儲存中…" : "儲存設定"}
        </button>
      </div>
    </form>
  );
}
