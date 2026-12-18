import { useEffect, useState, type ComponentProps } from "react";
import { ShimmerText } from "./ShimmerText";
import { t } from "../../../Windows/Renderer/L10n";

const interval = 2400;

const words = () => [t("Plowing"), t("Ruminating"), t("Mulling"), t("Grazing"), t("Hauling"), t("Tilling"), t("Furrowing"), t("Chewing on it")];

const shuffled = (values: string[]) => {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
};

export const oxWorkingAccessibilityLabel = () => t("Plowing");

export function OxWorkingText(props: Omit<ComponentProps<"span">, "children">) {
  const [state, setState] = useState(() => { const [word, ...queue] = shuffled(words()); return { word: word!, queue }; });
  useEffect(() => {
    const timer = setInterval(() => setState(({ word, queue }) => {
      let next = queue;
      if (!next.length) {
        next = shuffled(words());
        if (next[0] === word && next.length > 1) [next[0], next[next.length - 1]] = [next.at(-1)!, next[0]!];
      }
      const [following, ...rest] = next;
      return { word: following!, queue: rest };
    }), interval);
    return () => clearInterval(timer);
  }, []);
  return <ShimmerText text={state.word} lineLimit={1} {...props} />;
}
