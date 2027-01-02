import { useEffect, useState } from "react";
import { call } from "../../OxClient";
import { Row, Switch, type Failure } from "../../UI/SettingsComponents";
import { Button } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

export function NotificationSettings({ enabled, change, onError }: { enabled: boolean; change: (value: boolean) => void; onError: Failure }) {
  const [permission, setPermission] = useState<"on" | "blocked">("on");
  useEffect(() => {
    const refresh = () => void call("notificationState", undefined).then(setPermission, onError);
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [onError]);
  return <>
    <Row text={t("Notifications")} right={<Switch label={t("Notifications")} testID="settings.notifications" checked={enabled} onChange={event => change(event.target.checked)} />} />
    {permission === "blocked" && <Row text={t("Notifications are off in Windows")} detail={t("Open Settings so Ox can tell you when longer requests and background tasks finish.")}
      right={<Button small data-testid="notifications.permission" onClick={() => void call("notificationSettings", undefined).catch(onError)}>{t("Open Notification Settings")}</Button>} />}
  </>;
}
