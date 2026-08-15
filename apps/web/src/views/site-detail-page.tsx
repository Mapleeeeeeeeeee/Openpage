import { useState } from "react";

import type {
  ActiveLifecycle,
  ExpiredLifecycle,
  SiteDetailResponse,
} from "@static-html-publishing/contracts";

import { ArtifactActions } from "../components/artifact-actions.js";
import { ConfirmationDialog } from "../components/confirmation-dialog.js";
import { RetentionSettings } from "../components/retention-settings.js";
import { UploadForm } from "../components/upload-form.js";
import { VersionList } from "../components/version-list.js";
import {
  formatDateTime,
  formatRemainingDuration,
} from "../utils/date-time.js";
import {
  useSiteDetail,
  type SiteDetailViewModel,
} from "../view-models/use-site-detail.js";
import { useCurrentTime } from "./use-current-time.js";

type SiteDetailPageProps = {
  siteId: string;
  deletingSiteId: string | null;
  onDelete(siteId: string): Promise<boolean>;
  onNavigate(path: string): void;
  now?: Date;
};

type SiteDetailContentProps = {
  site: SiteDetailResponse;
  viewModel: SiteDetailViewModel;
  now: Date;
  isDeleting: boolean;
  onRequestDelete(): void;
};

type ActiveSiteSectionsProps = {
  site: SiteDetailResponse;
  lifecycle: ActiveLifecycle;
  viewModel: SiteDetailViewModel;
  isInteractionDisabled: boolean;
};

type ExpiredSiteSectionProps = {
  lifecycle: ExpiredLifecycle;
  viewModel: SiteDetailViewModel;
  now: Date;
  isInteractionDisabled: boolean;
};

export function SiteDetailPage({
  siteId,
  deletingSiteId,
  onDelete,
  onNavigate,
  now,
}: SiteDetailPageProps): React.JSX.Element {
  const viewModel = useSiteDetail(siteId);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const isDeleting = deletingSiteId === siteId;
  const isInteractionDisabled =
    viewModel.pendingMutation !== null || isDeleting;
  const expiredLifecycle =
    viewModel.site?.lifecycle.status === "expired"
      ? viewModel.site.lifecycle
      : null;
  const nextPurgeDeadline =
    expiredLifecycle !== null &&
    Date.parse(expiredLifecycle.purgeAfter) > (now?.getTime() ?? Date.now())
      ? expiredLifecycle.purgeAfter
      : undefined;
  const currentTime = useCurrentTime({
    enabled: now === undefined && nextPurgeDeadline !== undefined,
    fixedTime: now,
    nextDeadline: nextPurgeDeadline,
  });

  const confirmDelete = async (): Promise<void> => {
    if (isInteractionDisabled) return;
    if (await onDelete(siteId)) onNavigate("/");
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <a
          className="brand"
          href="/"
          onClick={(event) => {
            event.preventDefault();
            onNavigate("/");
          }}
        >
          <span className="brand-mark" aria-hidden="true">H</span>
          <span>
            <strong>HTML Publisher</strong>
            <small>內網靜態內容發布</small>
          </span>
        </a>
      </header>
      <main className="page page--detail">
        <button
          className="back-link"
          type="button"
          onClick={() => onNavigate("/")}
        >
          <span aria-hidden="true">←</span> 返回內容列表
        </button>

        {viewModel.error !== null ? (
          <div className="notice notice--error" role="alert">
            <div>
              <strong>無法完成操作</strong>
              <p>{viewModel.error.message}</p>
            </div>
            <button
              className="button button--quiet"
              type="button"
              onClick={() => void viewModel.refresh()}
            >
              重試
            </button>
          </div>
        ) : null}

        {viewModel.isLoading && viewModel.site === null ? (
          <div className="loading-state" role="status">
            <span className="spinner" aria-hidden="true" />
            正在載入內容…
          </div>
        ) : viewModel.site === null ? (
          <section className="empty-state empty-state--large">
            <h1>找不到內容</h1>
            <p>這個項目可能已被刪除，或網址不正確。</p>
            <button
              className="button button--primary"
              type="button"
              onClick={() => onNavigate("/")}
            >
              返回 Dashboard
            </button>
          </section>
        ) : (
          <SiteDetailContent
            isDeleting={isDeleting}
            now={currentTime}
            site={viewModel.site}
            viewModel={viewModel}
            onRequestDelete={() => setIsDeleteOpen(true)}
          />
        )}
      </main>
      {isDeleteOpen && viewModel.site !== null ? (
        <ConfirmationDialog
          confirmLabel="刪除內容"
          description={`「${viewModel.site.name}」的固定網址與所有版本都會永久移除。刪除後將返回 Dashboard。`}
          isBusy={isInteractionDisabled}
          tone="danger"
          title="確定要刪除嗎？"
          onCancel={() => setIsDeleteOpen(false)}
          onConfirm={() => void confirmDelete()}
        />
      ) : null}
    </div>
  );
}

