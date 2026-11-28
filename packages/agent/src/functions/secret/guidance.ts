export const guidance: Record<string, string> = {
  "ox.secret.list": "List secret metadata without exposing values: `await ox.secret.list({ purpose })`. Returns each secret's key, displayName, sorted JSON field names in fields, available status, type (account, apiKey, token, or null when it needs setup), and owning serviceID.",
  "ox.secret.add": "Save a credential an action returned, without exposing it: `await ox.secret.add({ purpose, key, type, serviceID?, value })`. type is account ({ username, password }), apiKey, or token; value is a string for apiKey or token, or an object of the type's fields; serviceID names the owning service, such as api:example.com. Call it in the same script that received the value, before any other work, and never print or return the value; Ox redacts it from this run's records. To collect a value from the user, use ox.user.input with secret instead. For model provider credentials, use ox.provider.authenticate.",
  "ox.secret.delete": "Ask the person to delete a secret and clear its connections: `await ox.secret.delete({ purpose, key })`.",
  "namespace.secret": "Manage named secrets without exposing their values to the agent.",
};
