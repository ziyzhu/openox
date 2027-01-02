import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ExternalLink, Info, KeyRound, LogOut, Pencil, Plus, RefreshCw, SlidersHorizontal, Trash2 } from "lucide-react";
import type { ModelChoice, ProviderChoice, ProviderLogin, Snapshot, Thinking } from "../../../Windows/Shared/contracts";
import { call, errorText } from "../../OxClient";
import { useAction, chevron, Empty, Field, Form, Group, Row, row, SearchBox, Select, Switch, type Failure, type Notify, type Navigate, type Panel } from "../../UI/SettingsComponents";
import { Button, TextButton } from "../../UI/Surfaces";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { t } from "../../../Windows/Renderer/L10n";

export const thinkingName = (level: Thinking) => ({ off: t("Off"), minimal: t("Minimal"), low: t("Low"), medium: t("Medium"), high: t("High"), xhigh: t("Extra high"), max: t("Maximum") })[level];
const allLevels: Thinking[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const matchingModels = (provider: ProviderChoice, term: string) =>
  provider.models.filter(item => !term || (item.name + " " + item.id + " " + provider.name).toLowerCase().includes(term));

function ThinkingSlider({ levels, thinking, choose }: { levels: Thinking[]; thinking?: Thinking; choose: (level: Thinking) => void }) {
  const saved = Math.max(0, levels.indexOf(thinking ?? levels[0]!));
  const [index, setIndex] = useState(saved);
  const draft = useRef(saved);
  useEffect(() => { setIndex(saved); draft.current = saved; }, [saved]);
  const commit = () => {
    const level = levels[draft.current];
    if (level && level !== thinking) choose(level);
  };
  const max = Math.max(1, levels.length - 1);
  const label = thinkingName(levels[index] ?? "off");
  const position = (i: number) => `calc(14px + (100% - 28px) * ${i / max})`;
  return <div className="thinking-control">
    <div className="thinking-caption"><span className="eyebrow">{t("Thinking")}</span><b>{label}</b></div>
    <div className="slider">
      <div className="slider-track" />
      <div className="slider-fill" style={{ width: `calc(24px + (100% - 28px) * ${index / max})` }} />
      {levels.map((level, i) => <span key={level} className="slider-tick" style={{ left: position(i), width: 4, height: 4, margin: "-2px 0 0 -2px",
        background: i === index ? "transparent" : i < index ? "var(--g600)" : "var(--ink3)" }} />)}
      <div className="slider-knob" style={{ left: position(index) }} />
      <input type="range" aria-label={t("Thinking level")} aria-valuetext={label} data-testid="conversation.modelThinkingLevel" min={0} max={Math.max(0, levels.length - 1)} step={1} value={index}
        onChange={event => { draft.current = Number(event.target.value); setIndex(draft.current); }} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
    </div>
  </div>;
}

const current = (state: Snapshot, model?: ModelChoice) =>
  model && (state.providers.find(provider => provider.id === model.provider)?.models.find(item => item.id === model.id) ?? model);

export const effectiveThinking = (state: Snapshot, model?: ModelChoice, thinking?: Thinking): Thinking | undefined => {
  const live = current(state, model);
  if (!live?.reasoning) return undefined;
  const levels = live.thinkingLevels ?? allLevels;
  return thinking && levels.includes(thinking) ? thinking : levels.includes("medium") ? "medium" : levels[0];
};

export function ModelControls({ state, active, thinking, choose, changeThinking, settings, header }: {
  state: Snapshot; active?: ModelChoice; thinking?: Thinking; choose: (model: ModelChoice) => void; changeThinking: (level: Thinking) => void;
  settings: (stack: Panel[]) => void; header?: ReactNode;
}) {
  const [search, setSearch] = useState("");
  const results = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { results.current?.querySelector('[aria-checked="true"]')?.scrollIntoView({ block: "nearest" }); }, []);
  const term = search.trim().toLowerCase();
  const providers = state.providers.filter(provider => provider.configured);
  const levels = current(state, active)?.thinkingLevels ?? allLevels;
  const option = (model: ModelChoice) => {
    const selected = active?.provider === model.provider && active.id === model.id;
    return <button key={model.provider + model.id} type="button" role="radio" aria-checked={selected} className="menu-item model-option"
      data-testid={"conversation.modelOption." + model.id} onClick={() => choose(model)}>
      <span className="model-option-copy"><b>{model.name}</b><span className="picker-help">{model.id}</span></span>
      {selected && <Check size={16} aria-label={t("Selected")} />}
    </button>;
  };
  return <div className="model-controls">
    {header}
    <SearchBox label={t("Search models or providers")} testID="conversation.modelSearch" autoFocus value={search} onChange={setSearch} />
    <div className="model-catalog">
      <div className="model-results" ref={results} role="radiogroup" aria-label={t("Model")}>
        {providers.map(provider => {
          const matches = matchingModels(provider, term);
          if (term && !matches.length) return null;
          return <div key={provider.id} className="provider-group">
            <div className="model-provider">{provider.name}</div>
            {matches.map(option)}
            <TextButton onClick={() => settings([{ type: "models" }, { type: "provider", value: provider.id }])}>{t("Provider settings")}</TextButton>
          </div>;
        })}
      </div>
    </div>
    <TextButton onClick={() => settings([{ type: "models" }])}>{t("Add more providers")}</TextButton>
    {active && current(state, active)?.reasoning && levels.length > 1 && <ThinkingSlider key={active.provider + active.id} levels={levels} thinking={thinking} choose={changeThinking} />}
  </div>;
}