function SiteDetailContent({
  site,
  viewModel,
  now,
  isDeleting,
  onRequestDelete,
}: SiteDetailContentProps): React.JSX.Element {
  const isExpired = site.lifecycle.status === "expired";
  const isInteractionDisabled =
    viewModel.pendingMutation !== null || isDeleting;

  return (
    <>
      <section className="detail-hero">
        <div className="detail-title">
          <span className="site-card__icon" aria-hidden="true">&lt;/&gt;</span>
          <div>
            <p className="eyebrow">發布內容</p>
            <h1>{site.name}</h1>
            <code>/s/{site.slug}/</code>
          </div>
        </div>
        <div className="detail-hero__actions">
          <span
            className={`status-badge${isExpired ? " status-badge--expired" : ""}`}
          >
            {isExpired ? "已過期" : "使用中"}
          </span>
          {!site.isSystem ? (
            <button
              className="button button--danger-quiet"
              disabled={isInteractionDisabled}
              type="button"
              onClick={onRequestDelete}
            >
              {isDeleting ? "刪除中…" : "刪除內容"}
            </button>
          ) : null}
        </div>
      </section>

      {site.lifecycle.status === "expired" ? (
        <ExpiredSiteSection
          isInteractionDisabled={isInteractionDisabled}
          lifecycle={site.lifecycle}
          now={now}
          viewModel={viewModel}
        />
      ) : (
        <ActiveSiteSections
          isInteractionDisabled={isInteractionDisabled}
          lifecycle={site.lifecycle}
          site={site}
          viewModel={viewModel}
        />
      )}
    </>
  );
}

function ExpiredSiteSection({
  lifecycle,
  viewModel,
  now,
  isInteractionDisabled,
}: ExpiredSiteSectionProps): React.JSX.Element {
  const canRestore = now.getTime() < Date.parse(lifecycle.purgeAfter);

  return (
    <section
      className="panel recovery-panel"
      aria-labelledby="recovery-title"
    >
      <div>
        <p className="eyebrow">恢復期限</p>
        <h2 id="recovery-title">這個內容已因沒有活動而過期</h2>
        <p>固定網址目前無法開啟，所有版本仍會保留到永久刪除時間。</p>
      </div>
      <dl className="retention-facts">
        <div>
          <dt>最後活動</dt>
          <dd>{formatDateTime(lifecycle.lastActivityAt)}</dd>
        </div>
        <div>
          <dt>過期時間</dt>
          <dd>{formatDateTime(lifecycle.expiredAt)}</dd>
        </div>
        <div>
          <dt>永久刪除</dt>
          <dd>{formatDateTime(lifecycle.purgeAfter)}</dd>
        </div>
      </dl>
      {canRestore ? (
        <div className="recovery-panel__actions">
          <p role="status">
            尚可恢復 {formatRemainingDuration(lifecycle.purgeAfter, now)}
          </p>
          <button
            className="button button--primary"
            disabled={isInteractionDisabled}
            type="button"
            onClick={() => void viewModel.restore()}
          >
            {viewModel.pendingMutation?.kind === "restore"
              ? "恢復中…"
              : "恢復內容"}
          </button>
        </div>
      ) : (
        <p className="recovery-panel__elapsed" role="status">
          恢復期限已結束，正在等待系統永久刪除。
        </p>
      )}
    </section>
  );
}

function ActiveSiteSections({
  site,
  lifecycle,
  viewModel,
  isInteractionDisabled,
}: ActiveSiteSectionsProps): React.JSX.Element {
  return (
    <>
      {!site.isSystem ? (
        <section
          className="panel retention-panel"
          aria-labelledby="retention-title"
        >
          <div>
            <p className="eyebrow">保存期限</p>
            <h2 id="retention-title">Retention</h2>
            <dl className="retention-facts">
              <div>
                <dt>最後活動</dt>
                <dd>{formatDateTime(lifecycle.lastActivityAt)}</dd>
              </div>
              <div>
                <dt>預計到期</dt>
                <dd>
                  {lifecycle.expiresAt === null
                    ? "永不過期"
                    : formatDateTime(lifecycle.expiresAt)}
                </dd>
              </div>
            </dl>
          </div>
          <RetentionSettings
            key={retentionKey(site)}
            isBusy={viewModel.pendingMutation?.kind === "retention"}
            isDisabled={isInteractionDisabled}
            retention={site.retention}
            onSubmit={viewModel.updateRetention}
          />
        </section>
      ) : null}
      <section className="panel share-panel">
        <div>
          <h2>分享網址</h2>
          <p>這個網址不會因更新或版本切換而改變。</p>
        </div>
        <ArtifactActions artifactUrl={site.artifactUrl} />
      </section>
      <div className="detail-columns">
        <section className="panel">
          <div className="section-heading">
            <div>
              <p className="eyebrow">更新內容</p>
              <h2>發布新版本</h2>
            </div>
          </div>
          <UploadForm
            mode="update"
            isBusy={viewModel.pendingMutation?.kind === "publish"}
            isDisabled={isInteractionDisabled}
            onSubmit={viewModel.publish}
          />
        </section>
        <aside className="info-card">
          <strong>發布前請確認</strong>
          <ul>
            <li>單一檔案使用 .html</li>
            <li>多檔網站使用 .zip</li>
            <li>ZIP 根目錄必須有 index.html</li>
            <li>發布成功後固定網址立即更新</li>
          </ul>
        </aside>
      </div>
      <section className="panel versions-panel">
        <div className="section-heading">
          <div>
            <p className="eyebrow">共 {site.deployments.length} 個版本</p>
            <h2>版本紀錄</h2>
          </div>
        </div>
        <VersionList
          deployments={site.deployments}
          isDisabled={isInteractionDisabled}
          rollingBackDeploymentId={
            viewModel.pendingMutation?.kind === "rollback"
              ? viewModel.pendingMutation.deploymentId
              : null
          }
          onRollback={viewModel.rollback}
        />
      </section>
    </>
  );
}

function retentionKey(site: SiteDetailResponse): string {
  return site.retention.mode === "finite"
    ? `finite-${site.retention.days}`
    : "forever";
}
