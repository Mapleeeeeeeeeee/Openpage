import { useState } from "react";

import {
  isOwnedDemoSite,
  type SiteSummaryResponse,
} from "@static-html-publishing/contracts";

import { ArtifactActions } from "../components/artifact-actions.js";
import { ConfirmationDialog } from "../components/confirmation-dialog.js";
import { UploadForm } from "../components/upload-form.js";
import type { DashboardViewModel } from "../view-models/use-dashboard.js";
import { useCurrentTime } from "./use-current-time.js";

type DashboardPageProps = {
  viewModel: DashboardViewModel;
  onNavigate(path: string): void;
  now?: Date;
};

type SiteCardProps = {
  site: SiteSummaryResponse;
  now: Date;
  deletingSiteId: string | null;
  restoringSiteId: string | null;
  hasPendingMutation: boolean;
  onNavigate(path: string): void;
  onRequestDelete(site: SiteSummaryResponse): void;
  onRestore(siteId: string): Promise<boolean>;
};

const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;
const HOURS_PER_DAY = 24;

export function DashboardPage({
  viewModel,
  onNavigate,
  now,
}: DashboardPageProps): React.JSX.Element {
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [siteToDelete, setSiteToDelete] = useState<{ id: string; name: string } | null>(null);
  const demoSite = viewModel.sites.find(isOwnedDemoSite);
  const sites = viewModel.sites.filter((site) => !isOwnedDemoSite(site));
  const hasPendingMutation =
    viewModel.restoringSiteId !== null || viewModel.deletingSiteId !== null;
  const currentTime = useCurrentTime(now);

  const confirmDelete = async (): Promise<void> => {
    if (siteToDelete === null || hasPendingMutation) return;
    const succeeded = await viewModel.deleteSite(siteToDelete.id);
    if (succeeded) setSiteToDelete(null);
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
        <button
          className="button button--primary"
          type="button"
          onClick={() => setIsCreateOpen(true)}
        >
          <span aria-hidden="true">＋</span> 建立內容
        </button>
      </header>

      <main className="page">
        <section className="page-heading">
          <div>
            <p className="eyebrow">內容管理</p>
            <h1>已發布內容</h1>
            <p>用固定網址分享 HTML，更新後不用重新傳送檔案。</p>
          </div>
          <span className="count-badge">{sites.length} 個項目</span>
        </section>

        {viewModel.error !== null ? (
          <div className="notice notice--error" role="alert">
            <div>
              <strong>操作未完成</strong>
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

        {viewModel.createdSite !== null ? (
          <section className="success-panel" aria-label="建立成功">
            <div>
              <strong>內容已發布</strong>
              <p>{viewModel.createdSite.name} 的固定網址已可分享。</p>
            </div>
            <ArtifactActions artifactUrl={viewModel.createdSite.artifactUrl} />
          </section>
        ) : null}

        {isCreateOpen ? (
          <section className="panel create-panel">
            <div className="section-heading">
              <div>
                <p className="eyebrow">新增項目</p>
                <h2>建立並發布內容</h2>
              </div>
              <button
                aria-label="關閉建立表單"
                className="icon-button"
                disabled={viewModel.isCreating}
                type="button"
                onClick={() => setIsCreateOpen(false)}
              >
                ×
              </button>
            </div>
            <UploadForm
              mode="create"
              isBusy={viewModel.isCreating}
              onSubmit={async (input) => {
                const created = await viewModel.createSite(input);
                if (created !== null) {
                  setIsCreateOpen(false);
                  onNavigate(`/sites/${encodeURIComponent(created.id)}`);
                }
              }}
            />
          </section>
        ) : null}

        {demoSite !== undefined ? (
          <section className="demo-entry" aria-labelledby="demo-entry-title">
            <a href={demoSite.artifactUrl} target="_blank" rel="noreferrer">
              <span className="demo-entry__icon" aria-hidden="true">&lt;/&gt;</span>
              <span className="demo-entry__content">
                <strong id="demo-entry-title">功能 Demo</strong>
                <small>一次查看純 HTML、圖片與外部資源、多頁面與 JSON fetch</small>
              </span>
              <span className="demo-entry__action">開啟 Demo <span aria-hidden="true">↗</span></span>
            </a>
          </section>
        ) : null}

        {viewModel.isLoading ? (
          <div className="loading-state" role="status">
            <span className="spinner" aria-hidden="true" />
            正在載入內容…
          </div>
        ) : sites.length === 0 ? (
          <section className="empty-state empty-state--large">
            <div className="empty-state__icon" aria-hidden="true">&lt;/&gt;</div>
            <h2>還沒有發布內容</h2>
            <p>上傳 HTML 或 ZIP，建立第一個可持續更新的分享網址。</p>
            <button
              className="button button--primary"
              type="button"
              onClick={() => setIsCreateOpen(true)}
            >
              建立第一個內容
            </button>
          </section>
        ) : (
          <ul className="site-grid">
            {sites.map((site) => (
              <SiteCard
                deletingSiteId={viewModel.deletingSiteId}
                hasPendingMutation={hasPendingMutation}
                key={site.id}
                now={currentTime}
                restoringSiteId={viewModel.restoringSiteId}
                site={site}
                onNavigate={onNavigate}
                onRequestDelete={(selectedSite) =>
                  setSiteToDelete({
                    id: selectedSite.id,
                    name: selectedSite.name,
                  })
                }
                onRestore={viewModel.restore}
              />
            ))}
          </ul>
        )}
      </main>

      {siteToDelete !== null ? (
        <ConfirmationDialog
          confirmLabel="刪除內容"
          description={`「${siteToDelete.name}」的固定網址與所有版本都會永久移除。`}
          isBusy={hasPendingMutation}
          tone="danger"
          title="確定要刪除嗎？"
          onCancel={() => setSiteToDelete(null)}
          onConfirm={() => void confirmDelete()}
        />
      ) : null}
    </div>
  );
}

function SiteCard({
  site,
  now,
  deletingSiteId,
  restoringSiteId,
  hasPendingMutation,
  onNavigate,
  onRequestDelete,
  onRestore,
}: SiteCardProps): React.JSX.Element {
  const detailPath = `/sites/${encodeURIComponent(site.id)}`;
  const isExpired = site.lifecycle.status === "expired";
  const canRestore =
    site.lifecycle.status === "expired" &&
    now.getTime() < Date.parse(site.lifecycle.purgeAfter);
  const isDeleting = deletingSiteId === site.id;
  const isRestoring = restoringSiteId === site.id;

  return (
    <li className={`site-card${isExpired ? " site-card--expired" : ""}`}>
      <a
        className="site-card__main"
        href={detailPath}
        onClick={(event) => {
          event.preventDefault();
          onNavigate(detailPath);
        }}
      >
        <span className="site-card__icon" aria-hidden="true">&lt;/&gt;</span>
        <span className="site-card__content">
          <span className="site-card__title">
            <strong>{site.name}</strong>
            <span
              className={`status-badge${isExpired ? " status-badge--expired" : ""}`}
            >
              {isExpired ? "已過期" : "使用中"}
            </span>
          </span>
          <code>/s/{site.slug}/</code>
          {site.lifecycle.status === "active" ? (
            <span className="retention-summary">
              <small>
                {site.retention.mode === "forever"
                  ? "永不過期"
                  : `保留 ${site.retention.days} 天`}
              </small>
              <small>最後活動 {formatDate(site.lifecycle.lastActivityAt)}</small>
              {site.lifecycle.expiresAt !== null ? (
                <small>預計到期 {formatDate(site.lifecycle.expiresAt)}</small>
              ) : null}
            </span>
          ) : (
            <span className="retention-summary retention-summary--expired">
              <small>永久刪除於 {formatDate(site.lifecycle.purgeAfter)}</small>
              <small>
                {canRestore
                  ? `尚可恢復 ${formatRemaining(site.lifecycle.purgeAfter, now)}`
                  : "等待永久刪除"}
              </small>
            </span>
          )}
          <small>更新於 {formatDate(site.updatedAt)}</small>
        </span>
        <span aria-hidden="true">›</span>
      </a>
      <div className="site-card__actions">
        {isExpired ? (
          <span className="button-row">
            {canRestore ? (
              <button
                className="site-card__restore"
                disabled={hasPendingMutation}
                type="button"
                onClick={() => void onRestore(site.id)}
              >
                {isRestoring ? "恢復中…" : "恢復內容"}
              </button>
            ) : null}
            <button
              disabled={hasPendingMutation}
              type="button"
              onClick={() => onRequestDelete(site)}
            >
              {isDeleting ? "刪除中…" : "刪除"}
            </button>
          </span>
        ) : (
          <>
            <a href={site.artifactUrl} target="_blank" rel="noreferrer">
              開啟內容 ↗
            </a>
            <button
              disabled={hasPendingMutation}
              type="button"
              onClick={() => onRequestDelete(site)}
            >
              {isDeleting ? "刪除中…" : "刪除"}
            </button>
          </>
        )}
      </div>
    </li>
  );
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function formatRemaining(deadline: string, now: Date): string {
  const remainingMilliseconds = Math.max(0, Date.parse(deadline) - now.getTime());
  const remainingHours = Math.ceil(
    remainingMilliseconds / MILLISECONDS_PER_HOUR,
  );
  const days = Math.floor(remainingHours / HOURS_PER_DAY);
  const hours = remainingHours % HOURS_PER_DAY;
  if (days === 0) return `${hours} 小時`;
  if (hours === 0) return `${days} 天`;
  return `${days} 天 ${hours} 小時`;
}
