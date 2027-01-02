import { useEffect, useState } from "react";
import { copyText } from "../OxClient";

export function useCopyFeedback(onError: (error: unknown) => void) {
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(0), 1000);
    return () => clearTimeout(timer);
  }, [copied]);
  return [copied > 0, (text: string) => void copyText(text).then(() => setCopied(value => value + 1), onError)] as const;
}