const connectionDetail = ({ id, auth, acceptsKey, offer, subscription }: ProviderChoice) => offer ?? (id === "chatgpt" ? t("Use your ChatGPT plan")
  : auth === "oauth" ? acceptsKey ? t("Sign in or API key") : t("Sign in") : auth === "key" || acceptsKey ? subscription ? t("Subscription key") : t("API key") : undefined);
const regions = () => [["global", t("Global")], ["china", t("China")]] as const;

export function Models({ state, localModel, thinking, choose, changeThinking, push, compact }: {
  state: Snapshot; localModel?: ModelChoice; thinking?: Thinking; choose: (model: ModelChoice) => void; changeThinking: (level: Thinking) => void; push: Navigate; compact: boolean;
}) {
  const [filter, setFilter] = useState("");
  const term = filter.trim().toLowerCase();
  const connected = state.providers.filter(item => item.configured);
  const [expanded, setExpanded] = useState<string[]>([]);
  const active = localModel ?? state.selectedModel;
  const inRegion = (provider: ProviderChoice, name: string) => provider.regions?.includes(name) ?? name === "global";
  const [region, setRegion] = useState<string>(() => {
    const selected = state.providers.find(item => item.id === active?.provider);
    return selected && !inRegion(selected, "global") ? "china" : "global";
  });
  const matching = state.providers.filter(item => !item.configured && (term ? item.name.toLowerCase().includes(term) || item.models.some(model => model.name.toLowerCase().includes(term)) : inRegion(item, region)));
  const subscriptions = matching.filter(item => item.subscription);
  const keyed = matching.filter(item => !item.subscription).toSorted((a, b) => (a.offerPriority ?? Infinity) - (b.offerPriority ?? Infinity) || 0);
  const found = connected.filter(provider => !term || matchingModels(provider, term).length || provider.name.toLowerCase().includes(term));
  const levels: Thinking[] = current(state, active)?.thinkingLevels ?? allLevels;
  const modelRow = (model: ModelChoice) => <Row key={model.provider + model.id} text={model.name} detail={model.id}
    right={active?.provider === model.provider && active.id === model.id ? <Check size={17} className="tint" /> : undefined} onClick={() => choose(model)} />;
  return <>
    <SearchBox value={filter} onChange={setFilter} label={t("Search models")} />
    {active && !term && <Group title={t("Selected Model")}>{modelRow(active)}
      {compact && current(state, active)?.reasoning && <Row text={t("Thinking")} right={<Select aria-label={t("Thinking")} value={thinking && levels.includes(thinking) ? thinking : levels[0]}
        options={levels.map(level => [level, thinkingName(level)])} onChange={event => changeThinking(event.target.value as Thinking)} />} />}</Group>}
    {found.map(provider => {
      const matches = matchingModels(provider, term);
      return <Group key={provider.id} title={provider.name}>
        {matches.slice(0, expanded.includes(provider.id) || term ? 160 : 8).map(modelRow)}
        {!provider.models.length && <Row text={t("No models available")} />}
        {!term && matches.length > 8 && !expanded.includes(provider.id) && row(t("Show all models"), <Plus size={17} />, () => setExpanded(current => [...current, provider.id]))}
        {row(t("Provider settings"), <SlidersHorizontal size={17} />, () => push({ type: "provider", value: provider.id }))}
      </Group>;
    })}
    {term && !found.length && !matching.length && <Empty text={t("No results for “%@”", filter.trim())} />}
    {!term && <Group title={t("Connect a provider")}>
      <Row text={t("Region")} right={<Select aria-label={t("Region")} data-testid="conversation.modelRegion" value={region} options={regions()} onChange={event => setRegion(event.target.value)} />} />
      {row(t("Custom provider"), <Plus size={18} />, () => push({ type: "customProvider" }), undefined, "conversation.modelCustomProviders")}
    </Group>}
    <ProviderGroup title={t("Subscription provider")} providers={subscriptions} push={push} />
    <ProviderGroup title={t("API provider")} providers={keyed} push={push} />
  </>;
}

