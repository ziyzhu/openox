import { useEffect, useRef, type ComponentProps, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ArrowLeft } from "lucide-react";
import { t } from "../../Windows/Renderer/L10n";

export type PanelSize = "regular" | "large";
export type Confirmation = { title: string; message: string; action: string; cancel?: string; resolve: (ok: boolean) => void };

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
export const prefersStill = () => reducedMotion.matches || !!document.querySelector(".app[data-reduce='true']");

export function Button({ tone, small, busy, className, ...props }: ComponentProps<"button"> & { tone?: "primary" | "danger"; small?: boolean; busy?: string | false }) {
  return <button type="button" className={["btn", !small && "btn-lg", tone && "btn-" + tone, className].filter(Boolean).join(" ")}
    data-busy={busy || undefined} aria-busy={!!busy || undefined} {...props} />;
}

export function IconButton({ label, className, ...props }: ComponentProps<"button"> & { label: string }) {
  return <button type="button" className={["icon-btn", className].filter(Boolean).join(" ")} aria-label={label} title={label} {...props} />;
}

export function TextButton({ className, ...props }: ComponentProps<"button">) {
  return <button type="button" className={["text-button", className].filter(Boolean).join(" ")} {...props} />;
}

export function MenuItem({ icon, text, detail, right, destructive, ...props }: ComponentProps<"button"> & { icon?: ReactNode; text: string; detail?: string; right?: ReactNode; destructive?: boolean }) {
  return <button type="button" role="menuitem" className="menu-item" data-tone={destructive ? "err" : undefined} {...props}>
    {icon}{detail === undefined ? <span>{text}</span> : <span className="model-option-copy"><b>{text}</b><span className="picker-help">{detail}</span></span>}{right}
  </button>;
}

export function menuKeys(event: KeyboardEvent<HTMLElement>, dismiss: () => void) {
  if (event.key === "Escape" || event.key === "Tab") { event.stopPropagation(); event.preventDefault(); dismiss(); return; }
  const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  if (!items.length || !["Home", "End", "ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  const target = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
  items[target]?.focus();
}

export function Popover({ className, leaving, onDismiss, ...props }: ComponentProps<"div"> & { leaving?: boolean; onDismiss: () => void }) {
  return <>
    <button type="button" className="menu-dismiss" aria-label={t("Dismiss menu")} data-leaving={leaving} onClick={onDismiss} />
    <div className={"popover " + className} data-leaving={leaving} {...props} />
  </>;
}

export function Modal({ onDismiss, onBack = onDismiss, focus, ...props }: ComponentProps<"dialog"> & { onDismiss: () => void; onBack?: () => void; focus?: RefObject<HTMLElement | null> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const prior = document.activeElement as HTMLElement | null;
    const element = dialog.current!;
    if (!element.open) element.showModal();
    focus?.current?.focus();
    return () => { element.close(); if (prior?.isConnected) prior.focus({ preventScroll: true }); };
  }, []);
  return <dialog ref={dialog} onKeyDown={event => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); onBack(); } }}
    onCancel={event => { event.preventDefault(); onBack(); }} onClick={event => { if (event.target === event.currentTarget) onDismiss(); }} {...props} />;
}

export function Sheet({ title, children, onClose, onBack, size, footer, leaving }: {
  title: string; children: ReactNode; onClose: () => void; onBack?: () => void; size: PanelSize; footer?: ReactNode; leaving?: boolean;
}) {
  return <Modal className="right" data-mode="overlay" data-panel="true" data-size={size} data-leaving={leaving || undefined} aria-label={title} onDismiss={onClose} onBack={onBack}>
    <div className="panel-head">
      <Button aria-label={onBack ? t("Back") : t("Close")} onClick={onBack ?? onClose}>{onBack ? <><ArrowLeft size={16} />{t("Back")}</> : t("Close")}</Button>
      <b className="ellipsis">{title}</b>
    </div>
    <div className="panel-body">{children}</div>
    {footer}
  </Modal>;
}

export function ConfirmDialog({ value, onDone }: { value: Confirmation; onDone: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const finish = (ok: boolean) => { value.resolve(ok); onDone(); };
  return <Modal className="confirm-dialog" aria-label={value.title} data-testid="confirm.dialog" onDismiss={() => finish(false)} focus={cancel}>
    <div className="confirm-body">
      <h2>{value.title}</h2>
      <p>{value.message}</p>
      <div className="confirm-actions">
        <Button small ref={cancel} data-testid="confirm.cancel" onClick={() => finish(false)}>{value.cancel ?? t("Cancel")}</Button>
        <Button small tone="danger" data-testid="confirm.accept" onClick={() => finish(true)}>{value.action}</Button>
      </div>
    </div>
  </Modal>;
}
