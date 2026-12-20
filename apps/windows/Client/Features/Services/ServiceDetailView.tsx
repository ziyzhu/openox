import { useCallback, useEffect, useState } from "react";
import { ArrowDownToLine, ArrowUpRight, Check, ChevronRight, Eraser, FileText, Folder, Globe2, Laptop, Link, Pencil, Plus, ScanSearch, Settings, Trash2, Unplug, UserRound } from "lucide-react";
import type { ActionPolicy, MCPConnection, Service, ServiceMatch, ServiceImport } from "../../../Windows/Shared/contracts";
import { call, errorText } from "../../OxClient";
import { useAction, useLoad, wait, chevron, Field, Form, Group, Row, row, SearchBox, Select, Empty, type Failure, type Notify, type Panel, type Navigate } from "../../UI/SettingsComponents";
import { Button, IconButton } from "../../UI/Surfaces";
import { ServiceActionSettingsView } from "./ActionSettingsView";
import { repositoryStatus } from "./RepositoriesView";
import { serviceTint } from "./ServiceTint";
import { ServiceAvatar } from "./ServiceAvatar";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { serviceRank } from "./ServiceListOrder";
import { NameForm } from "../Profile/ProfileSettingsView";
import { t } from "../../../Windows/Renderer/L10n";

const permissions = () => [["ask", t("Ask")], ["allow", t("Allow")], ["block", t("Block")]] as const;
const useService = (id: string | undefined, onError: Failure) =>
  useLoad(async () => id ? (await call("services", undefined)).find(item => item.id === id) : undefined, [id], onError)[0];

export function PermissionSetting({ service, action, onError }: { service?: string; action?: string; onError: Failure }) {
  const [permission, refresh] = useLoad(() => call("actionPolicy", { service, action }), [service, action], onError);
  const [saving, run] = useAction(onError);
  if (!permission) return wait;
  const text = action ? t("Action permission") : service ? t("Service permission") : t("Default permission");
  const footer = service ? undefined
    : t("Each action starts with its own default. A choice here applies to all actions, and choices for a service or a single action take priority. Allow never applies to actions that ask by default; allow those individually.");
  return <Group footer={footer}><Row text={text} right={<Select aria-label={text} disabled={saving} value={permission.selected}
    options={[["inherit", service ? t("Inherit") : t("Automatic")], ...permissions()]} onChange={event => {
      const value = event.target.value as ActionPolicy | "inherit";
      void run(async () => { await call("actionPolicy", { service, action, value }); refresh(); });
    }} />} /></Group>;
}

const filters = () => [["all", t("All")], ["web", t("Web")], ["api", "API"], ["local", t("Local")], ["device", t("This PC")], ["mcp", "MCP"]] as const;
type ServiceFilter = "all" | "web" | "api" | "local" | "device" | "mcp";