function ProviderGroup({ title, providers, push }: { title: string; providers: ProviderChoice[]; push: Navigate }) {
  return providers.length ? <Group title={title}>{providers.map(provider => <Row key={provider.id} text={provider.name} detail={connectionDetail(provider)} icon={<ProviderIcon provider={provider} />}
    right={chevron} testID={"conversation.modelProviderOption." + provider.id} onClick={() => push({ type: "provider", value: provider.id })} />)}</Group> : null;
}

function ProviderIcon({ provider }: { provider: ProviderChoice }) {
  const [loaded, setLoaded] = useState(false);
  return <span className="provider-letter" aria-hidden="true">{Array.from(provider.name)[0]?.toUpperCase()}
    {provider.icon && <img src={provider.icon} alt="" data-loaded={loaded} onLoad={() => setLoaded(true)} />}</span>;
}

const credentialName = (name: string) => name.replace(/ API$/, "").replace(" API ·", " ·");

function ProviderSignIn({ login, onError }: { login: ProviderLogin; onError: Failure }) {
  return <Group>
    <Row text={login.code ? t("Authorize account") : t("Continue in your browser")} detail={login.code ? t("Enter this code on the authorization page.") : t("Ox connects when you finish.")}
      icon={<i className="row-cells"><Cells size={18} animated /></i>} testID="provider.authentication.progress"
      right={<Button small data-testid="provider.authentication.cancel" onClick={() => void call("providerLoginCancel", undefined).catch(onError)}>{t("Cancel")}</Button>} />
    {login.code && <div className="login-code">
      <code data-testid="provider.authentication.code" aria-label={t("Sign-in code")}>{login.code}</code>
      <Button small tone="primary" data-testid="provider.authentication.open" onClick={() => void call("providerLoginOpen", undefined).catch(onError)}>{t("Copy & Continue")}</Button>
    </div>}
  </Group>;
}

const connectionTitle = (provider: ProviderChoice) => provider.id === "chatgpt" ? provider.configured ? t("Using ChatGPT plan") : t("Use your ChatGPT plan")
  : provider.access === "account" ? provider.plan ? `${provider.name} ${provider.plan}` : t("Logged in to %@", provider.name)
  : provider.access === "key" ? t("API key saved") : provider.configured ? t("Connected") : t("Connect %@", provider.name);

