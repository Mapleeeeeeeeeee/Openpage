import { useState } from "react";

import { isOwnedDemoSite } from "@static-html-publishing/contracts";

import { ArtifactActions } from "../components/artifact-actions.js";
import { ConfirmationDialog } from "../components/confirmation-dialog.js";
import { UploadForm } from "../components/upload-form.js";
import type { DashboardViewModel } from "../view-models/use-dashboard.js";

type DashboardPageProps = {
  viewModel: DashboardViewModel;
  onNavigate(path: string): void;
};

export function DashboardPage({ viewModel, onNavigate }: DashboardPageProps): React.JSX.Element {
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [siteToDelete, setSiteToDelete] = useState<{ id: string; name: string } | null>(null);
  const demoSite = viewModel.sites.find(isOwnedDemoSite);
  const sites = viewModel.sites.filter((site) => !isOwnedDemoSite(site));

  const confirmDelete = async (): Promise<void> => {
    if (siteToDelete === null) return;
    const succeeded = await viewModel.deleteSite(siteToDelete.id);
    if (succeeded) setSiteToDelete(null);
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" onClick={(event) => { event.preventDefault(); onNavigate("/"); }}>
          <span className="brand-mark" aria-hidden="true">H</span>
          <span><strong>HTML Publisher</strong><small>內網靜態內容發布</small></span>
        </a>
        <button className="button button--primary" type="button" onClick={() => setIsCreateOpen(true)}>
          <span aria-hidden="true">＋</span> 建立內容
        </button>
      </header>

      <main className="page">
        <section className="page-heading">
          <div><p className="eyebrow">內容管理</p><h1>已發布內容</h1><p>用固定網址分享 HTML，更新後不用重新傳送檔案。</p></div>
          <span className="count-badge">{sites.length} 個項目</span>
        </section>

        {viewModel.error !== null ? (
          <div className="notice notice--error" role="alert">
            <div><strong>操作未完成</strong><p>{viewModel.error.message}</p></div>
            <button className="button button--quiet" type="button" onClick={() => void viewModel.refresh()}>重試</button>
          </div>
        ) : null}

        {viewModel.createdSite !== null ? (
          <section className="success-panel" aria-label="建立成功">
            <div><strong>內容已發布</strong><p>{viewModel.createdSite.name} 的固定網址已可分享。</p></div>
            <ArtifactActions artifactUrl={viewModel.createdSite.artifactUrl} />
          </section>
        ) : null}

        {isCreateOpen ? (
          <section className="panel create-panel">
            <div className="section-heading"><div><p className="eyebrow">新增項目</p><h2>建立並發布內容</h2></div><button aria-label="關閉建立表單" className="icon-button" disabled={viewModel.isCreating} type="button" onClick={() => setIsCreateOpen(false)}>×</button></div>
            <UploadForm mode="create" isBusy={viewModel.isCreating} onSubmit={async (input) => {
              const created = await viewModel.createSite(input);
              if (created !== null) {
                setIsCreateOpen(false);
                onNavigate(`/sites/${encodeURIComponent(created.id)}`);
              }
            }} />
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
          <div className="loading-state" role="status"><span className="spinner" aria-hidden="true" />正在載入內容…</div>
        ) : sites.length === 0 ? (
          <section className="empty-state empty-state--large">
            <div className="empty-state__icon" aria-hidden="true">&lt;/&gt;</div>
            <h2>還沒有發布內容</h2><p>上傳 HTML 或 ZIP，建立第一個可持續更新的分享網址。</p>
            <button className="button button--primary" type="button" onClick={() => setIsCreateOpen(true)}>建立第一個內容</button>
          </section>
        ) : (
          <ul className="site-grid">
            {sites.map((site) => (
              <li className="site-card" key={site.id}>
                <a className="site-card__main" href={`/sites/${encodeURIComponent(site.id)}`} onClick={(event) => { event.preventDefault(); onNavigate(`/sites/${encodeURIComponent(site.id)}`); }}>
                  <span className="site-card__icon" aria-hidden="true">&lt;/&gt;</span>
                  <span className="site-card__content"><strong>{site.name}</strong><code>/s/{site.slug}/</code><small>更新於 {formatDate(site.updatedAt)}</small></span>
                  <span aria-hidden="true">›</span>
                </a>
                <div className="site-card__actions">
                  <a href={site.artifactUrl} target="_blank" rel="noreferrer">開啟內容 ↗</a>
                  <button type="button" onClick={() => setSiteToDelete({ id: site.id, name: site.name })}>刪除</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </main>

      {siteToDelete !== null ? (
        <ConfirmationDialog
          confirmLabel="刪除內容"
          description={`「${siteToDelete.name}」的固定網址與所有版本都會永久移除。`}
          isBusy={viewModel.deletingSiteId === siteToDelete.id}
          tone="danger"
          title="確定要刪除嗎？"
          onCancel={() => setSiteToDelete(null)}
          onConfirm={() => void confirmDelete()}
        />
      ) : null}
    </div>
  );
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}