export function ServiceList({ selected, push, onError, panel, serviceNames = {} }: {
  selected: string[]; push: Navigate; onError: Failure; panel: Panel; serviceNames?: Record<string, string>;
}) {
  const [loaded] = useLoad(() => call("services", undefined), [], onError);
  const services = loaded?.map(item => ({ ...item, name: serviceNames[item.id] ?? item.name })).sort((a, b) => a.name.localeCompare(b.name));
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<ServiceFilter>("all");
  const [matches, setMatches] = useState<ServiceMatch[]>();
  const term = query.trim();
  useEffect(() => {
    if (!term) { setMatches(undefined); return; }
    let active = true;
    const timer = setTimeout(() => void call("serviceSearch", { query: term }).then(found => { if (active) setMatches(found); }, onError), 120);
    return () => { active = false; clearTimeout(timer); };
  }, [term, onError]);
  const shown = services?.filter(service => kind === "all" || (kind === "local" ? service.local : service.kind === kind));
  const found = term && matches ? matches.flatMap(match => shown?.filter(service => service.id === match.id).map(service => ({ service, detail: match.label ?? service.description })) ?? [])
    .sort((a, b) => serviceRank(a.service.id.slice(a.service.id.indexOf(":") + 1)) - serviceRank(b.service.id.slice(b.service.id.indexOf(":") + 1))) : undefined;
  const serviceRow = (service: Service, detail?: string) => <Row key={service.id} text={service.name} testID={"conversation.attach.service." + service.id}
    icon={<ServiceAvatar icon={service.icon} size={22} id={service.id} fallback={service.kind === "device" ? <Laptop size={18} /> : undefined} />} detail={detail}
    right={selected.includes(service.id) ? <Check size={17} className="tint" /> : chevron} onClick={() => push({ type: "service", value: service.id })} />;
  return <>
    <div className="service-search">
      <SearchBox value={query} onChange={setQuery} label={t("Search services")} testID="conversation.attach.search" />
      <Select aria-label={t("Filter")} data-testid="conversation.attach.filter" value={kind} onChange={event => setKind(event.target.value as ServiceFilter)} options={filters()} />
    </div>
    {!term && (kind === "all" || kind === "mcp") && <Group>
      {kind === "all" && row(t("Browser"), <Globe2 size={19} />, () => void call("browserOpen", {}).catch(onError))}
      {kind === "all" && row(t("Import Service"), <Plus size={19} />, () => push({ type: "serviceImport" }))}
      {row(t("Connect Remote MCP"), <Link size={19} />, () => push({ type: "remoteMCP", attach: panel.attach }))}
    </Group>}
    {!shown ? wait : term ? found && (found.length ? <Group>{found.map(({ service, detail }) => serviceRow(service, detail))}</Group> : <Empty text={t("No services found")} />) : <>
      {(["device", "web", "api", "mcp"] as const).map(kind => {
        const list = shown.filter(service => service.kind === kind);
        return list.length > 0 && <Group key={kind} title={{ device: t("On This PC"), web: t("Web"), api: "API", mcp: "MCP" }[kind]}>
          {list.map(service => serviceRow(service, service.url ? new URL(service.url).hostname : undefined))}
        </Group>;
      })}
      {!shown.length && <Empty text={t("No services found")} />}
    </>}
  </>;
}

export function RemoteMCPPanel({ panel, selected, toggle, back, push, onError }: { panel: Panel; selected: string[]; toggle: (id: string) => void;
  back: () => void; push: Navigate; onError: Failure }) {
  const service = useService(panel.value, onError);
  if (panel.value && !service) return wait;
  return <Form action={service ? t("Save Service") : t("Connect")} onError={onError} submit={async field => {
    const value = await call("serviceConnectMCP", { endpoint: field("endpoint"), name: service ? undefined : field("name"),
      transport: field("transport") as "auto" | "sse" | "streamable-http", replace: service?.id, revision: service?.revision });
    if (panel.attach && !selected.includes(value.id)) toggle(value.id);
    if (service) back();
    else push({ type: "service", value: value.id });
  }}>
    <Field label={t("Endpoint")} name="endpoint" autoFocus required spellCheck={false} placeholder="https://example.com/mcp" defaultValue={service?.url} />
    {!service && <Field label={t("Name")} name="name" />}
    <Field label={t("Transport")}><Select name="transport" defaultValue={service?.transport ?? "auto"} options={[["auto", t("Automatic")], ["streamable-http", "Streamable HTTP"], ["sse", "SSE"]]} /></Field>
  </Form>;
}

function ServiceHeading({ name, icon, id, description, device, serviceID }: { name: string; icon?: string; id?: string; description: string; device?: boolean; serviceID?: string }) {
  return <div className="service-heading">{icon ? <ServiceAvatar icon={icon} size={56} /> : <span className="service-avatar" style={serviceID ? { background: serviceTint(serviceID), color: "#fff", borderColor: "transparent" } : undefined}>{device ? <Laptop /> : <Globe2 />}</span>}<h3>{name}</h3>{id && <p>{id}</p>}<p>{description}</p></div>;
}

