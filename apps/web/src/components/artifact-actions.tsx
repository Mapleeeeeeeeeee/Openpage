import { useState } from "react";

type ArtifactActionsProps = {
  artifactUrl: string;
};

export function ArtifactActions({ artifactUrl }: ArtifactActionsProps): React.JSX.Element {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");

  const copyUrl = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(artifactUrl);
      setCopyStatus("copied");
    } catch (error: unknown) {
      console.error("Failed to copy artifact URL", error);
      setCopyStatus("failed");
    }
  };

  return (
    <div className="artifact-actions">
      <div className="url-field">
        <span className="url-field__label">固定網址</span>
        <code>{artifactUrl}</code>
      </div>
      <div className="button-row">
        <button className="button button--secondary" type="button" onClick={() => void copyUrl()}>
          {copyStatus === "copied" ? "已複製" : "複製網址"}
        </button>
        <a className="button button--primary" href={artifactUrl} target="_blank" rel="noreferrer">
          開啟內容 <span aria-hidden="true">↗</span>
        </a>
      </div>
      <span className="sr-only" aria-live="polite">
        {copyStatus === "copied" ? "固定網址已複製" : copyStatus === "failed" ? "無法複製固定網址，請手動複製" : ""}
      </span>
    </div>
  );
}
