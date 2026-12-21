import { useEffect, useRef, useState } from "react";
import { folderIgnoreNames } from "../../../shared/folderIgnores";

export function FolderIgnoresDialog({
  names,
  onCancel,
  onApply,
}: {
  names: string[];
  onCancel: () => void;
  onApply: (names: string[]) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(names.join("\n"));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    input.current?.focus();
    return () => element?.close();
  }, []);
  const cancel = () => {
    dialog.current?.close();
    onCancel();
  };
  return (
    <dialog
      ref={dialog}
      className="modal confirm-dialog folder-ignores-dialog"
      aria-labelledby="folder-ignores-title"
      onCancel={(e) => {
        e.preventDefault();
        cancel();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          let parsed: string[];
          try {
            parsed = folderIgnoreNames(draft.split(/\r?\n/).filter(Boolean));
          } catch (err) {
            setError(err instanceof Error ? err.message : "Check the folder names and try again.");
            input.current?.focus();
            return;
          }
          dialog.current?.close();
          onApply(parsed);
        }}
      >
        <h2 className="confirm-message" id="folder-ignores-title">
          Ignored folders
        </h2>
        <p className="confirm-detail" id="folder-ignores-help">
          Enter one exact, case-sensitive folder name per line. Both sides use the same list. Leave
          it blank to keep the defaults: .git and .DS_Store are always skipped.
        </p>
        <div className="folder-ignores-fields">
          <label htmlFor="folder-ignores-names">Folder names</label>
          <textarea
            id="folder-ignores-names"
            ref={input}
            rows={5}
            value={draft}
            aria-invalid={!!error}
            aria-describedby={
              error ? "folder-ignores-help folder-ignores-error" : "folder-ignores-help"
            }
            onChange={(e) => {
              setDraft(e.target.value);
              setError(null);
            }}
          />
          {error && (
            <p id="folder-ignores-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="fb-footer">
          <div className="spacer" />
          <button type="button" onClick={cancel}>
            Cancel
          </button>
          <button type="submit" className="primary">
            Apply
          </button>
        </div>
      </form>
    </dialog>
  );
}
