import { useState } from "react";

import { ArtifactActions } from "../components/artifact-actions.js";
import { ConfirmationDialog } from "../components/confirmation-dialog.js";
import { UploadForm } from "../components/upload-form.js";
import { VersionList } from "../components/version-list.js";
import { useSiteDetail } from "../view-models/use-site-detail.js";

type SiteDetailPageProps = {
  siteId: string;
  deletingSiteId: string | null;
  onDelete(siteId: string): Promise<boolean>;
  onNavigate(path: string): void;
};

export function SiteDetailPage({ siteId, deletingSiteId, onDelete, onNavigate }: SiteDetailPageProps): React.JSX.Element {
  const detail = useSiteDetail(siteId);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);

  const confirmDelete = async (): Promise<void> => {
    if (await onDelete(siteId)) onNavigate("/");
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" onClick={(event) => { event.preventDefault(); onNavigate("/"); }}><span className="brand-mark" aria-hidden="true">H</span><span><strong>HTML Publisher</strong><small>內網靜態內容發布</small></span></a>
      </header>
      <main className="page page--detail">
        <button className="back-link" type="button" onClick={() => onNavigate("/")}><span aria-hidden="true">←</span> 返回內容列表</button>

        {detail.error !== null ? (
          <div className="notice notice--error" role="alert"><div><strong>無法完成操作</strong><p>{detail.error.message}</p></div><button className="button button--quiet" type="button" onClick={() => void detail.refresh()}>重試</button></div>
        ) : null}

        {detail.isLoading && detail.site === null ? (
          <div className="loading-state" role="status"><span className="spinner" aria-hidden="true" />正在載入內容…</div>
        ) : detail.site === null ? (
          <section className="empty-state empty-state--large"><h1>找不到內容</h1><p>這個項目可能已被刪除，或網址不正確。</p><button className="button button--primary" type="button" onClick={() => onNavigate("/")}>返回 Dashboard</button></section>
        ) : (
          <>
            <section className="detail-hero">
              <div className="detail-title"><span className="site-card__icon" aria-hidden="true">&lt;/&gt;</span><div><p className="eyebrow">發布內容</p><h1>{detail.site.name}</h1><code>/s/{detail.site.slug}/</code></div></div>
              <button className="button button--danger-quiet" type="button" onClick={() => setIsDeleteOpen(true)}>刪除內容</button>
            </section>
            <section className="panel share-panel"><div><h2>分享網址</h2><p>這個網址不會因更新或版本切換而改變。</p></div><ArtifactActions artifactUrl={detail.site.artifactUrl} /></section>
            <div className="detail-columns">
              <section className="panel"><div className="section-heading"><div><p className="eyebrow">更新內容</p><h2>發布新版本</h2></div></div><UploadForm mode="update" isBusy={detail.isPublishing} onSubmit={detail.publish} /></section>
              <aside className="info-card"><strong>發布前請確認</strong><ul><li>單一檔案使用 .html</li><li>多檔網站使用 .zip</li><li>ZIP 根目錄必須有 index.html</li><li>發布成功後固定網址立即更新</li></ul></aside>
            </div>
            <section className="panel versions-panel"><div className="section-heading"><div><p className="eyebrow">共 {detail.site.deployments.length} 個版本</p><h2>版本紀錄</h2></div></div><VersionList deployments={detail.site.deployments} rollingBackDeploymentId={detail.rollingBackDeploymentId} onRollback={detail.rollback} /></section>
          </>
        )}
      </main>
      {isDeleteOpen && detail.site !== null ? (
        <ConfirmationDialog confirmLabel="刪除內容" description={`「${detail.site.name}」的固定網址與所有版本都會永久移除。刪除後將返回 Dashboard。`} isBusy={deletingSiteId === siteId} tone="danger" title="確定要刪除嗎？" onCancel={() => setIsDeleteOpen(false)} onConfirm={() => void confirmDelete()} />
      ) : null}
    </div>
  );
}
