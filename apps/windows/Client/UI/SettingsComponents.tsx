import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { Attachment, ImportProposal } from "../../Windows/Shared/contracts";
import { Icon } from "../../Windows/Renderer/Icon";
import { Cells } from "./CellularAutomatonLoader";
import { Button } from "./Surfaces";
import { t } from "../../Windows/Renderer/L10n";

export type Failure = (error: unknown) => void;
export type Notify = (text: string) => void;
export type Panel = { type: string; value?: string; attachment?: Attachment; attach?: boolean; profile?: string; proposal?: ImportProposal["proposal"] };
export type Navigate = (panel: Panel) => void;
export type Base = { panel: Panel; push: Navigate; close: () => void; back: () => void; root: boolean; onError: Failure; notify: Notify };

export function useLoad<T>(loader: () => Promise<T>, deps: readonly unknown[], onError: Failure) {
  const [value, setValue] = useState<T>();
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    setValue(undefined);
    void loader().then(result => { if (live) setValue(result); }, error => { if (live) onError(error); });
    return () => { live = false; };
  }, [...deps, revision]);
  return [value, () => refresh(current => current + 1)] as const;
}

const unsaved = new Set<object>();
export const hasUnsavedEdits = () => unsaved.size > 0;

export function useUnsavedEdits(dirty: boolean) {
  const [owner] = useState(() => ({}));
  useEffect(() => {
    if (dirty) unsaved.add(owner);
    return () => { unsaved.delete(owner); };
  }, [dirty, owner]);
  return async (save: () => Promise<unknown>) => {
    unsaved.delete(owner);
    try { await save(); } catch (error) { if (dirty) unsaved.add(owner); throw error; }
  };
}

export function useAction(onError: Failure) {
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try { await action(); } catch (error) { onError(error); } finally { setBusy(false); }
  };
  return [busy, run] as const;
}

const Waiting = () => <div className="panel-loading" role="status" aria-label={t("Loading")}><Cells animated size={22} /></div>;
export const wait = <Waiting />;
export const chevron = <ChevronRight className="row-chevron" size={17} aria-hidden="true" />;

export function Group({ title, footer, children }: { title?: ReactNode; footer?: ReactNode; children: ReactNode }) {
  return <section className="card settings-card">
    {title && <h3>{title}</h3>}
    <div className="provider-list">{children}</div>
    {footer && <p className="picker-help">{footer}</p>}
  </section>;
}

export function Row({ icon, text, detail, right, onClick, destructive, disabled, testID }: {
  icon?: ReactNode; text: string; detail?: string; right?: ReactNode; onClick?: () => void; destructive?: boolean; disabled?: boolean; testID?: string;
}) {
  const content = <>{icon}<span><b>{text}</b>{detail && <small>{detail}</small>}</span>{right}</>;
  return onClick
    ? <button type="button" className="provider-row" data-tone={destructive ? "err" : undefined} data-testid={testID} disabled={disabled} onClick={onClick}>{content}</button>
    : <div className="provider-row" data-static="true" data-testid={testID}>{content}</div>;
}

export const row = (text: string, icon: ReactNode, onClick: () => void, detail?: string, testID?: string) =>
  <Row key={text} text={text} icon={icon} detail={detail} onClick={onClick} right={chevron} testID={testID} />;

export function SearchBox({ value, onChange, label, testID, autoFocus }: { value: string; onChange: (value: string) => void; label: string; testID?: string; autoFocus?: boolean }) {
  return <label className="field">
    <Icon name="search" size={16} />
    <input type="search" placeholder={label} aria-label={label} data-testid={testID} autoFocus={autoFocus} value={value} onChange={event => onChange(event.target.value)} />
  </label>;
}

export function Switch({ label, testID, children, ...props }: Omit<ComponentProps<"input">, "type"> & { label: string; testID?: string }) {
  return <label className="switch">
    <input className="vh" type="checkbox" role="switch" aria-label={label} data-testid={testID} {...props} />
    <span className="switch-track" aria-hidden="true"><span /></span>{children}
  </label>;
}

export function Select({ options, placeholder, ...props }: Omit<ComponentProps<"select">, "children"> & { options: readonly (readonly [string | number, string])[]; placeholder?: string }) {
  return <select className="select" {...props}>
    {placeholder && <option value="" disabled>{placeholder}</option>}
    {options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
  </select>;
}

export function Field({ label, children, ...props }: ComponentProps<"input"> & { label: string }) {
  return <label className="picker-label">{label}{children ?? <input className="select" {...props} />}</label>;
}

export function Form({ submit, action, busyAction = t("Saving…"), ready = true, secondary, onError, className, children }: {
  submit: (field: (name: string) => string, form: HTMLFormElement) => Promise<unknown>; action?: string; busyAction?: string; ready?: boolean;
  secondary?: (busy: boolean) => ReactNode; onError: Failure; className?: string; children?: ReactNode;
}) {
  const [busy, run] = useAction(onError);
  const button = action && <Button type="submit" tone="primary" busy={busy && busyAction} disabled={busy || !ready}>{action}</Button>;
  return <form className={["fields", className].filter(Boolean).join(" ")} onSubmit={event => {
    event.preventDefault();
    if (busy || !ready) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    void run(async () => submit(name => String(data.get(name) ?? ""), form));
  }}>
    {children}
    {secondary ? <div className="card-actions">{button}{secondary(busy)}</div> : button}
  </form>;
}

export function Empty({ text }: { text: string }) { return <p className="empty-connection">{text}</p>; }
