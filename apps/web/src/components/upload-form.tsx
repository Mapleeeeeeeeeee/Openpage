import { useId, useState } from "react";

type CreateUploadFormProps = {
  mode: "create";
  isBusy: boolean;
  isDisabled?: boolean;
  onSubmit(input: { name: string; slug: string; artifact: File }): Promise<unknown>;
};

type UpdateUploadFormProps = {
  mode: "update";
  isBusy: boolean;
  isDisabled?: boolean;
  onSubmit(artifact: File): Promise<unknown>;
};

type UploadFormProps = CreateUploadFormProps | UpdateUploadFormProps;

function slugify(value: string): string {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63)
    .replace(/-+$/gu, "");
}

export function UploadForm(props: UploadFormProps): React.JSX.Element {
  const fileInputId = useId();
  const nameInputId = useId();
  const slugInputId = useId();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [isSlugEdited, setIsSlugEdited] = useState(false);
  const [artifact, setArtifact] = useState<File | null>(null);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (props.isBusy || props.isDisabled || artifact === null) return;

    if (props.mode === "create") {
      await props.onSubmit({ name: name.trim(), slug, artifact });
    } else {
      const succeeded = await props.onSubmit(artifact);
      if (succeeded) setArtifact(null);
    }
  };

  return (
    <form className="upload-form" onSubmit={(event) => void handleSubmit(event)}>
      {props.mode === "create" ? (
        <div className="form-grid">
          <div className="field">
            <label htmlFor={nameInputId}>名稱</label>
            <input
              id={nameInputId}
              autoComplete="off"
              disabled={props.isDisabled}
              maxLength={120}
              name="name"
              placeholder="例如：設計系統指南"
              required
              value={name}
              onChange={(event) => {
                const nextName = event.currentTarget.value;
                setName(nextName);
                if (!isSlugEdited) setSlug(slugify(nextName));
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={slugInputId}>網址識別字</label>
            <div className="slug-input">
              <span aria-hidden="true">/s/</span>
              <input
                id={slugInputId}
                aria-describedby="slug-help"
                autoComplete="off"
                disabled={props.isDisabled}
                maxLength={63}
                name="slug"
                pattern="[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?"
                placeholder="design-system"
                required
                value={slug}
                onChange={(event) => {
                  setIsSlugEdited(true);
                  setSlug(event.currentTarget.value.toLowerCase());
                }}
              />
            </div>
            <small id="slug-help">只接受小寫英文字母、數字與連字號，建立後不可修改。</small>
          </div>
        </div>
      ) : null}

      <div className="file-picker">
        <div>
          <label className="file-picker__label" htmlFor={fileInputId}>
            {props.mode === "create" ? "發布檔案" : "選擇新版本"}
          </label>
          <p>上傳單一 HTML，或根目錄含 index.html 與相關資源的 ZIP。</p>
        </div>
        <label className="button button--secondary file-picker__button" htmlFor={fileInputId}>
          選擇檔案
        </label>
        <input
          id={fileInputId}
          accept=".html,.zip,text/html,application/zip"
          className="sr-only"
          disabled={props.isDisabled}
          name="artifact"
          required
          type="file"
          onChange={(event) => setArtifact(event.currentTarget.files?.[0] ?? null)}
        />
        <div className="file-picker__selection" aria-live="polite">
          {artifact === null ? (
            <span>尚未選擇檔案</span>
          ) : (
            <>
              <strong>{artifact.name}</strong>
              <span>{formatBytes(artifact.size)}</span>
            </>
          )}
        </div>
      </div>

      <div className="form-actions">
        <button
          className="button button--primary"
          disabled={props.isBusy || props.isDisabled || artifact === null}
          type="submit"
        >
          {props.isBusy ? "發布中…" : props.mode === "create" ? "建立並發布" : "發布新版本"}
        </button>
      </div>
    </form>
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024;
    unit = units[index];
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${unit}`;
}
