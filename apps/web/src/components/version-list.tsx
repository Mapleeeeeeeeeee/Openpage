import { useState } from "react";
import type { DeploymentResponse } from "@static-html-publishing/contracts";

import { formatDateTime } from "../utils/date-time.js";
import { ConfirmationDialog } from "./confirmation-dialog.js";
import { formatBytes } from "./upload-form.js";

type VersionListProps = {
  deployments: DeploymentResponse[];
  isDisabled?: boolean;
  rollingBackDeploymentId: string | null;
  onRollback(deploymentId: string): Promise<boolean>;
};

export function VersionList({
  deployments,
  isDisabled = false,
  rollingBackDeploymentId,
  onRollback,
}: VersionListProps): React.JSX.Element {
  const [selectedDeployment, setSelectedDeployment] =
    useState<DeploymentResponse | null>(null);

  const confirmRollback = async (): Promise<void> => {
    if (
      selectedDeployment === null ||
      isDisabled ||
      rollingBackDeploymentId !== null
    ) {
      return;
    }
    const succeeded = await onRollback(selectedDeployment.id);
    if (succeeded) setSelectedDeployment(null);
  };

  if (deployments.length === 0) {
    return <p className="empty-state">還沒有發布版本。</p>;
  }

  return (
    <>
      <ol className="version-list">
        {deployments.map((deployment) => (
          <li className="version-row" key={deployment.id}>
            <div className="version-number">
              <span>v{deployment.versionNumber}</span>
              {deployment.isActive ? (
                <strong className="status-badge">目前版本</strong>
              ) : null}
            </div>
            <div className="version-meta">
              <strong>{deployment.label}</strong>
              <span>
                {deployment.sourceFilename} ·{" "}
                {deployment.sourceKind.toUpperCase()} · {deployment.fileCount}{" "}
                個檔案 · {formatBytes(deployment.totalBytes)}
              </span>
            </div>
            <time dateTime={deployment.createdAt}>
              {formatDateTime(deployment.createdAt)}
            </time>
            <button
              className="button button--quiet"
              disabled={
                isDisabled ||
                deployment.isActive ||
                rollingBackDeploymentId !== null
              }
              type="button"
              onClick={() => setSelectedDeployment(deployment)}
            >
              {deployment.isActive ? "使用中" : "切換至此版本"}
            </button>
          </li>
        ))}
      </ol>
      {selectedDeployment !== null ? (
        <ConfirmationDialog
          confirmLabel={`切換至 v${selectedDeployment.versionNumber}`}
          description="固定網址會立即顯示這個版本，其他版本仍會保留。"
          isBusy={
            isDisabled || rollingBackDeploymentId === selectedDeployment.id
          }
          title={`要切換至 v${selectedDeployment.versionNumber} 嗎？`}
          onCancel={() => setSelectedDeployment(null)}
          onConfirm={() => void confirmRollback()}
        />
      ) : null}
    </>
  );
}
