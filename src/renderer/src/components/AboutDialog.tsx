import { useEffect, useRef } from "react";
import { type BuildInfo, versionLine } from "../../../shared/buildInfo";

/** The browser version's About box (the desktop app has the native one). */
export function AboutDialog({ build, onClose }: { build: BuildInfo; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="modal confirm-dialog"
      aria-labelledby="about-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <h2 className="confirm-message" id="about-title">
        About Delta
      </h2>
      <p className="confirm-detail">Version {versionLine(build)}</p>
      <div className="fb-footer">
        <div className="spacer" />
        <button type="button" className="primary" onClick={onClose}>
          OK
        </button>
      </div>
    </dialog>
  );
}
