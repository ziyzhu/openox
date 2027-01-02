import type { SecretType } from "../../Windows/Shared/contracts";

const fields: Record<SecretType, readonly string[]> = { account: ["username", "password"], apiKey: ["apiKey"], token: ["token"] };
const types = Object.keys(fields) as SecretType[];

export const Secret = {
  fields: (type: SecretType) => fields[type],

  type(names: readonly string[]) {
    return types.find(type => fields[type].length === names.length && fields[type].every(name => names.includes(name)));
  },

  checkKey(key: string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key)) throw new Error("Use letters, numbers, dots, dashes or underscores in the key");
    if (key.startsWith("ox.")) throw new Error("Secret key is reserved");
  },

  values(type: SecretType, value: Record<string, string>) {
    if (Secret.type(Object.keys(value)) !== type || fields[type].some(name => !value[name])) throw new Error(`Enter every ${type} field`);
    return value;
  },

  displayName(type: SecretType, serviceID: string | undefined, key: string, values: Record<string, string>) {
    return (type === "account" && values.username || serviceID?.slice(serviceID.indexOf(":") + 1) || key).slice(0, 80);
  },

  within(serviceID: string | undefined, destination: string) {
    const domain = serviceID?.slice(serviceID.indexOf(":") + 1);
    const url = URL.parse(destination);
    return !!domain && url?.protocol === "https:" && (url.hostname === domain || url.hostname.endsWith("." + domain));
  },
};