export function ServiceImportPanel({ opened, push, back, onError, notify }: { opened?: ServiceImport; push: Navigate; back: () => void; onError: Failure; notify: Notify }) {
  const [proposal, setProposal] = useState<ServiceImport | null>(opened ?? null);
  const [busy, run] = useAction(onError);
  const choose = (folder: boolean) => void run(async () => setProposal(await call("serviceImport", { folder })));
  const install = (value: ServiceImport) => void run(async () => {
    const service = await call("serviceImportConfirm", { token: value.token }).catch(error => { setProposal(null); throw error; });
    if (service.enabled === false) {
      back();
      notify(t("Service saved. It remains disabled in this Profile."));
    } else {
      notify(value.replacing ? t("Service replaced") : t("Service added"));
      push({ type: "service", value: service.id });
    }
  });
  if (!proposal) return busy ? wait : <Group>
    {row(t("Open .service Package"), <FileText size={18} />, () => choose(false))}
    {row(t("Choose Service Folder"), <Folder size={18} />, () => choose(true))}
  </Group>;
  const { service, replacing, source } = proposal;
  return <>
    <ServiceHeading name={service.name} id={service.id} description={service.description} />
    {service.actions.length > 0 && <Group title={t("Actions")}>{service.actions.map(action => <Row key={action.id} text={action.label ?? action.id} detail={action.description} />)}</Group>}
    <Group title={t("Source")} footer={replacing ? t("A local service already uses this ID. Replacing it changes its source files.") : t("Service permissions and login are set up on this device.")}>
      <Row text={source} detail={t("Install services only from sources you trust.")} />
    </Group>
    <div className="fields"><div className="card-actions">
      <Button tone="primary" busy={busy && t("Installing…")} disabled={busy} onClick={() => install(proposal)}>{replacing ? t("Replace Service") : t("Add Service")}</Button>
      <Button disabled={busy} onClick={back}>{t("Cancel")}</Button>
    </div></div>
  </>;
}

export function ServiceDetail({ id, conversation, selected, toggle, serviceNames, removeService, push, back, onError, notify }: { id: string; conversation?: string; selected: string[]; toggle: (id: string) => void;
  serviceNames: Record<string, string>;
  removeService: (id: string, kind: Service["kind"]) => Promise<boolean>; push: Navigate; back: () => void; onError: Failure; notify: Notify }) {
  const [services, refresh] = useLoad(() => call("services", undefined), [id], onError);
  const value = services?.find(item => item.id === id);
  const source = value?.repository;
  const [repository] = useLoad(async () => source ? call("repositoryDetails", { id: source }) : undefined, [source], onError);
  const [connection, setConnection] = useState<MCPConnection>();
  const remote = value?.kind === "mcp" ? value.url + " " + value.transport : undefined;
  const connect = useCallback((signIn: boolean) => {
    setConnection(undefined);
    void call("serviceMCPConnect", { id, signIn }).then(setConnection, onError);
  }, [id, onError]);
  useEffect(() => { if (remote) connect(false); }, [connect, remote]);
  if (!value) return services ? <Empty text={t("This service is unavailable.")} /> : wait;
  return <>
    <ServiceHeading name={serviceNames[id] ?? value.name} icon={value.icon ?? (connection?.state === "connected" ? connection.icon : undefined)} description={value.description} device={value.kind === "device"} serviceID={id} />
    <Group>
      <Row text={selected.includes(id) ? t("Detach from Conversation") : t("Attach to Conversation")} onClick={() => toggle(id)} icon={selected.includes(id) ? <Check size={19} /> : <Plus size={19} />} />
      {row(t("Rename Service"), <Pencil size={18} />, () => push({ type: "serviceRename", value: id }))}
      {value.kind === "web" && row(t("Open Website"), <ArrowUpRight size={18} />, () => void call("serviceOpen", { id }).catch(onError), value.connected ? t("Browser session available") : undefined)}
      {value.kind === "mcp" && value.local && row(t("Edit Service"), <Settings size={18} />, () => push({ type: "remoteMCP", value: id }))}
      {value.local && (value.kind === "web" || value.kind === "api") && row(t("Export Service Package"), <ArrowDownToLine size={18} />,
        () => void call("serviceExport", { id }).then(saved => { if (saved) notify(t("Service package saved")); }, onError))}
    </Group>
    {value.kind === "api" && <APICredential id={id} onError={onError} />}
    {value.kind === "mcp" && <MCPCredentials id={id} onError={onError} />}
    {value.kind === "web" && <WebsiteAccounts id={id} push={push} onError={onError} />}
    {value.kind !== "device" && <Group>
      <Row text={value.kind === "mcp" ? t("Endpoint") : t("Domain")} right={<small className="ellipsis" title={value.url}>{value.kind === "mcp" ? value.url : id.slice(id.indexOf(":") + 1)}</small>} />
      {repository && <Row text={t("Repository")} detail={repositoryStatus(repository)} right={<><small className="ellipsis">{repository.name}</small>{chevron}</>} onClick={() => push({ type: "repositoryDetail", value: value.repository })} />}
    </Group>}
    <ServiceActionSettingsView id={id} title={t("Default for This Service")} status={value.kind === "mcp" && connection?.state !== "connected" ? <MCPStatus id={id} connection={connection} connect={connect} /> : undefined} onError={onError}
      trailing={action => <IconButton label={t("Open %@", action)} onClick={() => push({ type: "action", value: id + "|" + action })}><ChevronRight size={17} /></IconButton>} />
    {value.kind === "web" && <Group><Row text={t("Inspect Service Page")} icon={<ScanSearch size={18} />} testID={"conversation.attach.inspectPage." + id.slice(id.indexOf(":") + 1)}
      onClick={() => void call("serviceInspect", { id, conversation }).catch(onError)} /></Group>}
    {value.kind === "web" && <Group><Row text={t("Clear Website Data")} destructive icon={<Eraser size={18} />}
      onClick={() => void call("serviceClearWebsiteData", { id }).then(cleared => { if (cleared) { refresh(); notify(t("Website data cleared")); } }, onError)} /></Group>}
    {(value.local || value.kind === "mcp") && <Group>
      <Row text={value.kind === "mcp" ? t("Remove MCP Server") : t("Remove Service")} destructive icon={<Trash2 size={18} />}
        onClick={() => void removeService(id, value.kind).then(removed => { if (removed) back(); }, onError)} />
    </Group>}
  </>;
}