export function Provider({ provider, login, refresh, push, back, onError, notify }: { provider: ProviderChoice; login?: ProviderLogin; refresh: (value: ProviderChoice[]) => void; push: Navigate; back: () => void;
  onError: Failure; notify: Notify }) {
  const [key, setKey] = useState("");
  const [waiting, run] = useAction(onError);
  const [refreshing, load] = useAction(onError);
  const finish = (providers: ProviderChoice[] | undefined, message: string) => { if (!providers) return; refresh(providers); setKey(""); notify(message); };
  const signIn = () => void run(async () => {
    try { finish(await call("providerLogin", { provider: provider.id }), t("Provider connected")); }
    catch (error) { if (!errorText(error).includes("Sign-in cancelled")) throw error; }
  });
  const { custom, website } = provider;
  const signingIn = login?.provider === provider.id;
  const acceptsKey = !custom && (provider.acceptsKey || provider.auth === "key");
  const keyed = provider.access === "key";
  const label = credentialName(provider.name);
  const actions = provider.access && !custom ? <Button small disabled={waiting} data-testid="conversation.modelKeyRemove" onClick={() => void run(async () => finish(await call("providerLogout", { provider: provider.id }), keyed ? t("API key removed") : t("Signed out")))}>
      {keyed ? <><Trash2 size={14} />{t("Remove")}</> : <><LogOut size={14} />{t("Sign Out")}</>}</Button>
    : provider.auth === "oauth" && !provider.configured ? <Button small tone="primary" disabled={waiting || !!login} data-testid={"conversation.modelKeyLogin." + provider.id} onClick={signIn}>
      {waiting || signingIn ? t("Logging in…") : provider.id === "chatgpt" ? t("Continue with ChatGPT") : provider.loginLabel ?? t("Log in with %@", provider.name)}</Button>
    : undefined;
  return <>
    {provider.notice && <p className="provider-notice" data-testid="conversation.modelKeyNotice"><Info size={16} aria-hidden="true" />{provider.notice}</p>}
    <Group><Row text={connectionTitle(provider)} detail={custom ? custom.url : provider.id === "chatgpt" && !provider.configured ? t("Allow OpenOx to use your plan in your browser.") : provider.accountLabel}
      icon={provider.configured ? <Check size={19} className="tint" /> : <KeyRound size={19} />} right={actions} /></Group>
    {signingIn && <ProviderSignIn login={login} onError={onError} />}
    {provider.configured && provider.refreshable && <Group><Row text={t("Models")} detail={provider.models.length === 1 ? t("1 model") : t("%lld models", provider.models.length)} icon={<SlidersHorizontal size={19} />}
      right={<Button small disabled={refreshing} data-testid="provider.refreshModels" aria-label={refreshing ? t("Loading models…") : t("Load Models")} onClick={() => void load(async () => refresh(await call("providerRefresh", { provider: provider.id })))}>
        {refreshing ? <Cells size={15} animated /> : <RefreshCw size={15} />}</Button>} /></Group>}
    {custom && <Group>
      {row(t("Edit Provider"), <Pencil size={18} />, () => push({ type: "customProvider", value: provider.id }), undefined, "provider.edit")}
      <Row text={t("Remove Provider")} icon={<Trash2 size={18} />} destructive testID="provider.remove" onClick={() => void run(async () => {
        const providers = await call("providerRemove", { provider: provider.id });
        if (providers) { back(); finish(providers, t("Provider removed")); }
      })} />
    </Group>}
    {acceptsKey && <Form action={keyed ? t("Replace Key") : t("Save Key")} ready={!!key.trim() && !waiting} onError={onError}
      secondary={() => website && <Button onClick={() => void call("openExternal", { url: website }).catch(onError)}><ExternalLink size={15} />{t("Get API Key")}</Button>}
      submit={async () => finish(await call("providerKey", { provider: provider.id, key }), t("API key saved"))}>
      <Field label={keyed ? t("Replace API key") : t("API key")} type="password" autoComplete="off" value={key} data-testid={"conversation.modelKey." + provider.id}
        placeholder={keyed ? t("Paste a new key to replace the current one") : undefined} onChange={event => setKey(event.target.value)} />
      <p className="picker-help">{provider.subscription && provider.auth === "key" ? t("Paste the key issued for your %@ subscription.", provider.name) : t("Create your %@ API key, then paste it here.", label)}</p>
    </Form>}
  </>;
}

