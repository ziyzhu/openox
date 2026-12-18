import type { ComponentProps, ReactNode } from "react";
import { ChevronRight, FileText, X } from "lucide-react";
import { IconButton, TextButton } from "./Surfaces";

export function Chip({ className, ...props }: ComponentProps<"button">) {
  return <button type="button" className={["chip", className].filter(Boolean).join(" ")} {...props} />;
}

export function Pill({ className, ...props }: ComponentProps<"button">) {
  return <button type="button" className={["pill", className].filter(Boolean).join(" ")} {...props} />;
}

export function FileChip({ name, ...props }: ComponentProps<"button"> & { name: string }) {
  return <Chip className="file-card" {...props}><FileText size={18} />{name}<ChevronRight size={16} /></Chip>;
}

export function RemovableChip({ icon, text, count, detail, onRemove, removeLabel, removeDisabled, ...props }: ComponentProps<"button"> & {
  icon?: ReactNode; text: string; count?: number; detail?: string; onRemove?: () => void; removeLabel?: string; removeDisabled?: boolean;
}) {
  const content = <>{icon}<b>{text}</b>{count !== undefined && <span className="mono">{count}</span>}</>;
  return <span className="chip-action">
    {props.onClick ? <TextButton {...props}>{content}</TextButton> : content}
    {detail !== undefined && <span className="mono">{detail}</span>}
    {onRemove && <IconButton label={removeLabel!} disabled={removeDisabled} onClick={onRemove}><X size={14} /></IconButton>}
  </span>;
}