function MCPStatus({ id, connection, connect }: { id: string; connection?: MCPConnection; connect: (signIn: boolean) => void }) {
  return <Group title={t("Actions")}><div className="mcp-status" role="status" data-testid={"conversation.attach.mcpConnecting." + id}>
    {!connection ? <><span className="mcp-status-text"><Cells size={16} /> {t("Connecting…")}</span></>
      : connection.state === "signIn" ? <><span className="mcp-status-text">{t("Log in to see this server’s actions.")}</span><Button tone="primary" onClick={() => connect(true)}>{t("Log In")}</Button></>
        : connection.state === "failed" && <><span className="mcp-status-text"><b>{t("Couldn’t connect MCP")}</b><small>{connection.message && t(errorText(connection.message))}</small></span><Button tone="primary" data-testid={"conversation.attach.retryMCP." + id} onClick={() => connect(true)}>{t("Try Again")}</Button></>}
  </div></Group>;
}

export function ServiceNameForm({ id, back, onError }: { id: string; back: () => void; onError: Failure }) {
  const service = useService(id, onError);
  if (!service) return wait;
  return <NameForm label={t("Name")} initial={service.name} onError={onError} save={async name => {
    await call("serviceRename", { id, name });
    back();
  }} />;
}

export function WebsiteAccounts({ id, push, onError }: { id: string; push: Navigate; onError: Failure }) {
  const [value] = useLoad(() => call("serviceWebsiteAccounts", { id }), [id], onError);
  if (!value) return null;
  return <Group title={t("Saved Website Accounts")}>
    {value.accounts.map(account => <Row key={account.key} text={account.displayName} icon={<UserRound size={18} />} />)}
    {row(t("Add Website Account"), <Plus size={18} />, () => push({ type: "websiteAccount", value: id }), value.destination)}
  </Group>;
}

export function WebsiteAccountForm({ id, back, notify, onError }: { id: string; back: () => void; notify: Notify; onError: Failure }) {
  const [value] = useLoad(() => call("serviceWebsiteAccounts", { id }), [id], onError);
  if (value === undefined) return wait;
  if (value === null) return <Empty text={t("Saved accounts are unavailable for this website.")} />;
  return <>
    <Group><Row text={t("Sign-in destination")} detail={value.destination} icon={<Globe2 size={18} />} /></Group>
    <Form action={t("Save Website Account")} onError={onError} submit={async field => {
      await call("serviceSaveWebsiteAccount", { id, destination: value.destination, name: field("name"), username: field("username"), password: field("password") });
      notify(t("Website account saved"));
      back();
    }}>
      <Field label={t("Display name")} name="name" maxLength={120} required autoFocus />
      <Field label={t("Username")} name="username" autoComplete="username" maxLength={2000} required />
      <Field label={t("Password")} name="password" type="password" autoComplete="current-password" maxLength={2000} required />
    </Form>
  </>;
}

