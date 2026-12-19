import { useEffect, useRef, useState, type ReactNode } from "react";
import { Box, Globe2, Laptop } from "lucide-react";
import { Icon } from "../../../Windows/Renderer/Icon";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Button, prefersStill } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

export const features = () => [
  [Globe2, t("Connect to anything"), t("By turning any website into tools, using your device’s capabilities, and mounting directories.")],
  [Laptop, t("Stay yours"), t("By running on your device and keeping conversation data in a portable folder.")],
  [Box, t("Pick any model"), t("Without changing how you use Ox.")],
] as const;

export function SetupCard({ label, title, actions, leaving, testID, children }: { label: string; title: string; actions: ReactNode; leaving?: boolean; testID?: string; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { requestAnimationFrame(() => heading.current?.focus()); }, []);
  return <div className="setup-shell onboarding" role="region" aria-label={label} data-leaving={leaving || undefined} data-testid={testID}>
    <div className="setup-card">
      <div className="setup-brand"><span className="logo"><Cells size={16} /></span><b>Ox</b></div>
      <div className="setup-content" data-direction="forward">
        <h1 ref={heading} tabIndex={-1}>{title}</h1>
        {children}
      </div>
      <footer className="setup-actions">{actions}</footer>
    </div>
  </div>;
}

export function OnboardingView({ onDone }: { onDone: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const finish = () => {
    if (leaving) return;
    if (prefersStill()) { onDone(); return; }
    setLeaving(true);
    setTimeout(onDone, 220);
  };
  return <SetupCard label={t("Welcome to Ox")} title={t("A few things to know")} leaving={leaving}
    actions={<Button tone="primary" data-testid="onboarding.complete" onClick={finish}>{t("Get Started")}<Icon name="arrow" /></Button>}>
    <div className="setup-features">
      {features().map(([Feature, heading, description]) => <div key={heading}>
        <Feature className="line-icon" size={24} />
        <section><h2>{heading}</h2><p>{description}</p></section>
      </div>)}
    </div>
    <p className="setup-footnote">{t("Ox can make mistakes when acting on your behalf. Review its work and grant permissions carefully.")}</p>
  </SetupCard>;
}