type Discovery = { kind: "idle" } | { kind: "loading" } | { kind: "loaded"; models: { id: string; name: string }[] } | { kind: "failed"; message: string };

export function CustomProvider({ provider, refresh, choose, onError, back }: { provider?: ProviderChoice; refresh: (value: ProviderChoice[]) => void; choose: (model: ModelChoice) => void; onError: Failure; back: () => void }) {
  const saved = provider?.custom;
  const [name, setName] = useState(provider?.name ?? "");
  const [url, setURL] = useState(saved?.url ?? "");
  const [key, setKey] = useState("");
  const [model, setModel] = useState(saved?.model ?? "");
  const [reasoning, setReasoning] = useState(saved?.reasoning ?? false);
  const [discovery, setDiscovery] = useState<Discovery>(provider ? { kind: "loaded", models: provider.models } : { kind: "idle" });
  const request = useRef(0);
  const reset = () => { request.current++; setDiscovery({ kind: "idle" }); setModel(""); };
  useEffect(() => () => { request.current++; }, []);
  const load = async () => {
    const current = ++request.current;
    setDiscovery({ kind: "loading" });
    try {
      const models = await call("providerDiscover", { id: provider?.id, url, key });
      if (current !== request.current) return;
      setDiscovery({ kind: "loaded", models });
      setModel(previous => models.some(item => item.id === previous) ? previous : models[0]!.id);
    } catch (error) { if (current === request.current) setDiscovery({ kind: "failed", message: errorText(error) }); }
  };
  const loading = discovery.kind === "loading";
  const manual = discovery.kind === "failed";
  return <Form action={provider ? t("Save Provider") : t("Add Provider")} ready={!!name.trim() && !!url.trim() && !!model.trim() && !loading} onError={onError} submit={async () => {
    const added = await call("providerCustom", { id: provider?.id, name, url, model, key, reasoning });
    refresh(added.providers);
    const chosen = !provider && added.providers.find(item => item.id === added.provider)?.models.find(item => item.id === model.trim());
    back();
    if (chosen) choose(chosen);
  }}>
    <Field label={t("Provider name")} autoFocus value={name} data-testid="settings.customProviderName" onChange={event => setName(event.target.value)} />
    <div>
      <Field label={t("Server URL")} inputMode="url" spellCheck={false} placeholder="http://localhost:11434/v1" value={url} data-testid="settings.customProviderURL" onChange={event => { setURL(event.target.value); reset(); }} />
      <p className="picker-help">{t("Addresses without a path use /v1.")}</p>
    </div>
    <Field label={saved?.hasKey ? t("Replace API key (optional)") : t("API key (optional)")} type="password" autoComplete="off" value={key} data-testid="settings.customProviderKey"
      placeholder={saved?.hasKey ? t("Leave empty to keep the current key") : undefined} onChange={event => { setKey(event.target.value); reset(); }} />
    <div className="custom-models">
      {discovery.kind === "loaded" ? <Field label={t("Model")}><Select aria-label={t("Model")} data-testid="conversation.modelSelection" value={model} options={discovery.models.map(item => [item.id, item.name])} onChange={event => setModel(event.target.value)} /></Field>
        : <Field label={t("Model")} value={model} disabled={!manual} placeholder={manual ? t("Type the model ID") : t("Load models to choose one")} data-testid="conversation.modelID" onChange={event => setModel(event.target.value)} />}
      <Button type="button" disabled={loading || !url.trim()} data-testid="provider.loadModels" onClick={() => void load()}>{loading ? <Cells size={15} animated /> : <RefreshCw size={15} />}{t("Load Models")}</Button>
    </div>
    <p className="picker-help custom-models-status" role="status" data-tone={manual ? "err" : undefined}>{manual ? discovery.message : loading ? t("Loading models…") : discovery.kind === "loaded" ? discovery.models.length === 1 ? t("1 model") : t("%lld models", discovery.models.length) : "\u00a0"}</p>
    <Switch label={t("Supports reasoning")} checked={reasoning} onChange={event => setReasoning(event.target.checked)}>{t("Supports reasoning")}</Switch>
  </Form>;
}