export function MCPCredentials({ id, onError }: { id: string; onError: Failure }) {
  const [authorized, refresh] = useLoad(() => call("serviceMCPAuthorization", { id }), [id], onError);
  return <>
    {authorized && <Group>{row(t("Sign Out"), <Unplug size={18} />, () => void call("serviceMCPAuthorization", { id, clear: true }).then(refresh, onError), t("Authorized in your browser"))}</Group>}
    <details className="schema"><summary>{t("Access token")}</summary><APICredential id={id} onError={onError} /></details>
  </>;
}

export function Action({ route, onError, push }: { route: string; onError: Failure; push: Navigate }) {
  const [id, action] = route.split("|") as [string, string];
  const service = useService(id, onError);
  const [args, setArgs] = useState("{}");
  const [result, setResult] = useState<unknown>();
  const spec = service?.actions.find(item => item.id === action);
  const discovered = result && typeof result === "object" && "tools" in result && Array.isArray(result.tools) ? result.tools : [];
  return <>
    <Group title={service?.name}><Row text={action} detail={spec?.description} right={spec?.approval} /></Group>
    <PermissionSetting service={id} action={action} onError={onError} />
    {spec?.input !== undefined && <details className="schema"><summary>{t("Input schema")}</summary><pre>{JSON.stringify(spec.input, null, 2)}</pre></details>}
    <Form action={t("Run")} busyAction={t("Running…")} onError={onError} submit={async () => setResult(await call("serviceInvoke", { id, action, args: JSON.parse(args) }))}>
      <Field label={t("Arguments (JSON)")}><textarea className="select" value={args} onChange={event => setArgs(event.target.value)} spellCheck={false} /></Field>
    </Form>
    {discovered.length > 0 ? <Group title={t("Available Tools")}>{discovered.map(item => row(String(item.name), <Settings size={17} />, () => push({ type: "action", value: id + "|" + item.name }), String(item.description ?? "")))}</Group>
      : result !== undefined && <pre className="action-result">{JSON.stringify(result, null, 2)}</pre>}
  </>;
}

export function APICredential({ id, onError }: { id: string; onError: Failure }) {
  const [info, refresh] = useLoad(() => call("serviceAPICredential", { id }), [id], onError);
  const [key, setKey] = useState("");
  const [username, setUsername] = useState("");
  const [busy, run] = useAction(onError);
  if (!info) return wait;
  if (info.mode === "none") return null;
  const configured = info.state === "configured";
  const save = async (key: string, username?: string) => {
    await call("serviceKey", { id, key, username });
    setKey("");
    setUsername("");
    refresh();
  };
  if (info.mode === "oauth2") return <Group title={t("Account")}>
    <Row text={configured ? t("Account configured") : t("Sign in to connect your account")} icon={<UserRound size={18} />} detail={info.signInHost} />
    <Row text={busy ? t("Connecting…") : configured ? t("Sign in again") : t("Connect Account")} right={chevron}
      onClick={busy ? undefined : () => void run(async () => { await call("serviceConnectAPIAccount", { id }); refresh(); })} />
    {configured && <Row text={t("Disconnect Account")} icon={<Unplug size={18} />} onClick={busy ? undefined : () => void run(() => save(""))} />}
  </Group>;
  const basic = info.mode === "basic";
  return <Form action={t("Save Credential")} ready={!busy && (basic ? !!username && !!key : !!key.trim())} onError={onError} submit={() => save(key, basic ? username : undefined)}
    secondary={saving => <Button disabled={saving || busy} onClick={() => void run(() => save(""))}>{t("Clear")}</Button>}>
    {basic && <Field label={t("Username")} autoComplete="username" value={username} onChange={event => setUsername(event.target.value)} />}
    <Field label={basic ? t("Password") : info.mode === "apiKey" ? t("API key") : t("Access token")} autoComplete={basic ? "current-password" : "off"} type="password"
      value={key} onChange={event => setKey(event.target.value)} />
    {configured && <p role="status">{t("Saved on this PC")}</p>}
  </Form>;
}
